import crypto from 'node:crypto';
import fs from 'node:fs';

const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const MAX_CHUNK = 65489;

function x25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pub = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).subarray(-32);
  const priv = Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' })).subarray(-32);
  return { pub: Buffer.from(pub), priv: Buffer.from(priv) };
}
function x25519(privRaw, pubRaw) {
  const priv = crypto.createPrivateKey({ key: Buffer.concat([PKCS8, privRaw]), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey({ key: Buffer.concat([SPKI, pubRaw]), format: 'der', type: 'spki' });
  return crypto.diffieHellman({ privateKey: priv, publicKey: pub });
}
const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
function hkdf2(ck, ikm) {
  const temp = hmac(ck, ikm);
  const okm1 = hmac(temp, Buffer.from([1]));
  const okm2 = hmac(temp, Buffer.concat([okm1, Buffer.from([2])]));
  return [okm1, okm2];
}
class CipherState {
  constructor() { this.key = null; this.nonce = 0n; }
  initializeKey(key) { this.key = Buffer.from(key); this.nonce = 0n; }
  _iv() { const b = Buffer.alloc(12); b.writeUInt32BE(Number(this.nonce >> 32n), 4); b.writeUInt32BE(Number(this.nonce & 0xffffffffn), 8); return b; }
  encryptWithAd(ad, pt) {
    if (!this.key) return Buffer.from(pt);
    const iv = this._iv(); this.nonce += 1n;
    const c = crypto.createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: 16 });
    c.setAAD(ad, { plaintextLength: pt.length });
    return Buffer.concat([c.update(pt), c.final(), c.getAuthTag()]);
  }
  decryptWithAd(ad, ct) {
    if (!this.key) return Buffer.from(ct);
    const iv = this._iv(); this.nonce += 1n;
    const tag = ct.subarray(ct.length - 16), data = ct.subarray(0, ct.length - 16);
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, iv, { authTagLength: 16 });
    d.setAAD(ad, { plaintextLength: data.length });
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]);
  }
}
class SymmetricState {
  constructor() { this.h = null; this.ck = null; this.cipher = new CipherState(); }
  initialize() {
    const name = Buffer.alloc(32); name.write('Noise_XX_25519_AESGCM_SHA256', 0, 'ascii');
    this.h = Buffer.from(name); this.ck = Buffer.from(name);
    this.mixHash(Buffer.alloc(0));
  }
  mixHash(data) { this.h = sha256(this.h, data); }
  mixKey(ikm) {
    const [ck, k] = hkdf2(this.ck, ikm);
    this.ck = ck; this.cipher = new CipherState(); this.cipher.initializeKey(k);
  }
  encryptAndHash(pt) { const ct = this.cipher.encryptWithAd(this.h, pt); this.mixHash(ct); return ct; }
  decryptAndHash(ct) { const pt = this.cipher.decryptWithAd(this.h, ct); this.mixHash(ct); return pt; }
  split() {
    const [k1, k2] = hkdf2(this.ck, Buffer.alloc(0));
    const send = new CipherState(); send.initializeKey(k1);
    const recv = new CipherState(); recv.initializeKey(k2);
    return [send, recv];
  }
}

