const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

const codex = require('../src/providers/codex');
const { materializeConversationAssets } = require('../src/assets');
const { writeConversation } = require('../src/writer');
const { ensureLocalAccounts, setRemoved } = require('../src/local-sources');

const LIVE = '01a11dd6-5529-7741-88ed-170a759835f6';
const SAME_MINUTE = '01a11dd6-0000-7000-8000-00000000abcd';
const ARCHIVED = '01a08dc5-6de1-7cd0-8a54-fe132df5cf41';
const REVIEWER = '01a1cce1-86ed-7921-aee7-b074d95c3ab6';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function line(type, payload, timestamp = '2026-10-08T23:25:49.000Z') {
  return JSON.stringify({ timestamp, type, payload });
}

function meta(id, extra = {}) {
  return line('session_meta', {
    id,
    timestamp: '2026-10-08T23:25:48.204Z',
    cwd: '/Users/me/project',
    originator: 'Codex Desktop',
    source: 'vscode',
    ...extra,
  });
}

function say(role, text, timestamp) {
  const type = role === 'user' ? 'input_text' : 'output_text';
  return line('response_item', { type: 'message', role, content: [{ type, text }] }, timestamp);
}

function fakeCodex() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-codex-'));
  const day = path.join(home, 'sessions', '2026', '10', '08');
  const archived = path.join(home, 'archived_sessions');
  fs.mkdirSync(day, { recursive: true });
  fs.mkdirSync(archived, { recursive: true });

  const pasted = path.join(home, 'attachments', 'aaaa-bbbb', 'Pasted text.txt');
  fs.mkdirSync(path.dirname(pasted), { recursive: true });
  fs.writeFileSync(pasted, 'slug,feature,default_state\nchat,on,true\n');

  const live = [
    meta(LIVE),
    line('turn_context', { model: 'gpt-6.1-sol' }),
    line('response_item', {
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: '<app-context>secret system text</app-context>' }],
    }),
    say('user', '<environment_context>\n  <cwd>/Users/me</cwd>\n</environment_context>'),
    say('user', '# AGENTS.md instructions for /Users/me\n\n<INSTRUCTIONS>rules</INSTRUCTIONS>'),
    say('user', 'can you work out the feature flag SQL?'),
    say('assistant', 'Here is the query using creation_batch_rows.'),
    line('response_item', { type: 'custom_tool_call', name: 'exec', input: 'ls' }),
    line('response_item', { type: 'custom_tool_call_output', output: 'BIG TOOL OUTPUT' }),
    line('response_item', { type: 'custom_tool_call', name: 'exec', input: 'pwd' }),
    line('response_item', { type: 'function_call', namespace: 'mcp__cua', name: 'js' }),
    line('response_item', { type: 'reasoning', encrypted_content: 'gAAAA' }),
    say('assistant', 'Done.'),
    line('response_item', {
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: `\n# Files pasted by the user:\n\n## "slug,feature,default_state…": ${pasted}\n\n## gone.csv: /tmp/codex-remote-attachments/x/gone.csv\n\n## report.xlsx: /Users/someone/Desktop/report.xlsx\n\n## shot.png: /tmp/shot.png\n\nPasted text contains the user's request.\n\n## My request:\n\nuse this export\n`,
        },
        { type: 'input_text', text: '<image name=[Image #1] path="/tmp/shot.png">' },
        { type: 'input_image', image_url: `data:image/png;base64,${PNG.toString('base64')}` },
        { type: 'input_text', text: '</image>' },
      ],
    }),
    say(
      'user',
      '<heartbeat>\n  <automation_id>daily-review</automation_id>\n  <instructions>long</instructions>\n</heartbeat>',
    ),
    say('assistant', 'Last answer.', '2026-10-09T01:07:41.000Z'),
  ];
  fs.writeFileSync(
    path.join(day, `rollout-2026-10-08T16-25-48-${LIVE}.jsonl`),
    `${live.join('\n')}\n`,
  );
  fs.writeFileSync(
    path.join(day, `rollout-2026-10-08T16-25-59-${SAME_MINUTE}.jsonl`),
    `${[meta(SAME_MINUTE), say('user', 'second thread same minute'), say('assistant', 'ok')].join('\n')}\n`,
  );
  fs.writeFileSync(
    path.join(day, `rollout-2026-10-08T17-00-00-${REVIEWER}.jsonl`),
    `${[
      meta(REVIEWER, { source: { subagent: { other: 'guardian' } } }),
      say('user', 'Assess the exact planned action below.'),
    ].join('\n')}\n`,
  );
  const archivedText = `${[meta(ARCHIVED), say('user', 'an old archived thread'), say('assistant', 'yes')].join('\n')}\n`;
  fs.writeFileSync(
    path.join(archived, `rollout-2026-09-10T17-02-01-${ARCHIVED}.jsonl.zst`),
    zlib.zstdCompressSync(Buffer.from(archivedText)),
  );

  fs.writeFileSync(
    path.join(home, 'session_index.jsonl'),
    [
      { id: LIVE, thread_name: 'Populate default states', updated_at: '2026-10-08T23:26:20Z' },
      {
        id: LIVE,
        thread_name: 'Fix Feature Flags set by Product Tier',
        updated_at: '2026-10-09T01:07:41Z',
      },
      { id: ARCHIVED, thread_name: 'Old work', updated_at: '2026-09-10T18:00:00Z' },
    ]
      .map((o) => JSON.stringify(o))
      .join('\n'),
  );
  return home;
}

