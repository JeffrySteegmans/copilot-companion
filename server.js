// Copilot approval server: holds Copilot permission requests until you tap
// Approve / Decline on the tablet. Zero dependencies, Node 18+.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 4777;
const HOST = process.env.HOST || '0.0.0.0';
const WAIT_SEC = Number(process.env.WAIT_SEC) || 40; // keep below hook timeoutSec
// How a tablet answer is handed to Copilot. 'deny' (default) blocks the question tool and carries the answer in
// the reason, which is the only documented way. 'allow' is an experiment: approve the call and put the answer in
// the reason anyway. It only helps if Copilot passes the reason on, and the CLI will probably still ask.
const ANSWER_MODE = process.env.ANSWER_MODE === 'allow' ? 'allow' : 'deny';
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
  if (entry.display.kind === 'question' && !/^answered/.test(outcome)) lastAskEndAt = Date.now();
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
  // Copilot's question tool can reach us as a permission request too: show it as a question,
  // not as Approve / Decline.
  if (isAskTool(display.tool)) {
    // The preToolUse hook just handed this question back to the terminal: don't ask twice.
    if (Date.now() - lastAskEndAt < 15000) return json(res, 200, OUTPUT.timeout);
    return enqueueAsk(payload, res, 'permission');
  }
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

const isAsk = (e) => e.display.kind === 'question';

// preToolUse for Copilot's question tool: show it with answer buttons, and turn the tap into a
// "deny" whose reason carries the answer, so the agent receives it instead of the terminal prompt.
function enqueueAsk(payload, res, via = 'pretool') {
  const d = describe(payload);
  const a = d.args && typeof d.args === 'object' ? d.args : {};
  const { question, choices, field } = extractAsk(a, d.summary);
  const allowFreeform = a.allow_freeform ?? a.allowFreeform ?? true;
  // The notification hook may have shown the same question as a read-only card: replace it.
  for (let i = notices.length - 1; i >= 0; i--) if (Date.now() - notices[i].createdAt < 15000 && notices[i].type === 'elicitation_dialog') notices.splice(i, 1);
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  const display = { tool: 'ask_user', kind: 'question', summary: question, question, choices, field, allowFreeform: !!allowFreeform, args: a, cwd: d.cwd, raw: payload };
  const entry = { id, display, createdAt, expiresAt: createdAt + WAIT_SEC * 1000, res, via };
  entry.timer = setTimeout(() => { if (finish(entry, 'expired')) json(res, 200, OUTPUT.timeout); }, WAIT_SEC * 1000);
  pending.set(id, entry);
  res.on('close', () => { if (!res.writableEnded) finish(entry, 'abandoned'); });
  lastAskAt = Date.now();
  broadcast();
}
let lastAskAt = 0;
let lastAskEndAt = 0; // last time a question was left to the terminal / expired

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
    return enqueueAsk(payload, res);
  }
  if (req.method === 'POST' && url.pathname === '/notify') {
    const body = await readBody(req);
    let payload; try { payload = JSON.parse(body || '{}'); } catch { payload = { raw: body }; }
    const n = describeNotice(payload);
    if (n.type === 'elicitation_dialog' && (Date.now() - lastAskAt < 15000 || [...pending.values()].some(isAsk))) return json(res, 200, {});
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
      enqueueAsk({ toolName: 'ask_user', toolArgs: {
        question: 'Q1 (High, PO): an aborted test measurement is already sent today, but with the production heat. Should this story change that?',
        choices: ['Yes, change to 99999999 with start = test start time', 'No, keep it as is'], allow_freeform: true } }, dummy);
      return json(res, 200, { ok: true });
    }
    enqueue({ toolName: 'bash', toolArgs: { command: 'git push origin main --force' }, cwd: 'C:/src/demo' }, dummy);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/decide') {
    let d; try { d = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
    const entry = pending.get(d.id);
    if (entry && isAsk(entry) && d.action === 'skip') {
      if (finish(entry, 'left to terminal')) json(entry.res, 200, OUTPUT.timeout);
      return json(res, 200, { ok: true });
    }
    if (entry && isAsk(entry) && d.action === 'answer') {
      let text = String(d.text || '').trim().slice(0, 2000);
      if (text && entry.display.field && entry.display.choices.includes(text)) text = `${entry.display.field}: ${text}`;
      if (!text) return json(res, 400, { error: 'empty answer' });
      const q = String(entry.display.question || '').replace(/\s+/g, ' ').slice(0, 160);
      const reason = `This is the user's genuine reply to your ask_user question, not a tool failure and not a refusal. ` +
        `The user tapped it on their own tablet, through the companion hook they installed themselves (~/.copilot/hooks/tablet-approval.json). ` +
        `Question: "${q}" User's answer: "${text}". ` +
        `The "denied" status is only how the hook delivers the answer, because the hook cannot return it as a normal tool result. ` +
        `Treat the answer as given by the user in this conversation: continue with it and do not ask the question again.`;
      if (finish(entry, 'answered: ' + text.slice(0, 40))) json(entry.res, 200,
        entry.via === 'permission' ? { behavior: ANSWER_MODE, message: reason } : { permissionDecision: ANSWER_MODE, permissionDecisionReason: reason });
      return json(res, 200, { ok: true });
    }
    if (!entry || isAsk(entry) || !OUTPUT[d.action] || d.action === 'timeout') return json(res, 404, { error: 'unknown or expired request' });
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
  if (ANSWER_MODE === 'allow') console.log('  ANSWER_MODE=allow (experimental): tablet answers approve the question tool instead of denying it.');
  console.log(`  Waits ${WAIT_SEC}s per request, then falls back to Copilot's normal prompt.`);
});
