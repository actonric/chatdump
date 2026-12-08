// Sources that read files on this computer instead of logging in to a website (Codex). Each gets an account
// in the menu as soon as its files exist, unless the person removed that account.

const REMOVED_KEY = 'localSourcesRemoved';

function removedSources(store) {
  const list = store.get(REMOVED_KEY);
  return Array.isArray(list) ? list : [];
}

function setRemoved(store, providerName, removed) {
  const others = removedSources(store).filter((n) => n !== providerName);
  store.set(REMOVED_KEY, removed ? [...others, providerName] : others);
}

function localAccountEntry(provider) {
  const info = provider.localAccount?.();
  if (!info) return null;
  return { ...info, provider: provider.name, status: 'ok', lastError: null };
}

// Adds a missing account for every local source found here. Returns the ids it added.
function ensureLocalAccounts({ providers, getAccounts, upsertAccount, store }) {
  const removed = removedSources(store);
  const have = new Set(getAccounts().map((a) => a.id));
  const added = [];
  for (const provider of providers) {
    if (!provider.local || removed.includes(provider.name)) continue;
    const entry = localAccountEntry(provider);
    if (!entry || have.has(entry.id)) continue;
    upsertAccount(entry);
    added.push(entry.id);
  }
  return added;
}

module.exports = {
  ensureLocalAccounts,
  localAccountEntry,
  removedSources,
  setRemoved,
};
