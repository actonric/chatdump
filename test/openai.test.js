const assert = require('node:assert/strict');
const test = require('node:test');
const openai = require('../src/providers/openai');

const { _test } = openai;

const {
  extractDocument,
  getCurrentPathMessages,
  getLatestMessageCreateTime,
  normalizeSharePayload,
  parseAssetPointer,
  renderTurns,
  timestampToEpochMs,
  timestampToIso,
  validateAssetDownloadUrl,
} = _test;

test('normalizeSharePayload keeps a mapping-shaped share payload', () => {
  const raw = {
    title: 'Shared chat',
    create_time: 1700000000,
    current_node: 'b',
    mapping: { a: { id: 'a' }, b: { id: 'b', parent: 'a' } },
  };
  const result = normalizeSharePayload(raw, 'share-123');
  assert.equal(result.title, 'Shared chat');
  assert.equal(result.current_node, 'b');
  assert.equal(result.conversation_id, 'share-123');
  assert.deepEqual(Object.keys(result.mapping), ['a', 'b']);
});

test('normalizeSharePayload builds a mapping from linear_conversation', () => {
  const raw = {
    title: 'Linear share',
    linear_conversation: [
      { id: 'n1', message: { id: 'n1', author: { role: 'user' } } },
      { id: 'n2', message: { id: 'n2', author: { role: 'assistant' } } },
    ],
  };
  const result = normalizeSharePayload(raw, 'share-xyz');
  assert.equal(result.current_node, 'n2');
  assert.equal(result.mapping.n1.parent, null);
  assert.equal(result.mapping.n1.children[0], 'n2');
  assert.equal(result.mapping.n2.parent, 'n1');
});

function message(id, role, text, createTime) {
  return {
    id,
    author: { role },
    content: { parts: [text] },
    create_time: createTime,
  };
}

test('getCurrentPathMessages walks current node parent chain in order', () => {
  const mapping = {
    root: {
      id: 'root',
      parent: null,
      children: ['a'],
      message: message('root-message', 'system', 'root'),
    },
    a: {
      id: 'a',
      parent: 'root',
      children: ['b'],
      message: message('a-message', 'user', 'hello'),
    },
    b: {
      id: 'b',
      parent: 'a',
      children: [],
      message: message('b-message', 'assistant', 'hi'),
    },
  };

  assert.deepEqual(
    getCurrentPathMessages(mapping, 'b').map((item) => item.id),
    ['root-message', 'a-message', 'b-message'],
  );
});

test('getCurrentPathMessages falls back to BFS over roots when current node is missing', () => {
  const mapping = {
    root: {
      id: 'root',
      parent: null,
      children: ['a'],
      message: message('root-message', 'system', 'root'),
    },
    a: {
      id: 'a',
      parent: 'root',
      children: ['b'],
      message: message('a-message', 'user', 'hello'),
    },
    b: {
      id: 'b',
      parent: 'a',
      children: [],
      message: message('b-message', 'assistant', 'hi'),
    },
  };

  assert.deepEqual(
    getCurrentPathMessages(mapping, 'missing').map((item) => item.id),
    ['root-message', 'a-message', 'b-message'],
  );
});

test('getCurrentPathMessages stops on cycles in parent links', () => {
  const mapping = {
    a: {
      id: 'a',
      parent: 'b',
      children: ['b'],
      message: message('a-message', 'user', 'a'),
    },
    b: {
      id: 'b',
      parent: 'a',
      children: ['a'],
      message: message('b-message', 'assistant', 'b'),
    },
  };

  assert.deepEqual(
    getCurrentPathMessages(mapping, 'b').map((item) => item.id),
    ['a-message', 'b-message'],
  );
});

test('timestamp helpers normalize supported values', () => {
  assert.equal(timestampToEpochMs(1710000000.9), 1710000000900);
  assert.equal(timestampToIso(1710000000), '2024-03-09T16:00:00.000Z');
  assert.equal(timestampToEpochMs('2025-01-02T03:04:05.000Z'), 1735787045000);
  assert.equal(timestampToIso('2025-01-02T03:04:05.000Z'), '2025-01-02T03:04:05.000Z');
  assert.equal(timestampToEpochMs('not a date'), null);
  assert.equal(timestampToIso('not a date'), '');
});

