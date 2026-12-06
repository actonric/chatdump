// claude.ai data that is not a chat: memory, meeting notes and Cowork sessions.
// Each function takes the request function as its first argument so a test can stand in for claude.ai.
const fs = require('node:fs');
const nodePath = require('node:path');
const zlib = require('node:zlib');
const { atomicWriteFileSync } = require('../atomic-write');
const { UNWRITABLE, cutAt, sanitizeAccountKey } = require('../path-utils');
const { shouldRethrowProviderError } = require('./request');

const BASE = 'https://claude.ai';
const RENDER_VERSION = 2;
// The Cowork session API is the one Claude Code uses; claude.ai refuses it without these headers.
const SESSION_HEADERS = {
  'anthropic-version': '2023-06-01',
  'anthropic-beta': 'ccr-byoc-2025-07-29',
};

function accountDir(vaultPath, accountKey, ...parts) {
  return nodePath.join(vaultPath, 'claude', sanitizeAccountKey(accountKey), ...parts);
}

function safeName(value, max = 80) {
  const name = cutAt(
    String(value || '')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(UNWRITABLE, '')
      .replace(/^\.+/, '')
      .trim(),
    max,
  );
  return name || 'untitled';
}

function writeIfChanged(file, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  if (fs.existsSync(file) && fs.readFileSync(file).equals(buf)) return false;
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  atomicWriteFileSync(file, buf);
  return true;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// Every organization the login belongs to that holds chats.
async function chatOrgs(request, ses, signal) {
  const orgs = await request(`${BASE}/api/organizations`, ses, undefined, { signal });
  return (Array.isArray(orgs) ? orgs : []).filter(
    (o) => o?.uuid && (!Array.isArray(o.capabilities) || o.capabilities.includes('chat')),
  );
}

// ---- Memory ----------------------------------------------------------------------------------

async function backupMemory(request, ses, options) {
  const { vaultPath, accountKey, signal } = options;
  const result = { saved: 0, written: 0, skipped: [] };
  for (const org of await chatOrgs(request, ses, signal)) {
    let memory;
    try {
      memory = await request(`${BASE}/api/organizations/${org.uuid}/memory`, ses, undefined, {
        signal,
      });
    } catch (e) {
      if (shouldRethrowProviderError(e, signal)) throw e;
      if (e.statusCode !== 404) result.skipped.push(`memory for ${org.name}: ${e.message}`);
      continue;
    }
    if (!memory || typeof memory.memory !== 'string' || !memory.memory.trim()) continue;
    result.saved++;
    const base = accountDir(
      vaultPath,
      accountKey,
      'memory',
      `${safeName(org.name)}-${org.uuid.slice(0, 8)}`,
    );
    const md = [
      `# Claude memory: ${org.name || org.uuid}`,
      '',
      memory.updated_at ? `Updated ${memory.updated_at}` : '',
      '',
      memory.memory.trim(),
      '',
    ].join('\n');
    if (writeIfChanged(`${base}.md`, md)) result.written++;
    if (writeIfChanged(`${base}.json`, `${JSON.stringify(memory, null, 2)}\n`)) result.written++;
  }
  return result;
}

// ---- Meetings --------------------------------------------------------------------------------

function clock(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(11, 19);
}

function meetingMarkdown(meeting, detail, lines) {
  const out = [`# ${detail?.title || meeting.title || 'Untitled meeting'}`, ''];
  out.push(`- Started: ${meeting.started_at || '?'}`);
  if (meeting.ended_at) out.push(`- Ended: ${meeting.ended_at}`);
  if (meeting.platform) out.push(`- Platform: ${meeting.platform}`);
  const people = (detail?.attendees || []).map((a) => a.display_name).filter(Boolean);
  if (people.length) out.push(`- Attendees: ${people.join(', ')}`);
  out.push(`- claude.ai: ${BASE}/meetings/${meeting.meeting_uuid}`, '');
  if (detail?.summary_md) out.push('## Summary', '', detail.summary_md.trim(), '');
  if (detail?.notes && typeof detail.notes === 'string')
    out.push('## Notes', '', detail.notes.trim(), '');
  if (lines.length) {
    out.push('## Transcript', '');
    for (const l of lines) {
      const text = String(l.markdown || l.text || '').trim();
      if (!text) continue;
      const at = clock(l.at);
      if (l.type === 'screen') out.push(`*[${at}] Screen: ${text}*`, '');
      else if (l.type === 'chat') out.push(`**[${at}] ${l.speaker || '?'} (chat):** ${text}`, '');
      else out.push(`**[${at}] ${l.speaker || '?'}:** ${text}`, '');
    }
  }
  return `${out.join('\n').trimEnd()}\n`;
}

async function meetingTranscript(request, ses, base, signal) {
  const lines = [];
  let since = 0;
  for (let i = 0; i < 50; i++) {
    const page = await request(
      `${base}/room_transcript?since=${since}&revision=0`,
      ses,
      undefined,
      {
        signal,
      },
    );
    const got = Array.isArray(page?.lines) ? page.lines : [];
    lines.push(...got);
    if (page?.complete || !got.length || typeof page.next !== 'number' || page.next <= since) break;
    since = page.next;
  }
  return lines;
}

async function backupMeetings(request, ses, options) {
  const { vaultPath, accountKey, signal } = options;
  const result = { saved: 0, written: 0, skipped: [] };
  const dir = accountDir(vaultPath, accountKey, 'meetings');
  const stateFile = nodePath.join(dir, '.state.json');
  const state = readJson(stateFile, {});
  let stateChanged = false;
  for (const org of await chatOrgs(request, ses, signal)) {
    const history = `${BASE}/api/organizations/${org.uuid}/meetings/history`;
    const meetings = [];
    let cursor = '';
    try {
      for (let i = 0; i < 50; i++) {
        const page = await request(
          `${history}?limit=60&include_archived=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          ses,
          undefined,
          { signal },
        );
        meetings.push(...(Array.isArray(page?.meetings) ? page.meetings : []));
        if (!page?.next_cursor || page.next_cursor === cursor) break;
        cursor = page.next_cursor;
      }
    } catch (e) {
      if (shouldRethrowProviderError(e, signal)) throw e;
      if (e.statusCode !== 404 && e.statusCode !== 403) {
        result.skipped.push(`meetings in ${org.name}: ${e.message}`);
      }
      continue;
    }
    for (const m of meetings) {
      // Meetings Claude could not join have nothing in them.
      if (!m?.meeting_uuid || m.status === 'failed' || m.is_live || m.is_ongoing) continue;
      if (signal?.aborted) break;
      const date = String(m.started_at || '').slice(0, 10);
      const file = nodePath.join(
        dir,
        `${date} ${safeName(m.title, 70)}-${m.meeting_uuid.slice(0, 8)}.md`,
      );
      const stamp = `${m.status}|${m.ended_at}|${m.has_summary}`;
      result.saved++;
      if (state[m.meeting_uuid] === stamp && fs.existsSync(file)) continue;
      const base = `${history}/${m.meeting_uuid}`;
      try {
        const detail = await request(base, ses, undefined, { signal });
        const lines = await meetingTranscript(request, ses, base, signal);
        if (writeIfChanged(file, meetingMarkdown(m, detail, lines))) result.written++;
        state[m.meeting_uuid] = stamp;
        stateChanged = true;
      } catch (e) {
        if (shouldRethrowProviderError(e, signal)) throw e;
        result.skipped.push(`meeting ${m.title}: ${e.message}`);
      }
    }
  }
  if (stateChanged) writeIfChanged(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  return result;
}

// ---- Cowork sessions -------------------------------------------------------------------------

async function listSessions(request, ses, signal) {
  const sessions = new Map();
  for (const status of ['', '&statuses=archived']) {
    let cursor = '';
    for (let i = 0; i < 50; i++) {
      const page = await request(
        `${BASE}/v1/code/sessions?limit=200&exclude_tags=-${status}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        ses,
        SESSION_HEADERS,
        { signal },
      );
      const before = sessions.size;
      for (const s of Array.isArray(page?.data) ? page.data : []) if (s?.id) sessions.set(s.id, s);
      if (!page?.next_cursor || page.next_cursor === cursor || sessions.size === before) break;
      cursor = page.next_cursor;
    }
  }
  return [...sessions.values()];
}

function stripReminders(text) {
  return String(text || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .trim();
}

// A readable transcript of a session's events: what the person typed, what Claude wrote back, and the
// names of the tools it used. Sub-agent turns, tool output and housekeeping events are left out; the
// full record stays in events.jsonl.gz.
function sessionMarkdown(session, events) {
  const out = [`# ${session.title || 'Untitled Cowork session'}`, ''];
  out.push(`- Started: ${session.created_at || '?'}`);
  out.push(`- Last activity: ${session.last_event_at || session.updated_at || '?'}`);
  out.push(`- Session: ${session.id}`);
  out.push(`- claude.ai: ${BASE}/cowork/${session.id}`, '');
  let last = '';
  for (const e of events) {
    // Sub-agent turns, and text Claude Code adds as if the user wrote it (skill bodies, reminders).
    if (e?.parent_tool_use_id || e?.isSynthetic || e?.isMeta) continue;
    if (e?.type !== 'user' && e?.type !== 'assistant') continue;
    const content = e.message?.content;
    const parts = [];
    if (typeof content === 'string') parts.push(stripReminders(content));
    else if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === 'text')
          parts.push(e.type === 'user' ? stripReminders(b.text) : String(b.text || '').trim());
        else if (b?.type === 'tool_use' && e.type === 'assistant')
          parts.push(`*[Tool: ${b.name}]*`);
      }
    }
    const text = parts.filter(Boolean).join('\n\n');
    if (!text) continue;
    const role = e.type === 'user' ? 'User' : 'Assistant';
    if (role !== last) out.push(`## ${role}`, '');
    out.push(text, '');
    last = role;
  }
  return `${out.join('\n').trimEnd()}\n`;
}

