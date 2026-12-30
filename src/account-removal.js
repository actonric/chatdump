// "Remove Account" sits under the sign-in items, so a stray click must not remove anything: Return and Escape
// both cancel.
async function confirmRemoval(label, { local = false, showMessageBox }) {
  const { response } = await showMessageBox({
    type: 'warning',
    buttons: ['Cancel', 'Remove'],
    defaultId: 0,
    cancelId: 0,
    title: 'Remove account?',
    message: `Remove ${label} from chatdump?`,
    detail: local
      ? 'chatdump will stop saving its chats. Chats already saved are kept.'
      : 'chatdump will sign out of this account, stop saving its chats and reset its settings. ' +
        'Chats already saved are kept.',
  });
  return response === 1;
}

async function removeAccountSafely(account, deps) {
  deps.stopSync(account.id);
  const stopped = await deps.waitForSyncStop(account.id);
  if (stopped === false) {
    const message = 'The sync could not be stopped, so the account was kept.';
    deps.updateAccount(account.id, { status: 'error', lastError: message });
    return { ok: false, error: message };
  }
  try {
    await deps.getSession(account.id).clearStorageData();
  } catch (error) {
    const message = 'The login session could not be cleared, so the account was kept.';
    deps.updateAccount(account.id, { status: 'error', lastError: message });
    deps.logger?.(`[account] Could not clear session for ${account.id}: ${error.message}`);
    return { ok: false, error: message };
  }
  deps.removeAccount(account.id);
  return { ok: true };
}

module.exports = { confirmRemoval, removeAccountSafely };
