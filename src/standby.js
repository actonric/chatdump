// Two machines, one backup. The primary machine (the Mac) syncs every account. A standby machine (the PC)
// syncs an account only once no primary has synced it for STALE_HOURS, for example while the Mac is off for
// weeks, and stops again as soon as a primary has synced it.
//
// Each machine writes only its own files in the shared Drive folder, so the two never edit the same file:
//   <shared>/.chatdump/machines/<machine>.json  role, and when each account last synced here
//   <shared>/.chatdump/logs/<machine>.jsonl     one line per account sync, or skip and why
// The dotfiles job that copies ~/chatdump to Drive reads the same machine files, and copies an account only
// from the machine that synced it most recently.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { atomicWriteFileSync } = require('./atomic-write');
const { sanitizeAccountKey } = require('./path-utils');

const STALE_HOURS = 24;
const BACKUP_FOLDER = 'Claude session backups';

function machineName(platform = process.platform, host, lookup = execFileSync) {
  if (!host && platform === 'darwin') {
    try {
      host = lookup('/usr/sbin/scutil', ['--get', 'LocalHostName'], {
        encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      // Keep syncing when the local hostname cannot be read.
    }
  }
  host = host || os.hostname();
  const kind = platform === 'win32' ? 'PC' : platform === 'darwin' ? 'Mac' : 'Linux';
  return `${kind}-${String(host).split('.')[0]}`;
}

// The same key the Drive copy uses for an account's folder: <provider folder>/<account>.
function accountKey(providerSubdir, account) {
  return `${providerSubdir}/${sanitizeAccountKey(account.email || account.id)}`;
}

// live/chats in the Drive backup folder, found the way the dotfiles job finds it.
function findSharedDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.CHATDUMP_SHARED_DIR) return env.CHATDUMP_SHARED_DIR;
  const roots = [];
  if (env.THREADS_BACKUP_DIR) roots.push(env.THREADS_BACKUP_DIR);
  if (platform === 'win32') {
    for (const letter of 'GHIJKLMNOPQRSTUVWXYZDEF') {
      roots.push(path.join(`${letter}:\\`, 'My Drive', BACKUP_FOLDER));
    }
  } else {
    const cloud = path.join(home, 'Library', 'CloudStorage');
    try {
      for (const d of fs.readdirSync(cloud)) {
        if (d.startsWith('GoogleDrive-'))
          roots.push(path.join(cloud, d, 'My Drive', BACKUP_FOLDER));
      }
    } catch {
      /* no Google Drive for desktop here */
    }
  }
  roots.push(path.join(home, 'Google Drive', 'My Drive', BACKUP_FOLDER));
  for (const root of roots) {
    try {
      if (fs.statSync(root).isDirectory()) return path.join(root, 'live', 'chats');
    } catch {
      /* try the next one */
    }
  }
  return '';
}

function readMachines(sharedDir) {
  const dir = path.join(sharedDir, '.chatdump', 'machines');
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (data && typeof data === 'object') out.push(data);
    } catch {
      /* a file Drive is still writing; read it next time */
    }
  }
  return out;
}

function ms(iso) {
  const t = Date.parse(iso || '');
  return Number.isNaN(t) ? 0 : t;
}

// Whether this machine should sync the account on a scheduled run, and why (for the log).
function decide({ role, machine, key, machines, now = Date.now() }) {
  if (role !== 'standby') return { sync: true, reason: 'primary' };
  const primaries = machines.filter((m) => m.role !== 'standby' && m.machine !== machine);
  const last = Math.max(0, ...primaries.map((m) => ms(m.accounts?.[key]?.lastSuccess)));
  if (!last) return { sync: true, reason: 'no primary has synced this account' };
  const hours = (now - last) / 3600000;
  if (hours >= STALE_HOURS) {
    return { sync: true, reason: `primary last synced ${Math.floor(hours)} h ago` };
  }
  return { sync: false, reason: `primary synced ${Math.floor(hours)} h ago` };
}

function createStandby({
  store,
  env = process.env,
  platform = process.platform,
  host,
  home = os.homedir(),
} = {}) {
  const machine = machineName(platform, host);
  // The PC is the standby unless told otherwise; set "machineRole" in config.json to change it.
  const role =
    env.CHATDUMP_ROLE ||
    store?.get?.('machineRole') ||
    (platform === 'win32' ? 'standby' : 'primary');
  const sharedDir = () => store?.get?.('sharedDir') || findSharedDir(env, platform, home);

  const machineFile = (dir) => path.join(dir, '.chatdump', 'machines', `${machine}.json`);

  function log(entry) {
    const dir = sharedDir();
    if (!dir) return;
    try {
      const logDir = path.join(dir, '.chatdump', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(
        path.join(logDir, `${machine}.jsonl`),
        `${JSON.stringify({ time: new Date().toISOString(), machine, role, ...entry })}\n`,
      );
    } catch (e) {
      console.error(`[standby] could not write the sync log: ${e.message}`);
    }
  }

  function shouldSync(key) {
    if (role !== 'standby') return { sync: true, reason: 'primary' };
    const dir = sharedDir();
    // Without the shared folder a standby cannot tell whether the primary is running, so it waits.
    if (!dir) return { sync: false, reason: 'Drive backup folder not found' };
    return decide({ role, machine, key, machines: readMachines(dir) });
  }

  // Merge fields into this machine's entry for one account and write the machine file.
  function updateEntry(key, fields) {
    const dir = sharedDir();
    if (!dir) return;
    const file = machineFile(dir);
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      data = {};
    }
    const now = new Date().toISOString();
    const accounts = { ...(data.accounts || {}) };
    accounts[key] = { ...(accounts[key] || {}), ...fields(now) };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      atomicWriteFileSync(
        file,
        `${JSON.stringify({ machine, role, updated: now, accounts }, null, 2)}\n`,
      );
    } catch (e) {
      console.error(`[standby] could not write ${file}: ${e.message}`);
    }
  }

  function recordSync(key, result) {
    updateEntry(key, (now) => ({
      lastAttempt: now,
      ...(result.ok ? { lastSuccess: now } : {}),
      lastResult: result.message || '',
    }));
    log({ account: key, event: result.ok ? 'synced' : 'failed', message: result.message || '' });
  }

  // A standby skips accounts the primary keeps up, so a login that lapses there goes unnoticed until the
  // standby is needed. The scheduler checks each skipped login instead, and the result goes in the machine
  // file (loginOk, loginCheckedAt, loginResult), where the dotfiles backup status reports a lapsed one.
  function recordLogin(key, result) {
    updateEntry(key, (now) => ({
      loginCheckedAt: now,
      loginOk: Boolean(result.ok),
      loginResult: result.message || '',
    }));
    if (!result.ok) log({ account: key, event: 'login-failed', message: result.message || '' });
  }

  return { machine, role, sharedDir, shouldSync, recordSync, recordLogin, log };
}

module.exports = { STALE_HOURS, accountKey, createStandby, decide, findSharedDir, machineName };
