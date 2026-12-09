# Copilot Companion

[![License: MIT](https://img.shields.io/github/license/JeffrySteegmans/copilot-companion)](LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org)
![Platform: Windows](https://img.shields.io/badge/platform-Windows-0078D6?logo=windows&logoColor=white)

A small companion for [GitHub Copilot CLI](https://github.com/features/copilot/cli) that puts its
permission requests, questions and active sessions on a tablet, so you can keep an eye on a long-running
agent without staying at the terminal.

It is a tiny Node server (one runtime dependency, for the QR code) plus Copilot CLI hooks. The hooks send what
Copilot is doing to the server, and the server shows it on a web page you open on the tablet.

- **Approve or decline** permission requests with one tap (see [Behaviour](#behaviour) for how this
  works alongside Copilot's own assisted permissions).
- **See Copilot's questions** with their options and jump to the right terminal window (Windows).
- **See active sessions** on the idle screen, with the last tool and prompt.
- **Works across networks** over USB if the PC and tablet cannot reach each other.

```
Copilot -> hook.js -> server.js (PC) -> tablet page -> your tap -> back to Copilot
```

## Setup (Node 18+ on the PC)

1. Put this folder somewhere permanent, e.g. C:\tools\copilot-tablet
2. Start the server:  `node server.js`
   It prints the tablet URL including your private token. Open that URL on the tablet
   (Fully Kiosk Browser: set it as start URL, keep screen on).
   The first run creates token.txt; hook.js reads the same file.
   A QR code is printed too: scan it with the tablet camera and open the link.
3. Allow the port in Windows Firewall (private networks), default 4777.
4. Install the hooks: `node install.js` (writes ~/.copilot/hooks/tablet-approval.json with the
   right path; Windows: %USERPROFILE%\.copilot\hooks\). Options: `--dry-run` to preview,
   `--uninstall` to remove, `--node-path` to pin the absolute node.exe, `--log` to record raw payloads, `--dir <path>` for another folder.
   copilot-hook.example.json shows the same config if you prefer to copy it by hand.
5. Check that the tablet page says "connected", then start Copilot CLI.

## Tablet over USB (when the PC and tablet are on different networks)

If the PC is on a corporate network and the tablet on a guest network, the tablet cannot reach the PC.
A USB cable works around that, because the traffic never touches Wi-Fi (Android only, tested target: Galaxy Tab A7 Lite).

1. Tablet: Settings > About tablet > Software information, tap Build number 7 times. Then Settings >
   Developer options > turn on USB debugging.
2. PC: unzip Google's Android platform-tools (adb). No installer; add the folder to PATH or use `--adb <path>`.
3. Start `node server.js`, connect the cable, accept "Allow USB debugging?" on the tablet.
4. Run `npm run usb` (or `node usb.js`). It maps the tablet's `localhost:4777` to the PC and prints
   `http://localhost:4777/?t=<token>`. Open that on the tablet (or set it as Fully Kiosk start URL).
5. Unplugging the cable drops the mapping: run `npm run usb` again after replugging.
   `node usb.js --remove` removes it. Uses PORT if you changed it.

The tablet can stay on the guest Wi-Fi or have none; the cable also charges it. It needs the PC to allow USB
data and adb. Locked-down laptops sometimes block both. The server must listen on 0.0.0.0 or 127.0.0.1
(the default is fine); a HOST set to a LAN IP only will not be reachable through the cable.

Fallback: Bluetooth tethering (tablet: Settings > Connections > Mobile Hotspot and Tethering > Bluetooth
tethering; PC: pair, then "Join a Personal Area Network"), then open the PC's address on that link instead
of `localhost`. Less reliable, and some endpoint-security tools object to a second network interface.

## Active sessions list

Under "Nothing waiting for approval" the tablet lists the Copilot sessions it has heard from: folder name,
what it is doing (working / waiting for approval / asking a question / idle), and the last prompt. It is built
from hook calls only: `sessionStart`, `sessionEnd` and `userPromptSubmitted` (`hook.js session start|end|prompt`)
plus a quiet activity ping from the existing `preToolUse` and `postToolUse` hooks. Run `node install.js` again
and restart Copilot to pick up the new hooks. Sessions are keyed by the session id when Copilot sends one,
otherwise by folder (two sessions in one folder then show as one). Subagents (the `task` tool) show up as sessions of their own, so `subagentStop` (`hook.js session subagentstop`) removes them
when they finish; run `node install.js` again and restart Copilot to add that hook. A session that never sends `sessionEnd`
(terminal closed) drops off after 3 hours without activity. Sessions started before the server was running only
appear after their next hook call.

Tap a session in the list to bring its terminal window to the front on the PC (Windows only, same mechanism
as "Focus CLI on PC"). The hook looks up the window on `sessionStart` and caches it per Copilot process in the temp
folder, so a session that started before you installed this needs a new prompt (or a restart) before it can be focused.

## Copilot questions (notification hook)

When Copilot asks you something ("Copilot needs information", with options), the same page shows
the question and its choices in an amber card. It is display only: answer in the terminal, then
tap Dismiss (cards also disappear after 10 minutes). This uses Copilot's `notification` hook, wired
up in copilot-hook.example.json via `hook.js notify`; it never blocks Copilot. The notification payload fields are not fully documented, so if a card shows raw JSON,
check which fields Copilot sends and add them to `describeNotice` in server.js.

## Copilot questions: ping on the tablet, answer in the terminal

When Copilot uses its question tool (`ask_user`), the tablet beeps and shows the question and its options
in an amber card. You answer in the terminal. A hook cannot hand an answer back to Copilot (a denial that
carries the answer is refused by the agent, and an approval does not pass it on), so the tablet is only
the ping.

`hook.js ask` is registered as a `preToolUse` hook and ignores every tool except `ask_user`. For that tool
it returns nothing, and the `permissionRequest` hook returns an approval, so the terminal asks you straight
away instead of after a timeout. Both hooks fire for one question; the tablet shows it once. The card goes
away when the question is answered or cancelled in the terminal (`hook.js done`, registered as `postToolUse`
and `postToolUseFailure`; it only reacts to `ask_user`), when the agent moves on to its next tool request, when
you tap Dismiss, or after 10 minutes. Whether Copilot fires those hooks for `ask_user` is not verified; if the
card stays after you answered, the next tool request still clears it.

**Focus CLI on PC** (Windows only, experimental): when the hook runs it walks up its parent processes to the first
one with a window and sends that window handle to the server (it has to do this while the hook is running,
because its parent shell exits right after). The button brings that window to the front, so you can tap it
on the tablet and then type. It focuses the window, not the tab, so with several
Windows Terminal tabs in one window it may land on the wrong tab. If Windows refuses to switch windows
the taskbar icon may only flash. The button shows the reason when it fails; "no window found" lists the processes the hook walked through.

This relies on details that could not be checked against Copilot's docs: the tool is named `ask_user`
and its arguments contain `question` plus `choices` or a form schema. To verify, set `LOG_PAYLOADS=1`
(`node install.js --log`) and look at `hook-payloads.log`. If names differ, adjust `extractAsk` in
server.js and the regex in hook.js.

## Troubleshooting

If Copilot says a `preToolUse` hook errored and denied a tool call, remove it right away with
`node install.js --uninstall`. Copilot treats a failing `preToolUse` hook as a denial, unlike
`permissionRequest`, which just falls back to the normal prompt. To see the real error, run the
hook command from the config in the same shell Copilot uses. It should print nothing and exit 0.

PowerShell:

    '{"toolName":"view"}' | node C:/path/to/hook.js ask

cmd.exe:

    echo {"toolName":"view"} | node C:/path/to/hook.js ask

(Typing `echo {"toolName":"view"} | ...` in PowerShell is a parse error. That is PowerShell's
quoting, not the hook.)

## Behaviour

- Waits WAIT_SEC (default 40) for your tap, then returns nothing and Copilot shows its
  normal prompt. Keep the hook's timeoutSec above WAIT_SEC.
- Server unreachable, wrong token, any error: nothing is returned, Copilot prompts normally.
  It never approves by accident.
- "Decline and stop agent" sends interrupt:true.
- Several pending requests queue up; the page shows "+N more waiting".
- Optional auto-approve for tools you trust: `AUTO_ALLOW="^(view|glob)$" node server.js`
  (off by default; check the real tool names in a test run first).
- Copilot's own approval (rules, assisted/LLM permissions) always answers first. The permissionRequest
  hook fires before it, so the hook passes straight through and the tablet only shows a notification
  card if Copilot still has to ask you; answer in the terminal. To get tablet Approve/Decline back
  (and be asked before Copilot's assistant), start Copilot with `ASSIST_FIRST=0`.
- Options: PORT, HOST (use a LAN IP instead of 0.0.0.0 to limit exposure), WAIT_SEC, TOKEN.

## Security

Anyone on your network with the token can approve commands. Keep token.txt private, use a
trusted network, and never port-forward this.

## Notes

- Decision format used: {"behavior":"allow"} / {"behavior":"deny","message":...,"interrupt":true}
  per GitHub's permissionRequest docs. HTTP hooks for this event require https, so a small
  command hook (hook.js) is used instead.
- Exact input field names differ between surfaces; the page reads toolName/tool_name and
  toolArgs/tool_input and falls back to showing the raw payload.

## Third-party

node_modules/qrcode-terminal (MIT, v0.12.0) is bundled for the QR code, so no npm install is needed.
