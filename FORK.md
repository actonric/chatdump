# Richard's chatdump fork

This is actonric/chatdump, a fork of combinatrix-ai/chatdump. It saves far more than the official app: every
file and artifact in a chat, Cowork sessions, meetings and memory. It also runs on a Windows PC as a
standby for the Mac. Its saved chats (`~/chatdump`) feed Richard's Drive backup. The backup code is in the
dotfiles repo under `backup/`; its `README.md` describes the whole system.

Read this before changing the fork, building it or installing it on a machine.

## Branches

| Branch | What it holds |
|---|---|
| `main` | Upstream's `main`, unchanged. Remote `upstream` is combinatrix-ai/chatdump. |
| `claude-artifacts` | Upstream-ready: claude.ai artifacts, file edits and widgets saved instead of a "not supported" placeholder. |
| `chatgpt-artifacts` | Upstream-ready: every ChatGPT image (including untyped and older file-service ones) and canvas documents rebuilt in the Markdown. |
| `chat-files` | Builds on both. All other features (list below). **New work goes here.** |
| `actonric-build` | `chat-files` merged in, plus one commit that turns auto-update off (`src/updater.js`, `UPDATES_ENABLED = false`) and points `package.json` publishing at actonric. **Build from here.** |

Workflow: commit on `chat-files`, run the tests, then `git checkout actonric-build && git merge chat-files`,
build, install, and push both branches. No upstream pull request has been opened yet.

Turn auto-update back on only once upstream ships the artifact export. Otherwise the official release would
replace this build, save Claude chats text-only again, and those copies would overwrite the Drive backup.
For the same reason, never open the official app on a machine that runs this fork.

## What the fork adds

All per account, in the vault under `<provider>/<account>/`:

- **Chat files** (`assets/<chat id>/`): uploads, pasted text, images in any format, documents, files the chat
  made (Claude `present_files` and outputs named but never presented; ChatGPT attachments, code-interpreter
  files, canvases with their live text, voice recordings).
- **claude.ai Projects** the account created (`projects/`). Colleagues' shared Projects are left out on purpose.
- **Every claude.ai organization** the login belongs to (any org whose `capabilities` include `chat`), not
  only the active one.
- **Cowork sessions** (`cowork/<session id>/`), which include Claude Code cloud sessions from any repo:
  `events.jsonl.gz` holds every event (one gzip part appended per sync), `session.md` is a readable copy, and
  `state.json` records where the last sync stopped. `src/providers/claude-extras.js`.
- **claude.ai meetings** (`meetings/<date> <title>-<id>.md`): summary, attendees and the full transcript.
- **Memory** (`memory/`): Claude memory per organization; ChatGPT memories and custom instructions
  (`src/providers/openai-extras.js`).
- **ChatGPT archived chats of any age.** Regular ChatGPT chats are fetched when they were started or
  last used inside the sync window (set to 90 days), so new messages in an older chat are saved too.
- **List of saved chats** (`.chatdump/synced/<provider>/<account>.json` in the vault, `src/synced-list.js`): what
  each sync compares against. The settings hold the working copy, which "Remove Account" deletes; this one is used
  when the account is added again, so its recent chats are not all fetched again. The sync window is not kept.
  "Remove Account…" asks first, with Cancel as the default.
- **File names** drop characters macOS refuses (Unicode noncharacters, lone surrogates) and are cut without
  splitting a character (`src/path-utils.js`).
- **Codex threads** (`codex/<machine>/`, `src/providers/codex.js`): the threads the Codex desktop app, its
  Chrome side panel and the CLI keep on this computer, read from `~/.codex` (or `$CODEX_HOME`) with no login.
  The account is named after the machine (`Mac-<host>`), because each computer has its own threads, and is
  added on start whenever `~/.codex/sessions` exists (Add Account… → Codex adds it back after a removal).
  Live threads are `sessions/**/rollout-*.jsonl`, archived ones `archived_sessions/rollout-*.jsonl[.zst]`;
  a thread moves between the two when archived or unarchived, so it is known by id. Titles come from
  `session_index.jsonl` (latest `updated_at` wins). Threads Codex starts on its own (`source.subagent`: the
  approval reviewer and spawned helpers, about 85% of the files) are skipped. The Markdown keeps what the
  person and Codex wrote and tool names; Codex-added blocks (environment, browser state, AGENTS.md) are
  dropped. Pasted files and images go to `assets/<thread id>/`; only files in Codex's own attachments and
  temporary folders are copied, since reading a file elsewhere (Desktop, iCloud) can hang on a macOS privacy
  prompt or a download. A thread is read again only when its file size, time or title changes.
