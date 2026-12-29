import { sql, json } from './_db.mjs';
import { requireSession } from './_auth.mjs';
export default async (req) => {
  try {
    const auth = await requireSession(req);
    if (auth.response) return auth.response;
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const { rows } = await req.json();
    if (!Array.isArray(rows) || rows.length > 50) return json({ error: 'Send 1 to 50 messages at a time.' }, 400);
    for (const r of rows || []) await sql`insert into atom_mail (to_email, to_name, subject, body) values (${r.to_email}, ${r.to_name || ''}, ${r.subject || ''}, ${r.body || ''})`;
    return json({ ok: true });
  } catch (e) { return json({ error: String(e.message || e) }, 500); }
};
export const config = { path: '/api/mail' };
