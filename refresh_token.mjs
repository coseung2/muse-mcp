// Optional fallback token refresh using Ego Lite's logged-in default profile.
// Run from PowerShell (Ego Lite must be running):
//   ego-browser nodejs -e "await import('file:///C:/path/to/muse-mcp/refresh_token.mjs')"
// It creates a temporary agent task space, opens muse.ai in the default profile,
// calls /api/session and /api/hatch/token, saves state/*.json, and closes the space.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = process.env.MUSE_MCP_STATE_DIR || path.join(BASE, 'state');
const NAME = 'muse-token-refresh';

let task;
try {
  task = await createTaskSpace(NAME);
} catch (e) {
  try { task = await useTaskSpace(NAME); } catch (e2) { console.log('SPACE_ERR', String(e2 && e2.message || e2)); process.exit(1); }
}
const page = task.page('p1');
try {
  await page.goto('https://muse.ai/');
  // wait until same-origin APIs are usable
  await page.waitForFunction(() => document.readyState === 'complete', undefined, { timeout: 30000 }).catch(() => {});
  const sres = await page.fetch('/api/session?vm_state=live');
  if (!sres.ok) throw new Error(`session status ${sres.status}`);
  const session = typeof sres.body === 'string' ? JSON.parse(sres.body) : sres.body;
  const gatewayUrl = session.endpoint_url;
  const vmName = session.vm_name;
  const tres = await page.fetch('/api/hatch/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ vmAddress: gatewayUrl, vmName }),
  });
  if (!tres.ok) throw new Error(`token status ${tres.status}`);
  const tok = typeof tres.body === 'string' ? JSON.parse(tres.body) : tres.body;
  if (!tok.token || !tok.notary_token) throw new Error('token response missing fields');
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tokenObj = { ...tok, fetched_at: new Date().toISOString() };
  fs.writeFileSync(path.join(STATE_DIR, 'muse_session.json'), JSON.stringify(session, null, 2));
  fs.writeFileSync(path.join(STATE_DIR, 'muse_token.json'), JSON.stringify(tokenObj, null, 2));
  console.log('REFRESHED', { vm_name: vmName, token_len: tok.token.length, notary_len: tok.notary_token.length, notary_prefix: tok.notary_token.slice(0, 12), notary_expires_at: session.vms?.[0]?.notary_token_expiration_ts ?? null, fetched_at: tokenObj.fetched_at });
} catch (e) {
  console.log('REFRESH_ERR', String(e && e.message || e));
  try { await task.finish({ keep: [] }); } catch {}
  process.exit(1);
}
try { await task.finish({ keep: [] }); } catch (e) { console.log('FINISH_ERR', String(e && e.message || e)); }
console.log('DONE');
