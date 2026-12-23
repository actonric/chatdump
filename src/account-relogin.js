// Put a login made in Chrome into an account that already exists. Deps are injected, as in account-add.js.
// The account's old login is only replaced once the new one is known to work and to be the same person's.

const { copyProviderCookies } = require('./account-add');
const { isAuthCookie } = require('./chrome-login');

// Never throws: returns { ok: true } or { ok: false, error }.
async function reloginWithChrome(account, provider, deps) {
  const logger = deps.logger || (() => {});
  try {
    const { session: tempSes, info } = await deps.openChromeLogin(provider);
    if (account.email && info.email.toLowerCase() !== account.email.toLowerCase()) {
      return {
        ok: false,
        error: `You signed in as ${info.email}, but this account is ${account.email}. Nothing was changed.`,
      };
    }

    const url = provider.baseUrl;
    const cookies = await tempSes.cookies.get({ url });
    const target = deps.getSession(account.id);
    // A split cookie (.0, .1) can have fewer parts than the old one, so clear the old parts first.
    for (const old of await target.cookies.get({ url })) {
      if (isAuthCookie(provider, old.name)) await target.cookies.remove(url, old.name);
    }
    await copyProviderCookies(cookies, target, account.id, logger);
    const saved = await target.cookies.get({ url });
    if (!saved.some((c) => isAuthCookie(provider, c.name))) {
      return { ok: false, error: 'The new login could not be saved.' };
    }
    await target.cookies.flushStore();

    deps.updateAccount(account.id, { ...info, status: 'ok', lastError: null });
    deps.onAccountsChanged();
    return { ok: true };
  } catch (e) {
    logger(`[account] Chrome sign-in failed for ${account.id}: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

module.exports = { reloginWithChrome };
