const {
  isAuthExpiredError,
  isRequestAbortedError,
  makeBinaryRequest,
  makeRequest,
  shouldRethrowProviderError,
} = require('./request');
const { withRetry } = require('./retry');
const { conversationFilename, conversationMarkdown } = require('./markdown');
const { sleep } = require('../sleep');
const { backupChatgptMemory } = require('./openai-extras');
const crypto = require('node:crypto');

const BASE = 'https://chatgpt.com';

const provider = {
  name: 'openai',
  displayName: 'ChatGPT',
  iconAsset: 'assets/providers/openai.png',
  baseUrl: BASE,
  loginUrl: `${BASE}/auth/login`,
  chromeLogin: true, // offer "Sign in with Chrome" (chrome-login.js)
  chromeLoginDomains: ['chatgpt.com', 'openai.com'], // signed out of in chatdump's Chrome after each sign-in
  subdir: 'chatgpt',
  cookieName: '__Secure-next-auth.session-token',
  cookiePrefix: true,
  meEndpoint: null, // We use cookies + /api/auth/session instead
  parserVersion: 10,

  getId(conversation) {
    return conversation?.conversation_id || conversation?.id || '';
  },

  extractDocument(conversation) {
    const pathMessages = getCurrentPathMessages(
      conversation.mapping || {},
      conversation.current_node,
    );
    return extractDocument(pathMessages, provider.getId(conversation), conversation.gizmo_id);
  },

  // Extract account info from cookies (primary method)
  parseAccountFromCookies(cookies) {
    let email = '';
    let name = cookies['oai-gn'] ? decodeURIComponent(cookies['oai-gn']) : '';

    if (cookies['oai-client-auth-info']) {
      try {
        const decoded = decodeURIComponent(cookies['oai-client-auth-info']);
        const authInfo = JSON.parse(decoded);
        email = authInfo?.user?.email || '';
        name = name || authInfo?.user?.name || '';
      } catch (e) {
        console.log('[openai] Failed to parse oai-client-auth-info:', e.message);
      }
    }

    if (!email && cookies._puid) {
      email = cookies._puid.split(':')[0]; // user-xxx:timestamp-hash
    }

    // Cookies carry no plan information; the API lookup fills it in later.
    return { email, name, plan: '' };
  },

  async getAccountInfo(ses) {
    // Get account info from /api/auth/session.
    try {
      const authSession = await makeRequest(`${BASE}/api/auth/session`, ses);
      const email = authSession?.user?.email || '';
      const name = authSession?.user?.name || '';
      const plan = authSession?.account?.planType || '';
      const planLabel =
        plan === 'pro'
          ? 'Pro'
          : plan === 'plus'
            ? 'Plus'
            : plan === 'team'
              ? 'Team'
              : plan || 'Free';

      return { email, name, plan: planLabel };
    } catch (e) {
      console.error('[openai] getAccountInfo error:', e.message);
      return null;
    }
  },

  // Get access token needed for /backend-api/* calls
  async getAccessToken(ses, options = {}) {
    try {
      const authSession = await makeRequest(`${BASE}/api/auth/session`, ses, undefined, {
        signal: options.signal,
      });
      return authSession?.accessToken || null;
    } catch (e) {
      if (options.signal?.aborted || isRequestAbortedError(e)) throw e;
      return null;
    }
  },

  // A cheap check that the login still works, for a standby that is not syncing this account. Throws
  // AUTH_EXPIRED when the session has no access token; a network error is thrown as it is.
  async checkLogin(ses, options = {}) {
    const authSession = await makeRequest(`${BASE}/api/auth/session`, ses, undefined, {
      signal: options.signal,
    });
    if (!authSession?.accessToken) throw new Error('AUTH_EXPIRED');
  },

  async fetchConversationById(ses, conversationId, options = {}) {
    const token = await provider.getAccessToken(ses, { signal: options.signal });
    if (!token) {
      throw new Error('AUTH_EXPIRED');
    }

    return makeRequest(
      `${BASE}/backend-api/conversation/${encodeURIComponent(conversationId)}`,
      ses,
      {
        Authorization: `Bearer ${token}`,
      },
      {
        signal: options.signal,
        timeoutMs: options.timeoutMs || 60000,
      },
    );
  },

  // Fetch a *shared* conversation by its share id (from https://chatgpt.com/share/<id>).
  // Unlike /backend-api/conversation/{id}, the share endpoint is public: it returns the
  // shared snapshot to any authenticated session, even one that does not own the chat.
  async fetchSharedConversationById(ses, shareId, options = {}) {
    // A valid session is still needed to clear Cloudflare, but ownership is not required,
    // so a missing access token is non-fatal here — send it when we have it.
    const token = await provider.getAccessToken(ses, { signal: options.signal });
    const raw = await makeRequest(
      `${BASE}/backend-api/share/${encodeURIComponent(shareId)}`,
      ses,
      token ? { Authorization: `Bearer ${token}` } : undefined,
      {
        signal: options.signal,
        timeoutMs: options.timeoutMs || 60000,
      },
    );
    return normalizeSharePayload(raw, shareId);
  },

  async downloadAsset(ses, asset, options = {}) {
    if (asset.kind === 'file') return downloadFile(ses, asset, options);
    const assetId = parseAssetPointer(asset.pointer);
    const token = await provider.getAccessToken(ses, { signal: options.signal });
    if (!token) throw new Error('AUTH_EXPIRED');
    const headers = { Authorization: `Bearer ${token}` };
    const requestOptions = {
      signal: options.signal,
      timeoutMs: options.timeoutMs || 60000,
      maxBytes: options.maxBytes || 50 * 1024 * 1024,
      allowedHosts: ['chatgpt.com'],
      allowedHostSuffixes: ['oaiusercontent.com'],
    };
    const fileUrl = `${BASE}/backend-api/files/${encodeURIComponent(assetId)}/download`;

    let resolverReturnedJson = false;
    let resolved = null;
    try {
      resolved = await makeRequest(fileUrl, ses, headers, {
        signal: options.signal,
        timeoutMs: requestOptions.timeoutMs,
        redactSecrets: true,
      });
      resolverReturnedJson = true;
    } catch (e) {
      if (isAuthExpiredError(e) || isRequestAbortedError(e)) throw e;
    }
    const downloadUrl = resolved?.download_url || resolved?.url;
    if (downloadUrl) {
      const validatedUrl = validateAssetDownloadUrl(downloadUrl);
      const downloadHost = new URL(validatedUrl).hostname;
      return makeBinaryRequest(
        validatedUrl,
        ses,
        downloadHost === 'chatgpt.com' ? headers : {},
        requestOptions,
      );
    }

    if (!resolverReturnedJson) {
      try {
        return await makeBinaryRequest(fileUrl, ses, headers, requestOptions);
      } catch (e) {
        if (isAuthExpiredError(e) || isRequestAbortedError(e)) throw e;
        if (e.statusCode && ![404, 405].includes(e.statusCode)) throw e;
      }
    }

    return makeBinaryRequest(
      `${BASE}/backend-api/estuary/content?id=${encodeURIComponent(assetId)}`,
      ses,
      headers,
      requestOptions,
    );
  },

  async fetchConversations(ses, timestamps, onProgress, onConversation, options = {}) {
    const mode = options.mode || 'sync';
    let token = await provider.getAccessToken(ses, { signal: options.signal });
    if (!token) {
      throw new Error('AUTH_EXPIRED');
    }

    let allConvs = [];
    let offset = 0;
    const limit = 100;
    const sinceDays = options.sinceDays;
    const cutoffMs = sinceDays === undefined ? 0 : Date.now() - sinceDays * 86400000;
    const listingCutoffMs = mode === 'sync' ? cutoffMs : 0;
    const listingCutoffIso = listingCutoffMs ? new Date(listingCutoffMs).toISOString() : '';
    let listedPages = 0;

    // Note: ChatGPT's /backend-api/conversations `total` is not the real total —
    // it returns offset+items.length+1 while more pages exist, only becoming the real
    // count on the final page. Don't display it as a denominator.
    // ChatGPT leaves archived chats out of the listing unless asked, so list them in a second pass.
    for (const archived of ['', '&is_archived=true']) {
      offset = 0;
      while (true) {
        if (options.signal?.aborted) return { failed: [] };
        await sleep(1000, options.signal);
        const page = await withRetry(
          () =>
            makeRequest(
              `${BASE}/backend-api/conversations?offset=${offset}&limit=${limit}${archived}`,
              ses,
              {
                Authorization: `Bearer ${token}`,
              },
              {
                signal: options.signal,
              },
            ),
          {
            maxAttempts: 5,
            signal: options.signal,
            getDelayMs: (attempt) => Math.min(120000, 5000 * 2 ** (attempt - 1)),
            onRetry: (e, attempt, maxAttempts, backoff) => {
              console.log(
                `[openai] HTTP ${e.statusCode} listing offset=${offset}, backoff ${backoff / 1000}s (attempt ${attempt}/${maxAttempts})`,
              );
            },
          },
        );
        // Archived chats are marked so the sync window below does not leave old ones out.
        const items = (page?.items || []).map((item) =>
          archived ? { ...item, _archived: true } : item,
        );
        listedPages++;
        allConvs = allConvs.concat(items);
        onProgress?.(-1, null, `Listing ${allConvs.length}…`);
        console.log(`[openai] Listed ${allConvs.length} conversations`);

        if (
          !archived &&
          listingCutoffMs &&
          items.length > 0 &&
          items.every((item) => {
            const updateMs = timestampToEpochMs(item.update_time);
            return typeof updateMs === 'number' && updateMs < listingCutoffMs;
          })
        ) {
          console.log(
            `[openai] sync listing stopped early after ${listedPages} pages (${allConvs.length} conversations); all page update_time values are older than ${listingCutoffIso}, skipping remaining pages from offset ${offset + limit}`,
          );
          break;
        }

        if (items.length < limit) break;
        offset += limit;
      }
    }

    {
      const seen = new Set();
      allConvs = allConvs.filter((c) => !c?.id || (!seen.has(c.id) && seen.add(c.id)));
    }

    let toFetch;
    if (mode === 'full-sync:created_at' || mode === 'full-sync:last_message_at') {
      // Touch every conversation in ascending order so the LAST one accessed becomes
      // the most-recently-updated on chatgpt.com. After this run, list order on
      // chatgpt.com matches the chosen criterion (newest at top).
      const sortKey = mode === 'full-sync:created_at' ? 'created_at' : 'last_message_at';
      toFetch = [...allConvs].sort(
        (a, b) => sortKeyMs(a, sortKey, timestamps) - sortKeyMs(b, sortKey, timestamps),
      );
      console.log(
        `[openai] full-sync mode: touching all ${toFetch.length} conversations by ${sortKey} ascending`,
      );
    } else {
      // Sync mode: window-bounded diff fetch. Full history is opt-in via the
      // explicit full-sync modes above; the configured window also applies on
      // the first run.
      // Reverse the API-returned order (update_time DESC) so we read oldest-touched
      // first. Each read bumps update_time on the server, so walking oldest→newest
      // means the final touched conversation ends up topmost — chatgpt.com sidebar
      // settles back to update_time DESC after sync finishes.
      const filtered = allConvs.filter((c) => {
        // The window keeps regular syncs short. Archived chats are exempt: they never reach the top of
        // the list, so an old one would otherwise never be saved. A chat started before the window counts
        // when it was used inside it. Reading a chat does not change its update time (checked 2026-12-30),
        // so it is fetched once and then only when it changes again.
        const newestMs = Math.max(
          timestampToEpochMs(c.create_time) || 0,
          timestampToEpochMs(c.update_time) || 0,
        );
        if (!c._archived && cutoffMs && newestMs < cutoffMs) return false;
        const last = timestamps[c.id]?.update_time;
        const current = normalizeTimestamp(c.update_time);
        return !last || last !== current;
      });
      // A few examples of why chats are fetched again, so a run that refetches everything can be explained.
      for (const c of filtered.slice(0, 3)) {
        const keys = Object.keys(c).filter((k) => /time|_at$/.test(k));
        console.log(
          `[openai] refetch ${c.id}: saved ${JSON.stringify(timestamps[c.id] || null)} listed ${JSON.stringify(Object.fromEntries(keys.map((k) => [k, c[k]])))}`,
        );
      }
      toFetch = filtered.reverse();
      const windowLabel = `last ${sinceDays}d`;
      console.log(
        `[openai] sync mode (${windowLabel}): ${toFetch.length}/${allConvs.length} to fetch`,
      );
    }
    let fetchedCount = 0;
    const failed = [];

    // ChatGPT (via Cloudflare) does not return Retry-After on 429, so we can't react
    // smartly — only stay below the threshold. 10s base + ±20% jitter avoids the
    // synchronized-burst pattern that Cloudflare's bot management seems to flag.
    let delay = 10000;
    const minDelay = 8000;
    const maxDelay = 30000;
    const jitter = (ms) => Math.round(ms * (0.8 + Math.random() * 0.4));
    let consecutiveFails = 0;

    for (let i = 0; i < toFetch.length; i++) {
      if (options.signal?.aborted) {
        console.log(`[openai] sync aborted at ${i}/${toFetch.length}`);
        break;
      }
      const conv = toFetch[i];
      onProgress?.(i + 1, toFetch.length);

      // If token might be expired (>5min), refresh it
      if (i > 0 && i % 100 === 0) {
        try {
          const newToken = await provider.getAccessToken(ses, { signal: options.signal });
          if (newToken) token = newToken;
          console.log(`[openai] Refreshed access token at item ${i}`);
        } catch (e) {
          if (shouldRethrowProviderError(e, options.signal)) throw e;
          /* keep old token */
        }
      }

      await sleep(jitter(delay), options.signal);
      if (options.signal?.aborted) break;

      let success = false;
      try {
        const full = await withRetry(
          () =>
            makeRequest(
              `${BASE}/backend-api/conversation/${conv.id}`,
              ses,
              {
                Authorization: `Bearer ${token}`,
              },
              {
                signal: options.signal,
              },
            ),
          {
            maxAttempts: 5,
            signal: options.signal,
            getDelayMs: (attempt) => Math.min(120000, 5000 * 2 ** (attempt - 1)),
            onRetry: (e, attempt, maxAttempts, backoff) => {
              consecutiveFails++;
              console.log(
                `[openai] HTTP ${e.statusCode} on ${i + 1}/${toFetch.length}, backoff ${backoff / 1000}s (attempt ${attempt}/${maxAttempts})`,
              );
              delay = Math.min(maxDelay, delay + 3000);
            },
          },
        );
        await onConversation?.(full);
        const pathMessages = getCurrentPathMessages(full.mapping || {}, full.current_node);
        timestamps[conv.id] = {
          // The listing's time, not the chat's own: the two differ by up to seconds, and the next sync
          // compares against the listing.
          update_time: normalizeTimestamp(conv.update_time) || normalizeTimestamp(full.update_time),
          create_time: normalizeTimestamp(full.create_time) || normalizeTimestamp(conv.create_time),
          last_message_at: getLatestMessageCreateTime(pathMessages) || null,
        };
        fetchedCount++;
        success = true;
        consecutiveFails = 0;
        delay = Math.max(minDelay, delay * 0.95); // Slowly ease back
      } catch (e) {
        if (shouldRethrowProviderError(e, options.signal)) throw e;
        failed.push({ id: conv.id, error: e.message });
        console.error(`[openai] Failed ${conv.id}: ${e.message}`);
      }

      // Log progress periodically
      if (success && fetchedCount % 50 === 0) {
        console.log(
          `[openai] Progress: ${fetchedCount} fetched, ${i + 1}/${toFetch.length} processed, delay=${delay / 1000}s`,
        );
      }

      // If too many consecutive retryable failures, pause longer
      if (consecutiveFails >= 10) {
        console.log(
          `[openai] ${consecutiveFails} consecutive retryable failures, pausing 5 minutes...`,
        );
        await sleep(300000, options.signal);
        if (options.signal?.aborted) break;
        consecutiveFails = 0;
        delay = 10000;
        // Refresh token after long pause
        try {
          const newToken = await provider.getAccessToken(ses, { signal: options.signal });
          if (newToken) token = newToken;
        } catch (e) {
          if (shouldRethrowProviderError(e, options.signal)) throw e;
          /* keep old */
        }
      }
    }
    return { failed }; // Conversations already written via onConversation callback
  },

  // Memory and custom instructions, saved under <account>/memory/. Returns one result per kind.
  async backupExtras(ses, options = {}) {
    return {
      Memory: await backupChatgptMemory(makeRequest, ses, {
        ...options,
        getToken: provider.getAccessToken,
      }),
    };
  },

  async askWithBrowser(ses, options = {}) {
    const { askChatGptInBrowser } = require('./openai-ask');
    return askChatGptInBrowser(ses, options);
  },

  convertToMarkdown(conversation, options = {}) {
    const pathMessages = getCurrentPathMessages(
      conversation.mapping || {},
      conversation.current_node,
    );
    const document = extractDocument(
      pathMessages,
      provider.getId(conversation),
      conversation.gizmo_id,
    );
    const body = renderTurns(document.turns, options.assetPaths || {});

    // `updated` is the newest message time: the listing's update_time also
    // moves when a conversation is merely opened.
    return conversationMarkdown(
      {
        title: conversation.title,
        created: timestampToIso(conversation.create_time),
        updated: getLatestMessageCreateTime(pathMessages),
        model: conversation.default_model_slug,
        source: 'chatgpt',
        id: provider.getId(conversation),
        parserVersion: provider.parserVersion,
      },
      body,
    );
  },

  makeFilename(conversation) {
    return conversationFilename({
      date: timestampToIso(conversation.create_time),
      title: conversation.title,
      id: provider.getId(conversation),
    });
  },
};