test('getLatestMessageCreateTime picks the latest valid create_time', () => {
  assert.equal(
    getLatestMessageCreateTime([
      { create_time: 1700000000 },
      { create_time: '2025-01-02T03:04:05.000Z' },
      { create_time: 'invalid' },
    ]),
    '2025-01-02T03:04:05.000Z',
  );
  assert.equal(getLatestMessageCreateTime([{ create_time: null }]), '');
});

test('extractDocument keeps uploaded images in user part order', () => {
  const result = extractDocument([
    {
      author: { role: 'user' },
      content: {
        content_type: 'multimodal_text',
        parts: [
          {
            content_type: 'image_asset_pointer',
            asset_pointer: 'sediment://file_upload123',
            mime_type: 'image/jpeg',
            size_bytes: 12,
            width: 10,
            height: 20,
          },
          'describe this',
        ],
      },
    },
  ]);

  assert.deepEqual(result.turns, [
    {
      role: 'user',
      parts: [
        {
          type: 'image',
          assetId: 'file_upload123',
          alt: 'Uploaded image',
          generated: false,
        },
        { type: 'text', text: 'describe this' },
      ],
    },
  ]);
  assert.deepEqual(result.assets, [
    {
      id: 'file_upload123',
      pointer: 'sediment://file_upload123',
      mimeType: 'image/jpeg',
      sizeBytes: 12,
      width: 10,
      height: 20,
    },
  ]);
});

test('extractDocument keeps voice transcripts for both roles in part order', () => {
  const result = extractDocument([
    {
      author: { role: 'user' },
      content: {
        content_type: 'multimodal_text',
        parts: [{ content_type: 'audio_transcription', text: 'ユーザーの発話' }, '補足テキスト'],
      },
    },
    {
      author: { role: 'assistant' },
      content: {
        content_type: 'multimodal_text',
        parts: [
          { content_type: 'audio_transcription', text: 'Assistant voice reply' },
          'Normal text reply',
        ],
      },
    },
  ]);

  assert.deepEqual(result.turns, [
    {
      role: 'user',
      parts: [
        { type: 'text', text: 'ユーザーの発話' },
        { type: 'text', text: '補足テキスト' },
      ],
    },
    {
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Assistant voice reply' },
        { type: 'text', text: 'Normal text reply' },
      ],
    },
  ]);
});

test('extractDocument filters assistant thinking preambles but keeps audio transcripts and normal text', () => {
  const result = extractDocument([
    {
      author: { role: 'assistant' },
      metadata: { is_thinking_preamble_message: true },
      content: {
        content_type: 'multimodal_text',
        parts: [
          'I am preparing an answer internally.',
          { content_type: 'audio_transcription', text: '音声での回答' },
          'This visible string is still a preamble.',
        ],
      },
    },
    {
      author: { role: 'assistant' },
      metadata: { reasoning_status: 'complete' },
      content: { content_type: 'text', parts: ['Reasoning status alone is still visible'] },
    },
    {
      author: { role: 'assistant' },
      content: { content_type: 'text', parts: ['通常の回答'] },
    },
  ]);

  assert.deepEqual(result.turns, [
    { role: 'assistant', parts: [{ type: 'text', text: '音声での回答' }] },
    {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Reasoning status alone is still visible' }],
    },
    { role: 'assistant', parts: [{ type: 'text', text: '通常の回答' }] },
  ]);
});

