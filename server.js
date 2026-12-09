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
// Active Copilot sessions, seen through the hooks. Keyed by the session id when Copilot sends one, else by the folder.
const sessions = new Map(); // key -> { id, cwd, name, startedAt, lastAt, lastTool, prompt }
const SESSION_TTL_MS = 3 * 60 * 60 * 1000; // no hook for 3 hours: assume the session is gone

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


// Matching a finished tool to its permission card. The card text comes from the notification hook and may word the
// tool differently ("Read file: C:\\x\\a.md" vs the tool's path), so try the whole summary, then its last path part.
const norm = (t) => String(t || '').toLowerCase().replace(/[\\/]+/g, '/').replace(/\s+/g, ' ').trim();
function needlesOf(p) {
  const args = describe(p).args;
  const out = new Set();
  const add = (t) => { t = norm(t); if (t.length >= 3) out.add(t.slice(0, 80)); };
  const summary = describe(p).summary;
  add(summary);
  if (args && typeof args === 'object') for (const k of ['path', 'file_path', 'filePath', 'command', 'cmd', 'url']) if (typeof args[k] === 'string') { add(args[k]); add(args[k].split(/[\\/]/).filter(Boolean).pop()); }
  return [...out];
}
const cardMatches = (n, needles) => { const t = norm(`${n.message} ${n.title}`); return needles.some((x) => t.includes(x)); };
// The notification hook reports the folder as \\?\C:\x while tool hooks say C:\x (and may lack a session id), so
// a card belongs to a session if the ids match or the normalised folders do.
const normCwd = (c) => norm(c).replace(/^\/\?\//, '').replace(/\/+$/, '');
const sameSession = (n, key, cwd) => n.sessionId === key || (!!cwd && !!n.cwd && normCwd(n.cwd) === normCwd(cwd));
function dropOlderPermissionCards(key, cwd, before) {
  let n = 0;
  for (let i = notices.length - 1; i >= 0; i--) if (sameSession(notices[i], key, cwd) && isPermissionNotice(notices[i]) && notices[i].createdAt < before) { notices.splice(i, 1); n++; }
  return n > 0;
}
function clearPermissionCards(key, cwd, needles) {
  const mine = notices.filter((n) => sameSession(n, key, cwd) && isPermissionNotice(n));
  // Several cards open and none matches: another tool may still be waiting for the user, so keep them.
  const hit = mine.filter((n) => cardMatches(n, needles));
  // Nothing to match on (tool without a path or command): only safe to guess when exactly one card is open.
  const drop = hit.length ? hit : (!needles.length && mine.length === 1 ? mine : []);
  if (!hit.length && mine.length && process.env.LOG_PAYLOADS) {
    try { fs.appendFileSync(path.join(__dirname, 'hook-payloads.log'), `[unmatched done] needles=${JSON.stringify(needles)} cards=${JSON.stringify(mine.map((n) => n.message))}\n`); } catch {}
  }
  for (const n of drop) notices.splice(notices.indexOf(n), 1);
  return drop.length > 0;
}
const isPermissionNotice = (n) => /permission/i.test(`${n.type} ${n.title}`);

function pruneNotices() {
  const cutoff = Date.now() - NOTICE_TTL_MS;
  for (let i = notices.length - 1; i >= 0; i--) if (notices[i].createdAt < cutoff) notices.splice(i, 1);
}

const sessionKey = (p) => String((p && (p.sessionId || p.session_id || p.conversationId)) || '') || 'cwd:' + ((p && p.cwd) || '');

// Any hook call proves a session is alive. event: start | end | prompt | tool (default).
// Subagents (the task tool) report as sessions of their own and may never send sessionEnd. subagentStop removes them;
// the short tombstone stops a straggling hook call of the finished subagent from adding it back.
const stopped = new Map(); // key -> time its subagent stopped
const TOMBSTONE_MS = 5000;
function touchSession(p, event) {
  if (!p || typeof p !== 'object') return;
  const key = sessionKey(p), now = Date.now();
  if (event === 'subagentstart') return; // nothing to show: the parent session is already listed
  if (event === 'subagentstop') { stopped.set(key, now); if (sessions.delete(key)) broadcast(); return; }
  for (const [k, t] of stopped) if (now - t > TOMBSTONE_MS) stopped.delete(k);
  if (stopped.has(key) && event !== 'start') return;
  if (event === 'end') { if (sessions.delete(key)) broadcast(); return; }
  // A tool finished, so its permission card (if any) was answered by Copilot's assistant or the terminal.
  if (event === 'done') {
    const needles = needlesOf(p);
    if (clearPermissionCards(key, p.cwd, needles)) broadcast();
  }
  let s = sessions.get(key);
  if (!s) { s = { id: key, cwd: '', name: '', startedAt: now, lastAt: now, lastTool: '', prompt: '' }; sessions.set(key, s); }
  s.lastAt = now;
  const comp = p._companion;
  if (comp && Number(comp.hwnd)) { s.hwnd = Number(comp.hwnd); s.chain = String(comp.chain || '').slice(0, 200); }
  if (p.cwd) { s.cwd = String(p.cwd); s.name = s.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || s.cwd; }
  const tool = p.toolName || p.tool_name;
  if (tool) s.lastTool = String(tool);
  if (event === 'prompt') s.prompt = String(p.prompt || p.initialPrompt || p.userPrompt || '').replace(/\s+/g, ' ').slice(0, 120);
  if (event === 'start' && !s.prompt) s.prompt = String(p.initialPrompt || '').replace(/\s+/g, ' ').slice(0, 120);
  broadcast();
}

function sessionList() {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [k, s] of sessions) if (s.lastAt < cutoff) sessions.delete(k);
  const waiting = new Set([...pending.values()].map((e) => sessionKey(e.display.raw)));
  const asking = new Set(notices.filter((n) => n.type === 'question').map((n) => n.sessionId));
  return [...sessions.values()].sort((a, b) => b.lastAt - a.lastAt)
    .map(({ hwnd, chain, ...s }) => ({ ...s, canFocus: process.platform === 'win32' && !!hwnd, waiting: waiting.has(s.id), asking: asking.has(s.id) }));
}