// The /backend-api/share/{id} payload is shaped like a conversation but with a few
// gaps: conversation_id may be absent, and older/edge responses expose the thread as a
// flat `linear_conversation` array instead of a `mapping`. Normalize both into the
// mapping+current_node shape that convertToMarkdown expects.
function normalizeSharePayload(data, shareId) {
  if (!data || typeof data !== 'object') {
    throw new Error('Empty share response');
  }
  const conv =
    data.conversation && typeof data.conversation === 'object' ? data.conversation : data;

  let mapping = conv.mapping;
  let currentNode = conv.current_node;

  if ((!mapping || Object.keys(mapping).length === 0) && Array.isArray(conv.linear_conversation)) {
    mapping = {};
    let prevId = null;
    for (const node of conv.linear_conversation) {
      const id = node?.id || node?.message?.id;
      if (!id) continue;
      mapping[id] = { id, message: node.message || null, parent: prevId, children: [] };
      if (prevId && mapping[prevId]) mapping[prevId].children.push(id);
      prevId = id;
    }
    currentNode = prevId;
  }

  return {
    ...conv,
    mapping: mapping || {},
    current_node: currentNode,
    conversation_id: conv.conversation_id || conv.id || shareId,
    title: conv.title || data.title || 'Shared conversation',
    create_time: conv.create_time ?? data.create_time,
  };
}

