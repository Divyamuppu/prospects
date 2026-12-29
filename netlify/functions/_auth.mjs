import { createHash, timingSafeEqual, randomBytes, randomInt, scrypt as scryptCb } from 'node:crypto';
import { promisify } from 'node:util';
import { sql, json } from './_db.mjs';

const scrypt = promisify(scryptCb);

// The Master PIN lives only in the server's environment (MASTER_PIN), never in the page.
const MASTER_PIN = () => String(process.env.MASTER_PIN || '').trim();
export const masterConfigured = () => MASTER_PIN().length > 0;

export const SESSION_COOKIE = 'atom_session';
const SESSION_DAYS = 30;
export const PIN_RE = /^\d{4,8}$/;
const USER_MAX_FAILS = 5;          // wrong PINs for one person before a lock…
const USER_LOCK_MIN = 15;          // …of this many minutes
const IP_MAX_FAILS = 30;           // wrong sign-ins from one address…
const IP_WINDOW_MIN = 15;          // …per this many minutes
const CODE_HOURS = 24;             // one-time setup / reset codes expire after this

const sha256 = (s) => createHash('sha256').update(String(s)).digest();
const sha256hex = (s) => createHash('sha256').update(String(s)).digest('hex');
export const nameKey = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export function isMasterPin(pin) {
  const m = MASTER_PIN();
  if (!m || pin == null || pin === '') return false;
  return timingSafeEqual(sha256(pin), sha256(m));
}

export async function hashSecret(secret) {
  const salt = randomBytes(16);
  const key = await scrypt(String(secret), salt, 32);
  return 'scrypt$' + salt.toString('base64') + '$' + Buffer.from(key).toString('base64');
}
export async function verifySecret(secret, stored) {
  if (!stored || typeof stored !== 'string') {
    await scrypt(String(secret), randomBytes(16), 32);       // same work either way, so timing says nothing
    return false;
  }
  const [alg, saltB64, keyB64] = stored.split('$');
  if (alg !== 'scrypt' || !saltB64 || !keyB64) return false;
  const want = Buffer.from(keyB64, 'base64');
  const got = Buffer.from(await scrypt(String(secret), Buffer.from(saltB64, 'base64'), want.length));
  return got.length === want.length && timingSafeEqual(got, want);
}

export function clientIp(req) {
  return String(req.headers.get('x-nf-client-connection-ip') || req.headers.get('x-forwarded-for') || 'unknown').split(',')[0].trim();
}

let ready = false;
export async function initAuth() {
  if (ready) return;
  await sql`create table if not exists master_attempts (ip text primary key, failures int not null default 0, window_start timestamptz not null default now())`;
  await sql`create table if not exists atom_users (
    id text primary key,
    name text not null,
    name_key text not null unique,
    pin_hash text,
    pin_set_at timestamptz,
    code_hash text,
    code_expires timestamptz,
    code_issued_at timestamptz,
    must_change boolean not null default false,
    failed int not null default 0,
    locked_until timestamptz,
    last_login timestamptz,
    disabled boolean not null default false,
    created_at timestamptz not null default now()
  )`;
  await sql`create table if not exists atom_sessions (
    token_hash text primary key,
    user_id text not null references atom_users(id) on delete cascade,
    is_master boolean not null default false,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    last_seen timestamptz not null default now()
  )`;
  await sql`create index if not exists atom_sessions_user_idx on atom_sessions (user_id)`;
  // Claude plug-in (OAuth): registered apps, one-time sign-in codes and tokens. Tokens die with the person.
  await sql`create table if not exists atom_oauth_clients (
    client_id text primary key,
    client_name text not null default '',
    redirect_uris jsonb not null,
    secret_hash text,
    auth_method text not null default 'none',
    created_ip text,
    created_at timestamptz not null default now(),
    last_used timestamptz
  )`;
  await sql`create table if not exists atom_oauth_codes (
    code_hash text primary key,
    client_id text not null,
    user_id text not null references atom_users(id) on delete cascade,
    redirect_uri text not null,
    code_challenge text not null,
    scope text not null default '',
    expires_at timestamptz not null,
    used boolean not null default false
  )`;
  await sql`create table if not exists atom_oauth_tokens (
    token_hash text primary key,
    kind text not null,
    user_id text not null references atom_users(id) on delete cascade,
    client_id text not null,
    family text not null,
    scope text not null default '',
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    rotated_at timestamptz,
    revoked boolean not null default false,
    last_used timestamptz
  )`;
  await sql`create index if not exists atom_oauth_tokens_user_idx on atom_oauth_tokens (user_id)`;
  await sql`create index if not exists atom_oauth_tokens_family_idx on atom_oauth_tokens (family)`;
  ready = true;
}

// ---------- Team list (the board's 'people' row is the source of truth for who is on the team) ----------
export async function teamPeople() {
  const rows = await sql`select data from atom_board where key = 'people'`;
  const list = rows.length && Array.isArray(rows[0].data) ? rows[0].data : [];
  return list.map(x => (typeof x === 'string' ? { name: x, email: '' } : { name: String(x?.name ?? ''), email: String(x?.email ?? '') }))
    .filter(x => x.name.trim());
}
export async function findTeamMember(name) {
  const k = nameKey(name);
  if (!k) return null;
  const people = await teamPeople();
  return people.find(p => nameKey(p.name) === k) || null;
}
export async function userByName(name) {
  const rows = await sql`select * from atom_users where name_key = ${nameKey(name)}`;
  return rows[0] || null;
}
export async function ensureUser(name) {
  const clean = String(name).trim().slice(0, 80);
  const id = randomBytes(12).toString('base64url');
  await sql`insert into atom_users (id, name, name_key) values (${id}, ${clean}, ${nameKey(clean)})
            on conflict (name_key) do update set disabled = false, name = excluded.name`;
  return userByName(clean);
}

