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
//        hook.js done       -> postToolUse / postToolUseFailure hook: clears the question card once the question is answered
//        hook.js session subagentstart|subagentstop -> a subagent began / finished (removes it from the session list)
//        hook.js ask        -> preToolUse hook: only acts on the question tool, pings the tablet (never blocks)
const mode = process.argv[2];
const notify = mode === 'notify';
const ask = mode === 'ask';
const done = mode === 'done';
const url = new URL(process.env.APPROVAL_URL || 'http://127.0.0.1:4777/hook');
if (notify) url.pathname = '/notify';
if (ask) url.pathname = '/ask';
if (done) url.pathname = '/done';
let token = process.env.APPROVAL_TOKEN;
if (!token) { try { token = fs.readFileSync(path.join(__dirname, 'token.txt'), 'utf8').trim(); } catch {} }
const sess = mode === 'session'; // sessionStart / sessionEnd / userPromptSubmitted: hook.js session <start|end|prompt>
if (sess) url.pathname = '/session';
let waitMs = (notify || done || sess) ? 3000 : ((Number(process.env.WAIT_SEC) || 40) + 10) * 1000;

// Windows only: find the terminal window this Copilot session runs in. Windows Terminal hosts all its windows in
// one process, so the process's "main window" can be the wrong one. Instead attach to the console of each parent
// process in turn: GetConsoleWindow gives that console's pseudo window, and its root owner is the terminal window
// that really hosts it. Falls back to the first parent process that owns a window.
// Returns { hwnd, chain } where chain is the process names visited (shown if the lookup fails).
const WINDOW_PS = `
$ErrorActionPreference = 'SilentlyContinue'
$cons = $true
try {
Add-Type @"
using System; using System.Runtime.InteropServices;
public class CompanionCon {
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
}
"@
} catch { $cons = $false }
$all = @{}; Get-CimInstance Win32_Process | ForEach-Object { $all[[int]$_.ProcessId] = $_ }
$p = [int]$env:CHAIN_PID; $names = @(); $h = 0; $how = 'none'
for ($i = 0; $i -lt 20 -and $p -gt 0; $i++) {
  $c = $all[$p]; if (-not $c) { break }
  $names += $c.Name
  if ($cons) {
    [void][CompanionCon]::FreeConsole()
    if ([CompanionCon]::AttachConsole([uint32]$p)) {
      $cw = [CompanionCon]::GetConsoleWindow()
      if ($cw -ne [IntPtr]::Zero) {
        $root = [CompanionCon]::GetAncestor($cw, 3); if ($root -eq [IntPtr]::Zero) { $root = $cw }
        $h = [int64]$root; $how = 'console'
      }
      [void][CompanionCon]::FreeConsole()
    }
    if ($h -ne 0) { break }
  }
  $proc = Get-Process -Id $p
  if ($proc -and $proc.MainWindowHandle -ne 0) { $h = [int64]$proc.MainWindowHandle; $how = 'mainwindow'; break }
  $p = [int]$c.ParentProcessId
}
Write-Output ("{0}|{1}:{2}" -f $h, $how, ($names -join '>'))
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

// The window lookup costs a PowerShell start, so cache it per parent process (the Copilot CLI) in the temp folder.
// sessionStart refreshes it; later prompts reuse it.
function cachedWindow(refresh) {
  const file = path.join(require('os').tmpdir(), `copilot-companion-win-${process.ppid}.json`);
  if (!refresh) { try { const c = JSON.parse(fs.readFileSync(file, 'utf8')); if (c && c.hwnd) return c; } catch {} }
  const info = findWindow();
  if (info.hwnd) { try { fs.writeFileSync(file, JSON.stringify(info)); } catch {} }
  return info;
}

// ASSIST_FIRST is on by default (set ASSIST_FIRST=0 to hold requests for the tablet instead): Copilot's own approval (rules, assisted/LLM mode) must answer before we involve the tablet.
// permissionRequest fires BEFORE that flow, so holding the request here would always ask you first.
// Instead pass straight through (empty output); if Copilot still has to ask, the notification hook shows the card.
const assistFirst = !/^(0|false|no|off)$/i.test(process.env.ASSIST_FIRST || '');
const isPermission = !notify && !ask && !done && !sess;
if (assistFirst && isPermission) process.exit(0);

let data = '', pingOnly = false;
process.stdin.on('data', (c) => (data += c));
process.stdin.on('end', () => {
  // LOG_PAYLOADS=1 records what Copilot really sends, to verify field names.
  if (process.env.LOG_PAYLOADS) { try { fs.appendFileSync(path.join(__dirname, 'hook-payloads.log'), `[${mode || 'permission'}] ${data}\n`); } catch {} }
  if (ask || done) {
    let p = {}; try { p = JSON.parse(data || '{}'); } catch {}
    if (!/^ask_?user$/i.test(String(p.toolName || p.tool_name || ''))) {
      // Every other tool: only tell the server this session is alive (never blocks, prints nothing).
      pingOnly = true; url.pathname = '/session'; waitMs = 3000;
    }
  }
  const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-token': token || '' }, timeout: waitMs }, (res) => {
    let b = '';
    res.on('data', (c) => (b += c));
    res.on('end', () => {
      if (!notify && !done && res.statusCode === 200 && b.trim() && b.trim() !== '{}') process.stdout.write(b);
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
      if (/^ask_?user$/i.test(String(o.toolName || o.tool_name || '')) && !pingOnly) o._companion = findWindow();
      if (sess) {
        o._event = process.argv[3] || 'tool';
        // Remember this session's terminal window so tapping the session on the tablet can focus it.
        if (o._event !== 'end' && !/^subagent/.test(o._event)) o._companion = cachedWindow(o._event === 'start');
      }
      else if (pingOnly && done) o._event = 'done'; // a tool finished: any permission card for it is stale
      body = JSON.stringify(o);
    }
  } catch {}
  req.end(body);
});
