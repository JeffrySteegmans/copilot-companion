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
//        hook.js ask        -> preToolUse hook: only acts on the question tool, pings the tablet (never blocks)
const mode = process.argv[2];
const notify = mode === 'notify';
const ask = mode === 'ask';
const url = new URL(process.env.APPROVAL_URL || 'http://127.0.0.1:4777/hook');
if (notify) url.pathname = '/notify';
if (ask) url.pathname = '/ask';
let token = process.env.APPROVAL_TOKEN;
if (!token) { try { token = fs.readFileSync(path.join(__dirname, 'token.txt'), 'utf8').trim(); } catch {} }
const waitMs = notify ? 3000 : ((Number(process.env.WAIT_SEC) || 40) + 10) * 1000;

// Windows only: walk up from our parent process to the first process that owns a window.
// Returns { hwnd, chain } where chain is the process names visited (shown if no window is found).
const WINDOW_PS = `
$ErrorActionPreference = 'SilentlyContinue'
$all = @{}; Get-CimInstance Win32_Process | ForEach-Object { $all[[int]$_.ProcessId] = $_ }
$p = [int]$env:CHAIN_PID; $names = @(); $h = 0
for ($i = 0; $i -lt 20 -and $p -gt 0; $i++) {
  $c = $all[$p]; if (-not $c) { break }
  $names += $c.Name
  $proc = Get-Process -Id $p
  if ($proc -and $proc.MainWindowHandle -ne 0) { $h = [int64]$proc.MainWindowHandle; break }
  $p = [int]$c.ParentProcessId
}
Write-Output ("{0}|{1}" -f $h, ($names -join '>'))
`;
function findWindow() {
  const info = { ppid: process.ppid, hwnd: 0, chain: '' };
  if (process.platform !== 'win32') return info;
  try {
    const enc = Buffer.from(WINDOW_PS, 'utf16le').toString('base64');
    const out = require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc],
      { env: { ...process.env, CHAIN_PID: String(process.ppid) }, timeout: 8000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const [h, chain] = String(out).trim().split('|');
    info.hwnd = Number(h) || 0; info.chain = chain || '';
  } catch {}
  return info;
}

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
  // Tell the server which terminal window this Copilot session runs in, so the tablet can focus it.
  // The window is looked up now, while our parent processes are still alive.
  let body = data || '{}';
  try {
    const o = JSON.parse(body);
    if (o && typeof o === 'object') {
      if (/^ask_?user$/i.test(String(o.toolName || o.tool_name || ''))) o._companion = findWindow();
      body = JSON.stringify(o);
    }
  } catch {}
  req.end(body);
});