function getCurrentPathMessages(mapping, currentNodeId) {
  const start = currentNodeId ? mapping[currentNodeId] : null;
  if (start) {
    const path = [];
    const visited = new Set();
    let node = start;

    while (node && !visited.has(node.id)) {
      visited.add(node.id);
      if (node.message) path.push(node.message);
      node = mapping[node.parent];
    }

    return path.reverse();
  }

  const messages = [];
  const visited = new Set();
  const queue = Object.values(mapping).filter((n) => !n.parent);

  while (queue.length > 0) {
    const node = queue.shift();
    if (visited.has(node.id)) continue;
    visited.add(node.id);

    if (node.message?.content?.parts) {
      messages.push(node.message);
    }

    const children = (node.children || []).map((id) => mapping[id]).filter(Boolean);
    queue.push(...children);
  }

  return messages;
}

function sortKeyMs(conv, key, timestamps) {
  const stored = timestamps[conv.id];
  if (key === 'created_at') {
    return timestampToEpochMs(conv.create_time) ?? timestampToEpochMs(stored?.create_time) ?? 0;
  }
  // last_message_at — falls back to list update_time when not yet stored locally
  return timestampToEpochMs(stored?.last_message_at) ?? timestampToEpochMs(conv.update_time) ?? 0;
}