- **Sign in with Chrome** (`src/chrome-login.js`, `chrome-login-ui.js`, `account-relogin.js`): "Re-login with
  Chrome…" on a Claude or ChatGPT account, and "(sign in with Chrome)…" under Add Account. The built-in login
  window cannot do Google sign-in (Google sends the email page back blank) or passkeys. This opens the real
  Chrome on a profile kept only for chatdump (`chrome-profile` in chatdump's app data folder), with no debugging
  switches, and waits for "I've signed in" or for that Chrome to quit. It then opens the profile again, hidden,
  reads the service's cookies over a pipe (not a port, which any program could connect to), checks the login
  works and saves it. The profile stays, so an extension installed in it (LastPass) is there next time, and a
  Google login may stay too. The service's own cookies are deleted after every sign-in, also a cancelled one, so
  two accounts do not mix. Everyday Chrome profiles cannot be used: Chrome 136 and later ignore the debugging
  switches there. Claude's login page would make this Chrome listen for devices on the local network (WebRTC),
  and Little Snitch then asks about each one in chatdump's name, so `quietNetworkArgs` turns that off. Turning
  off Chrome's `MediaRouter` feature does not help (tested 2026-12-30). To start over, quit that Chrome and
  delete `chrome-profile`. Hidden when Chrome is not installed. Continue with email in the built-in window also
  works for personal Claude.
- **Mac/PC standby** (`src/standby.js`, below).

## Service endpoints the fork relies on

None of these are documented; they were found in the web apps' own traffic (December 2026).

claude.ai, with the login's cookies:

- Cowork list: `GET /v1/code/sessions?limit=200&exclude_tags=-` (add `&statuses=archived` for archived ones,
  which are also in the main list; page with `&cursor=` and `next_cursor`). Needs headers
  `anthropic-version: 2023-06-01` and `anthropic-beta: ccr-byoc-2025-07-29`.
- Cowork events: `GET /v1/sessions/<id>/events?limit=1000&after_id=<last id>`, with `has_more` and `last_id`.
  When rendering, skip events with `parent_tool_use_id` (sub-agents), `isSynthetic` or `isMeta` (skill text
  Claude Code adds as the user), and strip `<system-reminder>` blocks.
- Meetings: `/api/organizations/<org>/meetings/history?limit=60&include_archived=true` (`next_cursor`);
  detail `/meetings/history/<uuid>` (`summary_md`, `attendees`); transcript
  `/meetings/history/<uuid>/room_transcript?since=N&revision=0` (`lines` of type speech, chat or screen;
  `next`, `complete`). Skip status `failed` and meetings still running.
- Memory: `/api/organizations/<org>/memory` (`memory` is the text).
- Organizations: `/api/organizations`.

ChatGPT, with the bearer token:

- Memory: `/backend-api/memories?include_memory_entries=true`; custom instructions:
  `/backend-api/user_system_messages`.
- Archived chats: the normal list with `&is_archived=true`.
- The list's `update_time` can be up to about 2 seconds earlier than the chat's own. The fork saves the list's
  value, so an unchanged chat is not fetched again on every sync.
- Reading a chat no longer changes its `update_time`: after 81 chats were fetched on 2026-12-30, the next sync
  On December 31, a specifically approved older-chat fetch plus a one-day work-account sync also left all eleven
  visible sidebar entries in the same order after reload. Removed the account-add warning and menu text
  claiming that every read inevitably reorders ChatGPT; this is a dated observation, not a permanent API promise.
  found nothing changed. The app's menu and its warning when adding ChatGPT still say that it does.
- Files ChatGPT deleted return 404 "File not found", even through the Project link. Voice audio is kept only
  about a month.

## Mac primary, PC standby

The Mac's machine key uses `scutil --get LocalHostName`, matching dotfiles' backup folder. A network hostname
change must not create another heartbeat or make the Mac's own chats look like another machine's. If that
lookup is unavailable, chatdump falls back to the network hostname.

The Mac syncs every account. The PC syncs an account only when no primary machine has synced it for 24 hours,
so backups continue if the Mac is off for weeks, and it stops as soon as the Mac syncs again. Each machine
writes only its own files in the Drive folder `Claude session backups/live/chats/.chatdump/`:
`machines/<machine>.json` (role, and when it last synced each account) and `logs/<machine>.jsonl`. Machine
names are `Mac-<host>` and `PC-<host>`. The dotfiles backup copies an account to Drive only from the machine
that synced it last.

A standby checks the login of each account it skips, with one cheap request per account each run
(`checkLogin` on the claude and openai providers), and records `loginOk`, `loginCheckedAt` and `loginResult`
in its machine file; a lapsed one also marks the account in the tray. A sync on any machine that stops at
"Login required" is recorded there too. The dotfiles backup reads these to warn Richard (`backup/README.md`,
"chatdump health"). On the PC its hourly job also starts chatdump again when it is not running.

On Windows the tray keeps no context menu of its own: a click builds one and pops it up. Replacing an open
tray menu crashed chatdump.exe there, and a sync replaced it on every progress update.

The role is `CHATDUMP_ROLE`, else the `machineRole` setting in `config.json`, else `standby` on Windows and
`primary` elsewhere. A standby that cannot find the Drive folder does not sync. The folder is found from
`CHATDUMP_SHARED_DIR`, `THREADS_BACKUP_DIR`, Google Drive drive letters on Windows, or
`~/Library/CloudStorage/GoogleDrive-*` on the Mac.

## Build and install

Tests: `npm test` (Node's test runner). It passes on the PC too; four macOS-only installer tests skip there.

Mac (Apple silicon, unsigned):

```bash
CSC_IDENTITY_AUTO_DISCOVERY=false SKIP_NOTARIZE=1 npx electron-builder --mac dir --arm64 --publish never
```

Install: quit chatdump, `rm -rf /Applications/chatdump.app`, then
`ditto dist-electron/mac-arm64/chatdump.app /Applications/chatdump.app` and
`xattr -dr com.apple.quarantine /Applications/chatdump.app`. To watch a sync, start it with
`DEBUG=1 /Applications/chatdump.app/Contents/MacOS/chatdump`; `grep skipped` in that output says why a file
was not saved.

It is safe to quit during a sync: what was fetched is kept and the next sync fetches the rest. A chat cut off
mid-download logs one "Write failed … Request aborted" and is saved next time. Little Snitch may ask about
chatdump again after a rebuild, because the build is unsigned.

To check a new build without waiting for the 3-hourly run, use `chatdump sync --account <id>` (ids from
`chatdump list`). On the Mac the menu can be read without opening it:

```bash
osascript -e 'tell application "System Events" to tell process "chatdump" to get name of menu items of menu 1 of menu bar item 1 of menu bar 2'
```

Windows, on the Mac or on the PC itself: `npx electron-builder --win zip --x64 --publish never` gives
`dist-electron/chatdump-<version>-win.zip`. Copy it to the Drive folder `Claude session backups/installers/`
as `chatdump-windows-<commit>.zip` (the version number does not change between fork builds), update the
commit and any new behaviour in `chatdump-windows-README.txt` there, and delete the older zip.
Install steps for the PC are in dotfiles at `backup/windows-standby.md` (set each ChatGPT account's sync
window to 90 days there too).

Local data on the Mac: vault `~/chatdump`; settings `~/Library/Application Support/chatdump/config.json`
(`syncIntervalMinutes` is 180); per-account logs in `~/Library/Application Support/chatdump/logs/`.
Files that failed are retried only when a provider's `parserVersion` goes up.

## Known gaps

Not saved, because the services do not offer them: original claude.ai images (only previews) and documents
(only PDF copies), Cowork output files, Claude computer-use screenshots (only a sandbox path is recorded),
files ChatGPT has deleted, expired code-interpreter files, and voice recordings older than about a month.
Codex: tool output, reasoning and the full rollout files are not copied (about 4.5 GB on the Mac in
December 2026; Codex keeps them in `~/.codex`), nor are files a thread named outside Codex's folders.
Not checked yet: custom GPTs.
