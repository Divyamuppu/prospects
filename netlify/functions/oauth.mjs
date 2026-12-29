import { randomBytes } from 'node:crypto';
import { sql } from './_db.mjs';
import {
  initAuth, getSession, findTeamMember, userByName, checkPersonSecret, isMasterPin, ipBlocked, clearIpFailures, IP_LOCK_MESSAGE, clientIp, PIN_RE,
} from './_auth.mjs';
import {
  SCOPE, CODE_TTL_SEC, sha, newToken, origin, resourceUrl, pkceOk, isLoopback, redirectAllowed, redirectMatches,
  getClient, issueTokens, refreshTokens, revokeToken, oauthJson, safeEqual,
} from './_oauth.mjs';

// Sign-in for the Claude plug-in. Discovery documents, client registration, the board's own sign-in page, and tokens.
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version' };
const MAX_REG_PER_HOUR = 20;

function asMetadata(req) {
  const o = origin(req);
  return {
    issuer: o,
    authorization_endpoint: o + '/oauth/authorize',
    token_endpoint: o + '/oauth/token',
    registration_endpoint: o + '/oauth/register',
    revocation_endpoint: o + '/oauth/revoke',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: [SCOPE, 'offline_access'],
    authorization_response_iss_parameter_supported: true,
    service_documentation: o + '/',
  };
}
function prMetadata(req) {
  return {
    resource: resourceUrl(req),
    authorization_servers: [origin(req)],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Work in Prospects',
  };
}

async function readParams(req) {
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  const raw = await req.text();
  if (raw.length > 20000) return null;
  if (ct.includes('application/json')) { try { const j = JSON.parse(raw || '{}'); return j && typeof j === 'object' ? j : null; } catch (e) { return null; } }
  return Object.fromEntries(new URLSearchParams(raw));
}
function basicAuth(req) {
  const h = req.headers.get('authorization') || '';
  const m = /^Basic\s+(.+)$/i.exec(h);
  if (!m) return null;
  try {
    const [id, secret] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
    return { id: decodeURIComponent(id || ''), secret: decodeURIComponent(secret || '') };
  } catch (e) { return null; }
}
/** The client making a token or revoke request, checked against its secret when it has one. */
async function authClient(req, p) {
  const basic = basicAuth(req);
  const id = basic ? basic.id : String(p.client_id || '');
  const secret = basic ? basic.secret : (p.client_secret != null ? String(p.client_secret) : null);
  const c = await getClient(id);
  if (!c) return { error: 'invalid_client' };
  if (c.secret_hash) { if (!secret || !safeEqual(sha(secret), c.secret_hash)) return { error: 'invalid_client' }; }
  return { client: c };
}

// ---------- The sign-in page Claude opens ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const AUTH_FIELDS = ['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'];

