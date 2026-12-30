const { app } = require('electron');
const { materializeConversationAssets } = require('./assets');
const {
  store,
  getAccounts,
  getAccount,
  updateAccount,
  getVaultPath,
  getVaultBookmark,
} = require('./store');
const { ensureAuthenticated, getSession } = require('./auth');
const { getProvider } = require('./providers');
const { writeConversation } = require('./writer');
const { writeRawCache } = require('./cache');
const { reparseOutdated } = require('./reparse');
const { loadSyncedList, saveSyncedList } = require('./synced-list');
const { appendLog } = require('./synclog');
const { accountKey, createStandby } = require('./standby');
const { isAuthExpiredError } = require('./providers/request');

// Which machine syncs which account when both the Mac and the PC run chatdump (see standby.js).
let standbyState = null;
function standby() {
  if (!standbyState) standbyState = createStandby({ store });
  return standbyState;
}
function standbyKey(account, provider) {
  return accountKey(provider.subdir, account);
}
function recordStandby(account, provider, result) {
  try {
    standby().recordSync(standbyKey(account, provider), result);
  } catch (e) {
    console.error(`[standby] ${e.message}`);
  }
}
const {
  addProviderFailures,
  partialFailureMessage,
  syncStartLabel,
  syncSummaryMessage,
} = require('./sync-result');

let timeoutId = null;
let schedulerRunning = false;
const syncingAccounts = new Set();
const accountProgress = new Map(); // id -> short progress string
const abortControllers = new Map(); // id -> AbortController for in-flight syncs

// The tray menu. It hears about every sync, also one started from the command line, and once more when the
// sync has ended: the last status of a sync is sent while it still counts as running, so a menu built then
// keeps showing it as syncing.
let syncListener = null;
function setSyncListener(listener) {
  syncListener = listener;
}

function isSyncing(accountId) {
  return syncingAccounts.has(accountId);
}

function getAccountProgress(accountId) {
  return accountProgress.get(accountId) || '';
}

function getSyncingCount() {
  return syncingAccounts.size;
}

function stopSync(accountId) {
  const ac = abortControllers.get(accountId);
  if (ac) ac.abort();
}

function waitForSyncStop(accountId, timeoutMs = 30_000) {
  if (!syncingAccounts.has(accountId)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const check = () => {
      if (!syncingAccounts.has(accountId) || Date.now() - startedAt >= timeoutMs) {
        resolve(!syncingAccounts.has(accountId));
        return;
      }
      setTimeout(check, 50);
    };
    check();
  });
}

function stopAllSyncs() {
  for (const ac of abortControllers.values()) {
    ac.abort();
  }
}

function setProgress(accountId, text) {
  if (text) accountProgress.set(accountId, text);
  else accountProgress.delete(accountId);
}

function getConversationId(conv, provider) {
  if (provider?.getId) {
    const id = provider.getId(conv);
    if (id) return id;
  }
  return conv?.uuid || conv?.conversation_id || conv?.id || 'unknown';
}

function startVaultAccess(accountId) {
  const bookmark = getVaultBookmark(accountId);
  if (!bookmark || typeof app.startAccessingSecurityScopedResource !== 'function') return null;

  try {
    const stopAccessing = app.startAccessingSecurityScopedResource(bookmark);
    return typeof stopAccessing === 'function' ? stopAccessing : null;
  } catch (e) {
    throw new Error(`Vault permission expired; choose the vault folder again (${e.message})`);
  }
}

async function withVaultAccessAsync(accountId, action) {
  const stopAccessing = startVaultAccess(accountId);
  try {
    return await action();
  } finally {
    stopAccessing?.();
  }
}

