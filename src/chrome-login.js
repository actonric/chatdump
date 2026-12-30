// Sign in with the real Chrome instead of the built-in login window. Google refuses embedded browsers and
// passkeys do not work in one, so an account that can only use Google cannot sign in there.
//
// Chrome is opened as the person would open it, on a profile kept only for chatdump and without any debugging
// or automation switch. The person's everyday profiles cannot be used: Chrome 136 and later ignore the
// debugging switches there. The profile is kept so that extensions, such as a password manager, stay installed.
//
// Only once that Chrome has quit is the same profile opened again, hidden, to read the provider's cookies.
// That second run talks over a pipe (--remote-debugging-pipe), never a port, because any program on the
// computer could connect to a port and take the login. It also signs the profile out of the provider, by
// deleting the cookies here, so that the next sign-in can be for another account.
//
// Nothing here needs Electron, so it can be tested with plain Node; the window is in chrome-login-ui.js.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROFILE_DIR = 'chrome-profile';
// Builds before 2026-12-30 made a new profile for each sign-in.
const OLD_PROFILE_PREFIX = 'chrome-sign-in-';
const QUIT_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_MS = 30_000;

function chromeCandidates({ platform = process.platform, env = process.env, home } = {}) {
  const homeDir = home || os.homedir();
  if (platform === 'darwin') {
    const inApps = 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    return [`/${inApps}`, path.posix.join(homeDir, inApps)];
  }
  if (platform === 'win32') {
    return [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
      .filter(Boolean)
      .map((dir) => path.win32.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
}

function findChrome(options = {}) {
  // The Mac App Store sandbox cannot start another app's binary.
  if (process.mas) return null;
  const exists = options.exists || fs.existsSync;
  return chromeCandidates(options).find((candidate) => exists(candidate)) || null;
}

function domainMatches(cookieDomain, host) {
  if (!cookieDomain.startsWith('.')) return cookieDomain === host;
  return host === cookieDomain.slice(1) || host.endsWith(cookieDomain);
}

const SAME_SITE = { None: 'no_restriction', Lax: 'lax', Strict: 'strict' };

// Chrome's cookies for one provider, as details for Electron's cookies.set. Google's own cookies are left
// behind. So are Cloudflare's: they are tied to the browser that earned them, and Electron gets its own.
function providerCookies(cookies, baseUrl) {
  const { hostname, protocol } = new URL(baseUrl);
  return cookies
    .filter((c) => domainMatches(c.domain, hostname))
    .filter((c) => !c.partitionKey && !/^_{0,2}cf/i.test(c.name))
    .map((c) => {
      const details = {
        url: `${protocol}//${c.domain.replace(/^\./, '')}${c.path}`,
        name: c.name,
        value: c.value,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
      };
      // A host-only cookie must be set without a domain; __Host- cookies are refused with one.
      if (c.domain.startsWith('.')) details.domain = c.domain;
      if (!c.session && c.expires > 0) details.expirationDate = c.expires;
      if (SAME_SITE[c.sameSite]) details.sameSite = SAME_SITE[c.sameSite];
      return details;
    });
}

function isAuthCookie(provider, name) {
  return (
    name === provider.cookieName || (provider.cookiePrefix && name.startsWith(provider.cookieName))
  );
}

function waitForExit(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Ask Chrome to quit as if its window were closed: a killed Chrome may not have saved its cookies yet.
function askToQuit(child) {
  if (process.platform === 'win32') {
    childProcess.execFile('taskkill', ['/pid', String(child.pid)], { windowsHide: true }, () => {});
  } else {
    child.kill('SIGTERM');
  }
}

// The cookies that keep the profile signed in to a provider, including those of its separate login site.
function cookiesToClear(cookies, domains) {
  return cookies.filter((c) => {
    const host = c.domain.replace(/^\./, '');
    return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
  });
}

// Chrome's debugging protocol over the pipe: JSON messages, each ended by a NUL.
function connect(child) {
  const [, , , toChrome, fromChrome] = child.stdio;
  const waiting = new Map();
  let nextId = 1;
  let rest = Buffer.alloc(0);
  let closed = null;
  const fail = (error) => {
    closed = error;
    for (const { reject } of waiting.values()) reject(error);
    waiting.clear();
  };
  toChrome.on('error', () => {});
  fromChrome.on('error', () => {});
  fromChrome.on('data', (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    for (let end = rest.indexOf(0); end !== -1; end = rest.indexOf(0)) {
      const message = JSON.parse(rest.subarray(0, end).toString('utf8'));
      rest = rest.subarray(end + 1);
      const request = waiting.get(message.id);
      if (!request) continue;
      waiting.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    }
  });
  child.once('error', fail);
  child.once('exit', () => fail(new Error('Chrome quit before its cookies were read')));

  return (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(closed);
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      toChrome.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
}

async function clearLogin(send, cookies, domains) {
  // Single cookies can only be deleted through a page.
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  for (const { name, domain, path: cookiePath, partitionKey } of cookiesToClear(cookies, domains)) {
    const cookie = { name, domain, path: cookiePath, partitionKey };
    await send('Network.deleteCookies', cookie, sessionId);
  }
  const left = cookiesToClear((await send('Storage.getCookies')).cookies, domains);
  if (left.length > 0) throw new Error(`${left.length} cookies could not be deleted`);
}

// Read every cookie in a profile that no Chrome is using, then delete the ones for `clearDomains`.
async function takeProfileCookies(chromePath, profileDir, clearDomains, logger = console.log) {
  const child = childProcess.spawn(
    chromePath,
    [
      '--headless=new',
      '--remote-debugging-pipe',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const exited = waitForExit(child);
  exited.catch(() => {});
  const send = connect(child);
  try {
    const { cookies } = await withTimeout(
      send('Storage.getCookies'),
      READ_TIMEOUT_MS,
      'Chrome did not hand over the login in time',
    );
    // The login is already read, so a failure here must not lose it. A login left behind shows up next time
    // as the wrong account, which reloginWithChrome refuses.
    await withTimeout(clearLogin(send, cookies, clearDomains), READ_TIMEOUT_MS, 'timed out').catch(
      (e) => logger(`[chrome-login] Could not sign the Chrome profile out: ${e.message}`),
    );
    return cookies;
  } finally {
    send('Browser.close').catch(() => {});
    await withTimeout(exited, QUIT_TIMEOUT_MS, 'quit').catch(() => child.kill('SIGKILL'));
  }
}

// Chrome on macOS and Linux marks a profile in use with a link named after the computer and process. On
// Windows it holds a file open that Windows deletes when that Chrome ends, also after a crash. Starting a
// second Chrome on the profile only opens a tab in the first, and its cookies cannot be read.
function isProfileInUse(profileDir, platform = process.platform) {
  if (platform === 'win32') return fs.existsSync(path.join(profileDir, 'lockfile'));
  try {
    const pid = Number(fs.readlinkSync(path.join(profileDir, 'SingletonLock')).split('-').pop());
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function removeProfile(profileDir) {
  // Windows keeps files locked for a moment after Chrome quits.
  await fs.promises.rm(profileDir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 300,
  });
}

// Older builds could leave a profile behind after a crash. It may hold a Google login, so delete it.
async function removeLeftoverProfiles(parentDir) {
  const names = await fs.promises.readdir(parentDir).catch(() => []);
  for (const name of names.filter((n) => n.startsWith(OLD_PROFILE_PREFIX))) {
    await removeProfile(path.join(parentDir, name)).catch(() => {});
  }
}

// Claude's login page touches WebRTC, which makes Chrome listen for devices on the local network (mDNS, to
// hide this computer's address behind a random name). A firewall such as Little Snitch then asks about each
// device that answers, naming chatdump because it started this Chrome. No login needs WebRTC on the local
// network, so tell the profile to give pages no local address at all. Only then is it safe to turn the
// listening off: without the setting, the switch would show pages the real address.
async function quietNetworkArgs(profileDir) {
  const file = path.join(profileDir, 'Default', 'Preferences');
  try {
    const text = await fs.promises.readFile(file, 'utf8').catch((e) => {
      if (e.code === 'ENOENT') return '{}';
      throw e;
    });
    const prefs = JSON.parse(text);
    if (prefs.webrtc?.ip_handling_policy !== 'disable_non_proxied_udp') {
      prefs.webrtc = { ...prefs.webrtc, ip_handling_policy: 'disable_non_proxied_udp' };
      await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      // Replaced in one step, so a crash cannot leave half a file and lose the profile's settings.
      await fs.promises.writeFile(`${file}.chatdump`, JSON.stringify(prefs), { mode: 0o600 });
      await fs.promises.rename(`${file}.chatdump`, file);
    }
    return ['--disable-features=WebRtcHideLocalIpsWithMdns'];
  } catch (e) {
    console.log(`[chrome-login] Could not turn off local network discovery: ${e.message}`);
    return [];
  }
}

// Open Chrome on the provider's login page, wait for the person, and return the provider's cookies.
// waitForPerson({ chromeExited }) resolves to 'done' or 'cancel'; Chrome being quit also counts as done.
async function signInWithChrome({ provider, parentDir, chromePath, waitForPerson }) {
  const profileDir = path.join(parentDir, PROFILE_DIR);
  await fs.promises.mkdir(profileDir, { recursive: true, mode: 0o700 });
  if (isProfileInUse(profileDir)) {
    throw new Error("chatdump's Chrome is still open from last time. Quit it, then try again.");
  }

  const child = childProcess.spawn(
    chromePath,
    [
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      ...(await quietNetworkArgs(profileDir)),
      '--new-window',
      provider.loginUrl,
    ],
    { stdio: 'ignore' },
  );
  const exited = waitForExit(child);
  const chromeExited = exited.then(() => 'done');
  let answer;
  try {
    answer = await Promise.race([chromeExited, waitForPerson({ chromeExited })]);
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      askToQuit(child);
      await withTimeout(exited, QUIT_TIMEOUT_MS, 'quit').catch(() => {
        child.kill('SIGKILL');
        return exited;
      });
    }
  }

  // Also after a cancel: the person may have signed in first, and that login must not stay in the profile.
  const taken = await takeProfileCookies(chromePath, profileDir, provider.chromeLoginDomains);
  if (answer === 'cancel') return null;
  const cookies = providerCookies(taken, provider.baseUrl);
  if (!cookies.some((c) => isAuthCookie(provider, c.name))) {
    throw new Error(`Chrome was closed before you were signed in to ${provider.displayName}.`);
  }
  return cookies;
}

module.exports = {
  findChrome,
  isAuthCookie,
  removeLeftoverProfiles,
  signInWithChrome,
  _test: {
    chromeCandidates,
    cookiesToClear,
    domainMatches,
    isProfileInUse,
    providerCookies,
    quietNetworkArgs,
    OLD_PROFILE_PREFIX,
    PROFILE_DIR,
  },
};
