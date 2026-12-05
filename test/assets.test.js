const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { materializeConversationAssets, _test } = require('../src/assets');

const { assetLocation, detectImageMime, findExistingAsset, writeAsset } = _test;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

test('detectImageMime recognizes supported image signatures', () => {
  assert.equal(detectImageMime(PNG), 'image/png');
  assert.equal(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0x00])), 'image/jpeg');
  assert.equal(detectImageMime(Buffer.from('RIFF1234WEBP', 'ascii')), 'image/webp');
  assert.equal(detectImageMime(Buffer.from('GIF89a', 'ascii')), 'image/gif');
  assert.equal(detectImageMime(Buffer.from('not an image')), '');
});

test('assetLocation uses stable assets/conversation/asset paths', () => {
  const location = assetLocation(
    '/vault',
    'chatgpt',
    'user@example.com',
    'conversation/id',
    'file:123',
    'image/png',
  );
  assert.equal(
    location.absolutePath,
    path.join('/vault', 'chatgpt', 'user@example.com', 'assets', 'conversation_id', 'file_123.png'),
  );
  assert.equal(location.relativePath, 'assets/conversation_id/file_123.png');
});

test('writeAsset validates and atomically stores image bytes', () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-assets-'));
  const asset = { id: 'file_123', mimeType: 'image/png', sizeBytes: PNG.length };
  try {
    const relativePath = writeAsset(vault, 'chatgpt', 'account', 'conversation', asset, {
      data: PNG,
      contentType: 'image/png; charset=binary',
    });
    assert.equal(relativePath, 'assets/conversation/file_123.png');
    assert.deepEqual(fs.readFileSync(path.join(vault, 'chatgpt', 'account', relativePath)), PNG);
    assert.equal(
      findExistingAsset(vault, 'chatgpt', 'account', 'conversation', asset),
      relativePath,
    );
    fs.writeFileSync(
      path.join(vault, 'chatgpt', 'account', relativePath),
      Buffer.alloc(PNG.length),
    );
    assert.equal(findExistingAsset(vault, 'chatgpt', 'account', 'conversation', asset), null);
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('writeAsset rejects mismatched MIME and size', () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-assets-'));
  try {
    assert.throws(
      () =>
        writeAsset(
          vault,
          'chatgpt',
          'account',
          'conversation',
          { id: 'file_123', mimeType: 'image/jpeg', sizeBytes: PNG.length },
          { data: PNG, contentType: 'image/png' },
        ),
      /MIME mismatch/,
    );
    assert.throws(
      () =>
        writeAsset(
          vault,
          'chatgpt',
          'account',
          'conversation',
          { id: 'file_123', mimeType: 'image/png', sizeBytes: PNG.length + 1 },
          { data: PNG, contentType: 'image/png' },
        ),
      /size mismatch/,
    );
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('materializeConversationAssets downloads once and then reuses the local asset', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-assets-'));
  const asset = { id: 'file_123', mimeType: 'image/png', sizeBytes: PNG.length };
  let downloads = 0;
  const provider = {
    subdir: 'chatgpt',
    getId: () => 'conversation',
    extractDocument: () => ({ assets: [asset] }),
    downloadAsset: async () => {
      downloads++;
      return { data: PNG, contentType: 'image/png' };
    },
  };
  const options = {
    vaultPath: vault,
    provider,
    accountKey: 'account',
    conversation: {},
  };
  try {
    assert.deepEqual(await materializeConversationAssets(options), {
      file_123: 'assets/conversation/file_123.png',
    });
    assert.deepEqual(await materializeConversationAssets(options), {
      file_123: 'assets/conversation/file_123.png',
    });
    assert.equal(downloads, 1);
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('an untyped asset is saved by its bytes, found again, and skipped if not an image', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-assets-'));
  const good = { id: 'file_good', mimeType: '', sizeBytes: 0 };
  const bad = { id: 'file_bad', mimeType: '', sizeBytes: 0 };
  let downloads = 0;
  const provider = {
    subdir: 'chatgpt',
    getId: () => 'conversation',
    extractDocument: () => ({ assets: [good, bad] }),
    downloadAsset: async (_s, asset) => {
      downloads++;
      return asset === good
        ? { data: PNG, contentType: 'application/octet-stream' }
        : { data: Buffer.from('not an image'), contentType: 'text/plain' };
    },
  };
  const options = { vaultPath: vault, provider, accountKey: 'account', conversation: {} };
  try {
    assert.deepEqual(await materializeConversationAssets(options), {
      file_good: 'assets/conversation/file_good.png',
    });
    await materializeConversationAssets(options);
    assert.equal(downloads, 3, 'the saved image is reused; the bad one is tried again');
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('a file keeps its name, is checked by size, and is reused once saved', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-assets-'));
  const doc = { id: 'doc1', kind: 'file', name: 'Q3 report.pdf', sizeBytes: 4 };
  const short = { id: 'doc2', kind: 'file', name: 'b.csv', sizeBytes: 99 };
  let downloads = 0;
  const provider = {
    subdir: 'claude',
    getId: () => 'conversation',
    extractDocument: () => ({ assets: [doc, short] }),
    downloadAsset: async () => {
      downloads++;
      return { data: Buffer.from('%PDF'), contentType: 'application/pdf' };
    },
  };
  const options = { vaultPath: vault, provider, accountKey: 'account', conversation: {} };
  try {
    assert.deepEqual(await materializeConversationAssets(options), {
      doc1: 'assets/conversation/doc1-Q3_report.pdf',
    });
    await materializeConversationAssets(options);
    assert.equal(downloads, 3, 'the saved file is reused; the wrong-size one is tried again');
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('untyped images in other formats are kept under the type their bytes show', () => {
  const heic = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from('ftypheic'),
    Buffer.alloc(8),
  ]);
  assert.equal(detectImageMime(heic), 'image/heic');
  assert.equal(
    detectImageMime(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="x"></svg>')),
    'image/svg+xml',
  );
  assert.equal(detectImageMime(Buffer.from([0x49, 0x49, 0x2a, 0x00, 1, 2])), 'image/tiff');
  assert.equal(detectImageMime(Buffer.from('<html>not an image</html>')), '');
});