// protobuf helpers
function encVarint(n) {
  let v = BigInt(n); if (v < 0n) v = (1n << 64n) + v;
  const out = [];
  do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v);
  return Buffer.from(out);
}
function tag(num, wire) { return encVarint((num << 3) | wire); }
function fVarint(num, n) { return Buffer.concat([tag(num, 0), encVarint(n)]); }
function fBytes(num, buf) { return Buffer.concat([tag(num, 2), encVarint(buf.length), Buffer.from(buf)]); }
function fString(num, s) { return fBytes(num, Buffer.from(s, 'utf8')); }
function decVarint(buf, pos) {
  let result = 0n, shift = 0n, b;
  do { if (pos >= buf.length) throw new Error('varint EOF'); b = buf[pos++]; result |= BigInt(b & 0x7f) << shift; shift += 7n; } while (b & 0x80);
  return [result, pos];
}
function decodeFields(buf) {
  const out = []; let pos = 0;
  while (pos < buf.length) {
    let key; [key, pos] = decVarint(buf, pos);
    const num = Number(key >> 3n), wire = Number(key & 7n);
    if (wire === 0) { let v; [v, pos] = decVarint(buf, pos); out.push({ num, wire, value: v }); }
    else if (wire === 2) { let len; [len, pos] = decVarint(buf, pos); const l = Number(len); out.push({ num, wire, value: buf.subarray(pos, pos + l) }); pos += l; }
    else if (wire === 5) { out.push({ num, wire, value: buf.readUInt32LE(pos) }); pos += 4; }
    else if (wire === 1) { out.push({ num, wire, value: buf.readBigUInt64LE(pos) }); pos += 8; }
    else throw new Error(`unsupported wire ${wire}`);
  }
  return out;
}
function encodeHeader(key, value) { return Buffer.concat([fString(1, key), fString(2, value)]); }
function encodeAppRequest(verb, path, headers, body, endBody) {
  const parts = [fString(1, verb), fString(2, path)];
  for (const [k, v] of headers) parts.push(fBytes(3, encodeHeader(k, v)));
  if (body && body.length) parts.push(fBytes(4, body));
  if (endBody) parts.push(fVarint(5, 1));
  return Buffer.concat(parts);
}
function encodeNoiseFrame(chunkId, chunkIndex, totalChunks, payload) {
  return Buffer.concat([fVarint(1, chunkId), fVarint(2, chunkIndex), fVarint(3, totalChunks), fBytes(4, payload)]);
}
function encodeServiceRequest(service, frameBytes) {
  const parts = []; if (service) parts.push(fVarint(1, service)); parts.push(fBytes(2, frameBytes)); return Buffer.concat(parts);
}