function page({ title, body, formAction, status = 200 }) {
  const csp = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" + (formAction ? ' ' + formAction : '');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><meta name="robots" content="noindex">
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#f3f4f8;font-family:Montserrat,system-ui,-apple-system,'Segoe UI',sans-serif;color:#14161c;display:flex;align-items:center;justify-content:center;padding:20px}
.card{width:100%;max-width:400px;background:#fff;border-radius:18px;box-shadow:0 12px 32px rgba(17,20,45,.12);padding:24px 20px;display:flex;flex-direction:column;gap:14px}
.top{display:flex;align-items:center;justify-content:space-between}.logo{font-size:22px;font-weight:700;letter-spacing:-.01em}.kick{font-size:11px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:#5c6170}
h1{margin:0;font-size:18px;line-height:1.35}p{margin:0;font-size:14px;line-height:1.5;color:#3d414b}
label{display:flex;flex-direction:column;gap:5px}label span{font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#5c6170}
input{font:500 16px inherit;font-family:inherit;border:1px solid #c4c8d4;border-radius:10px;padding:11px 12px;min-height:46px;width:100%}input:focus{outline:2px solid #2547f4;outline-offset:1px;border-color:#2547f4}
.row{display:flex;gap:10px}button{min-height:48px;border-radius:12px;font:600 15px inherit;font-family:inherit;cursor:pointer}.cancel{flex:1;border:1px solid #c4c8d4;background:#fff;color:#14161c}.allow{flex:2;border:none;background:#2547f4;color:#fff;font-weight:700}
.allow:hover{background:#1a36c4}.err{background:#fdecee;color:#8f1c2c;border-radius:10px;padding:10px 12px;font-size:14px;line-height:1.45}.warn{background:#fff6e0;color:#6b4b00;border-radius:10px;padding:10px 12px;font-size:13px;line-height:1.45}
.small{font-size:12px;color:#5c6170}
</style></head><body><main class="card">
<div class="top"><span class="logo">a·tom.</span><span class="kick">Work in Prospects</span></div>
${body}
</main></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': csp, 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' } });
}
function errorPage(message, status = 400) {
  return page({ title: 'Cannot connect', status, body: `<h1>Cannot connect Claude</h1><p>${esc(message)}</p><p class="small">Go back to Claude and try connecting again.</p>` });
}
function redirectWith(redirectUri, params) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { Location: u.href, 'Cache-Control': 'no-store' } });
}

/** Checks the request Claude opened. Returns { fatal } (show a page), { redirectError } (send back to Claude) or { ok, p, client }. */
async function checkAuthorizeRequest(req, p) {
  const client = await getClient(p.client_id);
  if (!client) return { fatal: 'This connection is not registered with the board.' };
  const redirect = String(p.redirect_uri || '');
  if (!redirectMatches(client.redirect_uris, redirect) || !redirectAllowed(redirect)) return { fatal: 'The return address does not match this connection.' };
  const back = (error, error_description) => ({ redirectError: redirectWith(redirect, { error, error_description, state: p.state }) });
  if (p.response_type !== 'code') return back('unsupported_response_type', 'Only the code flow is supported.');
  if (!/^[A-Za-z0-9_-]{43}$/.test(String(p.code_challenge || '')) || String(p.code_challenge_method || '') !== 'S256') return back('invalid_request', 'PKCE with S256 is required.');
  if (p.resource && p.resource !== resourceUrl(req) && p.resource !== origin(req) && p.resource !== origin(req) + '/') return back('invalid_target', 'Unknown resource.');
  if (String(p.state || '').length > 1000) return back('invalid_request', 'State is too long.');
  return { ok: true, client, redirect };
}

function signInPage(req, p, client, { name = '', error = '', status = 200 } = {}) {
  const redirectHost = new URL(p.redirect_uri).host;
  const loop = isLoopback(p.redirect_uri);
  const appName = String(client.client_name || 'Claude').slice(0, 60);
  const hidden = AUTH_FIELDS.map(k => (p[k] != null && p[k] !== '' ? `<input type="hidden" name="${k}" value="${esc(p[k])}">` : '')).join('');
  const body = `
<h1>${esc(appName)} wants to work on the board as you</h1>
<p>It can read prospects, fill in details, move stages, post updates, add documents and manage your to-dos, with the same rules as the board.</p>
${error ? `<div class="err" role="alert">${esc(error)}</div>` : ''}
${loop ? `<div class="warn">This sends you back to an app on this computer (${esc(redirectHost)}), such as Claude Code. Only continue if you started this.</div>` : ''}
<form method="post" action="/oauth/authorize" autocomplete="on" style="display:flex;flex-direction:column;gap:12px">
${hidden}
<label><span>Your name</span><input name="name" value="${esc(name)}" autocomplete="username" required maxlength="80" autocapitalize="words"></label>
<label><span>PIN</span><input name="pin" type="password" inputmode="numeric" autocomplete="current-password" required maxlength="8" pattern="\\d{4,8}" ${name ? 'autofocus' : ''}></label>
<div class="row"><button class="cancel" type="submit" name="action" value="cancel" formnovalidate>Cancel</button><button class="allow" type="submit" name="action" value="allow">Allow</button></div>
</form>
<p class="small">You'll go back to ${esc(redirectHost)}. Disconnect any time in Claude; Master can also sign you out from Team.</p>`;
  const fa = loop ? 'http://localhost:* http://127.0.0.1:*' : new URL(p.redirect_uri).origin;
  return page({ title: 'Connect Claude to Work in Prospects', body, formAction: fa, status });
}

async function authorize(req) {
  await initAuth();
  if (req.method === 'GET') {
    const p = Object.fromEntries(new URL(req.url).searchParams);
    const c = await checkAuthorizeRequest(req, p);
    if (c.fatal) return errorPage(c.fatal);
    if (c.redirectError) return c.redirectError;
    const s = await getSession(req);
    return signInPage(req, p, c.client, { name: s ? s.name : '' });
  }
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const p = await readParams(req);
  if (!p) return errorPage('The sign-in form could not be read.');
  const c = await checkAuthorizeRequest(req, p);
  if (c.fatal) return errorPage(c.fatal);
  if (c.redirectError) return c.redirectError;
  if (p.action === 'cancel') return redirectWith(c.redirect, { error: 'access_denied', error_description: 'The person cancelled.', state: p.state });

  const name = String(p.name || '').trim().slice(0, 80);
  const pin = String(p.pin || '').trim();
  const again = (error, status = 401) => signInPage(req, p, c.client, { name, error, status });
  if (await ipBlocked(req)) return again(IP_LOCK_MESSAGE, 429);
  if (!name || !PIN_RE.test(pin)) return again('Enter your name and your 4–8 digit PIN.', 400);
  const member = await findTeamMember(name);
  const user = member ? await userByName(member.name) : null;
  if (isMasterPin(pin)) return again('Use your own PIN here. Claude works as you, not as Master.', 400);
  if (!member || !user) return again('That name is not on the team. Use the name you sign in to the board with.');
  const chk = await checkPersonSecret(req, user, pin);
  if (!chk.ok) return again(chk.error, chk.status || 401);
  if (chk.viaCode || user.must_change || !user.pin_hash) return again('Sign in to the board once and choose your own PIN, then connect Claude.', 403);
  await clearIpFailures(req);
  await sql`update atom_users set failed = 0, locked_until = null where id = ${user.id}`;

  const code = newToken();
  await sql`insert into atom_oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at)
            values (${sha(code)}, ${c.client.client_id}, ${user.id}, ${c.redirect}, ${String(p.code_challenge)}, ${SCOPE}, now() + make_interval(secs => ${CODE_TTL_SEC}))`;
  await sql`delete from atom_oauth_codes where expires_at < now() - interval '1 day'`;
  return redirectWith(c.redirect, { code, state: p.state, iss: origin(req) });
}

async function register(req) {
  await initAuth();
  let b;
  try { b = await req.json(); } catch (e) { return oauthJson({ error: 'invalid_client_metadata', error_description: 'Send JSON.' }, 400); }
  const uris = Array.isArray(b?.redirect_uris) ? b.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 5) return oauthJson({ error: 'invalid_redirect_uri', error_description: 'Give 1 to 5 redirect URIs.' }, 400);
  const bad = uris.find(u => !redirectAllowed(u));
  if (bad) return oauthJson({ error: 'invalid_redirect_uri', error_description: 'This board only accepts Claude\'s callback addresses.' }, 400);
  const grants = Array.isArray(b.grant_types) ? b.grant_types : ['authorization_code', 'refresh_token'];
  if (grants.some(g => g !== 'authorization_code' && g !== 'refresh_token')) return oauthJson({ error: 'invalid_client_metadata', error_description: 'Only authorization_code and refresh_token are supported.' }, 400);
  const method = ['client_secret_post', 'client_secret_basic'].includes(b.token_endpoint_auth_method) ? b.token_endpoint_auth_method : 'none';
  const [{ n }] = await sql`select count(*)::int as n from atom_oauth_clients where created_ip = ${clientIp(req)} and created_at > now() - interval '1 hour'`;
  if (n >= MAX_REG_PER_HOUR) return oauthJson({ error: 'temporarily_unavailable', error_description: 'Too many registrations. Try again later.' }, 429);
  await sql`delete from atom_oauth_clients c where coalesce(c.last_used, c.created_at) < now() - interval '120 days'
            and not exists (select 1 from atom_oauth_tokens t where t.client_id = c.client_id and t.expires_at > now())`;
  const clientId = 'atom_' + randomBytes(16).toString('base64url');
  const secret = method === 'none' ? null : newToken();
  const nameOut = String(b.client_name || 'Claude').replace(/[\u0000-\u001f]/g, '').slice(0, 80);
  await sql`insert into atom_oauth_clients (client_id, client_name, redirect_uris, secret_hash, auth_method, created_ip)
            values (${clientId}, ${nameOut}, ${JSON.stringify(uris)}::jsonb, ${secret ? sha(secret) : null}, ${method}, ${clientIp(req)})`;
  return oauthJson({
    client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: nameOut, redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: method, scope: SCOPE,
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
  }, 201);
}

async function token(req) {
  await initAuth();
  const p = await readParams(req);
  if (!p) return oauthJson({ error: 'invalid_request', error_description: 'Unreadable body.' }, 400);
  const ac = await authClient(req, p);
  if (ac.error) return oauthJson({ error: 'invalid_client', error_description: 'Unknown client or wrong secret.' }, 401);
  const client = ac.client;

  if (p.grant_type === 'authorization_code') {
    const rows = await sql`update atom_oauth_codes set used = true where code_hash = ${sha(String(p.code || ''))} and not used and expires_at > now() returning *`;
    const c = rows[0];
    if (!c || c.client_id !== client.client_id) return oauthJson({ error: 'invalid_grant', error_description: 'The sign-in code is invalid, used or expired.' }, 400);
    if (p.redirect_uri !== undefined && String(p.redirect_uri) !== c.redirect_uri) return oauthJson({ error: 'invalid_grant', error_description: 'redirect_uri does not match.' }, 400);
    if (!pkceOk(p.code_verifier, c.code_challenge)) return oauthJson({ error: 'invalid_grant', error_description: 'PKCE check failed.' }, 400);
    const u = (await sql`select disabled, must_change from atom_users where id = ${c.user_id}`)[0];
    if (!u || u.disabled || u.must_change) return oauthJson({ error: 'invalid_grant', error_description: 'This person can no longer sign in.' }, 400);
    return oauthJson(await issueTokens({ userId: c.user_id, clientId: client.client_id, scope: c.scope || SCOPE }));
  }
  if (p.grant_type === 'refresh_token') {
    const r = await refreshTokens({ refreshToken: String(p.refresh_token || ''), clientId: client.client_id });
    if (r.error) return oauthJson(r, 400);
    return oauthJson(r);
  }
  return oauthJson({ error: 'unsupported_grant_type' }, 400);
}

async function revoke(req) {
  const p = await readParams(req);
  if (!p) return oauthJson({ error: 'invalid_request' }, 400);
  const ac = await authClient(req, p);
  if (ac.error) return oauthJson({ error: 'invalid_client' }, 401);
  if (p.token) await revokeToken(String(p.token));
  return new Response(null, { status: 200, headers: CORS });
}

export default async (req) => {
  try {
    const path = new URL(req.url).pathname.replace(/\/+$/, '');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/oauth-authorization-server/mcp') {
      return oauthJson(asMetadata(req), 200, { 'Cache-Control': 'public, max-age=300' });
    }
    if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') {
      return oauthJson(prMetadata(req), 200, { 'Cache-Control': 'public, max-age=300' });
    }
    if (path === '/oauth/authorize') return await authorize(req);
    if (req.method !== 'POST') return oauthJson({ error: 'method_not_allowed' }, 405);
    if (path === '/oauth/register') return await register(req);
    if (path === '/oauth/token') return await token(req);
    if (path === '/oauth/revoke') return await revoke(req);
    return oauthJson({ error: 'not_found' }, 404);
  } catch (e) {
    console.error('[oauth]', e);
    return oauthJson({ error: 'server_error', error_description: 'Something went wrong. Try again.' }, 500);
  }
};
export const config = {
  path: [
    '/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp',
    '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp',
    '/oauth/authorize', '/oauth/register', '/oauth/token', '/oauth/revoke',
  ],
};
