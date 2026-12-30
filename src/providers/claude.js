const {
  isAuthExpiredError,
  isRequestAbortedError,
  makeBinaryRequest,
  makeRequest,
  shouldRethrowProviderError,
} = require('./request');
const { conversationFilename, conversationMarkdown } = require('./markdown');
const { sleep } = require('../sleep');
const crypto = require('node:crypto');
const fs = require('node:fs');
const nodePath = require('node:path');
const { atomicWriteFileSync } = require('../atomic-write');
const { UNWRITABLE, cutAt, sanitizeAccountKey } = require('../path-utils');
const { backupCowork, backupMeetings, backupMemory, chatOrgs } = require('./claude-extras');

const BASE = 'https://claude.ai';

// Ask for each message's content blocks (tool calls included), not only its flat text: artifacts live in
// tool_use blocks, and without these options claude.ai sends them back as a placeholder.
const CONVERSATION_QUERY = '?tree=True&rendering_mode=messages&render_all_tools=true';

// Stored with each chat's updated_at so that chats fetched before CONVERSATION_QUERY existed are fetched once
// more, now with their artifacts. Change it whenever the request changes what comes back.
const FETCH_FORMAT = 'messages-v1';
const fetchStamp = (conv) => `${conv.updated_at}|${FETCH_FORMAT}`;