export class MuseClient {
  constructor({ token, notaryToken, vmName, appId = 'endo-macos', requestTimeoutMs = 60000 }) {
    this.token = token; this.notaryToken = notaryToken; this.vmName = vmName;
    this.appId = appId; this.requestTimeoutMs = requestTimeoutMs;
    this.ws = null; this.sendCipher = null; this.recvCipher = null;
    this.nextStreamId = 1; this.pending = new Map(); this.chunks = new Map();
    this.closed = false;
  }
  async connect() {
    const url = new URL('wss://hatch.metaaivm.com/v1/noise');
    url.searchParams.set('vm_id', this.vmName);
    url.searchParams.set('auth_token', this.token);
    if (this.notaryToken) url.searchParams.set('notary_token', this.notaryToken);
    url.searchParams.set('app_id', this.appId);
    url.searchParams.set('request_id', crypto.randomUUID());
    const ws = new WebSocket(url.toString());
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('ws open timeout')), 15000);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('ws open error')); }, { once: true });
    });
    const ss = new SymmetricState(); ss.initialize();
    const eph = x25519Keypair(); ss.mixHash(eph.pub);
    const m1Payload = Buffer.concat([Buffer.from([0x0a, 0x20]), crypto.randomBytes(32)]);
    const m1 = Buffer.concat([eph.pub, ss.encryptAndHash(m1Payload)]);
    ws.send(m1);
    const msg2 = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('handshake msg2 timeout')), 15000);
      const handler = (ev) => {
        if (typeof ev.data === 'string') return;
        clearTimeout(t); ws.removeEventListener('message', handler); resolve(Buffer.from(ev.data));
      };
      ws.addEventListener('message', handler);
    });
    if (msg2.length < 96) throw new Error(`handshake msg2 too short: ${msg2.length}`);
    const re = msg2.subarray(0, 32); ss.mixHash(re);
    const ee = x25519(eph.priv, re); ss.mixKey(ee);
    const s = ss.decryptAndHash(msg2.subarray(32, 80));
    const es = x25519(eph.priv, s); ss.mixKey(es);
    const payload2 = ss.decryptAndHash(msg2.subarray(80));
    // Standard VM: msg3 payload empty
    const stat = x25519Keypair();
    const enc1 = ss.encryptAndHash(stat.pub);
    const se = x25519(stat.priv, re); ss.mixKey(se);
    const enc2 = ss.encryptAndHash(Buffer.alloc(0));
    ws.send(Buffer.concat([enc1, enc2]));
    [this.sendCipher, this.recvCipher] = ss.split();
    this.handshakeInfo = { serverStaticLen: s.length, attestationLen: payload2.length };
    ws.addEventListener('message', (ev) => this._onFrame(ev));
    ws.addEventListener('close', (ev) => { this.closed = true; for (const p of this.pending.values()) p.reject(new Error(`ws closed ${ev.code}`)); this.pending.clear(); });
    ws.addEventListener('error', () => { /* close follows */ });
    return this;
  }
  _onFrame(ev) {
    try {
      if (typeof ev.data === 'string') return;
      const frame = Buffer.from(ev.data);
      const pt = this.recvCipher.decryptWithAd(Buffer.alloc(0), frame);
      const fields = decodeFields(pt);
      let chunkId = 0n, chunkIndex = 0n, total = 1n, payload = Buffer.alloc(0);
      for (const f of fields) {
        if (f.num === 1) chunkId = f.value; else if (f.num === 2) chunkIndex = f.value; else if (f.num === 3) total = f.value; else if (f.num === 4) payload = f.value;
      }
      const cid = chunkId.toString();
      let entry = this.chunks.get(cid);
      if (!entry) { entry = { total: Number(total), parts: new Map() }; this.chunks.set(cid, entry); }
      entry.parts.set(Number(chunkIndex), payload);
      if (entry.parts.size < entry.total) return;
      const parts = []; for (let i = 0; i < entry.total; i++) parts.push(entry.parts.get(i));
      this.chunks.delete(cid);
      const full = Buffer.concat(parts);
      const sr = decodeFields(full);
      let srPayload = null;
      for (const f of sr) if (f.num === 1) srPayload = f.value;
      if (!srPayload) return;
      const sf = decodeFields(srPayload);
      let streamId = 0n, kind = null, val = null;
      for (const f of sf) {
        if (f.num === 1) streamId = f.value;
        else if (f.num === 3) { kind = 'response'; val = f.value; }
        else if (f.num === 4) { kind = 'body_chunk'; val = f.value; }
        else if (f.num === 5) { kind = 'reset'; val = f.value; }
      }
      const sid = streamId.toString();
      const p = this.pending.get(sid);
      if (!p) return;
      if (kind === 'response') {
        const ar = decodeFields(val);
        let status = 0, body = Buffer.alloc(0), endBody = false, headers = [];
        for (const f of ar) {
          if (f.num === 1) status = Number(f.value);
          else if (f.num === 2) { /* headers not needed */ }
          else if (f.num === 3) body = f.value;
          else if (f.num === 4) endBody = !!f.value;
        }
        p.status = status; if (body.length) p.parts.push(body); if (endBody) p.endBody = true;
        if (p.onResponse) p.onResponse({ status, body, endBody });
        if (p.keepOpen) {
          if (body.length) this._feedText(p, body);
          if (!p.ackResolved) { p.ackResolved = true; if (p.resolve) p.resolve({ streamId: sid, status, body, endBody }); }
          if (endBody) this._finishOpen(p, sid);
          return;
        }
      } else if (kind === 'body_chunk') {
        const bc = decodeFields(val);
        let data = Buffer.alloc(0), endBody = false;
        for (const f of bc) { if (f.num === 1) data = f.value; else if (f.num === 2) endBody = !!f.value; }
        if (data.length) p.parts.push(data); if (endBody) p.endBody = true;
        if (p.onChunk) p.onChunk({ data, endBody });
        if (p.keepOpen) {
          if (data.length) this._feedText(p, data);
          if (endBody) this._finishOpen(p, sid);
          return;
        }
      } else if (kind === 'reset') {
        const rr = decodeFields(val);
        p.reset = rr.map(x => x.value);
        p.endBody = true;
        if (p.keepOpen) { this._finishOpen(p, sid); return; }
      }
      if (p.endBody && !p.done) {
        p.done = true;
        const body = Buffer.concat(p.parts);
        if (!p.keepOpen) {
          this.pending.delete(sid);
          clearTimeout(p.timer);
          p.resolve({ streamId: sid, status: p.status, body, endBody: true, reset: p.reset });
        }
      }
    } catch (e) {
      // decryption/parse error
      for (const p of this.pending.values()) { if (!p.done) { p.done = true; clearTimeout(p.timer); p.reject(e); } }
      this.pending.clear();
    }
  }
  _feedText(p, data) {
    p.pendingText = (p.pendingText || '') + data.toString('utf8');
    let idx;
    while ((idx = p.pendingText.indexOf('\n')) >= 0) {
      const line = p.pendingText.slice(0, idx).trim();
      p.pendingText = p.pendingText.slice(idx + 1);
      if (!line) continue;
      try { const obj = JSON.parse(line); if (p.onRecord) p.onRecord(obj); } catch (e) { /* partial or non-JSON */ }
    }
  }
  _finishOpen(p, sid) {
    if (p.pendingText && p.pendingText.trim()) {
      try { const obj = JSON.parse(p.pendingText.trim()); if (p.onRecord) p.onRecord(obj); } catch {}
      p.pendingText = '';
    }
    if (p.done) return;
    p.done = true;
    this.pending.delete(sid);
    if (p.resolve) p.resolve({ streamId: sid, status: p.status, endBody: true, reset: p.reset });
  }
  subscribe(path, params, onRecord, { onResponse = null } = {}) {
    return this.request('POST', path, { body: params || {}, keepOpen: true, timeoutMs: 0, onRecord, onResponse });
  }
  request(verb, path, { body = null, headers = [], timeoutMs = null, keepOpen = false, onResponse = null, onChunk = null, onRecord = null } = {}) {
    const streamId = this.nextStreamId++;
    const bodyBuf = body == null ? Buffer.alloc(0) : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const hdrs = [
      ['x-request-id', crypto.randomUUID()],
      ['x-app-id', this.appId],
      ['Accept-Language', 'en-US,en;q=0.9'],
      ...(verb !== 'GET' && bodyBuf.length ? [['Content-Type', 'application/json']] : []),
      ...headers,
    ];
    const appReq = encodeAppRequest(verb, path, hdrs, bodyBuf, true);
    const serviceFrame = Buffer.concat([fVarint(1, streamId), fBytes(2, appReq)]);
    const serviceReq = encodeServiceRequest(0, serviceFrame);
    const total = Math.max(1, Math.ceil(serviceReq.length / MAX_CHUNK));
    const chunkId = BigInt(crypto.randomInt(1, 0x7fffffff));
    return new Promise((resolve, reject) => {
      const p = { parts: [], status: 0, endBody: false, done: false, resolve, reject, keepOpen, onResponse, onChunk, onRecord, pendingText: '', timer: null };
      const t = timeoutMs ?? this.requestTimeoutMs;
      if (!keepOpen && t > 0) p.timer = setTimeout(() => { if (!p.done) { p.done = true; this.pending.delete(String(streamId)); reject(new Error(`request timeout after ${t}ms`)); } }, t);
      this.pending.set(String(streamId), p);
      try {
        for (let i = 0; i < total; i++) {
          const part = serviceReq.subarray(i * MAX_CHUNK, Math.min((i + 1) * MAX_CHUNK, serviceReq.length));
          const nf = encodeNoiseFrame(chunkId, i, total, part);
          this.ws.send(this.sendCipher.encryptWithAd(Buffer.alloc(0), nf));
        }
      } catch (e) { clearTimeout(p.timer); this.pending.delete(String(streamId)); reject(e); }
    });
  }
  async jsonRequest(method, params, opts = {}) {
    const routes = {
      'chat.history': ['GET', '/chat/history'],
      'chat.stream': ['POST', '/chat/stream'],
      'connection.ping': ['POST', '/api/ping'],
      'identity': ['GET', '/identity'],
      'model.get': ['GET', '/model'],
    };
    const r = routes[method] || ['POST', '/' + method];
    let path = r[1];
    if (r[0] === 'GET' && params && Object.keys(params).length) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) qs.set(k, String(v));
      path += '?' + qs.toString();
    }
    const body = r[0] === 'GET' ? null : (params || {});
    const resp = await this.request(r[0], path, { body, ...opts });
    let json = null;
    try { json = JSON.parse(resp.body.toString('utf8')); } catch {}
    return { status: resp.status, body: resp.body, json };
  }
  async history({ limit = 20, session_id, after_seq, before_seq, max_bytes } = {}) {
    const params = { limit };
    if (session_id) params.session_id = session_id;
    if (after_seq != null) params.after_seq = after_seq;
    if (before_seq != null) params.before_seq = before_seq;
    if (max_bytes != null) params.max_bytes = max_bytes;
    const r = await this.jsonRequest('chat.history', params);
    if (r.status !== 200 || !r.json?.ok) throw new Error(`chat.history failed status=${r.status}`);
    return r.json.result;
  }
  close() { try { this.ws?.close(); } catch {} }
}

export function loadMuseConfig(stateDir) {
  const session = JSON.parse(fs.readFileSync(`${stateDir}/muse_session.json`, 'utf8'));
  const tok = JSON.parse(fs.readFileSync(`${stateDir}/muse_token.json`, 'utf8'));
  return { token: tok.token, notaryToken: tok.notary_token, vmName: session.vm_name, vmId: session.vm_id, endpointUrl: session.endpoint_url };
}
