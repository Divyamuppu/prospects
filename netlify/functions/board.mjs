import '../../rules.js';
import { sql, json } from './_db.mjs';
import { requireSession, nameKey } from './_auth.mjs';

const R = globalThis.AtomRules;
const MAX_BODY = 5 * 1024 * 1024;
const KNOWN_KEYS = new Set(['prospects', 'nextId', 'stages', 'priorities', 'notifications', 'people', 'categories', 'docTypes', 'activity', 'deletedIds']);
const MASTER_ONLY_KEYS = new Set(['stages', 'priorities', 'categories', 'docTypes']);

const normPeople = (v) => (Array.isArray(v) ? v : [])
  .map(x => (typeof x === 'string' ? { name: x, email: '' } : { name: String(x?.name ?? '').trim(), email: String(x?.email ?? '').trim() }))
  .filter(x => x.name);

// Without Master, people can be added (by tagging or assigning) and you can change your own email — nothing else.
function mergePeopleForMember(stored, sent, me) {
  const out = normPeople(stored).map(p => ({ ...p }));
  const keys = new Set(out.map(p => nameKey(p.name)));
  for (const p of normPeople(sent)) {
    const k = nameKey(p.name);
    if (!keys.has(k)) { out.push({ name: p.name.slice(0, 80), email: '' }); keys.add(k); continue; }
    if (k === nameKey(me)) { const mine = out.find(x => nameKey(x.name) === k); mine.email = p.email.slice(0, 200); }
  }
  return out;
}

export default async (req) => {
  try {
    const auth = await requireSession(req);
    if (auth.response) return auth.response;
    const me = auth.session;

    if (req.method === 'GET') {
      const u = new URL(req.url);
      const since = u.searchParams.get('since');
      const keys = u.searchParams.get('keys');
      let rows;
      if (since) rows = await sql`select key, data, updated_at from atom_board where updated_at > ${since}::timestamptz order by updated_at`;
      else if (keys) rows = await sql`select key, data, updated_at from atom_board where key = any(${keys.split(',')})`;
      else rows = await sql`select key, data, updated_at from atom_board`;
      return json(rows.map(r => ({ ...r, updated_at: new Date(r.updated_at).toISOString() })));
    }
    if (req.method === 'POST') {
      if (Number(req.headers.get('content-length') || 0) > MAX_BODY) return json({ error: 'payload_too_large' }, 413);
      // Pages from before the current version would save deals in an old format: refuse, they must reload.
      if (Number(req.headers.get('x-board-version') || 0) < R.BOARD_VERSION) return json({ error: 'outdated_client', message: 'This page is an older version of the board. Reload to keep working.' }, 409);
      let body;
      try { body = await req.json(); } catch (e) { return json({ error: 'invalid_json' }, 400); }
      let rows = Array.isArray(body?.rows) ? body.rows.filter(r => r && typeof r.key === 'string' && KNOWN_KEYS.has(r.key)) : [];
      if (!me.isMaster) rows = rows.filter(r => !MASTER_ONLY_KEYS.has(r.key));
      if (!rows.length) return json({ ok: true, rejected: [] });

      const cur = await sql`select key, data from atom_board where key = any(${['prospects', 'stages', 'deletedIds', 'people']})`;
      const stored = (k) => (cur.find(r => r.key === k) || {}).data;
      const sent = (k) => rows.find(r => r.key === k);

      if (!me.isMaster) {
        const pe = sent('people');
        if (pe) pe.data = mergePeopleForMember(stored('people'), pe.data, me.name);
        // Only Master deletes deals.
        const de = sent('deletedIds');
        if (de) de.data = Array.isArray(stored('deletedIds')) ? stored('deletedIds') : [];
      }

      let rejected = [];
      const pr = sent('prospects');
      if (pr) {
        if (!Array.isArray(pr.data)) return json({ error: 'prospects must be a list' }, 400);
        const before = stored('prospects');
        const stages = Array.isArray(sent('stages')?.data) ? sent('stages').data : stored('stages');
        const people = sent('people')?.data || stored('people');
        const deletedIds = me.isMaster
          ? [...(Array.isArray(stored('deletedIds')) ? stored('deletedIds') : []), ...(Array.isArray(sent('deletedIds')?.data) ? sent('deletedIds').data : [])]
          : (Array.isArray(stored('deletedIds')) ? stored('deletedIds') : []);
        const review = R.reviewProspectsWrite(Array.isArray(before) ? before : [], pr.data, {
          user: me.name, isMaster: me.isMaster, stages: Array.isArray(stages) ? stages : [], people: normPeople(people), deletedIds,
        });
        pr.data = review.prospects;
        rejected = review.rejected;
      }
      for (const r of rows) {
        await sql`insert into atom_board (key, data, updated_at) values (${r.key}, ${JSON.stringify(r.data ?? null)}::jsonb, clock_timestamp())
                  on conflict (key) do update set data = excluded.data, updated_at = clock_timestamp()`;
      }
      return json({ ok: true, rejected });
    }
    return json({ error: 'method' }, 405);
  } catch (e) { return json({ error: String(e.message || e) }, 500); }
};
export const config = { path: '/api/board' };
