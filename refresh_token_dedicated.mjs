// Refresh Muse gateway token using a dedicated Chrome profile (no Ego Lite dependency).
// Run: node refresh_token_dedicated.mjs
// Launches headless Chrome with ./chrome-profile, opens https://muse.ai/,
// calls /api/session and /api/hatch/token in the page context, saves state JSON files.
// Requires the profile to be logged in once (see README / muse_login.ps1).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = process.env.MUSE_CHROME_PROFILE || path.join(DIR, 'chrome-profile');
const STATE_DIR = process.env.MUSE_MCP_STATE_DIR || path.join(DIR, 'state');
const CHROME = process.env.MUSE_CHROME_PATH ||
  ['C:/Program Files/Google/Chrome/Application/chrome.exe',
   'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
   'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findTarget(port, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const list = await res.json();
          const t = list.find(predicate);
          if (t && t.webSocketDebuggerUrl) return t;
        }
      } catch {}
      await sleep(300);
    }
    throw new Error('target not found');
  })();
}

async function main() {
  if (!CHROME) throw new Error('Chrome/Edge not found');
  if (!fs.existsSync(PROFILE_DIR)) throw new Error(`profile dir missing: ${PROFILE_DIR}`);
  if (fs.existsSync(path.join(PROFILE_DIR, 'SingletonLock'))) {
    // Chrome may still hold the lock after a crash; only fail if a chrome process uses this profile.
  }
  const portFile = path.join(PROFILE_DIR, 'DevToolsActivePort');
  try { fs.unlinkSync(portFile); } catch {}

  fs.mkdirSync(STATE_DIR, { recursive: true });
  const child = spawn(CHROME, [
    '--headless=new',
    `--user-data-dir=${PROFILE_DIR}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-sync',
    '--window-size=1280,900',
    'https://muse.ai/',
  ], { stdio: 'ignore', windowsHide: true });

  let ws = null;
  const cleanup = () => {
    try { if (ws && ws.readyState === 1) ws.close(); } catch {}
    try { if (!child.killed) child.kill(); } catch {}
  };

  try {
    // Wait for DevToolsActivePort (port on first line)
    let port = 0;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try {
        const txt = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
        const p = parseInt(txt[0], 10);
        if (p > 0) { port = p; break; }
      } catch {}
      if (child.exitCode !== null) throw new Error(`chrome exited early code=${child.exitCode}`);
      await sleep(250);
    }
    if (!port) throw new Error('DevToolsActivePort timeout (profile in use?)');

    const target = await findTarget(port, (t) => t.type === 'page' && /^https:\/\/muse\.ai\b/.test(t.url || ''), 20000);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws open timeout')), 10000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('ws error')); }, { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
        if (msg.id && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
          else resolve(msg.result);
        }
      } catch {}
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

    const evalAsync = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'evaluate exception');
      if (r.result && r.result.subtype === 'error') throw new Error(r.result.description || 'evaluate error');
      return r.result?.value;
    };

    // Wait for page origin to be ready
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const href = await evalAsync('location.href');
        if (/^https:\/\/muse\.ai\b/.test(href || '') && await evalAsync('document.readyState') === 'complete') { ready = true; break; }
      } catch {}
      await sleep(500);
    }
    if (!ready) throw new Error('muse.ai page not ready');

    const sessionFetch = await evalAsync(`(async () => {
      const r = await fetch('/api/session?vm_state=live', { credentials: 'include' });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch {}
      return { status: r.status, json, len: text.length };
    })()`);
    if (!sessionFetch || sessionFetch.status !== 200 || !sessionFetch.json?.endpoint_url || !sessionFetch.json?.vm_name) {
      throw new Error(`LOGIN_REQUIRED session_status=${sessionFetch?.status ?? 'none'}`);
    }
    const session = sessionFetch.json;
    const vmName = session.vm_name;
    const gatewayUrl = session.endpoint_url;

    const bodyLiteral = JSON.stringify({ vmAddress: gatewayUrl, vmName });
    const tokenFetch = await evalAsync(`(async () => {
      const r = await fetch('/api/hatch/token', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: ${JSON.stringify(bodyLiteral)},
      });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch {}
      return { status: r.status, json, len: text.length };
    })()`);
    if (!tokenFetch || tokenFetch.status !== 200 || !tokenFetch.json?.token || !tokenFetch.json?.notary_token) {
      throw new Error(`token_fetch_failed status=${tokenFetch?.status ?? 'none'}`);
    }
    const tok = tokenFetch.json;
    const fetchedAt = new Date().toISOString();
    const tokenObj = { ...tok, fetched_at: fetchedAt };

    const writeAtomic = (name, obj) => {
      const p = path.join(STATE_DIR, name);
      const tmp = p + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
      fs.renameSync(tmp, p);
    };
    writeAtomic('muse_session.json', session);
    writeAtomic('muse_token.json', tokenObj);

    const notaryExp = session.vms?.[0]?.notary_token_expiration_ts ?? null;
    console.log('REFRESHED', JSON.stringify({
      vm_name: vmName,
      token_len: tok.token.length,
      notary_len: tok.notary_token.length,
      notary_prefix: String(tok.notary_token).slice(0, 12),
      notary_expires_at: notaryExp,
      fetched_at: fetchedAt,
    }));
  } finally {
    try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ id: 999999, method: 'Browser.close', params: {} })); } catch {}
    await sleep(500);
    cleanup();
  }
}

main().then(() => process.exit(0)).catch((e) => {
  console.log('REFRESH_ERR', String(e?.message || e));
  process.exit(1);
});
