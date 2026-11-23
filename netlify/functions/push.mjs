import webpush from 'web-push';
import { sql, json } from './_db.mjs';

const PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'BPpiuECNyJme8a6JF6ijyARFW9QvRTn7AORwHIzY0lvkXE0kuqmK64PrYeKgPO3PuIWUqmRbFDBeDDk6s_FZBh0';
const PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim();
const CONTACT = 'mailto:' + (process.env.VAPID_CONTACT || 'admin@atomcontent.in');

let vapidError = null;
let vapidReady = false;
function ensureVapid() {
  if (vapidReady) return null;
  if (vapidError) return vapidError;
  if (!PRIVATE_KEY) { vapidError = 'push_not_configured: VAPID_PRIVATE_KEY is not set in Netlify environment variables'; return vapidError; }
  try { webpush.setVapidDetails(CONTACT, PUBLIC_KEY, PRIVATE_KEY); vapidReady = true; return null; }
  catch (e) { vapidError = 'push_not_configured: ' + (e.message || e); return vapidError; }
}

let tableReady = false;
async function init() {
  if (tableReady) return;
  await sql`create table if not exists push_subs (endpoint text primary key, name text not null, sub jsonb not null, updated_at timestamptz default now())`;
  await sql`create index if not exists push_subs_name_idx on push_subs (lower(trim(name)))`;
  tableReady = true;
}

const clean = (s) => String(s ?? '').trim();
const first = (s) => clean(s).toLowerCase().split(/\s+/)[0] || '';
const validSub = (s) => s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string';
const isDead = (e) => e && (e.statusCode === 404 || e.statusCode === 410 || (e.statusCode === 403 && /vapid|jwt|credential|mismatch/i.test(String(e.body || ''))) || (e.statusCode === 400 && /VapidPkHashMismatch|unsubscribed/i.test(String(e.body || ''))));

async function deliver(rows, payload) {
  let sent = 0;
  const errors = [];
  await Promise.all(rows.map(async (r) => {
    try {
      await webpush.sendNotification(r.sub, payload, { TTL: 86400, urgency: 'high' });
      sent++;
    } catch (e) {
      if (isDead(e)) await sql`delete from push_subs where endpoint = ${r.endpoint}`;
      errors.push({ name: r.name, status: e.statusCode || 0, error: String(e.body || e.message || e).slice(0, 200), removed: isDead(e) });
    }
  }));
  return { sent, failed: errors.length, errors };
}

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  let b;
  try { b = await req.json(); } catch (e) { return json({ error: 'invalid_json' }, 400); }
  try {
    await init();
    const action = clean(b && b.action);

    if (action === 'status') {
      const err = ensureVapid();
      return json({ ok: !err, configured: !err, error: err || undefined, publicKey: PUBLIC_KEY });
    }

    if (action === 'subscribe') {
      const s = b.subscription;
      const name = clean(b.name).slice(0, 80);
      if (!validSub(s)) return json({ error: 'invalid_subscription' }, 400);
      if (!name || name.toLowerCase() === 'you') return json({ error: 'name_required' }, 400);
      await sql`insert into push_subs (endpoint, name, sub, updated_at) values (${s.endpoint}, ${name}, ${JSON.stringify(s)}::jsonb, now())
                on conflict (endpoint) do update set name = excluded.name, sub = excluded.sub, updated_at = now()`;
      const err = ensureVapid();
      return json({ ok: true, configured: !err, error: err || undefined });
    }

    if (action === 'resubscribe') {
      const s = b.subscription;
      if (!validSub(s) || !clean(b.oldEndpoint)) return json({ error: 'invalid_subscription' }, 400);
      const rows = await sql`select name from push_subs where endpoint = ${clean(b.oldEndpoint)}`;
      if (!rows.length) return json({ error: 'unknown_endpoint' }, 404);
      await sql`delete from push_subs where endpoint = ${clean(b.oldEndpoint)}`;
      await sql`insert into push_subs (endpoint, name, sub, updated_at) values (${s.endpoint}, ${rows[0].name}, ${JSON.stringify(s)}::jsonb, now())
                on conflict (endpoint) do update set name = excluded.name, sub = excluded.sub, updated_at = now()`;
      return json({ ok: true });
    }

    if (action === 'unsubscribe') {
      if (!clean(b.endpoint)) return json({ error: 'endpoint_required' }, 400);
      await sql`delete from push_subs where endpoint = ${clean(b.endpoint)}`;
      return json({ ok: true });
    }

    if (action === 'test') {
      const err = ensureVapid();
      if (err) return json({ error: err }, 503);
      const rows = await sql`select endpoint, sub, name from push_subs where endpoint = ${clean(b.endpoint)}`;
      if (!rows.length) return json({ error: 'not_subscribed: this device is not registered on the server — turn notifications off and on again' }, 404);
      const payload = JSON.stringify({ title: 'Work in Prospects', body: 'Test notification — phone alerts are working for ' + rows[0].name + '.', url: '/', tag: 'atom-test' });
      const r = await deliver(rows, payload);
      if (!r.sent) return json({ error: 'delivery_failed: ' + (r.errors[0] ? r.errors[0].status + ' ' + r.errors[0].error : 'unknown'), ...r }, 502);
      return json({ ok: true, ...r });
    }

    if (action === 'send') {
      const err = ensureVapid();
      if (err) return json({ error: err }, 503);
      const targets = (Array.isArray(b.to) ? b.to : []).map(clean).filter(Boolean).slice(0, 50);
      if (!targets.length) return json({ ok: true, sent: 0, failed: 0, errors: [] });
      const full = [...new Set(targets.map(t => t.toLowerCase()))];
      const firsts = [...new Set(targets.map(first))];
      const rows = await sql`select endpoint, sub, name from push_subs
                             where lower(trim(name)) = any(${full})
                                or lower(split_part(trim(name), ' ', 1)) = any(${full})
                                or (position(' ' in trim(name)) = 0 and lower(trim(name)) = any(${firsts}))`;
      const payload = JSON.stringify({
        title: clean(b.title).slice(0, 120) || 'Work in Prospects',
        body: clean(b.body).slice(0, 240),
        url: /^\/[^/]/.test(clean(b.url)) || clean(b.url) === '/' ? clean(b.url) : '/',
        tag: clean(b.tag).slice(0, 60) || undefined,
      });
      const r = await deliver(rows, payload);
      return json({ ok: true, matched: rows.length, ...r });
    }

    return json({ error: 'unknown_action' }, 400);
  } catch (e) { return json({ error: String(e.message || e) }, 500); }
};
export const config = { path: '/api/push' };