function getLatestMessageCreateTime(messages) {
  const latest = messages
    .map((message) => timestampToEpochMs(message.create_time))
    .filter((createTime) => typeof createTime === 'number')
    .reduce((max, createTime) => Math.max(max, createTime), 0);

  return latest ? new Date(latest).toISOString() : '';
}

function normalizeTimestamp(value) {
  const iso = timestampToIso(value);
  return iso || null;
}

function timestampToIso(value) {
  const ms = timestampToEpochMs(value);
  return typeof ms === 'number' ? new Date(ms).toISOString() : '';
}

function timestampToEpochMs(value) {
  if (typeof value === 'number') return Math.floor(value * 1000);
  if (typeof value !== 'string' || !value) return null;

  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

// sediment://file_… is the current pointer form; file-service://file-… is the older one
// (DALL·E images and uploads before 2025). Both download through /backend-api/files/<id>.
const ASSET_POINTER =
  /^(?:sediment:\/\/(file_[A-Za-z0-9_-]+)|file-service:\/\/(file-[A-Za-z0-9_-]+))$/;
const IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/avif',
  'image/tiff',
  'image/bmp',
  'image/svg+xml',
];

function assetFromPart(part) {
  if (!part || typeof part !== 'object' || part.content_type !== 'image_asset_pointer') {
    return null;
  }
  const pointer = String(part.asset_pointer || '');
  const match = pointer.match(ASSET_POINTER);
  if (!match) return null;
  // Most images carry no mime_type at all; the downloaded bytes decide the type then.
  const mimeType = String(part.mime_type || '').toLowerCase();
  if (mimeType && !IMAGE_MIME_TYPES.includes(mimeType)) return null;
  return {
    id: match[1] || match[2],
    pointer,
    mimeType,
    // size_bytes is the uploaded original; for untyped images ChatGPT serves a re-encoded copy of
    // another size, so only typed images are held to it.
    sizeBytes:
      mimeType && Number.isSafeInteger(part.size_bytes) && part.size_bytes > 0
        ? part.size_bytes
        : 0,
    width: Number.isSafeInteger(part.width) && part.width > 0 ? part.width : null,
    height: Number.isSafeInteger(part.height) && part.height > 0 ? part.height : null,
  };
}

