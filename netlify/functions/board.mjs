import '../../rules.js';
import { sql, json } from './_db.mjs';
import { checkMaster } from './_auth.mjs';

const R = globalThis.AtomRules;
const MAX_BODY = 5 * 1024 * 1024;

export default async (req) => {
  try {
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
      const rows = Array.isArray(body?.rows) ? body.rows.filter(r => r && typeof r.key === 'string' && r.key.length <= 64) : [];
      if (!rows.length) return json({ ok: true });

      // Every write to the prospects list goes through the same rules the page uses (rules.js).
      let rejected = [];
      const pr = rows.find(r => r.key === 'prospects');
      if (pr) {
        if (!Array.isArray(pr.data)) return json({ error: 'prospects must be a list' }, 400);
        const cur = await sql`select key, data from atom_board where key = any(${['prospects', 'stages', 'deletedIds']})`;
        const before = (cur.find(r => r.key === 'prospects') || {}).data;
        const sentStages = rows.find(r => r.key === 'stages');
        const stages = Array.isArray(sentStages?.data) ? sentStages.data : (cur.find(r => r.key === 'stages') || {}).data;
        const pin = req.headers.get('x-master-pin');
        let isMaster = false;
        if (pin) isMaster = (await checkMaster(req, pin)).ok;
        const sentDel = rows.find(r => r.key === 'deletedIds');
        const storedDel = (cur.find(r => r.key === 'deletedIds') || {}).data;
        const deletedIds = [...(Array.isArray(storedDel) ? storedDel : []), ...(Array.isArray(sentDel?.data) ? sentDel.data : [])];
        const review = R.reviewProspectsWrite(Array.isArray(before) ? before : [], pr.data, { isMaster, stages: Array.isArray(stages) ? stages : [], deletedIds });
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