async function collect(home, timestamps = {}) {
  const threads = [];
  const result = await codex.fetchConversations(
    null,
    timestamps,
    () => {},
    async (t) => {
      threads.push(t);
    },
    { codexHome: home },
  );
  return { threads, result, timestamps };
}

test('reads live and archived threads, skips reviewer threads, titles from the latest index line', async () => {
  const home = fakeCodex();
  const { threads, result } = await collect(home);
  assert.deepEqual(result.failed, []);
  const byId = new Map(threads.map((t) => [t.id, t]));
  assert.deepEqual([...byId.keys()].sort(), [ARCHIVED, SAME_MINUTE, LIVE].sort());
  assert.equal(byId.get(LIVE).title, 'Fix Feature Flags set by Product Tier');
  assert.equal(byId.get(LIVE).model, 'gpt-6.1-sol');
  assert.equal(byId.get(ARCHIVED).archived, true);
  assert.equal(byId.get(ARCHIVED).title, 'Old work');
  assert.equal(byId.get(SAME_MINUTE).title, 'second thread same minute');
});

test('a thread in both folders is read once, from the newer file', () => {
  const home = fakeCodex();
  const src = path.join(
    home,
    'archived_sessions',
    `rollout-2026-09-10T17-02-01-${ARCHIVED}.jsonl.zst`,
  );
  const back = path.join(
    home,
    'sessions',
    '2026',
    '10',
    '08',
    `rollout-2026-09-10T17-02-01-${ARCHIVED}.jsonl`,
  );
  fs.writeFileSync(back, zlib.zstdDecompressSync(fs.readFileSync(src)));
  const older = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(src, older, older);
  const entries = codex._test.listRollouts(home).filter((e) => e.id === ARCHIVED);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].file, back);
  assert.equal(entries[0].archived, false);
});

test('Markdown keeps the conversation and leaves out Codex-added blocks and tool output', async () => {
  const home = fakeCodex();
  const { threads } = await collect(home);
  const live = threads.find((t) => t.id === LIVE);
  const md = codex.convertToMarkdown(live, { assetPaths: {} });
  assert.match(md, /^---\ntitle: "Fix Feature Flags set by Product Tier"\n/);
  assert.match(md, /\nsource: codex\n/);
  assert.match(md, new RegExp(`\\nid: "${LIVE}"\\n`));
  assert.match(md, /model: gpt-6\.1-sol/);
  assert.match(md, /can you work out the feature flag SQL\?/);
  assert.match(md, /creation_batch_rows/);
  assert.match(md, /\*\[Tools: exec ×2, mcp__cua\.js\]\*/);
  assert.match(md, /use this export/);
  assert.match(md, /\*\[Automation run: daily-review\]\*/);
  assert.match(md, /- Folder: \/Users\/me\/project/);
  for (const noise of [
    'environment_context',
    'AGENTS.md',
    'secret system text',
    'BIG TOOL OUTPUT',
    'gAAAA',
    '<image',
    'Pasted text contains',
  ]) {
    assert.ok(!md.includes(noise), `left in: ${noise}`);
  }
});