function parseAssetPointer(pointer) {
  const match = String(pointer || '').match(ASSET_POINTER);
  if (!match) throw new Error('Invalid ChatGPT image asset pointer');
  return match[1] || match[2];
}

function validateAssetDownloadUrl(value) {
  const url = new URL(value);
  const allowed =
    url.hostname === 'chatgpt.com' ||
    url.hostname === 'oaiusercontent.com' ||
    url.hostname.endsWith('.oaiusercontent.com');
  if (url.protocol !== 'https:' || !allowed) {
    throw new Error(`Untrusted ChatGPT image URL host: ${url.hostname}`);
  }
  return url.toString();
}

function messageParts(message, options = {}) {
  const contentType = message?.content?.content_type;
  const visibleContent =
    !contentType || contentType === 'text' || contentType === 'multimodal_text';
  if (!visibleContent) return { parts: [], assets: [] };
  const generated = options.generated === true;
  const includeText = options.includeText !== false;
  // Voice conversations can carry the actual transcript in an object part even
  // when the message is marked as a thinking preamble.  Suppress only ordinary
  // string parts for those assistant messages; the audio transcript must remain
  // in the document (and in its original position).
  const metadata = message?.metadata;
  const suppressStringText =
    message?.author?.role === 'assistant' && metadata?.is_thinking_preamble_message === true;
  const alt = generated
    ? String(message?.metadata?.image_gen_title || 'Generated image')
    : String(message?.metadata?.image_title || 'Uploaded image');
  const parts = [];
  const assets = [];
  for (const value of message?.content?.parts || []) {
    if (
      includeText &&
      typeof value === 'object' &&
      value?.content_type === 'audio_transcription' &&
      typeof value.text === 'string' &&
      value.text.trim()
    ) {
      parts.push({ type: 'text', text: value.text });
      continue;
    }
    if (includeText && !suppressStringText && typeof value === 'string' && value.trim()) {
      parts.push({ type: 'text', text: value });
      continue;
    }
    const audio = audioFromPart(value);
    if (audio) {
      assets.push(audio);
      parts.push({ type: 'audio', assetId: audio.id });
      continue;
    }
    const asset = assetFromPart(value);
    if (!asset) continue;
    assets.push(asset);
    parts.push({ type: 'image', assetId: asset.id, alt, generated });
  }
  return { parts, assets };
}

// Voice chats keep each spoken turn as a recording (audio_asset_pointer, alone or inside a
// real_time_user_audio_video_asset_pointer). It downloads like any uploaded file.
function audioFromPart(part) {
  if (!part || typeof part !== 'object') return null;
  const pointer =
    part.content_type === 'audio_asset_pointer'
      ? part
      : part.content_type === 'real_time_user_audio_video_asset_pointer'
        ? part.audio_asset_pointer
        : null;
  const match = String(pointer?.asset_pointer || '').match(ASSET_POINTER);
  if (!match) return null;
  const id = match[1] || match[2];
  const format = /^[a-z0-9]{2,5}$/i.test(String(pointer.format || '')) ? pointer.format : 'wav';
  return { id, kind: 'file', fileId: id, name: `${id}.${format}`, mimeType: '', sizeBytes: 0 };
}

function appendUniqueImage(turn, imagePart) {
  if (turn.parts.some((part) => part.type === 'image' && part.assetId === imagePart.assetId))
    return;
  turn.parts.push(imagePart);
}

