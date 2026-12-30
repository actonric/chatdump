// Which chats have been saved, and the update time each had then. The working copy is in the app's settings,
// where removing an account deletes it, so the next sync after adding the account again fetched every recent
// chat. This copy is kept in the vault with the chats themselves, and is used when the settings have none.

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('./atomic-write');
const { sanitizeAccountKey } = require('./path-utils');

function listPath(vaultPath, providerSubdir, accountKey) {
  const name = `${sanitizeAccountKey(accountKey)}.json`;
  return path.join(vaultPath, '.chatdump', 'synced', providerSubdir, name);
}

function saveSyncedList(vaultPath, providerSubdir, accountKey, timestamps) {
  if (Object.keys(timestamps).length === 0) return;
  const file = listPath(vaultPath, providerSubdir, accountKey);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, JSON.stringify(timestamps), 'utf-8');
}

// The account's own list, or the vault's copy when it has none. A missing or damaged copy only means that
// chats are fetched again.
function loadSyncedList(vaultPath, providerSubdir, accountKey, timestamps) {
  if (timestamps && Object.keys(timestamps).length > 0) return timestamps;
  try {
    const saved = JSON.parse(
      fs.readFileSync(listPath(vaultPath, providerSubdir, accountKey), 'utf-8'),
    );
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
  } catch {
    /* no usable copy */
  }
  return {};
}

module.exports = { loadSyncedList, saveSyncedList };