test('extractDocument creates one assistant turn for duplicate generated tool images', () => {
  const image = {
    content_type: 'image_asset_pointer',
    asset_pointer: 'sediment://file_generated123',
    mime_type: 'image/png',
    size_bytes: 10,
    width: 1254,
    height: 1254,
  };
  const result = extractDocument([
    { author: { role: 'user' }, content: { content_type: 'text', parts: ['make a dog'] } },
    {
      author: { role: 'tool' },
      content: { content_type: 'multimodal_text', parts: [image] },
      metadata: { image_gen_title: 'Happy dog' },
    },
    { author: { role: 'system' }, content: { content_type: 'text', parts: ['internal'] } },
    {
      author: { role: 'tool' },
      content: { content_type: 'multimodal_text', parts: [image, 'Model caption: private'] },
      metadata: { image_gen_title: 'Happy dog' },
    },
    { author: { role: 'assistant' }, content: { content_type: 'text', parts: [''] } },
  ]);

  assert.deepEqual(result.turns, [
    { role: 'user', parts: [{ type: 'text', text: 'make a dog' }] },
    {
      role: 'assistant',
      parts: [
        {
          type: 'image',
          assetId: 'file_generated123',
          alt: 'Happy dog',
          generated: true,
        },
      ],
    },
  ]);
  assert.equal(result.assets.length, 1);
});

test('renderTurns uses local image paths and readable unresolved markers', () => {
  const turns = [
    {
      role: 'assistant',
      parts: [
        { type: 'image', assetId: 'file_a', alt: 'Dog [portrait]', generated: true },
        { type: 'image', assetId: 'file_b', alt: 'Reference', generated: false },
      ],
    },
  ];
  assert.equal(
    renderTurns(turns, { file_a: 'assets/conversation/file_a.png' }),
    '## Assistant\n\n![Dog \\[portrait\\]](assets/conversation/file_a.png)\n\n[Image: Reference]',
  );
});

test('asset pointer and download URL validation reject unsafe values', () => {
  assert.equal(parseAssetPointer('sediment://file_abc-123'), 'file_abc-123');
  assert.throws(() => parseAssetPointer('https://evil.example/file'), /Invalid/);
  assert.equal(
    validateAssetDownloadUrl('https://files.oaiusercontent.com/signed/path'),
    'https://files.oaiusercontent.com/signed/path',
  );
  assert.throws(
    () => validateAssetDownloadUrl('https://oaiusercontent.com.evil.example/path'),
    /Untrusted/,
  );
});

test('convertToMarkdown and makeFilename keep the ChatGPT archive format', () => {
  const conversation = {
    conversation_id: 'aaaabbbb-cccc-dddd-eeee-ffff00001111',
    title: 'ChatGPT: notes',
    create_time: 1767322445,
    default_model_slug: 'gpt-5',
    current_node: 'b',
    mapping: {
      a: {
        id: 'a',
        message: {
          id: 'a',
          author: { role: 'user' },
          create_time: 1767322445,
          content: { content_type: 'text', parts: ['hi'] },
        },
      },
      b: {
        id: 'b',
        parent: 'a',
        message: {
          id: 'b',
          author: { role: 'assistant' },
          create_time: 1767322500,
          content: { content_type: 'text', parts: ['hello'] },
        },
      },
    },
  };

  assert.equal(
    openai.convertToMarkdown(conversation),
    [
      '---',
      'title: "ChatGPT: notes"',
      'created: 2026-01-02T02:54:05.000Z',
      // Newest message time, not the listing's update_time.
      'updated: 2026-01-02T02:55:00.000Z',
      'model: gpt-5',
      'source: chatgpt',
      'id: "aaaabbbb-cccc-dddd-eeee-ffff00001111"',
      'parser_version: 10',
      '---',
      '',
      '## User',
      '',
      'hi',
      '',
      '## Assistant',
      '',
      'hello',
      '',
    ].join('\n'),
  );
  assert.equal(openai.makeFilename(conversation), '2026-01-02_ChatGPT__notes_aaaabbbb.md');
});

test('a bare ChatGPT conversation still writes created and updated', () => {
  assert.equal(
    openai.convertToMarkdown({ mapping: {} }),
    '---\ntitle: "Untitled"\ncreated: \nupdated: \nsource: chatgpt\nid: ""\nparser_version: 10\n---\n\n\n',
  );
  assert.equal(openai.makeFilename({}).slice(10), '_untitled_.md');
});

