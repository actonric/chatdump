// Codex threads saved on this computer: the Codex desktop app, its Chrome side panel and the CLI all write
// one "rollout" file per thread under ~/.codex (or $CODEX_HOME). Nothing is fetched from the web, so the
// account needs no login: it is named after the machine, because each computer keeps its own threads.
//
// Rollout files: sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl while a thread is live, and
// archived_sessions/rollout-…jsonl[.zst] once archived. Unarchiving moves a thread back to sessions/, so a
// thread is known by its id, never by its path. Each line is {timestamp, type, payload}; the first is
// session_meta. Titles come from session_index.jsonl, where the latest updated_at for an id wins.
//
// Left out on purpose: the full rollout (about 4.5 GB on the Mac in December 2026, mostly tool output and
// encrypted reasoning, which Codex keeps itself), tool output, and threads Codex starts on its own
// (source.subagent: the approval reviewer "guardian" and spawned helpers).
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const nodePath = require('node:path');
const readline = require('node:readline');
const zlib = require('node:zlib');
const { machineName } = require('../standby');
const { conversationFilename, conversationMarkdown } = require('./markdown');

const PARSER_VERSION = 1;
const ROLLOUT_RE =
  /^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/;

// User-role blocks Codex adds on its own: ambient app and browser state, working-folder details, goal
// reminders, AGENTS.md text and image wrappers. They are not what the person typed.
const NOISE_PREFIXES = [
  '<environment_context',
  '<in-app-browser-context',
  '<external_',
  '<codex_internal_context',
  '<turn_aborted',
  '<user_instructions',
  '<image',
  '</image>',
  '# AGENTS.md instructions',
  '# Chrome tabs:',
];
const FILES_HEADER_RE = /^# Files (?:pasted|mentioned) by the user:/;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|heic|avif|tiff?|bmp)$/i;
// Bigger files are named in the Markdown but not copied.
const MAX_FILE_BYTES = 100 * 1024 * 1024;

function codexHome(env = process.env, home = os.homedir()) {
  return env.CODEX_HOME || nodePath.join(home, '.codex');
}

// The lines of a rollout, read as a stream: the largest is over a gigabyte, more than one string can hold.
function rolloutLines(file) {
  let input = fs.createReadStream(file);
  if (file.endsWith('.zst')) {
    if (typeof zlib.createZstdDecompress === 'function') {
      input = input.pipe(zlib.createZstdDecompress());
    } else {
      input.destroy();
      input = spawn('zstd', ['-dc', file], { stdio: ['ignore', 'pipe', 'ignore'] }).stdout;
    }
  }
  const lines = readline.createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  lines.on('close', () => input.destroy());
  return lines;
}

// The first line of a rollout, without reading the rest: enough to tell a reviewer thread from a real one.
async function firstLine(file) {
  const lines = rolloutLines(file);
  try {
    for await (const line of lines) return line;
    return '';
  } finally {
    lines.close();
  }
}

function parseJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = nodePath.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile()) out.push(full);
  }
  return out;
}