function snapshot() {
  const now = Date.now();
  pruneNotices();
  return {
    now,
    sessions: sessionList(),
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
  return { question, choices, field, questions: allQuestions(a, question, choices, field) };
}
// Every question in the call, so the card can say how many there are and list them all.
function allQuestions(a, question, choices, field) {
  const text = (o) => String((o && (o.question || o.message || o.prompt || o.description || o.title)) || '');
  const out = [];
  if (Array.isArray(a.questions) && a.questions.length) {
    for (const q of a.questions) out.push({ header: String((q && (q.header || q.title)) || ''), question: text(q), choices: optionsOf(q) });
  } else {
    const schema = a.requestedSchema || a.schema || a.inputSchema || a.jsonSchema || a;
    const props = schema && typeof schema.properties === 'object' && schema.properties ? Object.entries(schema.properties) : [];
    if (props.length > 1) {
      for (const [key, p] of props) out.push({ header: String((p && p.title) || key), question: text(p), choices: optionsOf(p) });
    }
  }
  return out.length > 1 ? out : [{ header: field, question, choices }];
}

// Copilot's question tool. A hook cannot hand back an answer, so the tablet only pings you with the question
// and its options and the question is answered in the terminal. The call is let through at once
// (empty output from preToolUse, an approval from permissionRequest) so the terminal asks right away.
let lastAskAt = 0;
function announceAsk(payload, res, via) {
  const d = describe(payload);
  const a = d.args && typeof d.args === 'object' ? d.args : {};
  const { question, choices, field, questions } = extractAsk(a, d.summary);
  const comp = (payload && payload._companion) || {};
  const hwnd = Number(comp.hwnd) || 0, chain = String(comp.chain || '').slice(0, 200);
  const now = Date.now();
  lastAskAt = now;
  // Both hooks fire for one question: show it once.
  const dup = notices.find((n) => n.type === 'question' && n.message === question && now - n.createdAt < 30000);
  if (!dup) {
    // The notification hook may have shown the same question as a plain card: replace it.
    for (let i = notices.length - 1; i >= 0; i--) if (now - notices[i].createdAt < 15000 && notices[i].type === 'elicitation_dialog') notices.splice(i, 1);
    notices.unshift({ id: crypto.randomUUID(), createdAt: now, type: 'question', sessionId: sessionKey(payload), title: questions.length > 1 ? `Copilot asks · ${questions.length} questions` : 'Copilot asks', message: question, choices, field, questions, cwd: d.cwd || '', hwnd, chain, canFocus: process.platform === 'win32' && !!comp.ppid });
    notices.length = Math.min(notices.length, 20);
    broadcast();
  } else if (hwnd && !dup.hwnd) { dup.hwnd = hwnd; dup.chain = chain; broadcast(); }
  json(res, 200, via === 'permission' ? OUTPUT.allow : {});
}

// Bring the terminal window that runs this Copilot session to the front (Windows only). The hook found the
// window handle while its parent processes were alive; here we only focus it.
const FOCUS_PS = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System; using System.Text; using System.Threading; using System.Runtime.InteropServices;
public class CompanionWin {
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder t, int n);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  public static string Title(IntPtr h) { var sb = new StringBuilder(256); GetWindowText(h, sb, 256); return sb.ToString(); }
  public static bool Focus(IntPtr h) {
    ShowWindow(h, IsIconic(h) ? 9 : 5);
    uint pid; uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    uint target = GetWindowThreadProcessId(h, out pid); uint me = GetCurrentThreadId();
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);   // an Alt tap lets us take the foreground
    AttachThreadInput(me, fgThread, true); AttachThreadInput(me, target, true);
    BringWindowToTop(h); SetForegroundWindow(h);
    SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x43); SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, 0x43); // topmost, then normal
    AttachThreadInput(me, fgThread, false); AttachThreadInput(me, target, false);
    Thread.Sleep(150);
    return GetForegroundWindow() == h;
  }
}
"@
$h = [IntPtr][int64]$env:FOCUS_HWND
if (-not [CompanionWin]::IsWindow($h)) { Write-Output 'gone'; exit 0 }
$title = [CompanionWin]::Title($h); $vis = [CompanionWin]::IsWindowVisible($h)
$ok = [CompanionWin]::Focus($h)
if (-not $ok -and $title) { try { $ok = (New-Object -ComObject WScript.Shell).AppActivate($title); Start-Sleep -Milliseconds 150 } catch {} }
Write-Output ("{0}|{1}|{2}" -f $(if ($ok) { 'ok' } else { 'blocked' }), $vis, $title)
`;
function focusWindow(n) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ ok: false, error: 'only supported on Windows' });
    if (!n.hwnd) return resolve({ ok: false, error: 'no window found' + (n.chain ? ' (processes: ' + n.chain + ')' : ' (run "node install.js" again so the hook can look it up)') });
    const { execFile } = require('child_process');
    const enc = Buffer.from(FOCUS_PS, 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc],
      { env: { ...process.env, FOCUS_HWND: String(n.hwnd) }, timeout: 10000, windowsHide: true }, (err, out) => {
        if (err) return resolve({ ok: false, error: String(err.message).slice(0, 120) });
        const o = String(out).trim();
        if (o === 'gone') return resolve({ ok: false, error: 'the window is closed' });
        const [state, vis, ...t] = o.split('|'); const title = t.join('|').slice(0, 60);
        if (state === 'ok') return resolve({ ok: true });
        resolve({ ok: false, error: `Windows blocked the switch (window "${title}"${vis === 'True' ? '' : ', not visible'}; chain: ${n.chain || '?'})` });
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
    touchSession(payload, 'tool');
    return enqueue(payload, res);
  }
  if (req.method === 'POST' && url.pathname === '/ask') {
    const body = await readBody(req);
    let payload; try { payload = JSON.parse(body || '{}'); } catch { payload = { raw: body }; }
    touchSession(payload, 'tool');
    return announceAsk(payload, res, 'pretool');
  }
  if (req.method === 'POST' && url.pathname === '/session') {
    // Activity ping from any hook: keeps the session list on the tablet current.
    const body = await readBody(req);
    let payload; try { payload = JSON.parse(body || '{}'); } catch { payload = {}; }
    const ev = String(payload._event || 'tool');
    touchSession(payload, ev);
    // A new tool is starting (preToolUse), so an older permission card of this session was answered one way or another.
    // The margin keeps parallel tool calls from clearing a card that has only just appeared.
    if (ev === 'tool' && dropOlderPermissionCards(sessionKey(payload), payload.cwd, Date.now() - 2500)) broadcast();
    return json(res, 200, {});
  }
  if (req.method === 'POST' && url.pathname === '/notify') {
    const body = await readBody(req);
    let payload; try { payload = JSON.parse(body || '{}'); } catch { payload = { raw: body }; }
    touchSession(payload, 'tool');
    const n = describeNotice(payload);
    if (n.type === 'elicitation_dialog' && Date.now() - lastAskAt < 15000) return json(res, 200, {});
    notices.unshift({ id: crypto.randomUUID(), createdAt: Date.now(), sessionId: sessionKey(payload), ...n });
    notices.length = Math.min(notices.length, 20);
    broadcast();
    return json(res, 200, {});
  }
  if (req.method === 'POST' && url.pathname === '/done') {
    // The question tool finished (answered or cancelled in the terminal): its card is stale.
    await readBody(req);
    const before = notices.length;
    for (let i = notices.length - 1; i >= 0; i--) if (notices[i].type === 'question' || notices[i].type === 'elicitation_dialog') notices.splice(i, 1);
    if (notices.length !== before) broadcast();
    return json(res, 200, {});
  }
  if (req.method === 'POST' && url.pathname === '/dismiss') {
    let d; try { d = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
    const i = notices.findIndex((n) => n.id === d.id);
    if (i >= 0) { notices.splice(i, 1); broadcast(); }
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/focus') {
    let d; try { d = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
    if (d.sessionId) {
      const s = sessions.get(String(d.sessionId));
      if (!s) return json(res, 404, { ok: false, error: 'unknown session' });
      return json(res, 200, await focusWindow(s.hwnd ? s : { ...s, chain: 'none yet: send a prompt in that session' }));
    }
    const n = notices.find((x) => x.id === d.id);
    if (!n) return json(res, 404, { ok: false, error: 'unknown card' });
    return json(res, 200, await focusWindow(n));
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
