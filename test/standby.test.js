const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { accountKey, createStandby, decide, findSharedDir, machineName } = require('../src/standby');

const HOUR = 3600000;
const KEY = 'claude/me@x';

test('machine names match the dotfiles Drive copy', () => {
  assert.equal(machineName('darwin', 'Richards-MacBook-Pro.local'), 'Mac-Richards-MacBook-Pro');
  assert.equal(machineName('win32', 'DESKTOP-4MQEOFM'), 'PC-DESKTOP-4MQEOFM');
  assert.equal(accountKey('chatgpt', { email: 'me@x' }), 'chatgpt/me@x');
});

test('the Mac uses its stable local hostname rather than its changing network hostname', () => {
  let command;
  const lookup = (file, args) => { command = [file, args]; return 'Stable-Mac\n'; };
  assert.equal(machineName('darwin', undefined, lookup), 'Mac-Stable-Mac');
  assert.deepEqual(command, ['/usr/sbin/scutil', ['--get', 'LocalHostName']]);
  assert.equal(machineName('darwin', undefined, () => { throw new Error('unavailable'); }),
    `Mac-${os.hostname().split('.')[0]}`);
});

test('a primary always syncs', () => {
  assert.equal(decide({ role: 'primary', machine: 'Mac-a', key: KEY, machines: [] }).sync, true);
});

test('a standby waits while the primary keeps the account up to date, and takes over after a day', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const mac = (hoursAgo) => ({
    machine: 'Mac-a',
    role: 'primary',
    accounts: { [KEY]: { lastSuccess: new Date(now - hoursAgo * HOUR).toISOString() } },
  });
  const ask = (machines) => decide({ role: 'standby', machine: 'PC-b', key: KEY, machines, now });
  assert.equal(ask([mac(3)]).sync, false);
  assert.equal(ask([mac(23)]).sync, false);
  assert.equal(ask([mac(25)]).sync, true);
  assert.equal(ask([]).sync, true);
  // Its own earlier syncs do not count as the primary's.
  assert.equal(
    ask([
      {
        machine: 'PC-b',
        role: 'standby',
        accounts: { [KEY]: { lastSuccess: new Date(now).toISOString() } },
      },
    ]).sync,
    true,
  );
});

test('each machine writes only its own heartbeat and log, and the standby reads the primary', () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-standby-'));
  const store = { get: (k) => (k === 'sharedDir' ? shared : undefined) };
  const mac = createStandby({ store, platform: 'darwin', host: 'mac', env: {} });
  const pc = createStandby({ store, platform: 'win32', host: 'pc', env: {} });
  assert.equal(mac.role, 'primary');
  assert.equal(pc.role, 'standby');

  assert.equal(pc.shouldSync(KEY).sync, true); // nothing from the Mac yet
  mac.recordSync(KEY, { ok: true, message: 'Synced 3 files' });
  assert.equal(pc.shouldSync(KEY).sync, false);

  // A failed sync is logged but does not count as keeping the account up to date.
  mac.recordSync('chatgpt/me@x', { ok: false, message: 'Session expired' });
  assert.equal(pc.shouldSync('chatgpt/me@x').sync, true);

  const machines = fs.readdirSync(path.join(shared, '.chatdump', 'machines')).sort();
  assert.deepEqual(machines, ['Mac-mac.json']);
  const log = fs
    .readFileSync(path.join(shared, '.chatdump', 'logs', 'Mac-mac.jsonl'), 'utf8')
    .trim()
    .split('\n');
  assert.deepEqual(
    log.map((l) => JSON.parse(l).event),
    ['synced', 'failed'],
  );
});

test('a standby records each login check without counting it as a sync', () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-standby-'));
  const store = { get: (k) => (k === 'sharedDir' ? shared : undefined) };
  const pc = createStandby({ store, platform: 'win32', host: 'pc', env: {} });
  pc.recordSync(KEY, { ok: true, message: 'Synced 3 files' });
  pc.recordLogin(KEY, { ok: true, message: 'login ok' });
  pc.recordLogin('chatgpt/me@x', { ok: false, message: 'Login required' });

  const file = JSON.parse(
    fs.readFileSync(path.join(shared, '.chatdump', 'machines', 'PC-pc.json'), 'utf8'),
  );
  assert.equal(file.accounts[KEY].lastResult, 'Synced 3 files');
  assert.equal(file.accounts[KEY].loginOk, true);
  assert.ok(file.accounts[KEY].lastSuccess);
  assert.equal(file.accounts['chatgpt/me@x'].loginOk, false);
  assert.equal(file.accounts['chatgpt/me@x'].lastSuccess, undefined);
  assert.ok(file.accounts['chatgpt/me@x'].loginCheckedAt);

  const log = fs
    .readFileSync(path.join(shared, '.chatdump', 'logs', 'PC-pc.jsonl'), 'utf8')
    .trim()
    .split('\n');
  assert.deepEqual(
    log.map((l) => JSON.parse(l).event),
    ['synced', 'login-failed'],
  );
});

test('a standby without the Drive folder does not sync', () => {
  // Not win32: there every drive letter is searched, and a machine with Google Drive would find it.
  const pc = createStandby({
    store: { get: () => undefined },
    platform: 'linux',
    host: 'pc',
    env: { CHATDUMP_ROLE: 'standby' },
    home: '/nonexistent',
  });
  assert.equal(pc.shouldSync(KEY).sync, false);
});

test('the Drive folder is found under Google Drive for desktop on a Mac', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-home-'));
  const root = path.join(
    home,
    'Library',
    'CloudStorage',
    'GoogleDrive-me@x',
    'My Drive',
    'Claude session backups',
  );
  fs.mkdirSync(root, { recursive: true });
  assert.equal(findSharedDir({}, 'darwin', home), path.join(root, 'live', 'chats'));
});