// One entry per thread id. When a thread is in both folders (moved mid-sync, or a stale copy), the file
// written most recently wins.
function listRollouts(home) {
  const files = [
    ...walk(nodePath.join(home, 'sessions'), []),
    ...walk(nodePath.join(home, 'archived_sessions'), []),
  ];
  const byId = new Map();
  for (const file of files) {
    const m = nodePath.basename(file).match(ROLLOUT_RE);
    if (!m) continue;
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    const entry = {
      id: m[1],
      file,
      size: stat.size,
      mtimeMs: Math.floor(stat.mtimeMs),
      archived: file.includes(`${nodePath.sep}archived_sessions${nodePath.sep}`),
    };
    const prev = byId.get(entry.id);
    if (!prev || entry.mtimeMs > prev.mtimeMs) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

// session_index.jsonl: several lines per thread as it is renamed; the latest updated_at wins.
function readTitles(home) {
  const titles = new Map();
  let text = '';
  try {
    text = fs.readFileSync(nodePath.join(home, 'session_index.jsonl'), 'utf8');
  } catch {
    return titles;
  }
  for (const line of text.split('\n')) {
    const o = parseJson(line);
    if (!o?.id || !o.thread_name) continue;
    const prev = titles.get(o.id);
    if (!prev || String(o.updated_at || '') >= prev.updatedAt) {
      titles.set(o.id, {
        title: o.thread_name,
        updatedAt: String(o.updated_at || ''),
      });
    }
  }
  return titles;
}

function isSubagent(meta) {
  return Boolean(meta?.source && typeof meta.source === 'object' && meta.source.subagent);
}

// Files Codex itself keeps for a thread: its attachments folder and the temporary folders pasted images and
// clipboard files go to. Any other path is a file the person named that lives elsewhere (Desktop, a repo):
// reading it could trigger a macOS privacy prompt or an iCloud download, so it is named, not copied.
function isCodexFile(filePath, home) {
  const roots = [
    nodePath.join(home, 'attachments'),
    os.tmpdir(),
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
  ];
  const resolved = nodePath.resolve(filePath);
  return roots.some((root) => resolved.startsWith(`${nodePath.resolve(root)}${nodePath.sep}`));
}

function shortHash(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
}

// "# Files pasted by the user:" blocks list each file as "## <label>: <path>", then "## My request:" and
// what the person typed. Images are skipped here: the same image comes as an input_image block.
function parseFilesBlock(text) {
  const [head, ...rest] = text.split(/^## My request:\s*$/m);
  const files = [];
  for (const line of head.split('\n')) {
    const m = line.match(/^## (.*?): ((?:\/|~\/|[A-Za-z]:\\).+)$/);
    if (!m) continue;
    const filePath = m[2].trim().replace(/^~(?=\/)/, os.homedir());
    if (IMAGE_EXT_RE.test(filePath)) continue;
    files.push({ label: m[1].replace(/\\"/g, '"').replace(/^"|"$/g, ''), path: filePath });
  }
  return { files, request: rest.join('## My request:').trim() };
}

function userParts(content, home) {
  const parts = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'input_image' && typeof block.image_url === 'string') {
      const m = block.image_url.match(/^data:([^;,]+);base64,/);
      if (!m) continue;
      const asset = {
        kind: 'image',
        id: shortHash(block.image_url),
        mimeType: m[1],
      };
      // Not enumerable, so the bytes stay out of the cached copy of the thread (see writeRawCache).
      Object.defineProperty(asset, 'dataUrl', {
        value: block.image_url,
        enumerable: false,
      });
      parts.push({ asset });
      continue;
    }
    if (block?.type !== 'input_text') continue;
    const text = String(block.text || '').trim();
    if (!text || NOISE_PREFIXES.some((p) => text.startsWith(p))) continue;
    const heartbeat = text.match(/^<heartbeat>[\s\S]*?<automation_id>([^<]*)<\/automation_id>/);
    if (heartbeat) {
      parts.push({ text: `*[Automation run: ${heartbeat[1]}]*` });
      continue;
    }
    if (FILES_HEADER_RE.test(text)) {
      const { files, request } = parseFilesBlock(text);
      for (const f of files) {
        parts.push({
          asset: {
            kind: 'file',
            id: shortHash(f.path),
            name: nodePath.basename(f.path),
            label: f.label,
            localPath: f.path,
            ...(isCodexFile(f.path, home) ? {} : { external: true }),
          },
        });
      }
      if (request) parts.push({ text: request });
      continue;
    }
    parts.push({ text });
  }
  return parts;
}

// Only these line types hold anything the Markdown uses; the rest (tool output, token counts, reasoning)
// is skipped before it is parsed.
const WANTED_LINE_RE = /"type":\s*"(?:session_meta|turn_context|response_item)"/;
const TIMESTAMP_RE = /^\{"timestamp":\s*"([^"]+)"/;

// A thread as chatdump keeps it: details from session_meta and every message the person and Codex wrote,
// with tool calls reduced to their names.
async function readThread(entry, titleInfo, home) {
  const thread = {
    id: entry.id,
    title: titleInfo?.title || '',
    created: '',
    updated: titleInfo?.updatedAt || '',
    model: '',
    cwd: '',
    originator: '',
    accountId: '',
    archived: entry.archived,
    messages: [],
  };
  let lastAt = '';
  const push = (role, at, parts) => {
    if (parts.length) thread.messages.push({ role, at, parts });
  };
  for await (const line of rolloutLines(entry.file)) {
    const at = line.slice(0, 80).match(TIMESTAMP_RE)?.[1];
    if (at && at > lastAt) lastAt = at;
    if (!WANTED_LINE_RE.test(line.slice(0, 200))) continue;
    const o = parseJson(line);
    if (!o) continue;
    const p = o.payload || {};
    if (o.type === 'session_meta') {
      thread.created = p.timestamp || o.timestamp || '';
      thread.cwd = p.cwd || '';
      thread.originator = p.originator || '';
      thread.accountId = p.creator_account_id || '';
      thread.subagent = isSubagent(p);
      if (thread.subagent) break;
      continue;
    }
    if (o.type === 'turn_context' && p.model) thread.model = p.model;
    if (o.type !== 'response_item') continue;
    if (p.type === 'message' && p.role === 'user') {
      push('user', o.timestamp, userParts(p.content, home));
    } else if (p.type === 'message' && p.role === 'assistant') {
      const parts = (Array.isArray(p.content) ? p.content : [])
        .filter((b) => b?.type === 'output_text' && String(b.text || '').trim())
        .map((b) => ({ text: String(b.text).trim() }));
      push('assistant', o.timestamp, parts);
    } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      const name = p.namespace ? `${p.namespace}.${p.name}` : p.name;
      push('assistant', o.timestamp, [{ tool: name || 'tool' }]);
    }
  }
  if (lastAt > thread.updated) thread.updated = lastAt;
  if (!thread.title) {
    const first = thread.messages.find((m) => m.role === 'user' && m.parts.some((x) => x.text));
    const text = first?.parts.find((x) => x.text)?.text || '';
    thread.title = text.split('\n')[0].slice(0, 60) || 'Untitled';
  }
  return thread;
}

function toolLine(names) {
  const counts = new Map();
  for (const n of names) counts.set(n, (counts.get(n) || 0) + 1);
  const list = [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ');
  return `*[${names.length > 1 ? 'Tools' : 'Tool'}: ${list}]*`;
}

function assetLink(asset, assetPaths) {
  const saved = assetPaths?.[asset.id];
  if (asset.kind === 'image') {
    return saved ? `![image](${encodeURI(saved)})` : '*[Image not saved]*';
  }
  const label =
    asset.label && asset.label !== asset.name ? `${asset.name} (${asset.label})` : asset.name;
  if (saved) return `📎 [${label}](${encodeURI(saved)})`;
  if (asset.external)
    return `📎 ${label}: \`${asset.localPath}\` *(not copied: outside Codex's folders)*`;
  return `📎 ${label} *(not copied: no longer on disk or too big)*`;
}

function threadBody(thread, assetPaths) {
  const out = [];
  out.push(`- Started: ${thread.created || '?'}`);
  out.push(`- Last activity: ${thread.updated || '?'}`);
  if (thread.cwd) out.push(`- Folder: ${thread.cwd}`);
  if (thread.originator) out.push(`- App: ${thread.originator}`);
  if (thread.archived) out.push('- Archived in Codex');
  out.push(`- Thread: ${thread.id}`, '');
  let lastRole = '';
  let tools = [];
  const flushTools = () => {
    if (tools.length) out.push(toolLine(tools), '');
    tools = [];
  };
  for (const m of thread.messages) {
    if (m.role !== lastRole) {
      flushTools();
      out.push(`## ${m.role === 'user' ? 'User' : 'Assistant'}`, '');
      lastRole = m.role;
    }
    for (const part of m.parts) {
      if (part.tool) {
        tools.push(part.tool);
        continue;
      }
      flushTools();
      if (part.text) out.push(part.text, '');
      else if (part.asset) out.push(assetLink(part.asset, assetPaths), '');
    }
  }
  flushTools();
  return out.join('\n').trimEnd();
}

// What decides whether a thread is read again: its file, its title, and how chatdump renders it.
function threadStamp(entry, titleInfo) {
  return `${PARSER_VERSION}|${entry.size}|${entry.mtimeMs}|${entry.archived ? 'a' : ''}|${titleInfo?.title || ''}`;
}

const provider = {
  name: 'codex',
  displayName: 'Codex',
  subdir: 'codex',
  parserVersion: PARSER_VERSION,
  // Reads this computer's files; no login window, no cookies.
  local: true,

  // The account this computer's Codex threads are saved under, or null when Codex has never run here.
  localAccount(env = process.env) {
    const home = codexHome(env);
    if (!fs.existsSync(nodePath.join(home, 'sessions'))) return null;
    const machine = machineName();
    return {
      id: `codex:${machine}`,
      email: machine,
      name: `Codex on ${machine}`,
    };
  },

  getId(thread) {
    return thread?.id;
  },

  async fetchConversations(_ses, timestamps, onProgress, onConversation, options = {}) {
    const home = options.codexHome || codexHome();
    const titles = readTitles(home);
    const entries = listRollouts(home).sort((a, b) => b.mtimeMs - a.mtimeMs);
    const failed = [];
    let done = 0;
    for (const entry of entries) {
      if (options.signal?.aborted) break;
      done++;
      const titleInfo = titles.get(entry.id);
      const stamp = threadStamp(entry, titleInfo);
      if (timestamps[entry.id] === stamp) continue;
      try {
        if (isSubagent(parseJson(await firstLine(entry.file))?.payload)) continue;
        const thread = await readThread(entry, titleInfo, home);
        if (thread.subagent || !thread.messages.length) continue;
        await onConversation(thread);
        timestamps[entry.id] = stamp;
      } catch (e) {
        if (options.signal?.aborted) throw e;
        failed.push({ id: entry.id, error: e.message });
      }
      if (done % 10 === 0) onProgress(done, entries.length);
    }
    onProgress(done, entries.length);
    return { failed };
  },

  extractDocument(thread) {
    const assets = [];
    for (const m of thread?.messages || []) {
      for (const part of m.parts) if (part.asset && !part.asset.external) assets.push(part.asset);
    }
    return { assets };
  },

  async downloadAsset(_ses, asset) {
    if (asset.kind === 'image') {
      if (!asset.dataUrl) throw new Error('image bytes are only in the rollout');
      const [, b64] = asset.dataUrl.split(',', 2);
      return {
        data: Buffer.from(b64 || '', 'base64'),
        contentType: asset.mimeType,
      };
    }
    const { size } = fs.statSync(asset.localPath);
    if (size > MAX_FILE_BYTES) throw new Error(`${Math.round(size / 1e6)} MB is too big to copy`);
    return { data: fs.readFileSync(asset.localPath), contentType: '' };
  },

  convertToMarkdown(thread, options = {}) {
    return conversationMarkdown(
      {
        title: thread.title,
        created: thread.created,
        updated: thread.updated,
        model: thread.model,
        source: 'codex',
        id: thread.id,
        parserVersion: PARSER_VERSION,
      },
      threadBody(thread, options.assetPaths),
    );
  },

  // Thread ids start with the time, so threads begun in the same minute share their first eight
  // characters; the writer treats a matching 8-character suffix as the same chat. Use the random end.
  makeFilename(thread) {
    return conversationFilename({
      date: thread.created,
      title: thread.title,
      id: thread.id.replace(/-/g, '').slice(-8),
    });
  },
};

provider._test = {
  codexHome,
  firstLine,
  listRollouts,
  parseFilesBlock,
  isCodexFile,
  readThread,
  rolloutLines,
  readTitles,
  threadBody,
  userParts,
};

module.exports = provider;
