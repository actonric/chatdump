const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const extras = require('../src/providers/claude-extras');
const { backupChatgptMemory, _test: gpt } = require('../src/providers/openai-extras');

function tempVault() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-extras-'));
}

function notFound() {
  const e = new Error('API error: 404');
  e.statusCode = 404;
  return e;
}

const ORGS = [
  { uuid: 'aaaaaaaa-1', name: 'Work', capabilities: ['chat'] },
  { uuid: 'bbbbbbbb-2', name: 'Personal', capabilities: ['chat'] },
  { uuid: 'cccccccc-3', name: 'API only', capabilities: ['api'] },
];

test('chatOrgs keeps every organization that holds chats', async () => {
  const orgs = await extras.chatOrgs(async () => ORGS, {});
  assert.deepEqual(
    orgs.map((o) => o.name),
    ['Work', 'Personal'],
  );
});

test('memory is saved for each organization that has some', async () => {
  const vault = tempVault();
  const request = async (url) => {
    if (url.endsWith('/api/organizations')) return ORGS;
    if (url.includes('aaaaaaaa-1/memory')) return { memory: 'Richard likes plain English.' };
    throw notFound();
  };
  const r = await extras.backupMemory(request, {}, { vaultPath: vault, accountKey: 'me@x' });
  assert.equal(r.saved, 1);
  assert.deepEqual(r.skipped, []);
  const md = fs.readFileSync(path.join(vault, 'claude/me@x/memory/Work-aaaaaaaa.md'), 'utf8');
  assert.match(md, /plain English/);
});

test('meetings: failed ones are skipped, transcripts are paged, unchanged ones are not fetched again', async () => {
  const vault = tempVault();
  const calls = [];
  const request = async (url) => {
    calls.push(url);
    if (url.endsWith('/api/organizations')) return [ORGS[0]];
    if (url.includes('/meetings/history?')) {
      return {
        meetings: [
          {
            meeting_uuid: 'm1-uuid-0000',
            title: 'Planning',
            status: 'ready',
            started_at: '2026-12-01T10:00:00Z',
            ended_at: 'E',
            has_summary: true,
          },
          {
            meeting_uuid: 'm2-uuid-0000',
            title: 'No show',
            status: 'failed',
            started_at: '2026-12-02T10:00:00Z',
          },
        ],
        next_cursor: null,
      };
    }
    if (url.includes('room_transcript?since=0')) {
      return {
        lines: [{ type: 'speech', speaker: 'Ann', text: 'Hello', at: '2026-12-01T10:00:05Z' }],
        next: 1,
        complete: false,
      };
    }
    if (url.includes('room_transcript?since=1')) {
      return {
        lines: [{ type: 'screen', text: 'A slide', at: '2026-12-01T10:01:00Z' }],
        next: 2,
        complete: true,
      };
    }
    if (url.endsWith('/m1-uuid-0000')) {
      return {
        title: 'Planning',
        summary_md: '## Key Points\n- Ship it',
        attendees: [{ display_name: 'Ann' }],
      };
    }
    throw new Error(`unexpected ${url}`);
  };
  const opts = { vaultPath: vault, accountKey: 'me@x' };
  const r = await extras.backupMeetings(request, {}, opts);
  assert.equal(r.saved, 1);
  const file = path.join(vault, 'claude/me@x/meetings/2026-12-01 Planning-m1-uuid-.md');
  const md = fs.readFileSync(file, 'utf8');
  assert.match(md, /Ship it/);
  assert.match(md, /\*\*\[10:00:05\] Ann:\*\* Hello/);
  assert.match(md, /Screen: A slide/);
  assert.ok(!calls.some((u) => u.includes('m2-uuid')));

  calls.length = 0;
  await extras.backupMeetings(request, {}, opts);
  assert.ok(!calls.some((u) => u.includes('room_transcript')));
});

