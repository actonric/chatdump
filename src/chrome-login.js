// Sign in with the real Chrome instead of the built-in login window. Google refuses embedded browsers and
// passkeys do not work in one, so an account that can only use Google cannot sign in there.
//
// Chrome is opened as the person would open it, on a new empty profile and without any debugging or
// automation switch. Only once that Chrome has quit is the same profile opened again, hidden, to read the
// provider's cookies. That second run talks over a pipe (--remote-debugging-pipe), never a port, because any
// program on the computer could connect to a port and take the login. The profile, which holds a Google
// login, is then deleted.
//
// Nothing here needs Electron, so it can be tested with plain Node; the window is in chrome-login-ui.js.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROFILE_PREFIX = 'chrome-sign-in-';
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

// Read every cookie in a profile that no Chrome is using.
async function readProfileCookies(chromePath, profileDir) {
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
  const [, , , toChrome, fromChrome] = child.stdio;
  toChrome.on('error', () => {});
  fromChrome.on('error', () => {});

  const reply = new Promise((resolve, reject) => {
    const chunks = [];
    fromChrome.on('data', (chunk) => {
      chunks.push(chunk);
      if (!chunk.includes(0)) return;
      // Messages are JSON, each ended by a NUL.
      const parts = Buffer.concat(chunks).toString('utf8').split('\0');
      chunks.length = 0;
      chunks.push(Buffer.from(parts.pop()));
      for (const part of parts) {
        const message = JSON.parse(part);
        if (message.id !== 1) continue;
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result.cookies);
      }
    });
    exited.then(() => reject(new Error('Chrome quit before its cookies were read')), reject);
  });

  try {
    toChrome.write(`${JSON.stringify({ id: 1, method: 'Storage.getCookies' })}\0`);
    return await withTimeout(reply, READ_TIMEOUT_MS, 'Chrome did not hand over the login in time');
  } finally {
    toChrome.write(`${JSON.stringify({ id: 2, method: 'Browser.close' })}\0`);
    await withTimeout(exited, QUIT_TIMEOUT_MS, 'quit').catch(() => child.kill('SIGKILL'));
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

// Profiles left by a crash or a forced quit hold a Google login, so they are deleted at the next start.
async function removeLeftoverProfiles(parentDir) {
  const names = await fs.promises.readdir(parentDir).catch(() => []);
  for (const name of names.filter((n) => n.startsWith(PROFILE_PREFIX))) {
    await removeProfile(path.join(parentDir, name)).catch(() => {});
  }
}

// Open Chrome on the provider's login page, wait for the person, and return the provider's cookies.
// waitForPerson({ chromeExited }) resolves to 'done' or 'cancel'; Chrome being quit also counts as done.
async function signInWithChrome({ provider, parentDir, chromePath, waitForPerson }) {
  const profileDir = await fs.promises.mkdtemp(path.join(parentDir, PROFILE_PREFIX));
  try {
    const child = childProcess.spawn(
      chromePath,
      [
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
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
    if (answer === 'cancel') return null;

    const cookies = providerCookies(
      await readProfileCookies(chromePath, profileDir),
      provider.baseUrl,
    );
    if (!cookies.some((c) => isAuthCookie(provider, c.name))) {
      throw new Error(`Chrome was closed before you were signed in to ${provider.displayName}.`);
    }
    return cookies;
  } finally {
    await removeProfile(profileDir);
  }
}

module.exports = {
  findChrome,
  isAuthCookie,
  removeLeftoverProfiles,
  signInWithChrome,
  _test: { chromeCandidates, domainMatches, providerCookies, PROFILE_PREFIX },
};