test('pasted files and images are copied into assets/<thread id>/ and linked', async () => {
  const home = fakeCodex();
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-codex-vault-'));
  const { threads } = await collect(home);
  const live = threads.find((t) => t.id === LIVE);
  // The image bytes stay out of the cached copy of the thread.
  assert.ok(!JSON.stringify(live).includes(PNG.toString('base64')));
  const assetPaths = await materializeConversationAssets({
    vaultPath: vault,
    provider: codex,
    accountKey: 'Mac-test',
    conversation: live,
    session: null,
  });
  const saved = Object.values(assetPaths);
  assert.equal(saved.length, 2, 'the pasted text and the image; the missing file is skipped');
  for (const rel of saved) {
    assert.ok(rel.startsWith(`assets/${LIVE}/`), rel);
    assert.ok(fs.existsSync(path.join(vault, 'codex', 'Mac-test', rel)));
  }
  const text = saved.find((p) => p.endsWith('.txt'));
  assert.equal(
    fs.readFileSync(path.join(vault, 'codex', 'Mac-test', text), 'utf8'),
    'slug,feature,default_state\nchat,on,true\n',
  );
  const md = codex.convertToMarkdown(live, { assetPaths });
  assert.match(md, /📎 \[Pasted_text\.txt|📎 \[Pasted text\.txt/);
  assert.match(md, /!\[image\]\(assets\//);
  assert.match(md, /gone\.csv \*\(not copied: no longer on disk or too big\)\*/);
  assert.ok(!md.includes('shot.png'), 'images come from the image block, not the file list');
  // A file outside Codex's folders (Desktop, a repo) is named, never read: reading it can raise a macOS
  // privacy prompt or wait on an iCloud download.
  assert.match(md, /report\.xlsx: `\/Users\/someone\/Desktop\/report\.xlsx` \*\(not copied/);
  assert.ok(!codex.extractDocument(live).assets.some((a) => a.name === 'report.xlsx'));
});

test('threads started in the same minute get different file names', async () => {
  const home = fakeCodex();
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-codex-vault-'));
  const { threads } = await collect(home);
  for (const t of threads) {
    writeConversation(
      vault,
      'codex',
      'Mac-test',
      codex.makeFilename(t),
      codex.convertToMarkdown(t),
    );
  }
  const files = fs.readdirSync(path.join(vault, 'codex', 'Mac-test')).sort();
  assert.equal(files.length, 3);
  assert.ok(files.includes('2026-10-08_Fix_Feature_Flags_set_by_Product_Tier_759835f6.md'), files);
});

test('an unchanged thread is not read again; a changed or renamed one is', async () => {
  const home = fakeCodex();
  const first = await collect(home);
  assert.equal(first.threads.length, 3);
  const again = await collect(home, first.timestamps);
  assert.equal(again.threads.length, 0);

  const file = path.join(
    home,
    'sessions',
    '2026',
    '10',
    '08',
    `rollout-2026-10-08T16-25-59-${SAME_MINUTE}.jsonl`,
  );
  fs.appendFileSync(file, `${say('user', 'one more')}\n`);
  fs.appendFileSync(
    path.join(home, 'session_index.jsonl'),
    `\n${JSON.stringify({ id: ARCHIVED, thread_name: 'Renamed', updated_at: '2026-12-01T00:00:00Z' })}`,
  );
  const third = await collect(home, again.timestamps);
  assert.deepEqual(third.threads.map((t) => t.id).sort(), [ARCHIVED, SAME_MINUTE].sort());
});

test('the Codex account is added once, named after the machine, and stays removed when removed', () => {
  const home = fakeCodex();
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const accounts = [];
    const values = new Map();
    const store = { get: (k) => values.get(k), set: (k, v) => values.set(k, v) };
    const deps = {
      providers: [codex, { name: 'claude' }],
      getAccounts: () => accounts,
      upsertAccount: (a) => accounts.push(a),
      store,
    };
    const added = ensureLocalAccounts(deps);
    assert.equal(added.length, 1);
    assert.match(accounts[0].id, /^codex:(Mac|PC|Linux)-/);
    assert.equal(accounts[0].provider, 'codex');
    assert.equal(accounts[0].email, accounts[0].id.slice('codex:'.length));
    assert.deepEqual(ensureLocalAccounts(deps), []);

    accounts.length = 0;
    setRemoved(store, 'codex', true);
    assert.deepEqual(ensureLocalAccounts(deps), []);
    setRemoved(store, 'codex', false);
    assert.equal(ensureLocalAccounts(deps).length, 1);
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  }
});

test('no Codex folder means no account', () => {
  const env = { CODEX_HOME: path.join(os.tmpdir(), 'no-such-codex-home') };
  assert.equal(codex.localAccount(env), null);
});