test('Cowork sessions: all events kept, later syncs fetch only new events', async () => {
  const vault = tempVault();
  let session = {
    id: 'cse_1',
    title: 'Roadmap',
    last_event_at: 'T1',
    updated_at: 'T1',
    created_at: 'T0',
  };
  let events = [
    {
      uuid: 'e1',
      type: 'user',
      message: { content: '<system-reminder>x</system-reminder>Plan the roadmap' },
    },
    {
      uuid: 'e2',
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Here is a plan.' },
          { type: 'tool_use', name: 'Read' },
        ],
      },
    },
    {
      uuid: 'e2b',
      type: 'user',
      isSynthetic: true,
      message: { content: 'Base directory for this skill' },
    },
    {
      uuid: 'e3',
      type: 'assistant',
      parent_tool_use_id: 'toolu_1',
      message: { content: [{ type: 'text', text: 'sub-agent chatter' }] },
    },
  ];
  const urls = [];
  const request = async (url, _ses, headers) => {
    urls.push(url);
    assert.equal(headers['anthropic-version'], '2023-06-01');
    if (url.includes('/v1/code/sessions')) {
      return { data: url.includes('archived') ? [] : [session], next_cursor: null };
    }
    const after = new URL(url).searchParams.get('after_id');
    const start = after ? events.findIndex((e) => e.uuid === after) + 1 : 0;
    const data = events.slice(start);
    return { data, has_more: false, last_id: data.at(-1)?.uuid ?? null };
  };
  const opts = { vaultPath: vault, accountKey: 'me@x' };
  await extras.backupCowork(request, {}, opts);
  const dir = path.join(vault, 'claude/me@x/cowork/cse_1');
  let md = fs.readFileSync(path.join(dir, 'session.md'), 'utf8');
  assert.match(md, /## User\n\nPlan the roadmap/);
  assert.match(md, /Here is a plan\.\n\n\*\[Tool: Read\]\*/);
  assert.doesNotMatch(md, /system-reminder|sub-agent|Base directory/);

  // Nothing new: no events are fetched.
  urls.length = 0;
  await extras.backupCowork(request, {}, opts);
  assert.ok(!urls.some((u) => u.includes('/events')));

  // New activity: only the new event is fetched, and both parts are read back.
  events = [...events, { uuid: 'e4', type: 'user', message: { content: 'Thanks' } }];
  session = { ...session, last_event_at: 'T2' };
  urls.length = 0;
  await extras.backupCowork(request, {}, opts);
  assert.ok(urls.some((u) => u.includes('after_id=e3')));
  assert.equal(extras._test.readEvents(path.join(dir, 'events.jsonl.gz')).length, 5);
  md = fs.readFileSync(path.join(dir, 'session.md'), 'utf8');
  assert.match(md, /Thanks/);
});

test('ChatGPT memory and custom instructions are saved as Markdown and JSON', async () => {
  const vault = tempVault();
  const request = async (url, _ses, headers) => {
    assert.equal(headers.Authorization, 'Bearer tok');
    if (url.includes('/memories'))
      return { memories: [{ content: 'Lives in SF', updated_at: '2026-01-01' }] };
    if (url.includes('/user_system_messages')) {
      return {
        enabled: true,
        about_user_message: 'Head of Product',
        about_model_message: 'Be brief',
      };
    }
    throw notFound();
  };
  const r = await backupChatgptMemory(
    request,
    {},
    {
      vaultPath: vault,
      accountKey: 'me@x',
      getToken: async () => 'tok',
    },
  );
  assert.equal(r.saved, 2);
  const dir = path.join(vault, 'chatgpt/me@x/memory');
  assert.match(fs.readFileSync(path.join(dir, 'memories.md'), 'utf8'), /- Lives in SF/);
  assert.match(fs.readFileSync(path.join(dir, 'custom-instructions.md'), 'utf8'), /Be brief/);
  assert.match(gpt.memoriesMarkdown({}), /No saved memories/);
});
