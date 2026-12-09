// Copilot approval server: holds Copilot permission requests until you tap
// Approve / Decline on the tablet. Zero dependencies, Node 18+.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 4777;
const HOST = process.env.HOST || '0.0.0.0';
const WAIT_SEC = Number(process.env.WAIT_SEC) || 40; // keep below hook timeoutSec
// Optional: tool names that are approved instantly without bothering the tablet.
// Empty by default on purpose. Example: AUTO_ALLOW="^(view|glob|grep)$"
const AUTO_ALLOW = process.env.AUTO_ALLOW ? new RegExp(process.env.AUTO_ALLOW, 'i') : null;

const tokenFile = path.join(__dirname, 'token.txt');
let TOKEN = process.env.TOKEN;
if (!TOKEN) {
  try { TOKEN = fs.readFileSync(tokenFile, 'utf8').trim(); } catch {}
  if (!TOKEN) {
    TOKEN = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(tokenFile, TOKEN);
  }
}
const tokenOk = (t) => {
  const a = Buffer.from(String(t || ''));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const pending = new Map(); // id -> entry
const history = [];        // newest first
const clients = new Set();
const notices = [];        // informational cards (e.g. Copilot questions), newest first
const NOTICE_TTL_MS = 10 * 60 * 1000;

function parseMaybeJson(v) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
}

function describe(p) {
  const tool = p.toolName || p.tool_name || p.tool || 'unknown tool';
  const args = parseMaybeJson(p.toolArgs ?? p.tool_input ?? p.toolInput ?? p.arguments ?? p.input ?? null);
  let summary = '';
  if (typeof args === 'string') summary = args;
  else if (args && typeof args === 'object') {
    summary = args.command || args.cmd || args.path || args.file_path || args.filePath || args.url || '';
  }
  return { tool, summary, args, cwd: p.cwd || '', raw: p };
}

// Turn a Copilot notification payload into a card. Field names are not fully
// documented, so try several and keep the raw payload as a fallback.
function describeNotice(p) {
  const pick = (...keys) => { for (const k of keys) if (typeof p[k] === 'string' && p[k].trim()) return p[k]; return ''; };
  const type = pick('notification_type', 'notificationType', 'type') || 'notification';
  let choices = p.choices || p.options || (p.toolArgs && parseMaybeJson(p.toolArgs).choices) || [];
  choices = Array.isArray(choices) ? choices.map((c) => (typeof c === 'string' ? c : c.label || c.title || JSON.stringify(c))) : [];
  const message = pick('message', 'question', 'prompt', 'body', 'text');
  return { type, title: pick('title') || (type === 'elicitation_dialog' ? 'Copilot needs information' : 'Copilot notification'), message, choices, cwd: p.cwd || '', raw: message ? undefined : p };
}

function pruneNotices() {
  const cutoff = Date.now() - NOTICE_TTL_MS;
  for (let i = notices.length - 1; i >= 0; i--) if (notices[i].createdAt < cutoff) notices.splice(i, 1);
}

function snapshot() {
  const now = Date.now();
  pruneNotices();
  return {
    now,
    notices,
    pending: [...pending.values()].map(({ id, display, createdAt, expiresAt }) => ({ id, display, createdAt, expiresAt })),
    history: history.slice(0, 8),
  };
}
function broadcast() {
  const data = `data: ${JSON.stringify(snapshot())}\n\n`;
  for (const c of clients) c.write(data);
}

function finish(entry, outcome) {
  if (!pending.delete(entry.id)) return false;
  clearTimeout(entry.timer);
  history.unshift({ tool: entry.display.tool, summary: entry.display.summary.slice(0, 120), outcome, at: Date.now() });
  history.length = Math.min(history.length, 30);
  broadcast();
  return true;
}

const OUTPUT = {
  allow: { behavior: 'allow' },
  deny: { behavior: 'deny', message: 'Declined by the user from the tablet.' },
  stop: { behavior: 'deny', message: 'Declined by the user from the tablet. Stop and wait for new instructions.', interrupt: true },
  timeout: {}, // empty output = Copilot falls back to its normal prompt
};

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(b));
  });
}
const json = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};

const isAskTool = (name) => /^ask_?user$/i.test(String(name || ''));