// Uploaded files (metadata.attachments) and files code interpreter wrote (sandbox:/mnt/data/… links in
// the answer). Images among the attachments are already image parts, so they are left out here.
const SANDBOX_LINK = /sandbox:(\/mnt\/data\/[^\s)"'\]]+)/g;
const FILE_ID = /^file[-_][A-Za-z0-9_-]+$/;

function attachmentAssets(message, conversationId = '', gizmoId = '') {
  const out = [];
  for (const a of message?.metadata?.attachments || []) {
    const mime = String(a?.mime_type || '').toLowerCase();
    const name = String(a?.name || '');
    if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(name)) continue;
    if (!FILE_ID.test(String(a?.id || ''))) continue;
    out.push({
      id: a.id,
      kind: 'file',
      fileId: a.id,
      conversationId,
      gizmoId: gizmoId || '',
      name: name || a.id,
      mimeType: mime,
      sizeBytes: Number.isSafeInteger(a.size) && a.size > 0 ? a.size : 0,
    });
  }
  return out;
}

function sandboxAssets(message, conversationId) {
  const out = new Map();
  if (!conversationId || !message?.id) return [];
  for (const value of message?.content?.parts || []) {
    if (typeof value !== 'string') continue;
    for (const match of value.matchAll(SANDBOX_LINK)) {
      const sandboxPath = decodeURIComponent(match[1]);
      if (out.has(sandboxPath)) continue;
      const hash = crypto.createHash('sha1').update(`${message.id}|${sandboxPath}`).digest('hex');
      out.set(sandboxPath, {
        id: `sandbox_${hash.slice(0, 16)}`,
        kind: 'file',
        name: sandboxPath.split('/').pop() || 'file',
        sandbox: { conversationId, messageId: message.id, path: sandboxPath, link: match[1] },
        mimeType: '',
        sizeBytes: 0,
      });
    }
  }
  return [...out.values()];
}

// A 401/403 on one file can mean the file is gone, not that the login expired: only report the login
// as expired when a fresh session check also fails.
async function downloadFile(ses, asset, options = {}) {
  const token = await provider.getAccessToken(ses, { signal: options.signal });
  if (!token) throw new Error('AUTH_EXPIRED');
  const headers = { Authorization: `Bearer ${token}` };
  if (asset.textdoc) return downloadTextdoc(ses, asset, headers, options);
  const resolveUrl = asset.sandbox
    ? `${BASE}/backend-api/conversation/${encodeURIComponent(asset.sandbox.conversationId)}/interpreter/download?message_id=${encodeURIComponent(asset.sandbox.messageId)}&sandbox_path=${encodeURIComponent(asset.sandbox.path)}`
    : `${BASE}/backend-api/files/${encodeURIComponent(asset.fileId)}/download`;
  try {
    let resolved;
    try {
      resolved = await makeRequest(resolveUrl, ses, headers, {
        signal: options.signal,
        timeoutMs: options.timeoutMs || 60000,
        redactSecrets: true,
      });
    } catch (e) {
      if (asset.sandbox || isRequestAbortedError(e)) throw e;
      resolved = null;
      if (!isAuthExpiredError(e) && ![404, 422].includes(e.statusCode)) throw e;
    }
    // Files in a Project or a GPT are refused or "not found" at /files/<id>/download; the web app asks
    // for them with the conversation (and Project) they belong to.
    if (!asset.sandbox && !(resolved?.download_url || resolved?.url) && asset.conversationId) {
      const query = new URLSearchParams({ conversation_id: asset.conversationId, inline: 'false' });
      if (asset.gizmoId) query.set('gizmo_id', asset.gizmoId);
      resolved = await makeRequest(
        `${BASE}/backend-api/files/download/${encodeURIComponent(asset.fileId)}?${query}`,
        ses,
        headers,
        { signal: options.signal, timeoutMs: options.timeoutMs || 60000, redactSecrets: true },
      );
    }
    const downloadUrl = resolved?.download_url || resolved?.url;
    if (!downloadUrl) throw new Error(`no download link (${resolved?.status || 'unknown status'})`);
    // The Project download answer can carry a relative link (/backend-api/…).
    const validatedUrl = validateAssetDownloadUrl(new URL(downloadUrl, BASE).toString());
    return await makeBinaryRequest(
      validatedUrl,
      ses,
      new URL(validatedUrl).hostname === 'chatgpt.com' ? headers : {},
      {
        signal: options.signal,
        timeoutMs: options.timeoutMs || 120000,
        maxBytes: options.maxBytes || 250 * 1024 * 1024,
        allowedHosts: ['chatgpt.com'],
        allowedHostSuffixes: ['oaiusercontent.com'],
        accept: '*/*',
      },
    );
  } catch (e) {
    if (isAuthExpiredError(e) && !isRequestAbortedError(e)) {
      const fresh = await provider.getAccessToken(ses, { signal: options.signal });
      if (fresh) throw new Error(`file not available: ${e.message}`);
    }
    throw e;
  }
}

// The canvas list ChatGPT's site loads for a conversation; each entry carries the current text.
async function downloadTextdoc(ses, asset, headers, options = {}) {
  const { conversationId, textdocId } = asset.textdoc;
  const list = await makeRequest(
    `${BASE}/backend-api/conversation/${encodeURIComponent(conversationId)}/textdocs`,
    ses,
    headers,
    { signal: options.signal, timeoutMs: options.timeoutMs || 60000 },
  );
  const docs = Array.isArray(list) ? list : list?.textdocs || list?.items || [];
  const doc = docs.find((d) => String(d?.id || d?.textdoc_id) === textdocId);
  const content = doc?.content ?? doc?.text;
  if (typeof content !== 'string') {
    throw new Error(`canvas ${textdocId} not in textdocs (${docs.length} listed)`);
  }
  return { data: Buffer.from(content, 'utf8'), contentType: 'text/plain' };
}

