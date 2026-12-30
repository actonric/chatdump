const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// Load the scheduler with fakes for everything that needs Electron.
const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-test-'));
test.after(() => fs.rmSync(vault, { recursive: true }));
const account = { id: 'fake:me@example.com', provider: 'fake', email: 'me@example.com' };
const provider = {
  name: 'fake',
  displayName: 'Fake',
  subdir: 'fake',
  local: true,
  fetchConversations: async () => ({ failed: [] }),
};
function fake(file, exports) {
  const id = require.resolve(file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
fake('electron', { app: {} });
fake('../src/store', {
  store: { get: () => undefined },
  getAccounts: () => [account],
  getAccount: () => account,
  updateAccount: (_id, update) => Object.assign(account, update),
  getVaultPath: () => vault,
  getVaultBookmark: () => '',
});
fake('../src/auth', {});
fake('../src/providers', { getProvider: () => provider });
fake('../src/synclog', { appendLog: () => {} });
fake('../src/standby', {
  accountKey: () => 'key',
  createStandby: () => ({ recordSync: () => {} }),
});
const { isSyncing, setSyncListener, syncAccount } = require('../src/scheduler');

test('the menu hears about every sync and is refreshed after it has ended', async () => {
  const seen = [];
  const menu = (state) => seen.push([state, isSyncing(account.id)]);
  setSyncListener(menu);

  // Started from the command line, with its own status callback.
  const cli = [];
  await syncAccount(account.id, (state) => cli.push(state));
  assert.ok(cli.includes('idle'));
  assert.deepEqual(seen[0], ['syncing', true]);
  assert.deepEqual(seen.at(-1), ['ended', false]);

  // Started from the menu: each status arrives once.
  seen.length = 0;
  await syncAccount(account.id, menu);
  assert.equal(seen.filter(([state]) => state === 'idle').length, 1);
  assert.deepEqual(seen.at(-1), ['ended', false]);

  // A sync that fails ends the same way.
  provider.fetchConversations = async () => {
    throw new Error('no');
  };
  await syncAccount(account.id, menu);
  assert.deepEqual(seen.at(-1), ['ended', false]);
});