const provider = {
  name: 'claude',
  displayName: 'Claude',
  iconAsset: 'assets/providers/claude.png',
  baseUrl: BASE,
  loginUrl: `${BASE}/login`,
  chromeLogin: true, // offer "Sign in with Chrome" (chrome-login.js)
  chromeLoginDomains: ['claude.ai', 'claude.com', 'anthropic.com'], // signed out of in chatdump's Chrome after each sign-in
  subdir: 'claude',
  cookieName: 'sessionKey',
  meEndpoint: `${BASE}/api/bootstrap`,
  parserVersion: 8,

  getId(conversation) {
    return conversation?.uuid || '';
  },

  parseAccountInfo(bootstrap) {
    const email = bootstrap?.account?.email_address || '';
    const name = bootstrap?.account?.display_name || bootstrap?.account?.full_name || '';
    const orgs = bootstrap?.account?.memberships?.map((m) => m.organization) || [];
    const org = orgs[0] || {};
    const plan = org.capabilities?.includes('claude_max')
      ? 'Max'
      : org.capabilities?.includes('claude_pro')
        ? 'Pro'
        : 'Free';
    return { email, name, plan, orgId: org.uuid };
  },

  async getAccountInfo(ses) {
    const orgs = await makeRequest(`${BASE}/api/organizations`, ses);
    if (!orgs || orgs.length === 0) return null;
    const org = orgs[0];

    let email = '',
      name = '';
    try {
      const bootstrap = await makeRequest(`${BASE}/api/bootstrap`, ses);
      email = bootstrap?.account?.email_address || '';
      name = bootstrap?.account?.display_name || bootstrap?.account?.full_name || '';
    } catch {
      /* ignore */
    }

    const plan = org.capabilities?.includes('claude_max')
      ? 'Max'
      : org.capabilities?.includes('claude_pro')
        ? 'Pro'
        : 'Free';

    return { email, name, plan, orgId: org.uuid };
  },

  async fetchConversations(ses, timestamps, onProgress, onConversation, options = {}) {
    // Every organization the login belongs to: a work login can also hold a personal one with its own chats.
    const orgs = await chatOrgs(makeRequest, ses, options.signal);
    if (orgs.length === 0) return { failed: [] };

    const listed = [];
    for (const org of orgs) {
      const conversations = await makeRequest(
        `${BASE}/api/organizations/${org.uuid}/chat_conversations`,
        ses,
        undefined,
        { signal: options.signal },
      );
      for (const c of Array.isArray(conversations) ? conversations : []) {
        listed.push({ conv: c, orgId: org.uuid });
      }
    }
    const toFetch = listed.filter(({ conv }) => {
      const last = timestamps[conv.uuid];
      return !last || last !== fetchStamp(conv);
    });

    console.log(
      `[claude] ${toFetch.length}/${listed.length} to fetch from ${orgs.length} organization(s)`,
    );
    const failed = [];

    for (let i = 0; i < toFetch.length; i++) {
      if (options.signal?.aborted) {
        console.log(`[claude] sync aborted at ${i}/${toFetch.length}`);
        break;
      }
      const { conv, orgId } = toFetch[i];
      onProgress?.(i + 1, toFetch.length);
      await sleep(500, options.signal);
      try {
        const full = await makeRequest(
          `${BASE}/api/organizations/${orgId}/chat_conversations/${conv.uuid}${CONVERSATION_QUERY}`,
          ses,
          undefined,
          { signal: options.signal },
        );
        // Kept with the chat so its files are downloaded from the organization it belongs to.
        if (full && typeof full === 'object') full._orgId = orgId;
        await onConversation?.(full);
        timestamps[conv.uuid] = fetchStamp(conv);
      } catch (e) {
        if (shouldRethrowProviderError(e, options.signal)) throw e;
        failed.push({ id: conv.uuid, error: e.message });
        console.error(`[claude] Failed ${conv.uuid}: ${e.message}`);
      }
    }
    return { failed };
  },

  // The files a chat holds: images and documents the user attached, and files Claude made and
  // presented (present_files). materializeConversationAssets downloads them; convertToMarkdown links them.
  extractDocument(conversation) {
    const assets = new Map();
    const branch = currentBranch(conversation);
    const presented = presentedPaths(branch);
    for (const msg of branch) {
      for (const asset of messageFileAssets(msg, conversation.uuid)) assets.set(asset.id, asset);
      for (const asset of madeFiles(msg, conversation.uuid, presented)) {
        if (!assets.has(asset.id)) assets.set(asset.id, asset);
      }
    }
    const orgId = conversation._orgId;
    const list = [...assets.values()].map((a) => (orgId && a.path ? { ...a, orgId } : a));
    return { assets: list };
  },

  async downloadAsset(ses, asset, options = {}) {
    if (typeof asset.inlineText === 'string') {
      return { data: Buffer.from(asset.inlineText, 'utf8'), contentType: 'text/plain' };
    }
    const url = asset.url
      ? `${BASE}${asset.url}`
      : `${BASE}/api/organizations/${asset.orgId || (await orgIdFor(ses, options))}/conversations/${encodeURIComponent(asset.conversationId)}/wiggle/download-file?path=${encodeURIComponent(asset.path)}`;
    try {
      return await makeBinaryRequest(
        url,
        ses,
        {},
        {
          signal: options.signal,
          timeoutMs: options.timeoutMs || 120000,
          maxBytes: options.maxBytes || 250 * 1024 * 1024,
          allowedHosts: ['claude.ai'],
          accept: '*/*',
        },
      );
    } catch (e) {
      // A 403 on one file can mean it is gone; only report an expired login if the session check fails too.
      if (isAuthExpiredError(e) && !isRequestAbortedError(e)) {
        await makeRequest(`${BASE}/api/organizations`, ses, undefined, { signal: options.signal });
        throw new Error(`file not available: ${e.message}`);
      }
      throw e;
    }
  },

  // A cheap check that the login still works, for a standby that is not syncing this account. Throws
  // AUTH_EXPIRED when it does not.
  async checkLogin(ses, options = {}) {
    await makeRequest(`${BASE}/api/organizations`, ses, undefined, { signal: options.signal });
  },

  // Knowledge in the Projects this account created (not ones others share with it): the instructions,
  // text documents and uploaded files, under <account>/projects/<name>-<id>/. Returns counts.
  backupProjects(ses, options = {}) {
    return backupProjectsWith(makeRequest, ses, options);
  },

  // Memory, meeting notes and Cowork sessions. Returns one result per kind.
  async backupExtras(ses, options = {}) {
    const pause = () => sleep(300, options.signal);
    // One kind failing (say, Cowork's API changing) leaves the others to run.
    const settle = async (fn) => {
      try {
        return await fn();
      } catch (e) {
        if (shouldRethrowProviderError(e, options.signal)) throw e;
        return { saved: 0, written: 0, skipped: [e.message] };
      }
    };
    return {
      Memory: await settle(() => backupMemory(makeRequest, ses, options)),
      Meetings: await settle(() => backupMeetings(makeRequest, ses, options)),
      'Cowork sessions': await settle(() => backupCowork(makeRequest, ses, { ...options, pause })),
    };
  },

  convertToMarkdown(conversation, options = {}) {
    const assetPaths = options.assetPaths || {};
    const branch = currentBranch(conversation);
    const presented = presentedPaths(branch);
    const messages = branch
      .map((msg) => {
        const role = msg.sender === 'human' ? 'Human' : 'Assistant';
        const text = [
          extractText(msg.content || msg.text, assetPaths, conversation.uuid),
          attachedFilesMarkdown(msg, assetPaths, conversation.uuid),
          // Files Claude wrote but never presented: linked only when they could still be downloaded.
          madeFiles(msg, conversation.uuid, presented)
            .filter((asset) => assetPaths[asset.id])
            .map((asset) => fileLink(asset, assetPaths))
            .join('\n\n'),
        ]
          .filter(Boolean)
          .join('\n\n');
        return `## ${role}\n\n${text}`;
      })
      .join('\n\n');

    return conversationMarkdown(
      {
        title: conversation.name,
        created: conversation.created_at,
        updated: conversation.updated_at,
        model: conversation.model,
        source: 'claude',
        id: conversation.uuid,
        parserVersion: provider.parserVersion,
      },
      messages,
    );
  },

  makeFilename(conversation) {
    return conversationFilename({
      date: conversation.created_at,
      title: conversation.name,
      id: conversation.uuid,
    });
  },
};

