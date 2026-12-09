# Copilot tablet approvals

Shows GitHub Copilot permission requests on a tablet with Approve / Decline buttons.

    Copilot -> hook.js -> server.js (PC) -> tablet page -> your tap -> back to Copilot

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
5. Tap "send test" on the tablet to check the page, then start Copilot CLI.

## Copilot questions (notification hook)

When Copilot asks you something ("Copilot needs information", with options), the same page shows
the question and its choices in an amber card. It is display only: answer in the terminal, then
tap Dismiss (cards also disappear after 10 minutes). This uses Copilot's `notification` hook, wired
up in copilot-hook.example.json via `hook.js notify`; it never blocks Copilot. Tap "test question"
to preview. The notification payload fields are not fully documented, so if a card shows raw JSON,
check which fields Copilot sends and add them to `describeNotice` in server.js.

## Answering Copilot's questions from the tablet (experimental)

`hook.js ask` is registered as a `preToolUse` hook. It ignores every tool except `ask_user`. For
that tool the tablet shows the question with a button per choice, and, when free-form is allowed, an
"Or type your own answer on the PC…" button that hands the question back to the terminal, and a red
**Decline** button that denies the question outright (the agent is told you declined). Your tap makes the hook return
`{"permissionDecision":"deny","permissionDecisionReason":"The user answered ... <answer>"}`, so the
agent receives your answer as the tool result and carries on. No tap within WAIT_SEC: Copilot shows
its normal question in the terminal. When this is active the read-only card from the notification
hook is replaced by the answerable one.

The question is also recognised when it arrives as a permission request (`/hook`), so it never
shows Approve / Decline. A tap is returned as `{"behavior":"deny","message":...}` there.

This relies on details that could not be checked against Copilot's docs: the tool is named
`ask_user`, its args contain `question` / `choices` / `allow_freeform`, and `preToolUse` accepts the
flat output above. To verify, run the server with `LOG_PAYLOADS=1` in the hook's environment
(or edit the hook command to `set LOG_PAYLOADS=1&& node ... hook.js ask`) and look at
`hook-payloads.log`. If names differ, adjust `enqueueAsk` in server.js and the regex in hook.js.
The agent sees the answer as a denied tool call, which models normally handle fine, but it is a
workaround rather than a supported feature.

### Why the CLI says "Denied by preToolUse hook"

Copilot hooks cannot hand back a tool result. Denying the call with the answer in the reason is the
only way to give the agent your tablet answer without the CLI prompting too, and Copilot labels it
"Denied by preToolUse hook". Some models treat that as not coming from you. `hook.js context` is
registered as a `sessionStart` hook and adds a note to the session saying such messages are your
genuine replies. It needs no server. Copilot's hooks reference documents `additionalContext` for
`sessionStart`, but how strongly the model follows the note is not guaranteed. Re-run `node install.js`
and start a new Copilot session to pick it up. If the agent still ignores your answers, put the same
sentence in your `AGENTS.md` or `.github/copilot-instructions.md`.

### Option = allow, Decline = deny

Tapping an option approves the question tool and puts your answer in the reason field
(`permissionDecision: "allow"`, or `behavior: "allow"` on the permission path). The red **Decline**
button sends a real deny. Copilot's docs don't say whether the reason is passed on with an allow, and an
allowed tool still runs, so the CLI may show its own question as well. If it does, answer there (or use
"Or type your own answer on the PC…"). This is untested against a real session.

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
