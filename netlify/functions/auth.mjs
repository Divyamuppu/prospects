import { sql, json } from './_db.mjs';
import {
  initAuth, getSession, startSession, endSession, endUserSessions, clearCookie,
  findTeamMember, teamPeople, userByName, ensureUser, checkPersonSecret, hashSecret, verifySecret,
  isMasterPin, masterConfigured, ipBlocked, noteIpFailure, clearIpFailures, IP_LOCK_MESSAGE,
  PIN_RE, newCode, CODE_TTL_HOURS, nameKey,
} from './_auth.mjs';

const withCookie = (body, cookie, status = 200) => {
  const r = json(body, status);
  r.headers.append('Set-Cookie', cookie);
  return r;
};
const clean = (v, max = 80) => String(v ?? '').trim().slice(0, max);
// PINs anyone would guess first.
function weakPin(pin) {
  if (/^(\d)\1+$/.test(pin)) return true;
  const up = '0123456789012345', down = '9876543210987654';
  return up.includes(pin) || down.includes(pin);
}

async function me(session) {
  const member = await findTeamMember(session.name);
  return { name: session.name, email: member ? member.email : '', isMaster: session.isMaster, mustChangePin: session.mustChange, hasPin: session.hasPin };
}

export default async (req) => {
  try {
    await initAuth();
    if (req.method === 'GET') {
      const s = await getSession(req);
      if (!s) return json({ error: 'signed_out' }, 401);
      return json({ user: await me(s), masterConfigured: masterConfigured() });
    }
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    let b;
    try { b = await req.json(); } catch (e) { return json({ error: 'invalid_json' }, 400); }
    const action = clean(b?.action, 32);

    // ---------- Sign in with your own PIN, a one-time code from Master, or the Master PIN ----------
    if (action === 'login') {
      const name = clean(b.name);
      const pin = clean(b.pin, 64);
      if (!name || !pin) return json({ error: 'Enter your name and PIN.' }, 400);
      if (await ipBlocked(req)) return json({ error: IP_LOCK_MESSAGE }, 429);
      const team = await teamPeople();
      const member = await findTeamMember(name);
      if (isMasterPin(pin)) {
        if (!member && team.length) { await noteIpFailure(req); return json({ error: name + ' is not on the team. Ask Master to add you in Team.' }, 401); }
        const user = await ensureUser(member ? member.name : name);
        await clearIpFailures(req);
        const cookie = await startSession(user.id, true);
        return withCookie({ user: { name: user.name, email: member ? member.email : '', isMaster: true, mustChangePin: false, hasPin: !!user.pin_hash } }, cookie);
      }
      if (!member) { await noteIpFailure(req); return json({ error: name + ' is not on the team. Check the spelling, or ask Master to add you in Team.' }, 401); }
      const user = (await userByName(member.name)) || (await ensureUser(member.name));
      const r = await checkPersonSecret(req, user, pin);
      if (!r.ok) return json({ error: r.error }, r.status);
      if (r.viaCode) await sql`update atom_users set must_change = true, code_hash = null, code_expires = null where id = ${user.id}`;
      await clearIpFailures(req);
      const cookie = await startSession(user.id, false);
      return withCookie({ user: { name: user.name, email: member.email, isMaster: false, mustChangePin: r.viaCode || !!user.must_change, hasPin: !!user.pin_hash } }, cookie);
    }

    if (action === 'logout') {
      const s = await getSession(req);
      if (s) await endSession(s.tokenHash);
      return withCookie({ ok: true }, clearCookie());
    }

    // Everything below needs a signed-in person.
    const s = await getSession(req);
    if (!s) return json({ error: 'signed_out', message: 'Sign in to continue.' }, 401);

    // ---------- Choose / change your own PIN ----------
    if (action === 'set-pin') {
      const next = clean(b.newPin, 16);
      if (!PIN_RE.test(next)) return json({ error: 'Your PIN must be 4 to 8 digits.' }, 400);
      if (weakPin(next)) return json({ error: 'That PIN is too easy to guess (like 1111 or 1234). Pick another.' }, 400);
      if (isMasterPin(next)) return json({ error: 'Pick a PIN different from the Master PIN.' }, 400);
      const user = await userByName(s.name);
      if (!user) return json({ error: 'signed_out' }, 401);
      if (!s.mustChange && user.pin_hash) {
        if (await ipBlocked(req)) return json({ error: IP_LOCK_MESSAGE }, 429);
        if (!(await verifySecret(clean(b.currentPin, 16), user.pin_hash))) { await noteIpFailure(req); return json({ error: 'Your current PIN is wrong.' }, 401); }
      }
      await sql`update atom_users set pin_hash = ${await hashSecret(next)}, pin_set_at = now(), must_change = false,
                code_hash = null, code_expires = null, failed = 0, locked_until = null where id = ${user.id}`;
      await sql`delete from atom_sessions where user_id = ${user.id} and token_hash <> ${s.tokenHash}`;
      return json({ ok: true, user: { ...(await me(s)), mustChangePin: false, hasPin: true } });
    }

    if (s.mustChange) return json({ error: 'pin_change_required', message: 'Choose your own PIN to continue.' }, 403);

    // ---------- Master mode for this session ----------
    if (action === 'elevate') {
      if (!masterConfigured()) return json({ error: 'master_not_configured: set MASTER_PIN in Netlify environment variables' }, 503);
      if (await ipBlocked(req)) return json({ error: IP_LOCK_MESSAGE }, 429);
      if (!isMasterPin(clean(b.masterPin, 64))) { await noteIpFailure(req); return json({ error: 'Wrong Master PIN.' }, 401); }
      await clearIpFailures(req);
      await sql`update atom_sessions set is_master = true where token_hash = ${s.tokenHash}`;
      return json({ ok: true, user: { ...(await me(s)), isMaster: true } });
    }
    if (action === 'drop-master') {
      await sql`update atom_sessions set is_master = false where token_hash = ${s.tokenHash}`;
      return json({ ok: true, user: { ...(await me(s)), isMaster: false } });
    }

    // ---------- Master: PIN status, reset codes, renames and removals ----------
    if (!s.isMaster) return json({ error: 'Master access is required.' }, 403);

    if (action === 'team-status') {
      const team = await teamPeople();
      const users = await sql`select name_key, pin_hash is not null as has_pin, pin_set_at, code_expires > now() as code_live,
                                     code_issued_at, last_login, locked_until > now() as locked, disabled
                              from atom_users`;
      const byKey = Object.fromEntries(users.map(u => [u.name_key, u]));
      const linked = await sql`select u.name_key from atom_oauth_tokens t join atom_users u on u.id = t.user_id
                               where t.kind = 'refresh' and not t.revoked and t.rotated_at is null and t.expires_at > now() group by u.name_key`;
      const claude = new Set(linked.map(r => r.name_key));
      return json({ people: team.map(p => {
        const u = byKey[nameKey(p.name)];
        return { name: p.name, hasPin: !!(u && u.has_pin && !u.disabled), pinSetAt: u?.pin_set_at || null, codePending: !!(u && u.code_live),
                 codeIssuedAt: u?.code_issued_at || null, lastLogin: u?.last_login || null, locked: !!(u && u.locked), claude: claude.has(nameKey(p.name)) };
      }) });
    }

    if (action === 'issue-code') {
      const member = await findTeamMember(b.name);
      if (!member) return json({ error: 'Add ' + clean(b.name) + ' to the team first.' }, 404);
      const user = await ensureUser(member.name);
      const code = newCode();
      await sql`update atom_users set pin_hash = null, pin_set_at = null, code_hash = ${await hashSecret(code)},
                code_expires = now() + make_interval(hours => ${CODE_TTL_HOURS}), code_issued_at = now(),
                must_change = false, failed = 0, locked_until = null, disabled = false where id = ${user.id}`;
      await endUserSessions(user.id);
      return json({ ok: true, name: member.name, code, expiresInHours: CODE_TTL_HOURS });
    }

    if (action === 'rename-user') {
      const from = clean(b.from), to = clean(b.to);
      if (!from || !to) return json({ error: 'Both names are needed.' }, 400);
      if (nameKey(from) === nameKey(to)) return json({ ok: true });
      const existing = await userByName(to);
      if (existing && !existing.disabled) return json({ error: to + ' already has a sign-in.' }, 409);
      if (existing) await sql`delete from atom_users where id = ${existing.id}`;
      await sql`update atom_users set name = ${to}, name_key = ${nameKey(to)} where name_key = ${nameKey(from)}`;
      return json({ ok: true });
    }

    if (action === 'remove-user') {
      const user = await userByName(b.name);
      if (!user) return json({ ok: true });
      if (user.id === s.userId) return json({ error: 'You cannot remove yourself while signed in.' }, 400);
      await sql`update atom_users set disabled = true, pin_hash = null, code_hash = null, code_expires = null where id = ${user.id}`;
      await endUserSessions(user.id);
      return json({ ok: true });
    }

    return json({ error: 'unknown_action' }, 400);
  } catch (e) { return json({ error: String(e.message || e) }, 500); }
};
export const config = { path: '/api/auth' };