// ---------- Throttling by address (on top of the per-person lock) ----------
export async function ipBlocked(req) {
  const rows = await sql`select failures, window_start > now() - make_interval(mins => ${IP_WINDOW_MIN}) as fresh from master_attempts where ip = ${clientIp(req)}`;
  return !!(rows.length && rows[0].fresh && rows[0].failures >= IP_MAX_FAILS);
}
export async function noteIpFailure(req) {
  await sql`insert into master_attempts (ip, failures, window_start) values (${clientIp(req)}, 1, now())
            on conflict (ip) do update set
              failures = case when master_attempts.window_start > now() - make_interval(mins => ${IP_WINDOW_MIN}) then master_attempts.failures + 1 else 1 end,
              window_start = case when master_attempts.window_start > now() - make_interval(mins => ${IP_WINDOW_MIN}) then master_attempts.window_start else now() end`;
}
export async function clearIpFailures(req) { await sql`delete from master_attempts where ip = ${clientIp(req)}`; }
export const IP_LOCK_MESSAGE = 'Too many wrong attempts from this network. Try again in ' + IP_WINDOW_MIN + ' minutes.';

/**
 * Check a person's PIN or one-time code. Returns { ok, user, viaCode } or { ok:false, status, error }.
 * Wrong attempts count towards a lock on that person and on the address.
 */
export async function checkPersonSecret(req, user, secret) {
  if (user.disabled) return { ok: false, status: 403, error: 'This person has been removed from the team.' };
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    const mins = Math.max(1, Math.ceil((new Date(user.locked_until) - new Date()) / 60000));
    return { ok: false, status: 429, error: 'Too many wrong PINs for ' + user.name + '. Try again in ' + mins + ' min, or ask Master for a reset code.' };
  }
  if (user.pin_hash && await verifySecret(secret, user.pin_hash)) return { ok: true, user, viaCode: false };
  const codeLive = user.code_hash && user.code_expires && new Date(user.code_expires) > new Date();
  if (codeLive && await verifySecret(secret, user.code_hash)) return { ok: true, user, viaCode: true };
  const fails = (user.failed || 0) + 1;
  if (fails >= USER_MAX_FAILS) await sql`update atom_users set failed = 0, locked_until = now() + make_interval(mins => ${USER_LOCK_MIN}) where id = ${user.id}`;
  else await sql`update atom_users set failed = ${fails} where id = ${user.id}`;
  await noteIpFailure(req);
  if (!user.pin_hash && !codeLive) return { ok: false, status: 401, error: user.name + ' has no PIN yet. Ask Master for a one-time setup code.' };
  return { ok: false, status: 401, error: fails >= USER_MAX_FAILS ? 'Too many wrong PINs. ' + user.name + ' is locked for ' + USER_LOCK_MIN + ' minutes.' : 'Wrong PIN.' };
}

// ---------- Sessions ----------
function cookieHeader(token, maxAgeSec) {
  return SESSION_COOKIE + '=' + token + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + maxAgeSec;
}
export async function startSession(userId, isMaster) {
  const token = randomBytes(32).toString('base64url');
  await sql`insert into atom_sessions (token_hash, user_id, is_master, expires_at)
            values (${sha256hex(token)}, ${userId}, ${!!isMaster}, now() + make_interval(days => ${SESSION_DAYS}))`;
  await sql`update atom_users set failed = 0, locked_until = null, last_login = now() where id = ${userId}`;
  return cookieHeader(token, SESSION_DAYS * 86400);
}
export const clearCookie = () => cookieHeader('', 0);
function readToken(req) {
  const raw = req.headers.get('cookie') || '';
  const m = raw.split(/;\s*/).find(c => c.startsWith(SESSION_COOKIE + '='));
  return m ? m.slice(SESSION_COOKIE.length + 1) : '';
}
/** The signed-in person for this request, or null. */
export async function getSession(req) {
  const token = readToken(req);
  if (!token || token.length > 200) return null;
  await initAuth();
  const rows = await sql`select s.token_hash, s.is_master, s.last_seen < now() - interval '10 minutes' as stale,
                                u.id, u.name, u.must_change, u.pin_hash is not null as has_pin, u.disabled
                         from atom_sessions s join atom_users u on u.id = s.user_id
                         where s.token_hash = ${sha256hex(token)} and s.expires_at > now()`;
  const r = rows[0];
  if (!r || r.disabled) return null;
  if (r.stale) await sql`update atom_sessions set last_seen = now(), expires_at = now() + make_interval(days => ${SESSION_DAYS}) where token_hash = ${r.token_hash}`;
  return { tokenHash: r.token_hash, userId: r.id, name: r.name, isMaster: !!r.is_master, mustChange: !!r.must_change, hasPin: !!r.has_pin };
}
/** Use at the top of every API: returns the session, or a 401 Response to return as is. */
export async function requireSession(req) {
  const s = await getSession(req);
  if (!s) return { response: json({ error: 'signed_out', message: 'Sign in to continue.' }, 401) };
  if (s.mustChange) return { response: json({ error: 'pin_change_required', message: 'Choose your own PIN to continue.' }, 403), session: s };
  return { session: s };
}
export async function endSession(tokenHash) { await sql`delete from atom_sessions where token_hash = ${tokenHash}`; }
export async function endUserSessions(userId) {
  await initAuth();
  await sql`delete from atom_sessions where user_id = ${userId}`;
  await sql`delete from atom_oauth_tokens where user_id = ${userId}`;      // also disconnects their Claude plug-in
}

export function newCode() { return String(randomInt(0, 1000000)).padStart(6, '0'); }
export const CODE_TTL_HOURS = CODE_HOURS;
