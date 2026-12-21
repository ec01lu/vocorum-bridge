# vocorum-bridge

**TL;DR:** a bridge that puts a firstmate + Pi + Herdr setup onto [vocorum](https://github.com/Xipzer/vocorum), so a firstmate home can be driven from vocorum chat. firstmate is by Kun Chen: [kunchenguid/firstmate](https://github.com/kunchenguid/firstmate).

Pi + firstmate as the engine behind a vocorum category: one category per firstmate home, one channel per project, and one bot that types into the home's live firstmate session the way crew chat does.

It bridges to [vocorum](https://github.com/Xipzer/vocorum), the self-hosted chat hub it runs against.

**Status:** running against a live hub (verified against vocorum 0.2.91), with Kimaki stopped. Rollback is one command (see [Roll back to Kimaki](#roll-back-to-kimaki)).

## Quick start

```sh
bin/install.sh                                   # dependency, config, desktop entry
vocorum bots add vocorum-bridge --guild Home \
  --out ~/.vocorum/vocorum-bridge.env            # one bot key, never Kimaki's
$EDITOR config/config.json                       # your homes
bin/start.sh                                     # or bin/launch.sh for the app window
```

| Command | What it does |
|---|---|
| `bin/install.sh` | `npm install`, copy `config/config.example.json` to `config/config.json`, write and enable the two `systemd --user` units, write `~/.local/share/applications/vocorum-bridge.desktop` |
| `bin/start.sh` / `bin/stop.sh` | start or stop the bridge: `systemctl --user` when the unit is installed, the scrubbed detached process and `.vocorum-bridge.pid` otherwise |
| `bin/launch.sh` | make sure the hub and bridge are up, then open vocorum in a Chrome app window (`--no-open` for headless) |
| `bin/windows-start.sh` | what a Windows taskbar shortcut calls: wait for the WSL user session, ensure both, open the window |
| `bin/status.sh` | hub, bridge and unit states, and where the logs are |
| `node src/cli.js doctor` | print the config, the hub, the guild/owner and the channel layout |
| `node src/cli.js restructure --backup-dir DIR --yes` | the destructive hub restructure (see below) |

## What it does

| Piece | Behaviour |
|---|---|
| Category = a firstmate home | `firstmate`; more homes are more categories (see [Add another home](#add-another-home)) |
| Channels = projects | One `#channel` per line of the home's `data/projects.md`, plus `#firstmate` for the home itself and `#knowledge` for the read-only view |
| Owner message in a channel | Opens a **thread named after the message** (as Kimaki does), then delivers the prompt to the home's live firstmate Pi session through Herdr `agent.prompt`, prefixed with the channel, thread, project and folder. A message in an existing thread steers: a busy run is interrupted with `esc` first |
| Half-typed draft in firstmate's pane | The message is refused with Kimaki's `-# ✗ …` line; nothing is typed over unsent text |
| Replies | Read from the Pi session file and posted as Kimaki's lines: the per-thread banner, one message per model step, `-# ┣ bash _…_` / `◼︎ edit *f* (+1-2)` tool lines, `⨯` failures, `-# ✗` errors, and the `-# *12s ⋅ 31% ⋅ model*` footer. Lines are silent (no pings, no link previews); the footer notifies. Typing pulses every 7 s while a run is open and stops while firstmate waits |
| Activity | A hub that offers `activity-v1` gets a complete set every 10 s: which thread is running, which waits for an answer and which has running workers, with the turn's start time. The Overview working state and the run clock stop depending on footer parsing; an older hub keeps the footer-only state |
| Delivered messages | A hub that asks (`delivery-v1`) gets one answer per person message: `accepted` when firstmate has it (typed or queued), `undelivered` with a one-line reason when it does not (read-only channel, unsent draft in the pane, no permission, an aborted prompt, a thread that no longer exists). A prompt merely held for its turn is answered only once it is typed; held prompts are saved, so a restart holds them again. A message sent while the bridge was down is given again at hello and is taken once herdr and the firstmate pane have been read, not refused; a newer revision of a message that was already typed is answered with the saved outcome, never typed twice. The receipt is saved before it is sent, so a restart answers again instead of running the message twice, and a lost answer is retried |
| Waiting on the owner | A blocked firstmate pane, or a fresh `blocked`/`needs-decision` status line, posts Kimaki's `-# **Question:** … <@owner>` line so Overview shows waiting instead of busy. A `needs-decision` call is a Briefing page instead where the hub has one, see [Talking to a newer hub](#talking-to-a-newer-hub) |
| Bursts and restarts | Several conversations at once are answered one at a time, each in its own thread. The session read position, the queue and the prompts held for their turn are saved, so an answer or a queued prompt written while the bridge was down still arrives |
| Queue | A message ending in `. queue` (or `. q`) waits while a run is open: `-# Queued at position N…`, edited to `-# Queued` and answered with `-# Queued message sent` when it starts. On an idle thread it runs at once, like Kimaki. A hub that offers `delivery` also draws this queue and sends the app's Queue and Fork choices, see [Talking to a newer hub](#talking-to-a-newer-hub); the suffix keeps working beside it |
| Commands | `/abort`, `/queue`, `/clear-queue`, `/btw`, `/context-usage`, `/session-id`, `/verbosity`, guild-registered. `/abort` is what makes the app's "Stop the run" button appear |
| Attachments | Downloaded into the bridge state dir and handed to firstmate as local file paths (`Files: /…`), like Kimaki's `<dataDir>/attachments/<messageId>/` |
| Workers | One read-only thread per worker under its project channel with `⚙` status lines, plus Kimaki-shaped `┣ name **kind**` start and `name finished: kind` lines in the conversation it works for; a message in a worker thread is not sent to the worker |
| Preferences, skills, memories | Shown read-only in `#knowledge` (captain.md, learnings.md, the home's and the user's skill names and descriptions), refreshed when the files change; never copied into a second store |
| Who may drive it | The same rule as Kimaki: guild owner, Administrator, Manage Server or a role named `kimaki`; a role named `no-kimaki` always denies, and other bots need the `kimaki` role. Bot messages and `#knowledge` are never delivered |

The bot does not implement the hub's live reasoning or machine mirror: the reference Kimaki 1.10.0 has no Pi event stream behind them either, so adding them would be drift.

### Talking to a newer hub

After each gateway connection the bridge opts in to the hub's bot protocol with `POST /hub/hello`, naming only what it implements. The hub answers the features it knows, and the bridge uses exactly those: an older hub that knows none, or has no such route, leaves them off and everything else keeps working. Nothing in the bridge requires the newer routes.

When the hub offers `send-once`, every message the bridge posts carries a `nonce` with `enforce_nonce`, so a send whose answer was lost is written once when it is retried (the outbox keeps the first nonce). An older hub, or one that has not answered hello yet, gets the plain body exactly as before.

When the hub offers `delivery-v1`, a person's message that arrives with an `obligation` is answered through `POST /hub/delivery/{id}/ack` with the outcome above. The bridge keeps the last 500 receipts in its state file.

When it offers `activity-v1`, the hello answer carries an `activityEpoch` and the bridge renews its activity set through `PUT /hub/activity` every 10 s until the connection closes. A refused epoch (409) is answered with a fresh hello, not a loop of rejected reports.

When it offers `delivery`, the bridge reports its queue to the hub and the app offers Queue and Fork on a running thread. The hub runs nothing: the bridge keeps holding the queue and says what it is.

- **The list.** `PUT /hub/queues/{thread}` carries the whole list on every change, under a seq taken from a millisecond clock that never repeats, so a restart cannot go backwards. Each item names its Discord message (the hub reads the author and text from it) or, for a `/queue` command, says who and what. At connect, after hello, one `PUT /hub/queues` says every list again, so a queue a restart lost leaves the app too.
- **How each item left.** `delivered`, `removed` (a button, `/clear-queue`, `/abort`, a deleted or edited message) or `dropped`, each with the message it belongs to, so the app shows "Delivered" or "Removed" on the message. A queued message that arrived on an idle thread runs at once and is reported delivered.
- **Sleep.** While the firstmate pane is not reachable the list cannot move; it is reported as asleep for a minute at a time with the reason, and wakes when the pane is back.
- **Queue and Fork.** A message sent as queue waits behind the running turn with Kimaki's acks. A message sent as fork opens a thread of its own under the same channel (`Reusing context from <#thread>`), and its prompt waits for its turn like any prompt of another conversation; it never interrupts the running one, and the hub is told the new thread. Without a choice the old rule holds: a plain message steers, `. queue` waits.
- **The list's buttons.** `queue:remove`, `queue:first`, `queue:retry` and `queue:merge` (`all`, `auto-on`, `auto-off`) arrive as component interactions and are answered with a deferred update, with `outcome` `started` or `gone` when the item had already left. A queued prompt that could not be typed (an unsent draft in the pane) is no longer lost: it stays in the list as undelivered until Retry or Remove. Merge folds the waiting messages into one item that keeps each message as a part; auto-merge does the same to each new message.

When it offers `jobs`, the open turn is one job card in its thread and each running worker is another, through `PUT /hub/jobs/{thread}/{id}`. The turn is `turn` ("Firstmate is working", the last step as the detail); a worker is `worker-<id>` with its name and kind, shown as stalled while it is paused or blocked and closed `done` when it leaves. Each card is repeated as a heartbeat every 15 s and changed when it changes, so the hub's own stall check never fires on a live run. A turn ends `done`, or `failed` with why (stopped, interrupted by a new message, the run's error). After a restart a turn in progress goes on with the same card (its run id is saved), and an open card nothing here works on any more is closed as failed instead of being left to stall.

When it also offers `job-cancel` and `job-cancel-hook`, the turn's card is cancellable and the app's stop on it is `/abort`: the hub saves the request and wakes the bot, the bridge reads `GET /hub/jobs/cancellations` (on each wake, and after connect once the run's card is registered, so a stop asked for while the bridge was down is carried out), matches thread, job and run, presses `esc`, and says `cancelled` on the next PUT only once the firstmate pane has left `working`; only then does it clear the queue, as `/abort` does. If the pane is still working after six seconds, or the run is not one this process holds, the answer is `failed` with the reason, the run keeps its card and the queue stays as it was. Each request is answered once. Nothing is stopped by a request alone: only the registered run, only through the escape key.

When the hub has the Briefing page (`workspace-briefing`), a fresh `needs-decision` status line is published as a Briefing in the conversation thread, the way crew chat shows a call: `PUT /hub/workspace/{thread}/items/status` with `x-ws-kind: briefing` and `x-ws-show: 1`, so the person gets one card that opens the page. The report beside the status (`data/<task>/report.md`) supplies the rows: the first table under a "Decision…" heading with Question, Options (split by `·`) and Recommended columns becomes one item per row with the recommended option marked as the go choice; a call with no such table is one written answer carrying the status line. The page's one Send comes back as a button click, and the bridge types it as one turn into the firstmate session in that thread, in crew chat's words — `About <task>: D1 yes, D2 up-down flats. Left open: D3.` — followed by the hub's own `Workspace status: answers {…}` list. The click is acknowledged only once the turn is typed (or held for its turn), so the hub keeps the answers only when firstmate has them, a refused Send can be sent again, and a Send the hub gives twice is typed once. A call that clears before anyone answered it (answered in the pane or elsewhere), or turns into a plain block, has its page closed, and the same call again is a new page; an answered page stays as the record, and the next call is the page's next version under a Briefing id of its own. The hello does not list this feature, so the bridge asks the hub once per connection by publishing, and a hub that answers "x-ws-kind must be one of html, doc, site" (or has no workspace route) is never asked again until the next connection. A hub with no Briefing, a page it refuses, a conversation that is a channel rather than a thread, and every `blocked` line or blocked pane keep the plain `Question:` line.

A hub that has the thread role line (the hello does not list it; the bridge asks once per connection and a 404 turns it off) gets one `PUT /hub/threads/{thread}/meta` per thread the bridge opens or uses: `Firstmate on the <project> project` (or `Firstmate for the <home> home`, or `Firstmate in <folder>`) for a conversation thread, and `Worker <name> (<kind>)` for a worker thread, with `routine: true` when the worker's kind is a routine, schedule or wake. A thread the bridge makes (a message that opens one, a fork, `/btw`) is set at once; an older thread is read first, and a line a person set from a device is never overwritten (the routine mark is still sent beside it). The title history and the thread's lifecycle need nothing from the bridge.

Every one of these is opt-in and independent: a hub that names none of them (or has no `/hub/hello`) runs the bridge exactly as before, and the tests run against both such a hub and a current one (`VOCORUM_BIN` names the hub build; the feature tests skip themselves on a hub that does not name `job-cancel-hook`).

### Where it cannot match, and says so

| Native Kimaki behaviour | Here |
|---|---|
| Elapsed run clock in Overview | The turn's real start goes with the activity report where the hub takes it (`activity-v1`); on an older hub the state shows without the counter |
| One session per thread, `/resume`, `/fork`, `/fork-subagent`, `/new-session` | firstmate has one live session per home; threads route turns to it, serialised |
| Voice message transcription | an audio file arrives as a file path |
| `!command` runs in the session shell | no user-shell channel over Herdr; the text goes to firstmate |
| OpenCode-only commands (`/model`, `/agent`, `/undo`, `/redo`, `/diff`, `/cwd`, worktrees, `/compact`, `/login`, `/mcp`, `/routines`, dynamic agent/command/skill commands) | not registered; there is no OpenCode catalog behind a Pi session |
| Question and permission cards with buttons | Pi asks nothing over Herdr; firstmate's own blocked status is shown as a question line instead, and a `needs-decision` call as a Briefing page where the hub has one |
| Live text inside a model step, and agent file uploads | no Pi event stream and no Pi tool for them; the step's text lands when the step ends |

The bridge never starts a Pi session in a firstmate home or a project folder; the home's firstmate keeps its single-session lock.

## Requirements

- Node 22.16 or newer (`node --version`).
- A vocorum hub on loopback (this one: `~/apps/vocorum`, state `~/.vocorum`, port 47100, updates off).
- Herdr 0.9 or newer, whose socket `herdr status --json` reports, with the home's firstmate in a pane. The bridge reads Herdr's JSON-RPC socket directly and never drives Herdr lifecycle.
- Google Chrome or Chromium for the app window (optional; the hub works in any browser).

## The bot key

One key per machine, and it is not Kimaki's:

```sh
vocorum bots add vocorum-bridge --guild Home --out ~/.vocorum/vocorum-bridge.env
```

The file is `0600` and holds `KIMAKI_*` names because that is what vocorum writes for any bot; the bridge reads the same names (`KIMAKI_BOT_TOKEN`, `KIMAKI_GATEWAY_APP_ID`, `KIMAKI_GATEWAY_PROXY_URL`). It is read at runtime and never logged. A bot key sees only its servers, so `--guild` matters: without it a bot lands in no server and cannot list anything.

## Configuration

`config/config.json` (copy of `config/config.example.json`):

```json
{
  "hub": {
    "tokenFile": "~/.vocorum/vocorum-bridge.env",
    "guild": "Home",
    "stateDir": null
  },
  "herdr": { "socket": null, "pollMs": 1000 },
  "homes": [
    {
      "name": "firstmate",
      "path": "~/firstmate",
      "firstmateChannel": "firstmate",
      "projectsFile": "data/projects.md",
      "projectsDir": "projects",
      "extraChannels": [
        { "name": "game-dev", "folder": "~/game-dev", "project": false, "moveExisting": true }
      ]
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `hub.tokenFile` | The minted bot env file; `0600` |
| `hub.guild` | Server name or id; one server is chosen when it is the only one the bot sees |
| `hub.stateDir` | Only for a hub whose state is not `~/.vocorum` (tests); used by `restructure` for `vocorum backup` |
| `herdr.socket` | Herdr socket; empty finds it from `HERDR_SOCKET_PATH`, then `herdr status --json` |
| `herdr.pollMs` | How often panes and session files are checked (default 1000) |
| `herdr.reconcileMs` | How often the channel layout is re-checked (default 30000; tests use 1000) |
| `pi.agentDir` | Where the Pi model store is read for the footer's context percentage; empty uses `PI_CODING_AGENT_DIR`, then `~/.pi/agent` |
| `homes[].name` | The category name, and the label in the footer |
| `homes[].machine` | The hub machine this home is (default: the home's name). The category keeps `homes[].name`; the hub itself still reads a category's machine from its name, so when the two differ the hub needs its own machine alias for first messages in a channel to be acknowledged |
| `homes[].path` | The firstmate home; the firstmate pane is the agent pane whose working directory is this path |
| `homes[].projectsFile` | Relative to the home; the source of the project channels |
| `homes[].projectsDir` | Relative to the home; each project's folder is `<projectsDir>/<name>` |
| `homes[].extraChannels` | Channels not in `projects.md`: `project: false` means "name the folder in the prefix, do not treat it as a firstmate project"; `moveExisting` moves an existing channel of that name into the category, history and threads intact |

`#knowledge` is created automatically.

## Restructure

One-time, destructive, and refused without a backup and `--yes`:

```sh
node src/cli.js restructure --dry-run
node src/cli.js restructure --backup-dir ~/.vocorum/backups/pre-bridge --yes
```

It reconciles the category first (creating the category and its channels and moving `moveExisting` channels in), then deletes every channel and category that the bridge does not own, children before parents, and prints each result. A refusal (for example a hub that will not delete its last default channel) is reported, not swallowed. Nothing outside the server is touched. The backup is taken with `vocorum backup`, which is safe while the hub runs.

## Roll back to Kimaki

Kimaki's install, data and bot key are left in place (`~/apps/kimaki`, `~/.vocorum/kimaki-data`, `~/.vocorum/<machine>.env`), so:

```sh
bin/stop.sh                 # stop the bridge
~/apps/kimaki/start.sh      # start Kimaki again
```

Optional, to put the pre-bridge channel layout back:

```sh
vocorum restore ~/.vocorum/backups/pre-bridge
```

Then remove the `vocorum-bridge` bot key if it should not exist: `vocorum bots revoke vocorum-bridge`.

## Backup and restore

`vocorum backup DIR` copies both databases, the config, secrets, the hub's Kimaki data and stored files (hard links on the same disk), consistently while the hub runs. `vocorum restore DIR` puts it back in place, here or on a new machine. Take one before a restructure, an update, or any import.

## Desktop, taskbar and one-click start

The hub and the bridge are two `systemd --user` units, written and enabled by `bin/install.sh`:

| Unit | Runs | Restart |
|---|---|---|
| `vocorum-hub.service` | `bin/hub-run.sh` (scrubbed `env -i`, loopback only, `~/apps/vocorum`) | on failure |
| `vocorum-bridge.service` | `bin/run.sh` (scrubbed `env -i`, reads the bot key at runtime) | on failure |

Enabling them is what makes a WSL session start bring both up; nothing is added to Windows startup, and `systemctl --user disable vocorum-hub vocorum-bridge` turns that off again. The scripts resolve node where this machine keeps it, because systemd's `PATH` has no nvm.

On the Linux side, `bin/install.sh` also writes `~/.local/share/applications/vocorum-bridge.desktop`, which runs `bin/launch.sh`: it makes sure the hub and the bridge are up, then opens `google-chrome --app=http://localhost:47100` with its own profile in `~/.cache/vocorum-bridge/chrome-app`, so it comes up through WSLg as its own window and taskbar entry and never mixes with browsing. This window is the quick view while the hub is open-access; the Windows app is the one that can pair and sign in. No token or one-time link is written to disk or logs (the hub's open local access needs none).

### Install the Windows app

The Windows app is what pairs with the hub and keeps you signed in across restarts (the browser window cannot make a passkey in WSL; see [Sign-in](#sign-in-where-a-passkey-can-and-cannot-be-made)). Installers are built from this hub's own vocorum source, so the app matches the hub:

- From the hub: `vocorum apps publish <dir>` on the hub serves the installers from its setup page to any device with a pairing code.
- Or by hand: the installer is `Vocorum_<version>_x64-setup.exe` with a `SHA256SUMS` beside it, built here or downloaded from the [vocorum release](https://github.com/Xipzer/vocorum/releases) that matches the hub's version. Copy it to Windows (a path such as `\\wsl.localhost\<distro>\home\<user>\firstmate\data\vocorum-app\` opens in Explorer), check the SHA-256, and run it. It installs per user, with no admin rights.

The installer is not code signed, so Windows says "unknown publisher" once: **More info**, then **Run anyway**.

Then pair it: in a WSL terminal run `bin/pair-app.sh`, open the printed `vocorum://pair?...` link on Windows (paste it in the Run dialog or a browser), and confirm in the app. The link is single use and lives 30 minutes, so run it when you are ready; it is never written to disk or logs. Once the app is paired, `vocorum config set localAccess off` is accepted, and every device then needs its own pairing or passkey.

### One-click from a Windows taskbar icon

Windows-to-WSL works even though Linux-to-Windows interop is off: a Windows shortcut runs `wsl.exe`, which starts the WSL session, and `bin/windows-start.sh` waits for the user manager and starts the hub and bridge if they are not running. Windows then opens the app.

1. **Find the distro name.** In PowerShell: `wsl.exe -l -q`.
2. **Copy the starter.** Copy `bin/windows-start.cmd` to Windows (the Desktop, say), open it in Notepad and set `DISTRO` (default `Ubuntu`) and `REPO` (this repository's path inside WSL) at the top.
3. **Pin it.** Right-click the file -> **Pin to taskbar** (or make a shortcut to it first). One click starts WSL if needed, the hub and the bridge, then the Vocorum app. If either service fails, or the app is not installed yet, the window says so and waits for a key instead of closing.

The launcher counts any HTTP answer from the hub as up: a hub that only opens on paired devices answers its unpaired check with 403.

Without the Windows app, the WSLg window is the one the launcher opens (see below); it cannot sign in once every device must pair.

### Herdr key

Add this to `~/.config/herdr/config.toml` to open the same window from a Herdr key (`prefix+v` is free in Herdr's defaults):

```toml
[[keys.command]]
key = "prefix+v"
type = "shell"
command = '"$HOME/firstmate/projects/vocorum-bridge/bin/launch.sh"'
description = "vocorum bridge app"
```

Pressing it again opens another window on the same hub. `launch.sh --no-open` starts the hub and bridge only.

### Use it from Windows Chrome

WSL here uses mirrored networking, so Windows shares `127.0.0.1` with Linux: Windows Chrome can open `http://localhost:47100` directly, with Windows screenshots and files pasted or dropped straight in. Windows cannot start Linux programs here (interop is off), so the hub and bridge must already be running: use a WSL terminal (`bin/launch.sh --no-open`) or the WSL desktop icon first.

1. Open `http://localhost:47100` in **Windows Chrome** (use `localhost`, not `127.0.0.1`: Chrome keeps separate cookies for the two).
2. Chrome menu → **Cast, save and share → Install page as app…** (or the install icon in the address bar). The installed app has its own window and taskbar icon and opens straight to the hub.
3. To keep the servers up after a reboot, start them from WSL (`bin/launch.sh --no-open`) or from the WSL desktop icon; nothing is registered in Windows startup.

## Security

| Property | How |
|---|---|
| Loopback only | The hub listens on `127.0.0.1:47100`; the bridge and the app window use loopback. No port forwarding, no tunnel, no change to vocorum's `localAccess` or `updates` settings |
| Bot key | One per machine, `0600`, read at runtime, never printed or logged; Kimaki's key is never reused |
| Scrubbed start | `env -i` with `HOME`, `USER`, `LANG`, `PATH` only, so a shell API key never reaches the bridge |
| Who may drive firstmate | The guild owner, an Administrator, Manage Server or a role named `kimaki` (as Kimaki); `no-kimaki` denies; `#knowledge` and worker threads are refused; the draft check refuses over half-typed text |
| No second store | Preferences, skills and memories stay in the home; the bridge only mirrors them read-only |
| No Pi in a home | The bridge talks to the existing firstmate pane; it never starts a session in a home or project folder |

The hub's open local access means any program on this computer can read and post as the owner, exactly as before the bridge. That is the hub's setting, not the bridge's; the one-command change is `vocorum config set localAccess off` followed by `vocorum restart`, which then needs a passkey on every device (including the app window). Do not forward the port to other machines.

### Sign-in: where a passkey can and cannot be made

`localAccess off` only works after one of the owner's devices has paired, and the WSLg app window is not such a device: Chrome inside WSL has no platform authenticator (WSL has no Windows Hello and no passkey store), and no Bluetooth for a phone, so `PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()` is false and making a passkey there fails with `NotAllowedError`. A passkey in that window needs a USB security key passed through to WSL. It does work in Windows Chrome on the same hub (`http://localhost:47100`, Windows Hello), and the Vocorum app pairs without a passkey (`vocorum pair <name> --here --app`, needs the app installed). So: pair a device that can make a passkey first, then run `vocorum config set localAccess off`: until then, keep this computer's window open-access and loopback-only (the hub listens on `127.0.0.1` only).

## Add another home

Add a second block to `homes` with the home's `name`, `path`, `projectsFile` and `projectsDir`; start (or restart) the bridge. It creates that category and its channels, and reads that home's own firstmate pane, session, summary and knowledge files. Nothing is shared between homes except the bot key and the hub.

## Tests

```sh
npm test                     # unit tests and the throwaway-hub end-to-end test
npm run test:unit            # pure modules only, no hub
test/lab/run-lab.sh          # real Herdr, isolated lab session, stand-in model
test/lab/fake-pi.mjs         # a real bridge on a scratch hub, answered by a stand-in Pi
KIMAKI_REF=/path/to/kimaki/dist npm test   # the parity oracle, when a copy exists
```

`npm test` starts a throwaway hub (temp `VOCORUM_DIR`, random port) and a stand-in Herdr socket: it covers the layout, a thread per message and its Kimaki name, the prompts, the draft refusal, attachments, the permission gate, the typed lines (text per step, tool lines, edits, failures, errors, footer, no footer after an interrupt), Overview busy/done, the queue acks and delivery, `/abort`, the read-only knowledge view, worker threads and lines, the restructure (including game-dev history surviving the move), the hub's newer bot protocol (`test/hub-*.test.js`: hello, delivery, activity, queue and fork, jobs and the safe stop, the Briefing, thread role lines; run them against a hub built from the hub's source with `VOCORUM_BIN=/path/to/vocorum/bin/vocorum.js`), and `KIMAKI_REF` parity against a real Kimaki copy (`test/parity.test.js`, skipped without it). `test/lab/run-lab.sh` provisions a named non-default Herdr lab session through firstmate's `fm-herdr-lab.sh`, starts Pi there with a stand-in OpenAI-compatible model on loopback and a throwaway agent dir, then proves `agent.read`, the draft check, `agent.prompt` and the session-file reader against real Herdr. It touches no fleet session, no real home and no paid model.

## Troubleshooting

| What you see | What to do |
|---|---|
| `-# ✗ firstmate is not running in herdr right now; this message was not sent` | The home's firstmate pane is not running, or its working directory is not the home path; check `herdr pane list` and the home in `config.json` |
| `-# ✗ firstmate's input line already holds unsent text` | Finish or clear the draft in the pane, then send again |
| `-# ✗ could not read firstmate's input line` | Herdr's `agent.read` failed; check the socket in the log |
| No thread opens for a channel message | The message is a system/reply type, from an author without permission, or empty without files |
| `/abort` says firstmate is not running | The pane is gone; check Herdr as above |
| `the bot is not in any server` | The bot key was minted without a guild; `vocorum bots guilds vocorum-bridge Home` |
| `gateway closed` repeatedly | The hub is down or restarting; the bridge reconnects with backoff and re-reconciles the layout |
| No `#knowledge` updates | The files' stamps did not change, or the channel was deleted; restart the bridge to adopt it again |
| Two windows | Each `launch.sh` opens another Chrome app window on the same hub; close the extra ones |

Logs: `~/.vocorum/vocorum-bridge.log` (bridge), `~/.vocorum/vocorum.log` (hub).
