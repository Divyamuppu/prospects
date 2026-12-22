import { json } from './_db.mjs';
import { checkMaster } from './_auth.mjs';

// POST { pin } → 200 { ok:true } when it matches MASTER_PIN; 401 wrong; 429 throttled; 503 not configured.
export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  let body;
  try { body = await req.json(); } catch (e) { return json({ error: 'invalid_json' }, 400); }
  const pin = typeof body?.pin === 'string' ? body.pin.slice(0, 64) : '';
  try {
    const r = await checkMaster(req, pin);
    return r.ok ? json({ ok: true }) : json({ error: r.error }, r.status);
  } catch (e) { return json({ error: String(e.message || e) }, 500); }
};
export const config = { path: '/api/master' };
