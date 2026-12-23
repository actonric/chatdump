const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  findChrome,
  isAuthCookie,
  removeLeftoverProfiles,
  _test: { domainMatches, providerCookies, PROFILE_PREFIX },
} = require('../src/chrome-login');
const { reloginWithChrome } = require('../src/account-relogin');

const PROVIDER = {
  name: 'openai',
  displayName: 'ChatGPT',
  baseUrl: 'https://chatgpt.com',
  cookieName: 'session-token',
  cookiePrefix: true,
};

const chromeCookie = (overrides) => ({
  name: 'session-token',
  value: 'v',
  domain: '.chatgpt.com',
  path: '/',
  expires: 1800000000,
  session: false,
  secure: true,
  httpOnly: true,
  ...overrides,
});

test('findChrome returns the first installed Chrome, or null', () => {
  const env = { ProgramFiles: 'C:\\PF', LOCALAPPDATA: 'C:\\L' };
  const perUser = 'C:\\L\\Google\\Chrome\\Application\\chrome.exe';
  assert.equal(findChrome({ platform: 'win32', env, exists: (p) => p === perUser }), perUser);
  assert.match(
    findChrome({ platform: 'darwin', home: '/Users/me', exists: (p) => p.startsWith('/Users') }),
    /^\/Users\/me\/Applications\/Google Chrome\.app/,
  );
  assert.equal(findChrome({ platform: 'darwin', home: '/x', exists: () => false }), null);
});

test('domainMatches follows cookie domain rules', () => {
  assert.ok(domainMatches('.chatgpt.com', 'chatgpt.com'));
  assert.ok(domainMatches('chatgpt.com', 'chatgpt.com'));
  assert.ok(domainMatches('.google.com', 'gemini.google.com'));
  assert.ok(!domainMatches('google.com', 'gemini.google.com'));
  assert.ok(!domainMatches('.notchatgpt.com', 'chatgpt.com'));
  assert.ok(!domainMatches('.chatgpt.com', 'notchatgpt.com'));
});

test('providerCookies keeps only the provider and leaves Google and Cloudflare cookies behind', () => {
  const kept = providerCookies(
    [
      chromeCookie(),
      chromeCookie({ name: 'SID', domain: '.google.com' }),
      chromeCookie({ name: 'cf_clearance' }),
      chromeCookie({ name: '__cf_bm' }),
      chromeCookie({ name: '_cfuvid' }),
      chromeCookie({ name: 'embedded', partitionKey: { topLevelSite: 'https://x.com' } }),
    ],
    PROVIDER.baseUrl,
  );
  assert.deepEqual(
    kept.map((c) => c.name),
    ['session-token'],
  );
});

test('providerCookies sets a domain and an expiry only when the cookie has one', () => {
  const [wide, hostOnly] = providerCookies(
    [
      chromeCookie({ sameSite: 'None' }),
      chromeCookie({ name: '__Host-csrf', domain: 'chatgpt.com', session: true, expires: -1 }),
    ],
    PROVIDER.baseUrl,
  );
  assert.equal(wide.domain, '.chatgpt.com');
  assert.equal(wide.expirationDate, 1800000000);
  assert.equal(wide.sameSite, 'no_restriction');
  assert.ok(!('domain' in hostOnly));
  assert.ok(!('expirationDate' in hostOnly));
  assert.equal(hostOnly.url, 'https://chatgpt.com/');
});

test('isAuthCookie accepts split cookies only for providers that split them', () => {
  assert.ok(isAuthCookie(PROVIDER, 'session-token.1'));
  assert.ok(!isAuthCookie({ cookieName: 'sessionKey' }, 'sessionKeyLC'));
});

test('removeLeftoverProfiles deletes only Chrome sign-in profiles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdump-test-'));
  fs.mkdirSync(path.join(dir, `${PROFILE_PREFIX}abc`, 'Default'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'Partitions'));
  await removeLeftoverProfiles(dir);
  assert.deepEqual(fs.readdirSync(dir), ['Partitions']);
  await removeLeftoverProfiles(path.join(dir, 'missing'));
  fs.rmSync(dir, { recursive: true });
});

function jar(names) {
  const cookies = names.map((name) => ({ name, value: 'v', domain: '.chatgpt.com', path: '/' }));
  return {
    names: () => cookies.map((c) => c.name),
    cookies: {
      get: async () => [...cookies],
      set: async (c) => cookies.push(c),
      remove: async (_url, name) =>
        cookies.splice(
          cookies.findIndex((c) => c.name === name),
          1,
        ),
      flushStore: async () => {},
    },
  };
}

function relogin(email, openChromeLogin) {
  const target = jar(['session-token.0', 'session-token.1', 'other']);
  const updates = [];
  const deps = {
    openChromeLogin:
      openChromeLogin || (async () => ({ session: jar(['session-token.0']), info: { email } })),
    getSession: () => target,
    updateAccount: (id, update) => updates.push({ id, update }),
    onAccountsChanged: () => {},
  };
  const account = { id: 'openai:me@example.com', email: 'me@example.com' };
  return reloginWithChrome(account, PROVIDER, deps).then((result) => ({ result, target, updates }));
}

test('reloginWithChrome replaces the old login and clears the error', async () => {
  const { result, target, updates } = await relogin('Me@example.com');
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(target.names(), ['other', 'session-token.0']);
  assert.equal(updates[0].update.status, 'ok');
  assert.equal(updates[0].update.lastError, null);
});

test('reloginWithChrome keeps the old login when someone else signed in', async () => {
  const { result, target, updates } = await relogin('other@example.com');
  assert.equal(result.ok, false);
  assert.match(result.error, /signed in as other@example\.com/);
  assert.equal(target.names().length, 3);
  assert.equal(updates.length, 0);
});

test('reloginWithChrome keeps the old login when the sign-in fails', async () => {
  const { result, target } = await relogin('', async () => {
    throw new Error('no');
  });
  assert.deepEqual(result, { ok: false, error: 'no' });
  assert.equal(target.names().length, 3);
});
