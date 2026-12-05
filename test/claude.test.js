const assert = require('node:assert/strict');
const test = require('node:test');
const claude = require('../src/providers/claude');

const { _test } = claude;

const { extractText } = _test;

test('extractText returns strings unchanged', () => {
  assert.equal(extractText('plain text'), 'plain text');
});

test('extractText formats supported array block types', () => {
  assert.equal(
    extractText([
      { type: 'text', text: 'hello' },
      { type: 'code', language: 'js', content: 'console.log("hi");' },
      { type: 'tool_use', name: 'search' },
      {
        type: 'tool_result',
        content: [
          { type: 'text', text: 'nested result' },
          { type: 'unknown', text: 'ignored' },
        ],
      },
    ]),
    ['hello', '```js\nconsole.log("hi");\n```', '*[Tool: search]*', 'nested result'].join('\n\n'),
  );
});

test('extractText stringifies non-array objects but skips unknown array block types', () => {
  assert.equal(extractText({ unknown: true }), '{"unknown":true}');
  assert.equal(extractText([{ type: 'unknown', text: 'ignored' }]), '');
});

test('convertToMarkdown and makeFilename keep the Claude archive format', () => {
  const conversation = {
    uuid: '11112222-3333-4444-5555-666677778888',
    name: 'Trip: plan/notes',
    created_at: '2026-01-02T03:04:05.000Z',
    updated_at: '2026-01-03T06:07:08.000Z',
    model: 'claude-opus-4',
    chat_messages: [
      { sender: 'human', text: 'hi' },
      { sender: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    ],
  };

  assert.equal(
    claude.convertToMarkdown(conversation),
    [
      '---',
      'title: "Trip: plan/notes"',
      'created: 2026-01-02T03:04:05.000Z',
      'updated: 2026-01-03T06:07:08.000Z',
      'model: claude-opus-4',
      'source: claude',
      'id: "11112222-3333-4444-5555-666677778888"',
      'parser_version: 8',
      '---',
      '',
      '## Human',
      '',
      'hi',
      '',
      '## Assistant',
      '',
      'hello',
      '',
    ].join('\n'),
  );
  assert.equal(claude.makeFilename(conversation), '2026-01-02_Trip__plan_notes_11112222.md');
});

test('a bare Claude conversation still writes created, updated and no model', () => {
  assert.equal(
    claude.convertToMarkdown({ chat_messages: [] }),
    '---\ntitle: "Untitled"\ncreated: \nupdated: \nsource: claude\nid: ""\nparser_version: 8\n---\n\n\n',
  );
  assert.equal(claude.makeFilename({}).slice(10), '_untitled_.md');
});

const { artifactMarkdown, currentBranch } = _test;

test('artifacts from display_content code_block keep their file name and code', () => {
  const block = {
    type: 'tool_use',
    name: 'create_file',
    display_content: {
      type: 'code_block',
      language: 'html',
      filename: '/mnt/outputs/page.html',
      code: '<p>hi</p>\n',
    },
  };
  assert.equal(
    extractText([block]),
    '**Artifact: /mnt/outputs/page.html**\n\n```html\n<p>hi</p>\n```',
  );
});

test('artifacts from display_content json_block are read from its JSON', () => {
  const block = {
    type: 'tool_use',
    name: 'artifacts',
    display_content: {
      type: 'json_block',
      json_block: JSON.stringify({
        filename: 'chart.jsx',
        language: 'jsx',
        code: 'export default () => null;',
      }),
    },
  };
  assert.equal(
    artifactMarkdown(block),
    '**Artifact: chart.jsx**\n\n```jsx\nexport default () => null;\n```',
  );
});

test('legacy artifacts tool input: create gives the content, update gives old and new text', () => {
  assert.equal(
    artifactMarkdown({
      type: 'tool_use',
      name: 'artifacts',
      input: {
        command: 'create',
        id: 'notes',
        title: 'Notes',
        type: 'text/markdown',
        content: '# Notes',
      },
    }),
    '**Artifact: Notes**\n\n```markdown\n# Notes\n```',
  );
  assert.equal(
    artifactMarkdown({
      type: 'tool_use',
      name: 'artifacts',
      input: { command: 'update', id: 'notes', old_str: 'a', new_str: 'b' },
    }),
    '**Artifact edit: notes**\n\n```\na\n```\n\nbecame\n\n```\nb\n```',
  );
});

test('an artifact whose code holds a fence gets a longer fence', () => {
  const out = artifactMarkdown({
    type: 'tool_use',
    name: 'artifacts',
    input: { command: 'create', title: 'Readme', content: '```sh\nls\n```' },
  });
  assert.equal(out, '**Artifact: Readme**\n\n````\n```sh\nls\n```\n````');
});

test('other tool calls stay a one-line marker', () => {
  assert.equal(
    extractText([{ type: 'tool_use', name: 'web_search', input: { query: 'x' } }]),
    '*[Tool: web_search]*',
  );
});

test('currentBranch keeps the branch the chat shows, not edited or retried ones', () => {
  const msgs = [
    { uuid: 'a', parent_message_uuid: 'root', sender: 'human', text: 'q' },
    { uuid: 'b1', parent_message_uuid: 'a', sender: 'assistant', text: 'first answer' },
    { uuid: 'b2', parent_message_uuid: 'a', sender: 'assistant', text: 'retried answer' },
  ];
  assert.deepEqual(
    currentBranch({ chat_messages: msgs, current_leaf_message_uuid: 'b2' }).map((m) => m.uuid),
    ['a', 'b2'],
  );
  assert.equal(currentBranch({ chat_messages: msgs }).length, 3);
  assert.equal(currentBranch({ chat_messages: msgs, current_leaf_message_uuid: 'gone' }).length, 3);
});

test('create_file today: json_block holds the code, input.path the name', () => {
  const block = {
    type: 'tool_use',
    name: 'create_file',
    input: { path: '/mnt/user-data/outputs/guide.md', file_text: '# Guide' },
    display_content: {
      type: 'json_block',
      json_block: JSON.stringify({ language: 'markdown', code: '# Guide' }),
    },
  };
  assert.equal(
    artifactMarkdown(block),
    '**Artifact: /mnt/user-data/outputs/guide.md**\n\n```markdown\n# Guide\n```',
  );
  delete block.display_content;
  assert.equal(
    artifactMarkdown(block),
    '**Artifact: /mnt/user-data/outputs/guide.md**\n\n```\n# Guide\n```',
  );
});

test('str_replace edits and show_widget widgets are kept', () => {
  assert.equal(
    artifactMarkdown({
      type: 'tool_use',
      name: 'str_replace',
      input: { path: '/home/claude/page.html', old_str: 'a', new_str: 'b' },
    }),
    '**Artifact edit: /home/claude/page.html**\n\n```\na\n```\n\nbecame\n\n```\nb\n```',
  );
  assert.equal(
    artifactMarkdown({
      type: 'tool_use',
      name: 'visualize:show_widget',
      input: { title: 'weather', widget_code: '<h2>Hi</h2>' },
    }),
    '**Widget: weather**\n\n```html\n<h2>Hi</h2>\n```',
  );
});

test('Claude attachments and presented files are downloaded and linked', () => {
  const conv = {
    uuid: 'c1',
    name: 'Files',
    chat_messages: [
      {
        uuid: 'm1',
        sender: 'human',
        content: [{ type: 'text', text: 'Look' }],
        files: [
          {
            file_kind: 'image',
            file_uuid: 'img1',
            file_name: 'shot.png',
            preview_asset: { url: '/api/org/files/img1/preview' },
          },
          {
            file_kind: 'document',
            file_uuid: 'doc1',
            file_name: 'a.pdf',
            size_bytes: 10,
            document_asset: { url: '/api/org/files/doc1/document_pdf' },
          },
          {
            file_kind: 'blob',
            file_uuid: 'blob1',
            file_name: 'b.xlsx',
            size_bytes: 5,
            path: '/mnt/user-data/uploads/b.xlsx',
          },
          {
            file_kind: 'document',
            file_uuid: 'bad',
            file_name: 'x',
            document_asset: { url: 'https://evil.example/x' },
          },
        ],
      },
      {
        uuid: 'm2',
        parent_message_uuid: 'm1',
        sender: 'assistant',
        content: [
          {
            type: 'tool_use',
            name: 'present_files',
            input: { filepaths: ['/mnt/user-data/outputs/r.docx'] },
          },
          {
            type: 'tool_result',
            name: 'present_files',
            content: [
              { type: 'local_resource', file_path: '/mnt/user-data/outputs/r.docx', uuid: 'out1' },
            ],
          },
          { type: 'text', text: 'Done.' },
        ],
      },
    ],
    current_leaf_message_uuid: 'm2',
  };
  const assets = claude.extractDocument(conv).assets;
  assert.deepEqual(
    assets.map((a) => [a.id, a.kind]),
    [
      ['img1', 'image'],
      ['doc1', 'file'],
      ['blob1', 'file'],
      ['out1', 'file'],
    ],
  );
  assert.equal(assets.find((a) => a.id === 'out1').path, '/mnt/user-data/outputs/r.docx');
  const md = claude.convertToMarkdown(conv, {
    assetPaths: {
      img1: 'assets/c1/img1.webp',
      doc1: 'assets/c1/doc1-a.pdf',
      out1: 'assets/c1/out1-r.docx',
    },
  });
  assert.match(md, /!\[shot\.png\]\(assets\/c1\/img1\.webp\)/);
  assert.match(md, /\[File: a\.pdf\]\(assets\/c1\/doc1-a\.pdf\)/);
  assert.match(md, /\[File: b\.xlsx\]\n/);
  assert.match(md, /\[File: r\.docx\]\(assets\/c1\/out1-r\.docx\)\n\nDone\./);
  assert.doesNotMatch(md, /Tool: present_files|evil/);
});

test('Claude pasted text is saved as a text file and linked', async () => {
  const msg = {
    uuid: 'm1',
    sender: 'human',
    content: [{ type: 'text', text: 'Summarise this' }],
    attachments: [
      { file_name: '', file_type: 'txt', extracted_content: 'long pasted text' },
      { file_name: 'notes.md', file_type: 'md', extracted_content: '# Notes' },
    ],
  };
  const conv = { uuid: 'c1', chat_messages: [msg] };
  const assets = claude.extractDocument(conv).assets;
  assert.deepEqual(
    assets.map((a) => a.name),
    ['Pasted text.txt', 'notes.md'],
  );
  const download = await claude.downloadAsset(null, assets[0]);
  assert.equal(download.data.toString('utf8'), 'long pasted text');
  const md = claude.convertToMarkdown(conv, {
    assetPaths: { [assets[1].id]: 'assets/c1/x-notes.md' },
  });
  assert.match(md, /\[File: Pasted text\.txt\]/);
  assert.match(md, /\[File: notes\.md\]\(assets\/c1\/x-notes\.md\)/);
});

test('output files Claude wrote but never presented are fetched and linked only if saved', () => {
  const conv = {
    uuid: 'c1',
    current_leaf_message_uuid: 'm1',
    chat_messages: [
      {
        uuid: 'm1',
        sender: 'assistant',
        content: [
          {
            type: 'tool_use',
            name: 'bash_tool',
            input: {
              command:
                'python make.py > /mnt/user-data/outputs/Report.pdf && cp a /mnt/user-data/outputs/kept.docx',
            },
          },
          {
            type: 'tool_result',
            name: 'present_files',
            content: [
              { type: 'local_resource', file_path: '/mnt/user-data/outputs/kept.docx', uuid: 'p1' },
            ],
          },
          { type: 'text', text: 'Done.' },
        ],
      },
    ],
  };
  const assets = claude.extractDocument(conv).assets;
  const made = assets.filter((a) => a.id.startsWith('out_'));
  assert.deepEqual(
    made.map((a) => a.path),
    ['/mnt/user-data/outputs/Report.pdf'],
  );
  assert.doesNotMatch(claude.convertToMarkdown(conv, { assetPaths: {} }), /Report\.pdf/);
  assert.match(
    claude.convertToMarkdown(conv, { assetPaths: { [made[0].id]: 'assets/c1/x-Report.pdf' } }),
    /\[File: Report\.pdf\]\(assets\/c1\/x-Report\.pdf\)/,
  );
});

test('backupProjects saves only the projects this account created', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const request = require('../src/providers/request');
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-projects-'));
  const original = { makeRequest: request.makeRequest };
  // backupProjects reaches claude.ai through these two functions; answer from a fixture instead.
  const answers = {
    '/api/organizations': [{ uuid: 'org1' }],
    '/api/bootstrap': { account: { uuid: 'me' } },
    '/api/organizations/org1/projects?limit=1000': [
      { uuid: 'p-mine-1234', name: 'Mine', creator: { uuid: 'me' } },
      { uuid: 'p-theirs', name: 'Theirs', creator: { uuid: 'someone' } },
    ],
    '/api/organizations/org1/projects/p-mine-1234': { prompt_template: 'Be brief.' },
    '/api/organizations/org1/projects/p-mine-1234/docs': [
      { file_name: 'notes.md', content: '# N' },
    ],
    '/api/organizations/org1/projects/p-mine-1234/files': [
      { file_name: 'data.csv', path: '/mnt/user-data/uploads/data.csv' },
    ],
  };
  const calls = [];
  const fakeMake = async (url) => {
    const key = url.replace('https://claude.ai', '');
    calls.push(key);
    if (!(key in answers)) throw new Error(`unexpected ${key}`);
    return answers[key];
  };
  try {
    const result = await claude._test.backupProjectsWith(
      fakeMake,
      {},
      { vaultPath: vault, accountKey: 'a@b.c' },
    );
    assert.equal(result.projects, 1);
    assert.deepEqual(result.skipped, ['Mine: data.csv']);
    const dir = path.join(vault, 'claude', 'a@b.c', 'projects', 'Mine-p-mine-1');
    assert.equal(fs.readFileSync(path.join(dir, 'notes.md'), 'utf8'), '# N');
    assert.match(
      fs.readFileSync(path.join(dir, 'project.md'), 'utf8'),
      /## Instructions\n\nBe brief\./,
    );
    assert.ok(!calls.some((c) => c.includes('p-theirs')));
  } finally {
    Object.assign(request, original);
    fs.rmSync(vault, { recursive: true, force: true });
  }
});
