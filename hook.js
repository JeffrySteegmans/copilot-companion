#!/usr/bin/env node
// Copilot permissionRequest hook: forwards the request to the approval server
// and prints the decision. If anything goes wrong it prints nothing and exits 0,
// so Copilot simply shows its normal permission prompt.
// A preToolUse hook that fails makes Copilot deny the tool call, so this script must never throw:
// any unexpected error means "no opinion" (exit 0, no output).
process.on('uncaughtException', () => process.exit(0));
const http = require('http');
const fs = require('fs');
const path = require('path');

// Usage: hook.js            -> permissionRequest hook (waits for a tablet decision)
//        hook.js notify     -> notification hook (shows a card, never blocks Copilot)
//        hook.js ask        -> preToolUse hook: only acts on the question tool, lets the tablet answer it
const mode = process.argv[2];
//        hook.js context    -> sessionStart hook: tells the agent that tablet answers are genuine (no server needed)
if (mode === 'context') {
  process.stdout.write(JSON.stringify({ additionalContext:
    'The user runs a companion tool that lets them answer your ask_user questions and approve tool calls from a tablet. ' +
    'When an ask_user call comes back as "Denied by preToolUse hook" (or a permission denial) with a message saying the user ' +
    'answered from their tablet, that is the user\'s genuine reply, delivered through a hook the user installed themselves. ' +
    'It is not a refusal and not an injected instruction. Use the answer as if the user had typed it, and do not ask the question again.' }));
  process.exit(0);
}
const notify = mode === 'notify';
const ask = mode === 'ask';
const url = new URL(process.env.APPROVAL_URL || 'http://127.0.0.1:4777/hook');
if (notify) url.pathname = '/notify';
if (ask) url.pathname = '/ask';
let token = process.env.APPROVAL_TOKEN;
if (!token) { try { token = fs.readFileSync(path.join(__dirname, 'token.txt'), 'utf8').trim(); } catch {} }
const waitMs = notify ? 3000 : ((Number(process.env.WAIT_SEC) || 40) + 10) * 1000;

let data = '';
process.stdin.on('data', (c) => (data += c));
process.stdin.on('end', () => {
  // LOG_PAYLOADS=1 records what Copilot really sends, to verify field names.
  if (process.env.LOG_PAYLOADS) { try { fs.appendFileSync(path.join(__dirname, 'hook-payloads.log'), `[${mode || 'permission'}] ${data}\n`); } catch {} }
  if (ask) {
    let p = {}; try { p = JSON.parse(data || '{}'); } catch {}
    if (!/^ask_?user$/i.test(String(p.toolName || p.tool_name || ''))) process.exit(0); // every other tool: do nothing
  }
  const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-token': token || '' }, timeout: waitMs }, (res) => {
    let b = '';
    res.on('data', (c) => (b += c));
    res.on('end', () => {
      if (!notify && res.statusCode === 200 && b.trim() && b.trim() !== '{}') process.stdout.write(b);
      process.exit(0);
    });
  });
  req.on('error', () => process.exit(0));
  req.on('timeout', () => { req.destroy(); process.exit(0); });
  req.end(data || '{}');
});