function extractText(content, assetPaths = {}, conversationId = '') {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === 'string') return b;
        if (b.type === 'text') return b.text || '';
        if (b.type === 'code')
          return `\`\`\`${b.language || ''}\n${b.content || b.text || ''}\n\`\`\``;
        if (b.type === 'tool_use' && b.name === 'present_files') return '';
        if (b.type === 'tool_use') return artifactMarkdown(b) || `*[Tool: ${b.name}]*`;
        if (b.type === 'tool_result' && b.name === 'present_files') {
          return presentedFiles(b, conversationId)
            .map((asset) => fileLink(asset, assetPaths))
            .join('\n\n');
        }
        if (b.type === 'tool_result')
          return b.content ? extractText(b.content, assetPaths, conversationId) : '';
        return '';
      })
      .filter(Boolean)
      .join('\n\n');
  }
  return JSON.stringify(content);
}

// With tree=True claude.ai returns every branch of a chat (edited prompts, retried answers). Keep the one the
// chat shows: walk back from current_leaf_message_uuid. Without that information, keep every message.
function currentBranch(conversation) {
  const messages = conversation.chat_messages || [];
  const leaf = conversation.current_leaf_message_uuid;
  if (!leaf || !messages.every((m) => m.uuid)) return messages;
  const byId = new Map(messages.map((m) => [m.uuid, m]));
  if (!byId.has(leaf)) return messages;
  const branch = [];
  const seen = new Set();
  for (let m = byId.get(leaf); m && !seen.has(m.uuid); m = byId.get(m.parent_message_uuid)) {
    seen.add(m.uuid);
    branch.unshift(m);
  }
  return branch;
}

const ARTIFACT_TOOLS = new Set([
  'artifacts',
  'create_file',
  'str_replace',
  'visualize:show_widget',
]);

