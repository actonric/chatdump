// The Electron half of Chrome sign-in (see chrome-login.js): the small window that waits beside Chrome, and
// the check that the login works here before anything is stored.

const { app, BrowserWindow, screen, session } = require('electron');
const { findChrome, removeLeftoverProfiles, signInWithChrome } = require('./chrome-login');

const CANCELLED = 'Chrome sign-in cancelled';
let inProgress = false;

function isChromeLoginAvailable(provider) {
  return Boolean(provider?.chromeLogin) && findChrome() !== null;
}

function waitWindowHtml(provider) {
  const quit = process.platform === 'darwin' ? 'quit that Chrome (⌘Q)' : 'close that Chrome window';
  return `<!doctype html><meta charset="utf-8"><title>Sign in with Chrome</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 13px system-ui, sans-serif; margin: 16px; line-height: 1.45; }
  p { margin: 0 0 14px; }
  a { display: inline-block; padding: 6px 14px; border-radius: 6px; text-decoration: none;
      border: 1px solid #8886; color: inherit; margin-right: 8px; }
  a.done { background: #2563eb; border-color: #2563eb; color: #fff; }
</style>
<p>Sign in to <b>${provider.displayName}</b> in the Chrome window that just opened. When you can see your
chats, click the button below or ${quit}.</p>
<p>This Chrome is only for chatdump. Extensions you add to it, such as a password manager, stay installed.</p>
<a class="done" href="https://chatdump.invalid/done">I’ve signed in</a>
<a href="https://chatdump.invalid/cancel">Cancel</a>`;
}

// Closing this window cancels. Chrome quitting closes it.
function waitForPerson(provider, { chromeExited }) {
  return new Promise((resolve) => {
    const width = 380;
    const height = 250;
    const area = screen.getPrimaryDisplay().workArea;
    const win = new BrowserWindow({
      width,
      height,
      x: area.x + area.width - width - 24,
      y: area.y + area.height - height - 24,
      title: 'Sign in with Chrome',
      alwaysOnTop: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      autoHideMenuBar: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    const finish = (answer) => {
      resolve(answer);
      if (!win.isDestroyed()) win.destroy();
    };
    win.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      finish(new URL(url).pathname === '/done' ? 'done' : 'cancel');
    });
    win.on('closed', () => resolve('cancel'));
    chromeExited.then(
      () => finish('done'),
      () => finish('cancel'),
    );
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(waitWindowHtml(provider))}`);
  });
}

// Sign in through Chrome. Resolves to { session, info }, where session is a temporary in-memory one that
// holds the login and info says whose it is. Rejects with CANCELLED, or with a message to show.
async function openChromeLogin(provider) {
  if (inProgress) throw new Error('A Chrome sign-in is already open.');
  const chromePath = findChrome();
  if (!chromePath) throw new Error('Google Chrome was not found on this computer.');

  inProgress = true;
  try {
    const cookies = await signInWithChrome({
      provider,
      chromePath,
      parentDir: app.getPath('userData'),
      waitForPerson: (state) => waitForPerson(provider, state),
    });
    if (!cookies) throw new Error(CANCELLED);

    const ses = session.fromPartition(`temp:chrome-login-${Date.now()}`);
    for (const cookie of cookies) {
      await ses.cookies.set(cookie).catch((e) => {
        console.log(`[chrome-login] Cookie ${cookie.name} was refused: ${e.message}`);
      });
    }

    // The service may refuse a login that has moved to another browser, so try it before storing it.
    let info = null;
    let reason = '';
    try {
      info = await provider.getAccountInfo(ses);
    } catch (e) {
      reason = ` (${e.message.slice(0, 120)})`;
    }
    if (!info?.email) {
      throw new Error(
        `You signed in, but ${provider.displayName} did not accept that login in chatdump${reason}.`,
      );
    }
    return { session: ses, info };
  } finally {
    inProgress = false;
  }
}

// Not while a sign-in is open: its profile is in use.
async function cleanUpChromeLogins() {
  if (!inProgress) await removeLeftoverProfiles(app.getPath('userData'));
}

module.exports = { CANCELLED, cleanUpChromeLogins, isChromeLoginAvailable, openChromeLogin };