async function syncAccount(accountId, callerStatus, options = {}) {
  const onStatus = (...status) => {
    callerStatus?.(...status);
    if (syncListener !== callerStatus) syncListener?.(...status);
  };

  if (syncingAccounts.has(accountId)) {
    console.log(`[sync] ${accountId} already syncing, skipping`);
    return;
  }

  const account = getAccount(accountId);
  if (!account) return;

  const provider = getProvider(account.provider);
  if (!provider) return;

  if (account.provider !== 'openai' && (options.sinceDays !== undefined || options.mode)) {
    const msg = 'sinceDays and full sync options are only supported for ChatGPT accounts';
    updateAccount(accountId, { status: 'error', lastError: msg });
    onStatus?.('error', `${provider.displayName}: ${msg}`, accountId);
    return;
  }

  syncingAccounts.add(accountId);
  const abortController = new AbortController();
  abortControllers.set(accountId, abortController);

  // Default sinceDays from account.syncWindowDays for openai sync mode.
  const effectiveOptions = { ...options, signal: abortController.signal };
  if (
    account.provider === 'openai' &&
    (!effectiveOptions.mode || effectiveOptions.mode === 'sync') &&
    effectiveOptions.sinceDays === undefined
  ) {
    effectiveOptions.sinceDays = account.syncWindowDays ?? 30;
  }

  try {
    const vaultPath = getVaultPath(accountId);
    if (!vaultPath) {
      const msg = 'No vault path configured';
      appendLog(accountId, { level: 'error', message: msg });
      updateAccount(accountId, { lastError: msg });
      onStatus?.('error', `${provider.displayName}: ${msg}`, accountId);
      return;
    }

    appendLog(accountId, { level: 'info', message: syncStartLabel(effectiveOptions) });
    updateAccount(accountId, { lastError: null });
    // A local source (Codex) reads files on this computer and has no login.
    if (!provider.local) {
      setProgress(accountId, 'Authenticating…');
      onStatus?.('syncing', `${provider.displayName}: Authenticating...`, accountId);

      try {
        await ensureAuthenticated(account.provider, accountId, {
          interactive: effectiveOptions.interactive ?? false,
        });
      } catch (_e) {
        const msg = 'Login required — session missing or expired';
        appendLog(accountId, { level: 'error', message: msg });
        updateAccount(accountId, { status: 'expired', lastError: msg });
        recordStandby(account, provider, { ok: false, message: msg });
        onStatus?.('error', `${provider.displayName}: ${msg}`, accountId);
        return;
      }
    }

    const ses = provider.local ? null : getSession(accountId);
    try {
      const reparsed = await withVaultAccessAsync(accountId, () =>
        reparseOutdated(vaultPath, provider, account.email || account.id, {
          session: ses,
          signal: abortController.signal,
        }),
      );
      if (reparsed > 0) {
        appendLog(accountId, {
          level: 'info',
          message: `Reparsed ${reparsed} file(s) to parser_version ${provider.parserVersion}`,
        });
      }
    } catch (e) {
      console.error(`[${account.provider}] Reparse failed: ${e.message}`);
      appendLog(accountId, {
        level: 'error',
        message: `Reparse failed: ${e.message}`,
        detail: e.stack || e.message,
      });
    }

    setProgress(accountId, 'Fetching…');
    onStatus?.('syncing', `${provider.displayName}: Fetching...`, accountId);

    const listKey = account.email || account.id;
    const timestamps = await withVaultAccessAsync(accountId, () =>
      loadSyncedList(vaultPath, provider.subdir, listKey, account.timestamps),
    );
    let written = 0;
    let fetched = 0;
    let failedWrites = 0;
    const failureDetails = new Map();

    try {
      let totalConvs = 0;
      let saveCounter = 0;

      const accountKey = account.email || account.id;

      // onConversation callback: write each conversation immediately as it's fetched
      const onConversation = async (conv) => {
        fetched++;
        try {
          await withVaultAccessAsync(accountId, async () => {
            const id = getConversationId(conv, provider);
            if (id && id !== 'unknown') {
              try {
                writeRawCache(vaultPath, provider.subdir, accountKey, id, conv);
              } catch (e) {
                console.error(`[${account.provider}] Cache write failed for ${id}: ${e.message}`);
              }
            }
            const assetPaths = await materializeConversationAssets({
              vaultPath,
              provider,
              accountKey,
              conversation: conv,
              session: ses,
              signal: abortController.signal,
            });
            const md = provider.convertToMarkdown(conv, { assetPaths });
            const filename = provider.makeFilename(conv);
            const changed = writeConversation(vaultPath, provider.subdir, accountKey, filename, md);
            if (changed) written++;
          });
        } catch (e) {
          failedWrites++;
          const convId = getConversationId(conv, provider);
          failureDetails.set(convId, e.message);
          const msg = `Write failed for ${convId}: ${e.message}`;
          appendLog(accountId, { level: 'error', message: msg, detail: e.stack || e.message });
          console.error(`[${account.provider}] ${msg}`);
          throw e;
        }
      };

      const fetchResult = await provider.fetchConversations(
        ses,
        timestamps,
        (current, total, customMsg) => {
          totalConvs = total;
          const shortMsg = customMsg
            ? customMsg
            : total != null
              ? `${current}/${total} (${written} updated)`
              : `${current} processed`;
          setProgress(accountId, shortMsg);
          onStatus?.('syncing', `${provider.displayName}: ${shortMsg}`, accountId);
          saveCounter++;
          if (saveCounter % 25 === 0) {
            updateAccount(accountId, { timestamps });
            appendLog(accountId, {
              level: 'info',
              message: `In progress: ${written} written, ${shortMsg}`,
              written,
              fetched,
            });
          }
        },
        onConversation,
        effectiveOptions,
      );

      const failedConversations = addProviderFailures(failureDetails, fetchResult?.failed);

      if (typeof provider.backupProjects === 'function' && !abortController.signal.aborted) {
        try {
          const projects = await withVaultAccessAsync(accountId, () =>
            provider.backupProjects(ses, {
              vaultPath,
              accountKey,
              signal: abortController.signal,
            }),
          );
          appendLog(accountId, {
            level: projects.skipped.length ? 'error' : 'info',
            message: `Projects: ${projects.projects} saved, ${projects.written} file(s) changed${
              projects.skipped.length ? `; not saved: ${projects.skipped.join('; ')}` : ''
            }`,
          });
        } catch (e) {
          if (abortController.signal.aborted) throw e;
          appendLog(accountId, { level: 'error', message: `Project backup failed: ${e.message}` });
        }
      }

      // Memory, meeting notes, Cowork sessions: one log line per kind; a failure in one does not stop the rest.
      if (typeof provider.backupExtras === 'function' && !abortController.signal.aborted) {
        try {
          const extras = await withVaultAccessAsync(accountId, () =>
            provider.backupExtras(ses, {
              vaultPath,
              accountKey,
              signal: abortController.signal,
            }),
          );
          for (const [kind, r] of Object.entries(extras || {})) {
            appendLog(accountId, {
              level: r.skipped.length ? 'error' : 'info',
              message: `${kind}: ${r.saved} saved, ${r.written} file(s) changed${
                r.skipped.length ? `; not saved: ${r.skipped.join('; ')}` : ''
              }`,
            });
          }
        } catch (e) {
          if (abortController.signal.aborted) throw e;
          appendLog(accountId, { level: 'error', message: `Extra backup failed: ${e.message}` });
        }
      }

      const now = new Date().toISOString();
      const msg = syncSummaryMessage({
        stopped: abortController.signal.aborted,
        written,
        fetched,
        failedConversations,
        totalConvs,
      });

      appendLog(accountId, {
        level: failedConversations ? 'error' : 'info',
        message: msg,
        written,
        fetched,
        failedWrites,
        failedConversations,
      });
      updateAccount(accountId, {
        timestamps,
        lastSyncedAt: now,
        status: failedConversations ? 'partial' : 'ok',
        lastError: partialFailureMessage(failedConversations),
      });
      recordStandby(account, provider, { ok: true, message: msg });

      onStatus?.(
        failedConversations ? 'error' : 'idle',
        `${provider.displayName}: ${msg}`,
        accountId,
      );
    } catch (e) {
      let msg;
      if (abortController.signal.aborted) {
        msg = syncSummaryMessage({ stopped: true, written, fetched });
        appendLog(accountId, {
          level: 'info',
          message: msg,
          written,
          fetched,
          failedWrites,
        });
        updateAccount(accountId, {
          timestamps,
          lastSyncedAt: new Date().toISOString(),
          status: 'ok',
          lastError: null,
        });
        onStatus?.('idle', `${provider.displayName}: ${msg}`, accountId);
      } else if (e.message === 'AUTH_EXPIRED') {
        msg = 'Session expired — re-login needed';
        updateAccount(accountId, { timestamps, status: 'expired', lastError: msg });
        recordStandby(account, provider, { ok: false, message: msg });
        appendLog(accountId, { level: 'error', message: msg, detail: e.stack || e.message });
        onStatus?.('error', `${provider.displayName}: ${msg}`, accountId);
      } else {
        msg = `Sync failed: ${e.message}`;
        updateAccount(accountId, { timestamps, lastError: msg });
        recordStandby(account, provider, { ok: false, message: msg });
        console.error(`[${account.provider}] Sync error:`, e);
        appendLog(accountId, { level: 'error', message: msg, detail: e.stack || e.message });
        onStatus?.('error', `${provider.displayName}: ${msg}`, accountId);
      }
    } finally {
      try {
        await withVaultAccessAsync(accountId, () =>
          saveSyncedList(vaultPath, provider.subdir, listKey, timestamps),
        );
      } catch (e) {
        console.error(
          `[${account.provider}] Could not save the list of synced chats: ${e.message}`,
        );
      }
    }
  } finally {
    syncingAccounts.delete(accountId);
    abortControllers.delete(accountId);
    setProgress(accountId, '');
    syncListener?.('ended', '', accountId);
  }
}