// An artifact as Markdown: its title, then its code in a fenced block. claude.ai has used several shapes:
// - display_content of type code_block or json_block, with the name in it or in input.path (create_file)
// - input.file_text and input.path (create_file)
// - input.content, or input.old_str and input.new_str, from the artifacts tool (create, rewrite, update)
// - input.old_str and input.new_str with input.path (str_replace, an edit to a file the chat made)
// - input.widget_code (an inline widget drawn by visualize:show_widget)
// Returns '' for any other tool call.
function artifactMarkdown(block) {
  if (!ARTIFACT_TOOLS.has(block.name)) return '';
  const input = block.input || {};
  const name = input.title || input.path || input.id;

  if (typeof input.widget_code === 'string') {
    return `**Widget: ${name || 'untitled'}**\n\n${fence('html', input.widget_code)}`;
  }
  if (
    typeof input.new_str === 'string' &&
    (block.name === 'str_replace' || input.command === 'update')
  ) {
    return [
      `**Artifact edit: ${name || 'untitled'}**`,
      fence('', input.old_str || ''),
      'became',
      fence('', input.new_str),
    ].join('\n\n');
  }

  let art = null;
  const shown = block.display_content;
  if (shown?.type === 'code_block' && shown.code) {
    art = { title: shown.filename || name, language: shown.language, code: shown.code };
  } else if (shown?.type === 'json_block' && shown.json_block) {
    try {
      const data = JSON.parse(shown.json_block);
      if (typeof data.code === 'string' && (data.filename || name)) {
        art = { title: data.filename || name, language: data.language, code: data.code };
      }
    } catch {
      // not an artifact we can read; fall through to the tool's input
    }
  }
  const text = typeof input.file_text === 'string' ? input.file_text : input.content;
  if (!art && typeof text === 'string') {
    art = { title: name, language: input.language || languageOf(input.type), code: text };
  }
  if (!art) return '';
  return `**Artifact: ${art.title || 'untitled'}**\n\n${fence(art.language || '', art.code)}`;
}

function languageOf(type) {
  const map = {
    'text/html': 'html',
    'text/markdown': 'markdown',
    'image/svg+xml': 'svg',
    'application/vnd.ant.react': 'jsx',
    'application/vnd.ant.mermaid': 'mermaid',
    'application/vnd.ant.code': '',
  };
  return map[type] || '';
}

