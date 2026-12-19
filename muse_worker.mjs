import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { MuseClient, loadMuseConfig } from './muse_client.mjs';

const BASE_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const STATE_DIR = process.env.MUSE_MCP_STATE_DIR || path.join(BASE_DIR, 'state');
const REFRESH_SCRIPT = path.join(BASE_DIR, 'refresh_token_dedicated.mjs');
const TOKEN_MAX_AGE_MS = Math.max(1, Number(process.env.MUSE_TOKEN_MAX_AGE_MIN || 20)) * 60 * 1000;
const CAPS = ['hotel_results', 'chat_cancel', 'delta_stream', 'custom_reactions', 'custom_reactions_facebook_thumbs_up_v1', 'voice_reply_captions', 'voice_user_live_transcript'];

let client = null;
let subPromise = null;
let subStreamId = null;
let lastError = null;
let tokenMtime = 0;
let refreshPromise = null;
const cache = {
  records: [],
  agentStatus: null,
  taskStatus: null,
  approvals: [],
  modelLock: null,
};

function logErr(...args) { try { console.error(...args); } catch {} }

function applyRecord(rec) {
  cache.records.push(rec);
  if (cache.records.length > 300) cache.records.splice(0, cache.records.length - 300);
  const ev = rec.event || rec.type;
  const p = rec.payload || {};
  if (ev === 'agent.status') cache.agentStatus = p;
  else if (ev === 'task.status') cache.taskStatus = p;
  else if (ev === 'approvals.snapshot') cache.approvals = Array.isArray(p.pending_approvals) ? p.pending_approvals : [];
  else if (ev === 'model_lock.updated') cache.modelLock = p;
}

function refreshTokens(reason) {
  if (refreshPromise) return refreshPromise;
  refreshPromise = new Promise((resolve) => {
    let out = '';
    let err = '';
    const child = spawn(process.execPath, [REFRESH_SCRIPT], { cwd: BASE_DIR, windowsHide: true, env: { ...process.env } });
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      logErr('token refresh timeout', reason);
    }, 45000);
    child.stdout.on('data', (d) => { out += d.toString(); if (out.length > 4000) out = out.slice(-4000); });
    child.stderr.on('data', (d) => { err += d.toString(); if (err.length > 4000) err = err.slice(-4000); });
    child.on('error', (e) => {
      clearTimeout(timer);
      logErr('token refresh spawn error', reason, e.message);
      refreshPromise = null;
      resolve(false);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const ok = code === 0 && /REFRESHED/.test(out);
      const last = out.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || '';
      logErr('token refresh', reason, 'exit=' + code, ok ? 'ok' : 'failed', last.slice(0, 220));
      if (err.trim()) logErr('token refresh stderr', err.trim().slice(-300));
      refreshPromise = null;
      resolve(ok);
    });
  });
  return refreshPromise;
}

async function ensureConnected() {
  const tokenPath = path.join(STATE_DIR, 'muse_token.json');
  let mtime = 0;
  try { mtime = fs.statSync(tokenPath).mtimeMs; } catch {}
  if (client && !client.closed && mtime !== tokenMtime) {
    // token file was refreshed; reconnect with the new token
    try { client.close(); } catch {}
    client = null;
  }
  if (client && !client.closed) return client;
  lastError = null;

  // If the scheduled refresh missed or the gateway token went stale, refresh once first.
  if (!client && mtime && Date.now() - mtime > TOKEN_MAX_AGE_MS) {
    if (await refreshTokens('stale')) {
      try { mtime = fs.statSync(tokenPath).mtimeMs; } catch {}
    }
  }

  let c = new MuseClient(loadMuseConfig(STATE_DIR));
  try {
    await c.connect();
  } catch (e) {
    // Opening the WebSocket failed before any request was sent: safe to refresh and retry once.
    logErr('connect failed', e.message, '- refreshing token');
    if (!(await refreshTokens('connect'))) throw e;
    try { mtime = fs.statSync(tokenPath).mtimeMs; } catch {}
    c = new MuseClient(loadMuseConfig(STATE_DIR));
    await c.connect();
  }
  client = c;
  tokenMtime = mtime;
  subPromise = null;
  subStreamId = null;
  cache.records = [];
  cache.agentStatus = null;
  cache.taskStatus = null;
  cache.approvals = [];
  // best-effort subscription for status/approval/event cache
  try {
    const h = await c.history({ limit: 1 });
    const lastSeq = h.chat_events?.[0]?.seq ?? 0;
    subPromise = c.subscribe('/chat/subscribe', { after_stream_seq: 0, after_chat_event_seq: lastSeq, capabilities: CAPS }, (rec) => applyRecord(rec));
    subPromise.then((ack) => { subStreamId = ack.streamId; }).catch((e) => { logErr('subscribe ack failed', e.message); });
  } catch (e) {
    logErr('subscribe setup failed', e.message);
  }
  return c;
}

function normMessage(e) {
  const p = e.payload || {};
  return {
    seq: e.seq,
    role: e.role || p.role || null,
    event_name: e.event_name || null,
    ts_ms: e.occurred_at_ms || null,
    message_id: e.message_id || p.message_id || null,
    reply_to_message_id: e.reply_to_message_id || p.reply_to_message_id || null,
    status: p.status || null,
    session_id: p.session_id || e.chat_context?.chat_id || null,
    text: e.display_text || p.display_text || '',
  };
}

async function getLastHistory(c, session_id) {
  const params = { limit: 1 };
  if (session_id) params.session_id = session_id;
  const h = await c.history(params);
  const ev = h.chat_events || [];
  return { last: ev.length ? ev[ev.length - 1] : null, result: h };
}

