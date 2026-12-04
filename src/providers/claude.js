const { makeRequest, shouldRethrowProviderError } = require('./request');
const { conversationFilename, conversationMarkdown } = require('./markdown');
const { sleep } = require('../sleep');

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
  subdir: 'claude',
  cookieName: 'sessionKey',
  meEndpoint: `${BASE}/api/bootstrap`,
  parserVersion: 3,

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
    const orgs = await makeRequest(`${BASE}/api/organizations`, ses, undefined, {
      signal: options.signal,
    });
    if (!orgs || orgs.length === 0) return { failed: [] };
    const orgId = orgs[0].uuid;

    const conversations = await makeRequest(
      `${BASE}/api/organizations/${orgId}/chat_conversations`,
      ses,
      undefined,
      { signal: options.signal },
    );
    const toFetch = conversations.filter((c) => {
      const last = timestamps[c.uuid];
      return !last || last !== fetchStamp(c);
    });

    console.log(`[claude] ${toFetch.length}/${conversations.length} to fetch`);
    const failed = [];

    for (let i = 0; i < toFetch.length; i++) {
      if (options.signal?.aborted) {
        console.log(`[claude] sync aborted at ${i}/${toFetch.length}`);
        break;
      }
      const conv = toFetch[i];
      onProgress?.(i + 1, toFetch.length);
      await sleep(500, options.signal);
      try {
        const full = await makeRequest(
          `${BASE}/api/organizations/${orgId}/chat_conversations/${conv.uuid}${CONVERSATION_QUERY}`,
          ses,
          undefined,
          { signal: options.signal },
        );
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

  convertToMarkdown(conversation) {
    const messages = currentBranch(conversation)
      .map((msg) => {
        const role = msg.sender === 'human' ? 'Human' : 'Assistant';
        const text = extractText(msg.content || msg.text);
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

function extractText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === 'string') return b;
        if (b.type === 'text') return b.text || '';
        if (b.type === 'code')
          return `\`\`\`${b.language || ''}\n${b.content || b.text || ''}\n\`\`\``;
        if (b.type === 'tool_use') return artifactMarkdown(b) || `*[Tool: ${b.name}]*`;
        if (b.type === 'tool_result') return b.content ? extractText(b.content) : '';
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

provider._test = { extractText, currentBranch, artifactMarkdown, fetchStamp };

module.exports = provider;