// Canvas ("canmore") documents: the assistant sends create_textdoc / update_textdoc calls whose
// text is JSON. Rebuild the document after each call so the Markdown shows it as it stood.
const CANVAS_CREATE = 'canmore.create_textdoc';
const CANVAS_UPDATE = 'canmore.update_textdoc';

function parseCanvasCall(message) {
  const raw = message?.content?.parts?.[0] ?? message?.content?.text;
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

// Canvas update patterns are Python regular expressions applied to the whole document.
function pythonRegExp(pattern, multiple) {
  const source = String(pattern).replace(/\(\?P<([A-Za-z_][A-Za-z0-9_]*)>/g, '(?<$1>');
  return new RegExp(source, multiple ? 'gs' : 's');
}

function expandPythonReplacement(replacement, match) {
  const groups = match.groups || {};
  return String(replacement).replace(
    /\\(?:g<([^>]+)>|(\d{1,2})|(\\))/g,
    (_all, ref, num, slash) => {
      if (slash) return '\\';
      const key = ref ?? num;
      const value = /^\d+$/.test(key) ? match[Number(key)] : groups[key];
      return value ?? '';
    },
  );
}

function applyCanvasUpdates(content, updates) {
  let text = content;
  for (const update of updates || []) {
    let re;
    try {
      re = pythonRegExp(update?.pattern ?? '', update?.multiple === true);
    } catch {
      return null;
    }
    let matched = false;
    text = text.replace(re, (...args) => {
      matched = true;
      const groups = typeof args.at(-1) === 'object' ? args.at(-1) : undefined;
      const match = args.slice(0, typeof groups === 'object' ? -3 : -2);
      match.groups = groups;
      return expandPythonReplacement(update?.replacement ?? '', match);
    });
    if (!matched) return null;
  }
  return text;
}

function canvasPart(doc, action, note) {
  return {
    type: 'canvas',
    title: doc.title,
    docType: doc.docType,
    action,
    content: doc.content,
    note: note || '',
  };
}

function extractDocument(messages, conversationId = '', gizmoId = '') {
  const turns = [];
  const assets = new Map();
  const canvases = [];
  let pendingCanvas = null;

  const assistantTurn = () => {
    const previous = turns.at(-1);
    if (previous?.role === 'assistant') return previous;
    const turn = { role: 'assistant', parts: [], synthetic: true };
    turns.push(turn);
    return turn;
  };

  for (const message of messages) {
    const role = message?.author?.role;
    const recipient = message?.recipient;
    if (role === 'assistant' && (recipient === CANVAS_CREATE || recipient === CANVAS_UPDATE)) {
      const call = parseCanvasCall(message);
      if (!call) continue;
      let part;
      if (recipient === CANVAS_CREATE) {
        const doc = {
          title: String(call.name || 'Canvas'),
          docType: String(call.type || 'document'),
          content: String(call.content ?? ''),
          version: 1,
        };
        canvases.push(doc);
        part = canvasPart(doc, 'created');
        pendingCanvas = { doc, part };
      } else {
        const doc = canvases.at(-1);
        if (!doc) continue;
        const updated = applyCanvasUpdates(doc.content, call.updates);
        if (updated === null) {
          part = canvasPart(
            doc,
            'edited',
            'This edit could not be applied; the text shown is from before it.',
          );
        } else {
          doc.content = updated;
          part = canvasPart(doc, 'edited');
        }
        pendingCanvas = { doc, part };
      }
      assistantTurn().parts.push(part);
      if (pendingCanvas) pendingCanvas.doc.lastPart = part;
      continue;
    }

    // The tool's reply names the canvas and its version; a skipped version means it was
    // also edited by hand, and those edits are not in the conversation data.
    const canvasMeta = message?.metadata?.canvas;
    if (role === 'tool' && pendingCanvas && canvasMeta && typeof canvasMeta === 'object') {
      const { doc, part } = pendingCanvas;
      if (canvasMeta.title) doc.title = part.title = String(canvasMeta.title);
      if (canvasMeta.textdoc_id) doc.textdocId = String(canvasMeta.textdoc_id);
      const from = Number(canvasMeta.from_version);
      if (Number.isFinite(from) && from > doc.version && !part.note) {
        part.note =
          'The canvas was also edited by hand before this; those edits are not in the chat data.';
      }
      if (Number.isFinite(Number(canvasMeta.version))) doc.version = Number(canvasMeta.version);
      pendingCanvas = null;
      continue;
    }

    if (role === 'user' || role === 'assistant') {
      const extracted = messageParts(message);
      if (extracted.parts.length === 0) continue;

      let turn = null;
      const previous = turns.at(-1);
      if (role === 'assistant' && previous?.role === 'assistant' && previous.synthetic) {
        turn = previous;
        turn.synthetic = false;
      } else {
        turn = { role, parts: [], synthetic: false };
        turns.push(turn);
      }
      const links = role === 'assistant' ? sandboxAssets(message, conversationId) : [];
      for (const part of extracted.parts) {
        if (part.type === 'image') appendUniqueImage(turn, part);
        else if (part.type === 'text' && links.length) turn.parts.push({ ...part, links });
        else turn.parts.push(part);
      }
      for (const asset of extracted.assets) assets.set(asset.id, asset);
      for (const asset of links) assets.set(asset.id, asset);
      if (role === 'user') {
        for (const asset of attachmentAssets(message, conversationId, gizmoId)) {
          assets.set(asset.id, asset);
          turn.parts.push({ type: 'file', assetId: asset.id, name: asset.name });
        }
      }
      continue;
    }

    if (role === 'tool') {
      const extracted = messageParts(message, { generated: true, includeText: false });
      if (extracted.parts.length === 0) continue;
      let turn = turns.at(-1);
      if (!turn || turn.role !== 'assistant') {
        turn = { role: 'assistant', parts: [], synthetic: true };
        turns.push(turn);
      }
      for (const part of extracted.parts) appendUniqueImage(turn, part);
      for (const asset of extracted.assets) assets.set(asset.id, asset);
    }
  }

  // The canvas as ChatGPT holds it now, hand edits included: fetched once per canvas and linked
  // under its last appearance in the chat.
  for (const doc of canvases) {
    if (!doc.textdocId || !conversationId || !doc.lastPart) continue;
    const ext = doc.docType.startsWith('code/') ? codeExtension(doc.docType.slice(5)) : 'md';
    const asset = {
      id: `canvas_${doc.textdocId}`.replace(/[^A-Za-z0-9_-]/g, '_'),
      kind: 'file',
      name: `${doc.title}.${ext}`,
      mimeType: '',
      sizeBytes: 0,
      textdoc: { conversationId, textdocId: doc.textdocId },
    };
    assets.set(asset.id, asset);
    doc.lastPart.latestAssetId = asset.id;
  }
  for (const asset of assets.values()) {
    if (asset.kind === 'file' && !asset.conversationId) asset.conversationId = conversationId;
  }

  return {
    turns: turns.map(({ role, parts }) => ({ role, parts })),
    assets: [...assets.values()],
  };
}

function codeExtension(language) {
  const map = {
    python: 'py',
    javascript: 'js',
    typescript: 'ts',
    react: 'jsx',
    html: 'html',
    css: 'css',
    java: 'java',
    go: 'go',
    rust: 'rs',
    ruby: 'rb',
    php: 'php',
    sql: 'sql',
    bash: 'sh',
    json: 'json',
  };
  return map[language] || 'txt';
}

function escapeMarkdownAlt(value) {
  return String(value || 'Image')
    .replace(/\\/g, '\\\\')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

// Point sandbox:/mnt/data/… links at the saved copy; a file that could not be saved keeps its link.
function linkSandboxFiles(part, assetPaths) {
  let text = part.text;
  for (const asset of part.links || []) {
    const localPath = assetPaths[asset.id];
    if (localPath) text = text.split(`sandbox:${asset.sandbox.link}`).join(encodeURI(localPath));
  }
  return text;
}

// The canvas goes in a fence so its own headings don't read as chat turns.
function renderCanvas(part, assetPaths = {}) {
  const lang = part.docType.startsWith('code/') ? part.docType.slice(5) : 'markdown';
  const longest = Math.max(2, ...(part.content.match(/`+/g) || []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const head = `**Canvas ${part.action}: ${part.title}**`;
  const note = part.note ? `\n\n_${part.note}_` : '';
  const latestPath = part.latestAssetId && assetPaths[part.latestAssetId];
  const latest = latestPath
    ? `\n\n[Canvas as saved in ChatGPT, with any hand edits](${encodeURI(latestPath)})`
    : '';
  return `${head}${note}\n\n${fence}${lang}\n${part.content}\n${fence}${latest}`;
}

function renderTurns(turns, assetPaths = {}) {
  return turns
    .map((turn) => {
      const role = turn.role === 'user' ? 'User' : turn.role === 'assistant' ? 'Assistant' : null;
      if (!role) return null;
      const content = turn.parts
        .map((part) => {
          if (part.type === 'text') return linkSandboxFiles(part, assetPaths);
          if (part.type === 'canvas') return renderCanvas(part, assetPaths);
          if (part.type === 'audio') {
            const localPath = assetPaths[part.assetId];
            return localPath ? `[Recording](${encodeURI(localPath)})` : null;
          }
          if (part.type === 'file') {
            const localPath = assetPaths[part.assetId];
            const label = escapeMarkdownAlt(part.name);
            return localPath ? `[File: ${label}](${encodeURI(localPath)})` : `[File: ${label}]`;
          }
          if (part.type !== 'image') return null;
          const localPath = assetPaths[part.assetId];
          if (localPath) return `![${escapeMarkdownAlt(part.alt)}](${localPath})`;
          const label = part.generated ? 'Generated image' : 'Image';
          return `[${label}: ${part.alt}]`;
        })
        .filter(Boolean)
        .join('\n\n');
      return content ? `## ${role}\n\n${content}` : null;
    })
    .filter(Boolean)
    .join('\n\n');
}

provider._test = {
  getCurrentPathMessages,
  getLatestMessageCreateTime,
  timestampToEpochMs,
  timestampToIso,
  extractDocument,
  renderTurns,
  applyCanvasUpdates,
  attachmentAssets,
  sandboxAssets,
  audioFromPart,
  assetFromPart,
  parseAssetPointer,
  validateAssetDownloadUrl,
  normalizeSharePayload,
};

module.exports = provider;
