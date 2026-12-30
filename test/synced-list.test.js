const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { loadSyncedList, saveSyncedList } = require('../src/synced-list');

test('the list of synced chats survives removing the account', () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-test-'));
  const key = [vault, 'chatgpt', 'me@example.com'];
  const saved = { a: { update_time: '2026-12-01T00:00:00.000Z' } };

  assert.deepEqual(loadSyncedList(...key, undefined), {});
  saveSyncedList(...key, saved);
  assert.deepEqual(loadSyncedList(...key, {}), saved);
  // The account's own list wins, another account gets nothing, and an empty list never replaces a saved one.
  assert.deepEqual(loadSyncedList(...key, { b: 1 }), { b: 1 });
  assert.deepEqual(loadSyncedList(vault, 'chatgpt', 'you@example.com', {}), {});
  saveSyncedList(...key, {});
  assert.deepEqual(loadSyncedList(...key, {}), saved);

  fs.writeFileSync(path.join(vault, '.chatdump/synced/chatgpt/me@example.com.json'), '{broken');
  assert.deepEqual(loadSyncedList(...key, {}), {});
  fs.rmSync(vault, { recursive: true });
});
