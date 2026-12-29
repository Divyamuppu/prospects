import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql, json } from './_db.mjs';
import { initAuth } from './_auth.mjs';

// OAuth 2.1 for the Claude plug-in: Claude registers itself (DCR), the person signs in with their board name + PIN,
// and Claude gets a short-lived access token plus a rotating refresh token. Only hashes of codes and tokens are stored.
export const ACCESS_TTL_SEC = 60 * 60;
export const REFRESH_TTL_DAYS = 60;
export const CODE_TTL_SEC = 5 * 60;
export const SCOPE = 'board';
const REUSE_GRACE_SEC = 120;   // a refresh token reused this soon after rotation is refused, not treated as theft

export const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
export const newToken = (n = 32) => randomBytes(n).toString('base64url');
export const origin = (req) => new URL(req.url).origin;
export const resourceUrl = (req) => origin(req) + '/mcp';
export const prmUrl = (req) => origin(req) + '/.well-known/oauth-protected-resource';

export function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
export function pkceOk(verifier, challenge) {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(String(verifier || ''))) return false;
  const want = createHash('sha256').update(String(verifier)).digest('base64url');
  return safeEqual(want, challenge);
}

// Where Claude may send people back to: Claude's hosted callback, and Claude Code's loopback on any port.
const HOSTED = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
const extra = () => String(process.env.MCP_REDIRECT_URIS || '').split(',').map(s => s.trim()).filter(Boolean);
export function isLoopback(u) {
  try { const x = new URL(u); return x.protocol === 'http:' && (x.hostname === 'localhost' || x.hostname === '127.0.0.1') && !x.username && !x.password && !x.hash; }
  catch (e) { return false; }
}
export function redirectAllowed(u) {
  if (typeof u !== 'string' || u.length > 500) return false;
  return HOSTED.includes(u) || extra().includes(u) || isLoopback(u);
}
/** Exact match, except a loopback address may use any port (RFC 8252). */
export function redirectMatches(registered, given) {
  if (!Array.isArray(registered) || typeof given !== 'string') return false;
  if (registered.includes(given)) return true;
  if (!isLoopback(given)) return false;
  const g = new URL(given);
  return registered.some(r => {
    if (!isLoopback(r)) return false;
    const x = new URL(r);
    return x.hostname === g.hostname && x.pathname === g.pathname && x.search === g.search;
  });
}

export async function getClient(clientId) {
  await initAuth();
  if (!clientId || String(clientId).length > 100) return null;
  const rows = await sql`select * from atom_oauth_clients where client_id = ${String(clientId)}`;
  return rows[0] || null;
}

/** Tokens for one sign-in "family": rotating refresh tokens stay in the same family. */
export async function issueTokens({ userId, clientId, scope, family }) {
  const access = newToken(), refresh = newToken();
  const fam = family || newToken(12);
  await sql`insert into atom_oauth_tokens (token_hash, kind, user_id, client_id, family, scope, expires_at)
            values (${sha(access)}, 'access', ${userId}, ${clientId}, ${fam}, ${scope}, now() + make_interval(secs => ${ACCESS_TTL_SEC}))`;
  await sql`insert into atom_oauth_tokens (token_hash, kind, user_id, client_id, family, scope, expires_at)
            values (${sha(refresh)}, 'refresh', ${userId}, ${clientId}, ${fam}, ${scope}, now() + make_interval(days => ${REFRESH_TTL_DAYS}))`;
  await sql`update atom_oauth_clients set last_used = now() where client_id = ${clientId}`;
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_SEC, refresh_token: refresh, scope };
}

/** Rotate a refresh token. Returns tokens, or { error } with an RFC 6749 error code. */
export async function refreshTokens({ refreshToken, clientId }) {
  await initAuth();
  const rows = await sql`select t.*, u.disabled, u.must_change, extract(epoch from (now() - t.rotated_at)) as since_rotated
                         from atom_oauth_tokens t join atom_users u on u.id = t.user_id
                         where t.token_hash = ${sha(refreshToken)} and t.kind = 'refresh'`;
  const t = rows[0];
  if (!t || t.client_id !== clientId) return { error: 'invalid_grant', error_description: 'Unknown refresh token.' };
  if (t.revoked) return { error: 'invalid_grant', error_description: 'This sign-in was ended. Connect again.' };
  if (t.rotated_at) {
    if (Number(t.since_rotated) > REUSE_GRACE_SEC) await sql`update atom_oauth_tokens set revoked = true where family = ${t.family}`;
    return { error: 'invalid_grant', error_description: 'This refresh token was already used.' };
  }
  if (new Date(t.expires_at) <= new Date()) return { error: 'invalid_grant', error_description: 'The sign-in expired. Connect again.' };
  if (t.disabled || t.must_change) return { error: 'invalid_grant', error_description: 'This person can no longer sign in.' };
  const done = await sql`update atom_oauth_tokens set rotated_at = now() where token_hash = ${t.token_hash} and rotated_at is null returning token_hash`;
  if (!done.length) return { error: 'invalid_grant', error_description: 'This refresh token was already used.' };
  await sql`delete from atom_oauth_tokens where family = ${t.family} and expires_at < now()`;
  return issueTokens({ userId: t.user_id, clientId, scope: t.scope, family: t.family });
}

export async function revokeToken(token) {
  await initAuth();
  const rows = await sql`select family from atom_oauth_tokens where token_hash = ${sha(token)}`;
  if (rows[0]) await sql`update atom_oauth_tokens set revoked = true where family = ${rows[0].family}`;
}

/** The person behind a Bearer token, or a 401 Response that tells Claude where to sign in. */
export async function requireBearer(req) {
  const unauthorized = (desc) => new Response(JSON.stringify({ error: 'invalid_token', error_description: desc }), {
    status: 401,
    headers: {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'WWW-Authenticate': 'Bearer resource_metadata="' + prmUrl(req) + '"' + (desc ? ', error="invalid_token", error_description="' + desc.replace(/"/g, "'") + '"' : ''),
    },
  });
  const h = req.headers.get('authorization') || '';
  const m = /^Bearer\s+([A-Za-z0-9\-._~+/]+=*)$/i.exec(h.trim());
  if (!m) return { response: unauthorized('') };
  await initAuth();
  const rows = await sql`select t.token_hash, t.user_id, t.client_id, t.scope, t.last_used < now() - interval '5 minutes' or t.last_used is null as stale,
                                u.name, u.disabled, u.must_change
                         from atom_oauth_tokens t join atom_users u on u.id = t.user_id
                         where t.token_hash = ${sha(m[1])} and t.kind = 'access' and not t.revoked and t.expires_at > now()`;
  const r = rows[0];
  if (!r) return { response: unauthorized('The access token is invalid or expired.') };
  if (r.disabled || r.must_change) return { response: unauthorized('This person can no longer use the board.') };
  if (r.stale) await sql`update atom_oauth_tokens set last_used = now() where token_hash = ${r.token_hash}`;
  return { user: { userId: r.user_id, name: r.name, isMaster: false, clientId: r.client_id } };
}

export const oauthJson = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache', 'Access-Control-Allow-Origin': '*', ...headers },
});
export { json };