function enqueue(payload, res) {
  const display = describe(payload);
  // Copilot's question tool can reach us as a permission request too: ping the tablet and let it through.
  if (isAskTool(display.tool)) return announceAsk(payload, res, 'permission');
  // The agent moved on to another tool, so any question card is stale.
  for (let i = notices.length - 1; i >= 0; i--) if (notices[i].type === 'question') notices.splice(i, 1);
  if (AUTO_ALLOW && AUTO_ALLOW.test(display.tool)) {
    history.unshift({ tool: display.tool, summary: display.summary.slice(0, 120), outcome: 'auto-allowed', at: Date.now() });
    broadcast();
    return json(res, 200, OUTPUT.allow);
  }
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  const entry = { id, display, createdAt, expiresAt: createdAt + WAIT_SEC * 1000, res };
  entry.timer = setTimeout(() => {
    if (finish(entry, 'expired')) json(res, 200, OUTPUT.timeout);
  }, WAIT_SEC * 1000);
  pending.set(id, entry);
  // Hook process killed / Copilot gave up: drop the card.
  res.on('close', () => { if (!res.writableEnded) finish(entry, 'abandoned'); });
  broadcast();
}

// Copilot's question tool has more than one argument shape. Handle the flat form
// ({question, choices}), a questions array, and a JSON-schema form ({properties: {Name: {enum}}}).
const optLabel = (c) => (typeof c === 'string' ? c : c && (c.label || c.title || c.name || c.value || c.const)) || JSON.stringify(c);
function optionsOf(o) {
  if (!o || typeof o !== 'object') return [];
  let list = o.choices || o.options || o.enum || o.oneOf || o.anyOf || [];
  if (!Array.isArray(list)) return [];
  if (o.enum && Array.isArray(o.enumNames) && o.enumNames.length === o.enum.length) list = o.enumNames;
  const out = list.map((c) => String(optLabel(c)));
  if (!out.length && o.type === 'boolean') return ['Yes', 'No'];
  return out;
}
function extractAsk(a, fallback) {
  const text = (o) => (o && (o.question || o.message || o.prompt || o.description || o.title)) || '';
  let question = String(text(a) || fallback || '(no question text)');
  let choices = optionsOf(a), field = '';
  if (!choices.length && Array.isArray(a.questions)) {
    for (const q of a.questions) {
      const o = optionsOf(q);
      if (o.length) { choices = o; field = String(q.header || q.title || ''); if (!text(a)) question = String(text(q) || question); break; }
    }
  }
  if (!choices.length) {
    const schema = a.requestedSchema || a.schema || a.inputSchema || a.jsonSchema || a;
    const props = schema && typeof schema.properties === 'object' ? schema.properties : null;
    if (props) for (const [key, prop] of Object.entries(props)) {
      const o = optionsOf(prop);
      if (o.length) { choices = o; field = String((prop && prop.title) || key); break; }
    }
  }
  return { question, choices, field };
}

// Copilot's question tool. A hook cannot hand back an answer, so the tablet only pings you with the question
// and its options and the question is answered in the terminal. The call is let through at once
// (empty output from preToolUse, an approval from permissionRequest) so the terminal asks right away.
let lastAskAt = 0;
function announceAsk(payload, res, via) {
  const d = describe(payload);
  const a = d.args && typeof d.args === 'object' ? d.args : {};
  const { question, choices, field } = extractAsk(a, d.summary);
  const pid = Number(payload && payload._companion && payload._companion.ppid) || 0;
  const now = Date.now();
  lastAskAt = now;
  // Both hooks fire for one question: show it once.
  const dup = notices.find((n) => n.type === 'question' && n.message === question && now - n.createdAt < 30000);
  if (!dup) {
    // The notification hook may have shown the same question as a plain card: replace it.
    for (let i = notices.length - 1; i >= 0; i--) if (now - notices[i].createdAt < 15000 && notices[i].type === 'elicitation_dialog') notices.splice(i, 1);
    notices.unshift({ id: crypto.randomUUID(), createdAt: now, type: 'question', title: 'Copilot asks', message: question, choices, field, cwd: d.cwd || '', pid, canFocus: process.platform === 'win32' && pid > 0 });
    notices.length = Math.min(notices.length, 20);
    broadcast();
  } else if (pid && !dup.pid) { dup.pid = pid; dup.canFocus = process.platform === 'win32'; broadcast(); }
  json(res, 200, via === 'permission' ? OUTPUT.allow : {});
}