// A fence longer than any run of backticks in the code, so code that holds ``` stays inside its block.
function fence(language, code) {
  const longest = Math.max(2, ...(code.match(/`+/g) || []).map((s) => s.length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${language}\n${code.replace(/\n+$/, '')}\n${ticks}`;
}

// Files on a message. Attachments (files/files_v2): images come as claude.ai's full-size preview (the
// original is not served), documents as their original, other uploads from the chat's file system.
function attachedFiles(msg, conversationId) {
  const out = new Map();
  for (const f of [...(msg.files || []), ...(msg.files_v2 || [])]) {
    const id = f?.file_uuid || f?.uuid;
    if (!id || out.has(id)) continue;
    const name = String(f.file_name || id);
    if (f.file_kind === 'image' && (f.preview_asset?.url || f.preview_url)) {
      out.set(id, {
        id,
        kind: 'image',
        name,
        mimeType: '',
        sizeBytes: 0,
        url: f.preview_asset?.url || f.preview_url,
      });
    } else if (f.file_kind === 'document' && f.document_asset?.url) {
      // document_pdf is claude.ai's PDF rendering of the upload, not always the uploaded bytes: no size check.
      out.set(id, {
        id,
        kind: 'file',
        name,
        mimeType: '',
        sizeBytes: 0,
        url: f.document_asset.url,
      });
    } else if (typeof f.path === 'string' && f.path.startsWith('/mnt/')) {
      out.set(id, {
        id,
        kind: 'file',
        name,
        mimeType: '',
        sizeBytes: Number(f.size_bytes) || 0,
        path: f.path,
        conversationId,
      });
    }
  }
  // Pasted text and text files: claude.ai keeps only their text (extracted_content), saved as a .txt file.
  (msg.attachments || []).forEach((a, i) => {
    if (typeof a?.extracted_content !== 'string' || !a.extracted_content) return;
    let name = String(a.file_name || '').trim() || 'Pasted text';
    if (!/\.[A-Za-z0-9]{1,8}$/.test(name)) name += `.${a.file_type || 'txt'}`;
    const id =
      a.id ||
      `text_${crypto.createHash('sha1').update(`${msg.uuid}|${i}|${name}`).digest('hex').slice(0, 16)}`;
    if (out.has(id)) return;
    out.set(id, {
      id,
      kind: 'file',
      name,
      mimeType: 'text/plain',
      sizeBytes: 0,
      inlineText: a.extracted_content,
    });
  });
  return [...out.values()].filter((a) => !a.url || a.url.startsWith('/api/'));
}

function presentedFiles(block, conversationId) {
  const out = [];
  for (const c of Array.isArray(block?.content) ? block.content : []) {
    if (c?.type !== 'local_resource' || typeof c.file_path !== 'string') continue;
    if (!c.file_path.startsWith('/mnt/')) continue;
    const name = c.file_path.split('/').pop() || 'file';
    const id = c.uuid || crypto.createHash('sha1').update(c.file_path).digest('hex').slice(0, 16);
    out.push({
      id,
      kind: 'file',
      name,
      mimeType: '',
      sizeBytes: 0,
      path: c.file_path,
      conversationId,
    });
  }
  return out;
}

function messageFileAssets(msg, conversationId) {
  const out = attachedFiles(msg, conversationId);
  for (const b of Array.isArray(msg.content) ? msg.content : []) {
    if (b?.type === 'tool_result' && b.name === 'present_files') {
      out.push(...presentedFiles(b, conversationId));
    }
  }
  return out;
}

// Output files Claude named in its tool calls (for example a script writing a PDF) that it never
// presented. They may or may not exist; a missing one is left out rather than shown as a placeholder.
const OUTPUT_PATH =
  /\/mnt\/user-data\/outputs\/[^\s"'`\\)<>|;]+\.(?:pdf|docx|xlsx|pptx|png|jpe?g|gif|webp|zip|csv|mp4|mov|mp3|wav)\b/gi;

function presentedPaths(branch) {
  const paths = new Set();
  for (const msg of branch) {
    for (const b of Array.isArray(msg.content) ? msg.content : []) {
      if (b?.type === 'tool_result' && b.name === 'present_files') {
        for (const asset of presentedFiles(b, '')) paths.add(asset.path);
      }
    }
  }
  return paths;
}

function madeFiles(msg, conversationId, presented) {
  const out = new Map();
  for (const b of Array.isArray(msg.content) ? msg.content : []) {
    if (b?.type !== 'tool_use' || b.name === 'present_files') continue;
    for (const match of JSON.stringify(b.input || {}).matchAll(OUTPUT_PATH)) {
      const filePath = match[0];
      if (presented.has(filePath) || out.has(filePath)) continue;
      const id = `out_${crypto.createHash('sha1').update(filePath).digest('hex').slice(0, 16)}`;
      out.set(filePath, {
        id,
        kind: 'file',
        name: filePath.split('/').pop(),
        mimeType: '',
        sizeBytes: 0,
        path: filePath,
        conversationId,
      });
    }
  }
  return [...out.values()];
}

function fileLink(asset, assetPaths) {
  const label = String(asset.name).replace(/[[\]\\]/g, '\\$&');
  const localPath = assetPaths[asset.id];
  if (asset.kind === 'image') {
    return localPath ? `![${label}](${encodeURI(localPath)})` : `[Image: ${label}]`;
  }
  return localPath ? `[File: ${label}](${encodeURI(localPath)})` : `[File: ${label}]`;
}

function attachedFilesMarkdown(msg, assetPaths, conversationId) {
  return attachedFiles(msg, conversationId)
    .map((asset) => fileLink(asset, assetPaths))
    .join('\n\n');
}

function safeName(value) {
  const name = cutAt(
    String(value || 'file')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(UNWRITABLE, '')
      .replace(/^\.+/, '')
      .trim(),
    150,
  );
  return name || 'file';
}

function projectDir(vaultPath, accountKey, project) {
  const folder = `${cutAt(safeName(project.name || 'project'), 80)}-${String(project.uuid).slice(0, 8)}`;
  return nodePath.join(
    vaultPath,
    provider.subdir,
    sanitizeAccountKey(accountKey),
    'projects',
    folder,
  );
}

function writeIfChanged(dir, name, data) {
  const target = nodePath.join(dir, name);
  if (nodePath.dirname(target) !== dir) throw new Error(`bad project file name: ${name}`);
  if (fs.existsSync(target) && fs.readFileSync(target).equals(data)) return false;
  fs.mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(target, data);
  return true;
}

// Kept apart from the provider so a test can stand in for claude.ai.
async function backupProjectsWith(request, ses, options = {}) {
  const { vaultPath, accountKey, signal } = options;
  const bootstrap = await request(`${BASE}/api/bootstrap`, ses, undefined, { signal });
  const me = bootstrap?.account?.uuid;
  if (!me) throw new Error('could not tell which account this is');
  const orgs = await chatOrgs(request, ses, signal);
  const projects = [];
  for (const org of orgs) {
    const list = await request(
      `${BASE}/api/organizations/${org.uuid}/projects?limit=1000`,
      ses,
      undefined,
      { signal },
    );
    for (const p of Array.isArray(list) ? list : []) projects.push({ ...p, _orgId: org.uuid });
  }
  const result = { projects: 0, written: 0, skipped: [] };
  for (const p of projects) {
    if (p?.creator?.uuid !== me || !p.uuid) continue;
    if (signal?.aborted) break;
    result.projects++;
    const base = `${BASE}/api/organizations/${p._orgId}/projects/${encodeURIComponent(p.uuid)}`;
    const [full, docs, files] = await Promise.all([
      request(base, ses, undefined, { signal }),
      request(`${base}/docs`, ses, undefined, { signal }),
      request(`${base}/files`, ses, undefined, { signal }),
    ]);
    const dir = projectDir(vaultPath, accountKey, p);
    const lines = [`# ${p.name || 'Untitled project'}`, ''];
    if (p.description) lines.push(p.description, '');
    if (full?.prompt_template) lines.push('## Instructions', '', full.prompt_template, '');
    lines.push('## Knowledge', '');
    for (const doc of Array.isArray(docs) ? docs : []) {
      const name = safeName(doc.file_name || doc.uuid);
      if (writeIfChanged(dir, name, Buffer.from(String(doc.content ?? ''), 'utf8')))
        result.written++;
      lines.push(`- [${name}](${encodeURI(name)})`);
    }
    for (const f of Array.isArray(files) ? files : []) {
      const name = safeName(f.file_name || f.file_uuid);
      const url = f.document_asset?.url || f.preview_asset?.url || f.preview_url;
      if (!url || !String(url).startsWith('/api/')) {
        lines.push(`- ${name} (claude.ai offers no download for this file)`);
        result.skipped.push(`${p.name}: ${name}`);
        continue;
      }
      try {
        const target = nodePath.join(dir, name);
        if (!fs.existsSync(target)) {
          const download = await provider.downloadAsset(ses, { url }, { signal });
          if (writeIfChanged(dir, name, download.data)) result.written++;
        }
        lines.push(`- [${name}](${encodeURI(name)})`);
      } catch (e) {
        if (shouldRethrowProviderError(e, signal)) throw e;
        lines.push(`- ${name} (download failed)`);
        result.skipped.push(`${p.name}: ${name}: ${e.message}`);
      }
    }
    if (writeIfChanged(dir, 'project.md', Buffer.from(`${lines.join('\n')}\n`, 'utf8'))) {
      result.written++;
    }
  }
  return result;
}

// The organization a session's chats belong to (the same one fetchConversations lists), looked up once.
const orgIds = new WeakMap();
async function orgIdFor(ses, options = {}, request = makeRequest) {
  if (ses && orgIds.has(ses)) return orgIds.get(ses);
  const orgs = await request(`${BASE}/api/organizations`, ses, undefined, {
    signal: options.signal,
  });
  const id = orgs?.[0]?.uuid;
  if (!id) throw new Error('no claude.ai organization');
  if (ses) orgIds.set(ses, id);
  return id;
}

provider._test = {
  extractText,
  currentBranch,
  artifactMarkdown,
  fetchStamp,
  attachedFiles,
  presentedFiles,
  madeFiles,
  backupProjectsWith,
};

module.exports = provider;