test('assetFromPart keeps images with no mime type and older file-service pointers', () => {
  const { assetFromPart } = _test;
  assert.equal(
    assetFromPart({ content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_abc' })
      ?.id,
    'file_abc',
  );
  const legacy = assetFromPart({
    content_type: 'image_asset_pointer',
    asset_pointer: 'file-service://file-Xy12',
  });
  assert.equal(legacy.id, 'file-Xy12');
  assert.equal(legacy.mimeType, '');
  assert.equal(parseAssetPointer('file-service://file-Xy12'), 'file-Xy12');
  assert.equal(
    assetFromPart({
      content_type: 'image_asset_pointer',
      asset_pointer: 'sediment://file_abc',
      mime_type: 'image/x-icon',
    }),
    null,
  );
});

function canvasCall(recipient, body) {
  return {
    author: { role: 'assistant' },
    recipient,
    content: { content_type: 'text', parts: [JSON.stringify(body)] },
  };
}

function canvasReply(canvas) {
  return {
    author: { role: 'tool', name: 'canmore.create_textdoc' },
    content: { content_type: 'text', parts: ['ok'] },
    metadata: { canvas },
  };
}

test('extractDocument rebuilds canvas documents instead of showing the raw calls', () => {
  const result = extractDocument([
    { author: { role: 'user' }, content: { content_type: 'text', parts: ['Write it'] } },
    canvasCall('canmore.create_textdoc', {
      name: 'plan_doc',
      type: 'document',
      content: '## Plan\nStep one',
    }),
    canvasReply({ textdoc_id: 't1', version: 1, title: 'Plan Doc' }),
    canvasCall('canmore.update_textdoc', {
      updates: [{ pattern: 'Step (?P<n>\\w+)', replacement: 'Step \\g<n> done' }],
    }),
    canvasReply({ textdoc_id: 't1', version: 4, from_version: 2 }),
    { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Updated.'] } },
  ]);
  const md = renderTurns(result.turns);
  assert.doesNotMatch(md, /"updates"|"pattern"/);
  assert.match(md, /\*\*Canvas created: Plan Doc\*\*\n\n```markdown\n## Plan\nStep one\n```/);
  assert.match(md, /\*\*Canvas edited: Plan Doc\*\*\n\n_The canvas was also edited by hand/);
  assert.match(md, /Step one done/);
  assert.match(md, /Updated\.$/);
  assert.equal((md.match(/^## (User|Assistant)$/gm) || []).length, 2);
});

test('applyCanvasUpdates rewrites the whole document with .* and refuses a pattern that misses', () => {
  const { applyCanvasUpdates } = _test;
  assert.equal(
    applyCanvasUpdates('a\nb', [{ pattern: '.*', replacement: 'new\ntext' }]),
    'new\ntext',
  );
  assert.equal(
    applyCanvasUpdates('x x', [{ pattern: 'x', multiple: true, replacement: 'y' }]),
    'y y',
  );
  assert.equal(applyCanvasUpdates('abc', [{ pattern: 'zzz', replacement: 'q' }]), null);
});

test('a code canvas is fenced with its language and a fence longer than its own', () => {
  const result = extractDocument([
    canvasCall('canmore.create_textdoc', {
      name: 'demo',
      type: 'code/python',
      content: 'print("```")',
    }),
  ]);
  assert.match(renderTurns(result.turns), /````python\nprint\("```"\)\n````/);
});

test('uploaded documents and code-interpreter files become linked file assets', () => {
  const result = extractDocument(
    [
      {
        id: 'u1',
        author: { role: 'user' },
        content: { content_type: 'text', parts: ['See attached'] },
        metadata: {
          attachments: [
            { id: 'file_doc1', name: 'report.pdf', mime_type: 'application/pdf', size: 1200 },
            { id: 'file_img1', name: 'photo.png', mime_type: 'image/png' },
          ],
        },
      },
      {
        id: 'a1',
        author: { role: 'assistant' },
        content: {
          content_type: 'text',
          parts: [
            'Here: [the chart](sandbox:/mnt/data/chart.png) and [data](sandbox:/mnt/data/out.csv)',
          ],
        },
      },
    ],
    'conv-1',
  );
  const files = result.assets.filter((a) => a.kind === 'file');
  assert.deepEqual(
    files.map((a) => a.name),
    ['report.pdf', 'chart.png', 'out.csv'],
  );
  const chart = files.find((a) => a.name === 'chart.png');
  assert.deepEqual(chart.sandbox, {
    conversationId: 'conv-1',
    messageId: 'a1',
    path: '/mnt/data/chart.png',
    link: '/mnt/data/chart.png',
  });
  const md = renderTurns(result.turns, {
    file_doc1: 'assets/conv-1/file_doc1-report.pdf',
    [chart.id]: `assets/conv-1/${chart.id}-chart.png`,
  });
  assert.match(md, /\[File: report\.pdf\]\(assets\/conv-1\/file_doc1-report\.pdf\)/);
  assert.match(md, new RegExp(`\\[the chart\\]\\(assets/conv-1/${chart.id}-chart\\.png\\)`));
  assert.match(md, /\[data\]\(sandbox:\/mnt\/data\/out\.csv\)/, 'an unsaved file keeps its link');
  assert.doesNotMatch(md, /photo\.png/);
});

test('only typed images are held to their recorded size; files carry their conversation and Project', () => {
  const { assetFromPart, attachmentAssets } = _test;
  const base = {
    content_type: 'image_asset_pointer',
    asset_pointer: 'sediment://file_a',
    size_bytes: 10,
  };
  assert.equal(assetFromPart(base).sizeBytes, 0);
  assert.equal(assetFromPart({ ...base, mime_type: 'image/png' }).sizeBytes, 10);
  const [doc] = attachmentAssets(
    {
      metadata: {
        attachments: [{ id: 'file_d', name: 'r.docx', mime_type: 'application/msword' }],
      },
    },
    'conv-1',
    'g-p-123',
  );
  assert.equal(doc.conversationId, 'conv-1');
  assert.equal(doc.gizmoId, 'g-p-123');
});

test('voice recordings become linked files beside their transcript', () => {
  const result = extractDocument(
    [
      {
        id: 'u1',
        author: { role: 'user' },
        content: {
          content_type: 'multimodal_text',
          parts: [
            { content_type: 'audio_transcription', text: 'Hello there' },
            {
              content_type: 'real_time_user_audio_video_asset_pointer',
              audio_asset_pointer: { asset_pointer: 'sediment://file_aud1', format: 'wav' },
            },
          ],
        },
      },
    ],
    'conv-1',
  );
  const [audio] = result.assets;
  assert.deepEqual(
    [audio.name, audio.fileId, audio.conversationId],
    ['file_aud1.wav', 'file_aud1', 'conv-1'],
  );
  assert.equal(renderTurns(result.turns, {}), '## User\n\nHello there');
  assert.equal(
    renderTurns(result.turns, { file_aud1: 'assets/conv-1/file_aud1-file_aud1.wav' }),
    '## User\n\nHello there\n\n[Recording](assets/conv-1/file_aud1-file_aud1.wav)',
  );
});

test('a canvas links its current ChatGPT copy under its last appearance', () => {
  const result = extractDocument(
    [
      canvasCall('canmore.create_textdoc', { name: 'n', type: 'document', content: 'v1' }),
      canvasReply({ textdoc_id: 'td9', version: 1, title: 'Plan' }),
      canvasCall('canmore.update_textdoc', { updates: [{ pattern: '.*', replacement: 'v2' }] }),
      canvasReply({ textdoc_id: 'td9', version: 2 }),
    ],
    'conv-1',
  );
  const asset = result.assets.find((a) => a.textdoc);
  assert.deepEqual(
    [asset.id, asset.name, asset.textdoc.textdocId],
    ['canvas_td9', 'Plan.md', 'td9'],
  );
  const md = renderTurns(result.turns, { canvas_td9: 'assets/conv-1/canvas_td9-Plan.md' });
  assert.equal((md.match(/Canvas as saved in ChatGPT/g) || []).length, 1);
  assert.match(
    md,
    /v2\n```+\n\n\[Canvas as saved in ChatGPT, with any hand edits\]\(assets\/conv-1\/canvas_td9-Plan\.md\)$/,
  );
});