// Bring the terminal window that runs this Copilot session to the front (Windows only). Walks up the process
// tree from the hook's parent until it finds a process with a window, then focuses that window.
const FOCUS_PS = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System; using System.Runtime.InteropServices;
public class CompanionWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
}
"@
$p = [int]$env:FOCUS_PID; $h = [IntPtr]::Zero
for ($i = 0; $i -lt 15 -and $p -gt 0; $i++) {
  $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
  if ($proc -and $proc.MainWindowHandle -ne 0) { $h = $proc.MainWindowHandle; break }
  $c = Get-CimInstance Win32_Process -Filter "ProcessId=$p" -ErrorAction SilentlyContinue
  if (-not $c) { break }
  $p = [int]$c.ParentProcessId
}
if ($h -eq [IntPtr]::Zero) { Write-Output 'nowindow'; exit 0 }
if ([CompanionWin]::IsIconic($h)) { [void][CompanionWin]::ShowWindow($h, 9) }
[CompanionWin]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [CompanionWin]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
[void][CompanionWin]::SetForegroundWindow($h)
Write-Output 'ok'
`;
function focusWindow(pid) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ ok: false, error: 'only supported on Windows' });
    const { execFile } = require('child_process');
    const enc = Buffer.from(FOCUS_PS, 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc],
      { env: { ...process.env, FOCUS_PID: String(pid) }, timeout: 10000, windowsHide: true }, (err, out) => {
        if (err) return resolve({ ok: false, error: String(err.message).slice(0, 120) });
        resolve(String(out).includes('ok') ? { ok: true } : { ok: false, error: 'no window found' });
      });
  });
}

const page = fs.readFileSync(path.join(__dirname, 'index.html'));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const t = req.headers['x-token'] || url.searchParams.get('t');

  if (url.pathname === '/health') return json(res, 200, { ok: true });
  if (!tokenOk(t)) return json(res, 401, { error: 'bad token' });

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(page);
  }
  if (req.method === 'GET' && url.pathname === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clients.delete(res); clearInterval(ping); });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/hook') {
    const body = await readBody(req);
    let payload; try { payload = JSON.parse(body || '{}'); } catch { payload = { raw: body }; }
    return enqueue(payload, res);
  }
  if (req.method === 'POST' && url.pathname === '/ask') {
    const body = await readBody(req);
    let payload; try { payload = JSON.parse(body || '{}'); } catch { payload = { raw: body }; }
    return announceAsk(payload, res, 'pretool');
  }
  if (req.method === 'POST' && url.pathname === '/notify') {
    const body = await readBody(req);
    let payload; try { payload = JSON.parse(body || '{}'); } catch { payload = { raw: body }; }
    const n = describeNotice(payload);
    if (n.type === 'elicitation_dialog' && Date.now() - lastAskAt < 15000) return json(res, 200, {});
    notices.unshift({ id: crypto.randomUUID(), createdAt: Date.now(), ...n });
    notices.length = Math.min(notices.length, 20);
    broadcast();
    return json(res, 200, {});
  }
  if (req.method === 'POST' && url.pathname === '/dismiss') {
    let d; try { d = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
    const i = notices.findIndex((n) => n.id === d.id);
    if (i >= 0) { notices.splice(i, 1); broadcast(); }
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/test') {
    // Fake request so you can try the tablet without Copilot.
    const dummy = { writeHead() {}, end() {}, on() {}, writableEnded: false };
    if (url.searchParams.get('kind') === 'question') {
      announceAsk({ toolName: 'ask_user', toolArgs: {
        question: 'Q1 (High, PO): an aborted test measurement is already sent today, but with the production heat. Should this story change that?',
        choices: ['Yes, change to 99999999 with start = test start time', 'No, keep it as is'], allow_freeform: true } }, dummy, 'pretool');
      return json(res, 200, { ok: true });
    }
    enqueue({ toolName: 'bash', toolArgs: { command: 'git push origin main --force' }, cwd: 'C:/src/demo' }, dummy);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/focus') {
    let d; try { d = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
    const n = notices.find((x) => x.id === d.id);
    if (!n || !n.pid) return json(res, 404, { ok: false, error: 'unknown card' });
    return json(res, 200, await focusWindow(n.pid));
  }
  if (req.method === 'POST' && url.pathname === '/decide') {
    let d; try { d = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
    const entry = pending.get(d.id);
    if (!entry || !OUTPUT[d.action] || d.action === 'timeout') return json(res, 404, { error: 'unknown or expired request' });
    const outcome = d.action === 'allow' ? 'approved' : d.action === 'stop' ? 'declined + stopped' : 'declined';
    if (finish(entry, outcome)) json(entry.res, 200, OUTPUT[d.action]);
    return json(res, 200, { ok: true });
  }
  json(res, 404, { error: 'not found' });
});

server.listen(PORT, HOST, () => {
  const { networkInterfaces } = require('os');
  const ips = Object.values(networkInterfaces()).flat().filter((i) => i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log('Copilot tablet approval server running.');
  for (const ip of ips) console.log(`  Open on tablet: http://${ip}:${PORT}/?t=${TOKEN}`);
  // Prefer a typical home-LAN address for the QR code.
  const lan = ips.find((ip) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) || ips[0];
  if (lan) {
    try {
      console.log(`\nScan with the tablet camera (${lan}):\n`);
      require('qrcode-terminal').generate(`http://${lan}:${PORT}/?t=${TOKEN}`, { small: true });
    } catch { console.log('(QR code unavailable: qrcode-terminal folder missing)'); }
  }
  console.log(`  Waits ${WAIT_SEC}s per request, then falls back to Copilot's normal prompt.`);
});
