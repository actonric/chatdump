const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('./atomic-write');
const { sanitizeAccountKey } = require('./path-utils');
const { shouldRethrowProviderError } = require('./providers/request');

const MIME_EXTENSIONS = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  // Formats only an untyped image can turn out to be: kept by what the bytes are, not skipped.
  ['image/heic', '.heic'],
  ['image/avif', '.avif'],
  ['image/tiff', '.tiff'],
  ['image/bmp', '.bmp'],
  ['image/svg+xml', '.svg'],
]);

function sanitizeSegment(value) {
  return String(value || '').replace(/[^A-Za-z0-9._-]/g, '_');
}

function normalizeMimeType(value) {
  return String(value || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
}

function detectImageMime(data) {
  if (!Buffer.isBuffer(data)) return '';
  if (
    data.length >= 8 &&
    data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (
    data.length >= 6 &&
    (data.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      data.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return 'image/gif';
  }
  if (data.length >= 12 && data.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = data.subarray(8, 12).toString('ascii');
    if (['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) {
      return 'image/heic';
    }
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
  }
  if (
    data.length >= 4 &&
    ((data[0] === 0x49 && data[1] === 0x49 && data[2] === 0x2a && data[3] === 0x00) ||
      (data[0] === 0x4d && data[1] === 0x4d && data[2] === 0x00 && data[3] === 0x2a))
  ) {
    return 'image/tiff';
  }
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) return 'image/bmp';
  const head = data.subarray(0, 512).toString('utf8').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) {
    return 'image/svg+xml';
  }
  return '';
}

function assetLocation(vaultPath, providerSubdir, accountKey, conversationId, assetId, mimeType) {
  const extension = MIME_EXTENSIONS.get(normalizeMimeType(mimeType));
  if (!extension) throw new Error(`Unsupported image MIME type: ${mimeType || 'unknown'}`);

  const account = sanitizeAccountKey(accountKey);
  const conversation = sanitizeSegment(conversationId);
  const asset = sanitizeSegment(assetId);
  if (!account || !conversation || !asset) throw new Error('Invalid image asset path');

  const relativePath = path.posix.join('assets', conversation, `${asset}${extension}`);
  const absolutePath = path.join(vaultPath, providerSubdir, account, ...relativePath.split('/'));
  return { absolutePath, relativePath };
}

// Files other than images (uploaded documents, files a chat made) keep their own name, after their id so two
// files of the same name in one chat don't collide: assets/<conversation>/<id>-<name>.
function fileLocation(vaultPath, providerSubdir, accountKey, conversationId, asset) {
  const account = sanitizeAccountKey(accountKey);
  const conversation = sanitizeSegment(conversationId);
  const id = sanitizeSegment(asset.id).slice(0, 80);
  const name = sanitizeSegment(asset.name || 'file')
    .replace(/^\.+/, '')
    .slice(-120);
  if (!account || !conversation || !id || !name) throw new Error('Invalid file asset path');
  const relativePath = path.posix.join('assets', conversation, `${id}-${name}`);
  const absolutePath = path.join(vaultPath, providerSubdir, account, ...relativePath.split('/'));
  return { absolutePath, relativePath };
}

function findExistingFile(vaultPath, providerSubdir, accountKey, conversationId, asset) {
  const location = fileLocation(vaultPath, providerSubdir, accountKey, conversationId, asset);
  if (!fs.existsSync(location.absolutePath)) return null;
  const stat = fs.statSync(location.absolutePath);
  if (!stat.isFile() || stat.size === 0) return null;
  if (asset.sizeBytes > 0 && stat.size !== asset.sizeBytes) return null;
  return location.relativePath;
}

function writeFile(vaultPath, providerSubdir, accountKey, conversationId, asset, download) {
  if (!Buffer.isBuffer(download?.data) || download.data.length === 0) {
    throw new Error(`File download for ${asset.id} returned no bytes`);
  }
  if (asset.sizeBytes > 0 && download.data.length !== asset.sizeBytes) {
    throw new Error(
      `File size mismatch for ${asset.id}: expected ${asset.sizeBytes}, got ${download.data.length}`,
    );
  }
  const location = fileLocation(vaultPath, providerSubdir, accountKey, conversationId, asset);
  fs.mkdirSync(path.dirname(location.absolutePath), { recursive: true });
  atomicWriteFileSync(location.absolutePath, download.data);
  return location.relativePath;
}

function findExistingAsset(vaultPath, providerSubdir, accountKey, conversationId, asset) {
  if (asset.kind === 'file') {
    return findExistingFile(vaultPath, providerSubdir, accountKey, conversationId, asset);
  }
  // An asset whose type is unknown until download may already be saved under any image extension.
  if (!normalizeMimeType(asset.mimeType)) {
    for (const mimeType of MIME_EXTENSIONS.keys()) {
      const found = findExistingAsset(vaultPath, providerSubdir, accountKey, conversationId, {
        ...asset,
        mimeType,
      });
      if (found) return found;
    }
    return null;
  }
  const location = assetLocation(
    vaultPath,
    providerSubdir,
    accountKey,
    conversationId,
    asset.id,
    asset.mimeType,
  );
  if (!fs.existsSync(location.absolutePath)) return null;
  const stat = fs.statSync(location.absolutePath);
  if (!stat.isFile()) return null;
  if (asset.sizeBytes > 0 && stat.size !== asset.sizeBytes) return null;
  const header = Buffer.alloc(Math.min(512, stat.size));
  const fd = fs.openSync(location.absolutePath, 'r');
  try {
    fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (detectImageMime(header) !== normalizeMimeType(asset.mimeType)) return null;
  return location.relativePath;
}

function writeAsset(vaultPath, providerSubdir, accountKey, conversationId, asset, download) {
  if (!Buffer.isBuffer(download?.data)) throw new Error('Image download did not return bytes');
  const detectedMime = detectImageMime(download.data);
  if (!detectedMime) throw new Error(`Invalid image data for asset ${asset.id}`);

  const expectedMime = normalizeMimeType(asset.mimeType);
  const responseMime = normalizeMimeType(download.contentType);
  if (expectedMime && expectedMime !== detectedMime) {
    throw new Error(
      `Image MIME mismatch for ${asset.id}: expected ${expectedMime}, got ${detectedMime}`,
    );
  }
  if (expectedMime && responseMime.startsWith('image/') && responseMime !== detectedMime) {
    throw new Error(
      `Image response MIME mismatch for ${asset.id}: response ${responseMime}, got ${detectedMime}`,
    );
  }
  if (asset.sizeBytes > 0 && download.data.length !== asset.sizeBytes) {
    throw new Error(
      `Image size mismatch for ${asset.id}: expected ${asset.sizeBytes}, got ${download.data.length}`,
    );
  }

  const location = assetLocation(
    vaultPath,
    providerSubdir,
    accountKey,
    conversationId,
    asset.id,
    detectedMime,
  );
  fs.mkdirSync(path.dirname(location.absolutePath), { recursive: true });
  atomicWriteFileSync(location.absolutePath, download.data);
  return location.relativePath;
}

async function materializeConversationAssets(options) {
  const { vaultPath, provider, accountKey, conversation, session, signal } = options;
  if (typeof provider.extractDocument !== 'function') return {};
  const document = provider.extractDocument(conversation);
  if (!document.assets?.length) return {};
  if (typeof provider.downloadAsset !== 'function') {
    throw new Error(`${provider.displayName || provider.name} cannot download image assets`);
  }

  const conversationId = provider.getId?.(conversation) || conversation.id || conversation.uuid;
  const assetPaths = {};
  for (const asset of document.assets) {
    if (signal?.aborted) throw new Error('Request aborted');
    const existing = findExistingAsset(
      vaultPath,
      provider.subdir,
      accountKey,
      conversationId,
      asset,
    );
    if (existing) {
      assetPaths[asset.id] = existing;
      continue;
    }
    // A file, or an image with no declared type, may be gone or not be one we can save:
    // leave its placeholder in the Markdown rather than fail the whole conversation.
    const untyped = asset.kind === 'file' || !normalizeMimeType(asset.mimeType);
    try {
      const download = await provider.downloadAsset(session, asset, { signal });
      const write = asset.kind === 'file' ? writeFile : writeAsset;
      assetPaths[asset.id] = write(
        vaultPath,
        provider.subdir,
        accountKey,
        conversationId,
        asset,
        download,
      );
    } catch (e) {
      if (!untyped || shouldRethrowProviderError(e, signal)) throw e;
      console.error(`[assets] skipped ${asset.kind || 'image'} ${asset.id}: ${e.message}`);
    }
  }
  return assetPaths;
}

module.exports = {
  materializeConversationAssets,
  _test: {
    assetLocation,
    detectImageMime,
    findExistingAsset,
    fileLocation,
    writeFile,
    normalizeMimeType,
    sanitizeSegment,
    writeAsset,
  },
};