const LOGIN_REQUIRED = 'Login required — session missing or expired';

// On a standby, check the login of an account it skipped, so a lapsed one shows (in the tray, and through
// the machine file in the backup status) before the standby has to take over. A network error leaves the
// result unknown and records nothing.
async function checkSkippedLogin(account, provider, onStatus) {
  if (provider.local || typeof provider.checkLogin !== 'function') return;
  let result;
  try {
    await ensureAuthenticated(account.provider, account.id, { interactive: false });
    await provider.checkLogin(getSession(account.id));
    result = { ok: true, message: 'login ok' };
  } catch (e) {
    if (!isAuthExpiredError(e)) {
      console.error(`[standby] login check for ${account.email} failed: ${e.message}`);
      return;
    }
    result = { ok: false, message: LOGIN_REQUIRED };
    appendLog(account.id, { level: 'error', message: `${LOGIN_REQUIRED} (standby login check)` });
    updateAccount(account.id, { status: 'expired', lastError: LOGIN_REQUIRED });
    onStatus?.('error', `${provider.displayName}: ${LOGIN_REQUIRED}`, account.id);
  }
  try {
    standby().recordLogin(standbyKey(account, provider), result);
  } catch (e) {
    console.error(`[standby] ${e.message}`);
  }
}

async function syncAll(onStatus, options = {}) {
  const { scheduled = false, ...syncOptions } = options;
  const accounts = scheduled ? getAccounts().filter((a) => a.autoSync) : getAccounts();
  for (const account of accounts) {
    // Scheduled runs on a standby machine skip accounts the primary is keeping up; a manual sync always runs.
    if (scheduled) {
      const provider = getProvider(account.provider);
      if (provider) {
        let decision = { sync: true, reason: '' };
        try {
          decision = standby().shouldSync(standbyKey(account, provider));
        } catch (e) {
          console.error(`[standby] ${e.message}`);
        }
        if (!decision.sync) {
          console.log(
            `[standby] skipping ${account.provider} ${account.email}: ${decision.reason}`,
          );
          standby().log({
            account: standbyKey(account, provider),
            event: 'skipped',
            message: decision.reason,
          });
          await checkSkippedLogin(account, provider, onStatus);
          continue;
        }
      }
    }
    await syncAccount(account.id, onStatus, syncOptions);
  }
}

function startScheduler(onStatus) {
  stopScheduler();
  schedulerRunning = true;

  async function runAndScheduleNext() {
    try {
      await syncAll(onStatus, { scheduled: true });
    } finally {
      if (schedulerRunning) {
        // Read fresh each cycle so changes from the menu take effect on the next run.
        const minutes = store.get('syncIntervalMinutes') || 180;
        timeoutId = setTimeout(runAndScheduleNext, minutes * 60 * 1000);
      }
    }
  }

  runAndScheduleNext();
}

function stopScheduler() {
  schedulerRunning = false;
  if (timeoutId) {
    clearTimeout(timeoutId);
    timeoutId = null;
  }
}

module.exports = {
  setSyncListener,
  syncAccount,
  syncAll,
  startScheduler,
  stopScheduler,
  stopSync,
  waitForSyncStop,
  stopAllSyncs,
  isSyncing,
  getAccountProgress,
  getSyncingCount,
};
