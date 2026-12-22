import { createHash, timingSafeEqual } from 'node:crypto';
import { sql } from './_db.mjs';

// The Master PIN lives only in the server's environment (MASTER_PIN), never in the page.
const PIN = String(process.env.MASTER_PIN || '').trim();
const MAX_ATTEMPTS = 8;        // wrong PINs allowed per IP…
const WINDOW_MIN = 15;         // …per this many minutes

const digest = (s) => createHash('sha256').update(String(s)).digest();

export const masterConfigured = () => PIN.length > 0;

export function isMasterPin(pin) {
  if (!PIN || pin == null || pin === '') return false;
  return timingSafeEqual(digest(pin), digest(PIN));
}

export function clientIp(req) {
  return String(req.headers.get('x-nf-client-connection-ip') || req.headers.get('x-forwarded-for') || 'unknown').split(',')[0].trim();
}

let ready = false;
async function init() {
  if (ready) return;
  await sql`create table if not exists master_attempts (ip text primary key, failures int not null default 0, window_start timestamptz not null default now())`;
  ready = true;
}

// Throttled check used by both the unlock endpoint and gate overrides on save.
export async function checkMaster(req, pin) {
  if (!masterConfigured()) return { ok: false, status: 503, error: 'master_not_configured: set MASTER_PIN in Netlify environment variables' };
  if (!pin) return { ok: false, status: 401, error: 'master_required' };
  await init();
  const ip = clientIp(req);
  const rows = await sql`select failures, window_start > now() - make_interval(mins => ${WINDOW_MIN}) as fresh from master_attempts where ip = ${ip}`;
  const failures = rows.length && rows[0].fresh ? rows[0].failures : 0;
  if (failures >= MAX_ATTEMPTS) return { ok: false, status: 429, error: 'Too many wrong PINs. Try again in ' + WINDOW_MIN + ' minutes.' };
  if (isMasterPin(pin)) {
    if (rows.length) await sql`delete from master_attempts where ip = ${ip}`;
    return { ok: true };
  }
  await sql`insert into master_attempts (ip, failures, window_start) values (${ip}, 1, now())
            on conflict (ip) do update set
              failures = case when master_attempts.window_start > now() - make_interval(mins => ${WINDOW_MIN}) then master_attempts.failures + 1 else 1 end,
              window_start = case when master_attempts.window_start > now() - make_interval(mins => ${WINDOW_MIN}) then master_attempts.window_start else now() end`;
  return { ok: false, status: 401, error: 'wrong_pin' };
}