function readEvents(file) {
  if (!fs.existsSync(file)) return [];
  return zlib
    .gunzipSync(fs.readFileSync(file))
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// Each Cowork session in cowork/<session id>/: every event as claude.ai keeps it (events.jsonl.gz, one gzip
// part added per sync, so earlier parts never change) and a readable session.md. Only new events are fetched.
async function backupCowork(request, ses, options) {
  const { vaultPath, accountKey, signal, pause = async () => {} } = options;
  const result = { saved: 0, written: 0, skipped: [] };
  let sessions;
  try {
    sessions = await listSessions(request, ses, signal);
  } catch (e) {
    if (shouldRethrowProviderError(e, signal)) throw e;
    if (e.statusCode === 404 || e.statusCode === 403) return result;
    throw e;
  }
  for (const s of sessions) {
    if (signal?.aborted) break;
    const dir = accountDir(vaultPath, accountKey, 'cowork', safeName(s.id));
    const stateFile = nodePath.join(dir, 'state.json');
    const eventsFile = nodePath.join(dir, 'events.jsonl.gz');
    const state = readJson(stateFile, {});
    // RENDER_VERSION: change it when session.md's layout changes, so every session is written again.
    const stamp = `${RENDER_VERSION}|${s.last_event_at || ''}|${s.updated_at || ''}|${s.title || ''}`;
    result.saved++;
    if (state.stamp === stamp && fs.existsSync(eventsFile)) continue;
    try {
      const fresh = [];
      const have = fs.existsSync(eventsFile);
      let after = have ? state.last_id || '' : '';
      for (let i = 0; i < 500; i++) {
        const page = await request(
          `${BASE}/v1/sessions/${encodeURIComponent(s.id)}/events?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`,
          ses,
          SESSION_HEADERS,
          { signal, timeoutMs: 180000 },
        );
        const data = Array.isArray(page?.data) ? page.data : [];
        fresh.push(...data);
        if (page?.last_id) after = page.last_id;
        if (!page?.has_more || !data.length) break;
        await pause();
      }
      fs.mkdirSync(dir, { recursive: true });
      if (fresh.length) {
        const part = zlib.gzipSync(`${fresh.map((e) => JSON.stringify(e)).join('\n')}\n`);
        fs.appendFileSync(eventsFile, part);
        result.written++;
      }
      const md = sessionMarkdown(s, readEvents(eventsFile));
      if (writeIfChanged(nodePath.join(dir, 'session.md'), md)) result.written++;
      const nextState = {
        stamp,
        last_id: after,
        events: (have ? state.events || 0 : 0) + fresh.length,
        title: s.title || '',
      };
      writeIfChanged(stateFile, `${JSON.stringify(nextState, null, 2)}\n`);
    } catch (e) {
      if (shouldRethrowProviderError(e, signal)) throw e;
      result.skipped.push(`Cowork session ${s.title || s.id}: ${e.message}`);
    }
    await pause();
  }
  return result;
}

module.exports = {
  backupMemory,
  backupMeetings,
  backupCowork,
  chatOrgs,
  _test: { meetingMarkdown, sessionMarkdown, readEvents, stripReminders },
};
