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
4. Copy copilot-hook.example.json to ~/.copilot/hooks/tablet-approval.json
   (Windows: %USERPROFILE%\.copilot\hooks\) and fix the path to hook.js.
   Use forward slashes and avoid spaces in the path.
5. Tap "send test" on the tablet to check the page, then start Copilot CLI.

## Copilot questions (notification hook)

When Copilot asks you something ("Copilot needs information", with options), the same page shows
the question and its choices in an amber card. It is display only: answer in the terminal, then
tap Dismiss (cards also disappear after 10 minutes). This uses Copilot's `notification` hook, wired
up in copilot-hook.example.json via `hook.js notify`; it never blocks Copilot. Tap "test question"
to preview. The notification payload fields are not fully documented, so if a card shows raw JSON,
check which fields Copilot sends and add them to `describeNotice` in server.js.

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
