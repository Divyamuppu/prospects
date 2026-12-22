import '../../rules.js';
import { sql, json } from './_db.mjs';
import { checkMaster } from './_auth.mjs';

const R = globalThis.AtomRules;
const MAX_BODY = 8 * 1024 * 1024;
const KEYS = ['prospects', 'nextId', 'stages', 'priorities', 'notifications', 'people', 'categories', 'docTypes', 'activity', 'deletedIds'];
const LIST_KEYS = KEYS.filter(k => k !== 'nextId');

// POST { data: { prospects: [...], stages: [...], ... } } with X-Master-Pin.
// Copies the current board into atom_board_backup_<timestamp>, then replaces the keys sent.
export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  try {
    if (Number(req.headers.get('content-length') || 0) > MAX_BODY) return json({ error: 'The backup file is too large.' }, 413);
    const auth = await checkMaster(req, req.headers.get('x-master-pin') || '');
    if (!auth.ok) return json({ error: auth.status === 401 ? 'Master access is required to restore.' : auth.error }, auth.status);
    let body;
    try { body = await req.json(); } catch (e) { return json({ error: 'The backup is not valid JSON.' }, 400); }
    const src = body && typeof body.data === 'object' && body.data ? body.data : null;
    if (!src) return json({ error: 'No backup data was sent.' }, 400);

    const prospects = Array.isArray(src.prospects) ? src.prospects : null;
    if (!prospects || !prospects.length) return json({ error: 'The backup has no prospects in it.' }, 400);
    if (prospects.length > 5000) return json({ error: 'The backup has too many prospects.' }, 400);
    const ids = new Set();
    const now = Date.now();
    const clean = [];
    for (const raw of prospects) {
      if (!raw || typeof raw !== 'object' || raw.id == null || typeof raw.brand !== 'string' || !raw.brand.trim()) return json({ error: 'The backup has a prospect without an id or brand.' }, 400);
      if (ids.has(raw.id)) continue;
      ids.add(raw.id);
      // Newest edit time, so every open page takes the restored version over what it holds.
      clean.push({ ...R.fromPipelineShape(raw), _u: now });
    }

    const rows = [{ key: 'prospects', data: clean }];
    for (const k of LIST_KEYS) {
      if (k === 'prospects' || src[k] === undefined) continue;
      if (!Array.isArray(src[k])) return json({ error: `"${k}" in the backup should be a list.` }, 400);
      rows.push({ key: k, data: k === 'deletedIds' ? src[k].filter(id => !ids.has(id)) : src[k] });
    }
    if (src.nextId !== undefined) rows.push({ key: 'nextId', data: Number(src.nextId) || 1 });

    const d = new Date();
    const stamp = d.toISOString().replace(/\D/g, '').slice(0, 14);
    const table = 'atom_board_backup_' + stamp;
    if (!/^atom_board_backup_\d{14}$/.test(table)) return json({ error: 'Could not name the backup table.' }, 500);
    await sql(`create table if not exists ${table} as table atom_board`);
    await sql.transaction(rows.map(r => sql`insert into atom_board (key, data, updated_at) values (${r.key}, ${JSON.stringify(r.data)}::jsonb, clock_timestamp())
                                           on conflict (key) do update set data = excluded.data, updated_at = clock_timestamp()`));

    const byStage = {};
    clean.forEach(p => { byStage[p.stage] = (byStage[p.stage] || 0) + 1; });
    return json({ ok: true, backupTable: table, restored: rows.map(r => r.key), count: clean.length, byStage, data: Object.fromEntries(rows.map(r => [r.key, r.data])) });
  } catch (e) { return json({ error: String(e.message || e) }, 500); }
};
export const config = { path: '/api/restore' };
