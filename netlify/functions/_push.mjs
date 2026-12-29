import webpush from 'web-push';
import { sql } from './_db.mjs';

export const PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'BPpiuECNyJme8a6JF6ijyARFW9QvRTn7AORwHIzY0lvkXE0kuqmK64PrYeKgPO3PuIWUqmRbFDBeDDk6s_FZBh0';
const PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim();
const CONTACT = 'mailto:' + (process.env.VAPID_CONTACT || 'admin@atomcontent.in');

let vapidError = null;
let vapidReady = false;
export function ensureVapid() {
  if (vapidReady) return null;
  if (vapidError) return vapidError;
  if (!PRIVATE_KEY) { vapidError = 'push_not_configured: VAPID_PRIVATE_KEY is not set in Netlify environment variables'; return vapidError; }
  try { webpush.setVapidDetails(CONTACT, PUBLIC_KEY, PRIVATE_KEY); vapidReady = true; return null; }
  catch (e) { vapidError = 'push_not_configured: ' + (e.message || e); return vapidError; }
}

let tableReady = false;
export async function initPush() {
  if (tableReady) return;
  await sql`create table if not exists push_subs (endpoint text primary key, name text not null, sub jsonb not null, updated_at timestamptz default now())`;
  await sql`create index if not exists push_subs_name_idx on push_subs (lower(trim(name)))`;
  tableReady = true;
}

export const clean = (s) => String(s ?? '').trim();
const first = (s) => clean(s).toLowerCase().split(/\s+/)[0] || '';
export const validSub = (s) => s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string';
const isDead = (e) => e && (e.statusCode === 404 || e.statusCode === 410 || (e.statusCode === 403 && /vapid|jwt|credential|mismatch/i.test(String(e.body || ''))) || (e.statusCode === 400 && /VapidPkHashMismatch|unsubscribed/i.test(String(e.body || ''))));

export async function deliver(rows, payload) {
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


/** Phone notifications to team members by name (full name, or first name for one-word names). */
export async function pushToNames(names, { title, body, url, tag }) {
  if (ensureVapid()) return { sent: 0, matched: 0 };
  await initPush();
  const targets = (Array.isArray(names) ? names : []).map(clean).filter(Boolean).slice(0, 50);
  if (!targets.length) return { sent: 0, matched: 0 };
  const full = [...new Set(targets.map(t => t.toLowerCase()))];
  const firsts = [...new Set(targets.map(first))];
  const rows = await sql`select endpoint, sub, name from push_subs
                         where lower(trim(name)) = any(${full})
                            or lower(split_part(trim(name), ' ', 1)) = any(${full})
                            or (position(' ' in trim(name)) = 0 and lower(trim(name)) = any(${firsts}))`;
  const payload = JSON.stringify({
    title: clean(title).slice(0, 120) || 'Work in Prospects', body: clean(body).slice(0, 240),
    url: /^\/[^/]/.test(clean(url)) || clean(url) === '/' ? clean(url) : '/', tag: clean(tag).slice(0, 60) || undefined,
  });
  const r = await deliver(rows, payload);
  return { matched: rows.length, ...r };
}
