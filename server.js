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

function snapshot() {
  const now = Date.now();
  return {
    now,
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

function enqueue(payload, res) {
  const display = describe(payload);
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
  if (req.method === 'POST' && url.pathname === '/test') {
    // Fake request so you can try the tablet without Copilot.
    const dummy = { writeHead() {}, end() {}, on() {}, writableEnded: false };
    enqueue({ toolName: 'bash', toolArgs: { command: 'git push origin main --force' }, cwd: 'C:/src/demo' }, dummy);
    return json(res, 200, { ok: true });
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