async function actionStatus() {
  const c = await ensureConnected();
  const { last } = await getLastHistory(c, null);
  const session = JSON.parse(fs.readFileSync(`${STATE_DIR}/muse_session.json`, 'utf8'));
  const tokMeta = (() => { try { return JSON.parse(fs.readFileSync(`${STATE_DIR}/muse_token.json`, 'utf8')); } catch { return {}; } })();
  return {
    connected: true,
    vm_id: session.vm_id,
    vm_name: session.vm_name,
    endpoint_url: session.endpoint_url,
    token_fetched_at: tokMeta.fetched_at || null,
    notary_expires_at: session.vms?.[0]?.notary_token_expiration_ts ?? null,
    last_event: last ? normMessage(last) : null,
    agent_status: cache.agentStatus,
    task_status: cache.taskStatus,
    model_lock: cache.modelLock,
    pending_approvals: cache.approvals.map(a => ({
      approval_id: a.approval_id,
      display_name: a.display?.display_name,
      action_label: a.display?.action_label,
      action_description: a.display?.action_description,
      detail_rows: a.display?.detail_rows,
    })),
  };
}

async function actionHistory(params = {}) {
  const c = await ensureConnected();
  const result = await c.history({
    limit: Math.max(1, Math.min(Number(params.limit) || 20, 100)),
    session_id: params.session_id || undefined,
    after_seq: params.after_seq ?? undefined,
    before_seq: params.before_seq ?? undefined,
  });
  const events = result.chat_events || [];
  return {
    channel: result.channel || null,
    has_more: !!result.has_more,
    transcript_revision: result.transcript_revision ?? null,
    messages: events.map(normMessage),
  };
}

async function actionWait(params = {}) {
  const c = await ensureConnected();
  const afterSeq = Number(params.after_seq ?? 0);
  const sessionId = params.session_id || undefined;
  const timeoutSec = Math.max(1, Math.min(Number(params.timeout_sec) || 120, 600));
  const deadline = Date.now() + timeoutSec * 1000;
  const collected = new Map();
  let timedOut = true;
  while (Date.now() < deadline) {
    const h = await c.history({ limit: 50, session_id: sessionId, after_seq: afterSeq });
    const ev = h.chat_events || [];
    for (const e of ev) if (!collected.has(e.seq)) collected.set(e.seq, normMessage(e));
    const done = ev.some(e => e.role === 'assistant' && e.payload?.status === 'completed' && e.seq > afterSeq);
    if (done) { timedOut = false; break; }
    await new Promise(r => setTimeout(r, 2000));
  }
  const messages = [...collected.values()].sort((a, b) => a.seq - b.seq);
  return { timed_out: timedOut, after_seq: afterSeq, messages, agent_status: cache.agentStatus, task_status: cache.taskStatus, pending_approvals: cache.approvals.length };
}

async function actionSend(params = {}) {
  const text = String(params.text || '').trim();
  if (!text) throw new Error('text is required');
  const c = await ensureConnected();
  const sessionId = params.session_id || undefined;
  const { last } = await getLastHistory(c, sessionId);
  const baselineSeq = last?.seq ?? 0;
  const session = JSON.parse(fs.readFileSync(`${STATE_DIR}/muse_session.json`, 'utf8'));
  // device id: use the most recent event's chat_context.device_id when available
  const deviceId = last?.chat_context?.device_id || params.node_id || 'a1342b49-5a6e-4c70-a4b6-6ca70390cbc9';
  const payload = { items: [{ type: 'text', text }], node_id: deviceId };
  if (sessionId) payload.session_id = sessionId;
  const r = await c.jsonRequest('chat.stream', payload, { timeoutMs: 30000 });
  let accepted = null;
  try { accepted = JSON.parse(r.body.toString('utf8')); } catch {}
  if (r.status < 200 || r.status >= 300) throw new Error(`chat.stream failed status=${r.status}`);
  const waitSec = Math.max(0, Math.min(Number(params.wait_sec ?? 0), 600));
  let waitResult = null;
  if (waitSec > 0) waitResult = await actionWait({ after_seq: baselineSeq, session_id: sessionId || accepted?.session_id, timeout_sec: waitSec });
  return {
    accepted,
    baseline_seq: baselineSeq,
    wait: waitResult,
    agent_status: cache.agentStatus,
    task_status: cache.taskStatus,
    pending_approvals: cache.approvals.length,
  };
}

async function dispatch(action, params) {
  switch (action) {
    case 'ping': return { ok: true };
    case 'status': return await actionStatus();
    case 'history': return await actionHistory(params);
    case 'wait': return await actionWait(params);
    case 'send': return await actionSend(params);
    default: throw new Error(`unknown action: ${action}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let inflight = 0;
let inputClosed = false;
function shutdown() { try { client?.close(); } catch {} process.exit(0); }
rl.on('line', async (line) => {
  if (!line.trim()) return;
  inflight += 1;
  let req;
  try { req = JSON.parse(line); } catch (e) { process.stdout.write(JSON.stringify({ id: null, ok: false, error: 'bad json' }) + '\n'); inflight -= 1; if (inputClosed && inflight === 0) shutdown(); return; }
  const id = req.id ?? null;
  try {
    const result = await dispatch(req.action, req.params || {});
    process.stdout.write(JSON.stringify({ id, ok: true, result }) + '\n');
  } catch (e) {
    lastError = e;
    const msg = e && e.message ? e.message : String(e);
    logErr('worker error', req.action, msg);
    process.stdout.write(JSON.stringify({ id, ok: false, error: msg }) + '\n');
  } finally {
    inflight -= 1;
    if (inputClosed && inflight === 0) shutdown();
  }
});
rl.on('close', () => { inputClosed = true; if (inflight === 0) shutdown(); });
