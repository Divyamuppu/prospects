import '../../rules.js';
import { sql } from './_db.mjs';

// Server-side changes to the board (used by the Claude plug-in). Every change goes through the same review as a page save
// (rules.js reviewProspectsWrite), and the write only lands if nobody saved the board in between (else it retries).
const R = globalThis.AtomRules;
export const DEFAULTS = {
  stages: ['New', 'Contacted', 'Pitch', 'Proposal', 'Negotiation', 'Won', 'Lost'],
  docTypes: ['Brief', 'Deck', 'Proposal', 'Contract', 'Other'],
  categories: ['Campaign', 'Social', 'Ngen', 'Chopshop'],
  priorities: ['High', 'Medium', 'Low'],
};
const toArr = (v) => (Array.isArray(v) ? v.filter(x => x != null) : (v && typeof v === 'object') ? Object.keys(v).sort((a, b) => a - b).map(i => v[i]).filter(x => x != null) : []);
const names = (v) => toArr(v).map(x => String(x && typeof x === 'object' ? (x.name ?? '') : x).trim()).filter(Boolean);
export const normPeople = (v) => toArr(v)
  .map(x => (typeof x === 'string' ? { name: x.trim(), email: '' } : { name: String(x?.name ?? '').trim(), email: String(x?.email ?? '').trim() }))
  .filter(x => x.name);

export async function readBoard() {
  const rows = await sql`select key, data, updated_at::text as ts from atom_board
                         where key = any(${['prospects', 'stages', 'people', 'deletedIds', 'docTypes', 'categories', 'priorities']})`;
  const get = (k) => rows.find(r => r.key === k);
  const list = (k) => { const n = names(get(k)?.data); return n.length ? n : DEFAULTS[k]; };
  const raw = toArr(get('prospects')?.data).filter(p => p && typeof p === 'object' && p.id != null);
  const deletedIds = toArr(get('deletedIds')?.data).map(String);
  const del = new Set(deletedIds);
  return {
    raw, ts: get('prospects') ? get('prospects').ts : null,
    prospects: raw.filter(p => !del.has(String(p.id))).map(p => R.fromPipelineShape(p)),
    stages: list('stages'), docTypes: list('docTypes'), categories: list('categories'), priorities: list('priorities'),
    people: normPeople(get('people')?.data), deletedIds,
  };
}

/**
 * Change one prospect (or add one). change(board) returns { id, record } (record = the full new version) or { error }.
 * Returns { saved, board } or { error }.
 */
export async function commitProspect(me, change, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const board = await readBoard();
    const c = change(board);
    if (!c || c.error) return c || { error: 'Nothing to change.' };
    const id = String(c.id);
    const exists = board.raw.some(p => String(p.id) === id);
    const after = exists ? board.raw.map(p => (String(p.id) === id ? c.record : p)) : [...board.raw, c.record];
    const review = R.reviewProspectsWrite(board.raw, after, {
      user: me.name, isMaster: false, stages: board.stages, people: board.people, deletedIds: board.deletedIds,
    });
    const rej = review.rejected.find(r => String(r.id) === id);
    if (rej) return { error: rej.error };
    const data = JSON.stringify(review.prospects);
    const done = board.ts == null
      ? await sql`insert into atom_board (key, data, updated_at) values ('prospects', ${data}::jsonb, clock_timestamp()) on conflict (key) do nothing returning key`
      : await sql`update atom_board set data = ${data}::jsonb, updated_at = clock_timestamp() where key = 'prospects' and updated_at::text = ${board.ts} returning key`;
    if (done.length) return { saved: review.prospects.find(p => String(p.id) === id), board, extra: c.extra };
    await new Promise(r => setTimeout(r, 120 + Math.random() * 200));
  }
  return { error: 'The board was busy saving other changes. Try again in a moment.' };
}

/** Add items to the front of a list row (activity, notifications), keeping at most `max`. */
export async function prependToList(key, items, max) {
  if (!items.length) return;
  const data = JSON.stringify(items);
  await sql`insert into atom_board (key, data, updated_at) values (${key}, ${data}::jsonb, clock_timestamp())
            on conflict (key) do update set updated_at = clock_timestamp(), data = (
              select coalesce(jsonb_agg(e order by n), '[]'::jsonb) from (
                select e, n from jsonb_array_elements(excluded.data || (case when jsonb_typeof(atom_board.data) = 'array' then atom_board.data else '[]'::jsonb end))
                with ordinality as t(e, n) order by n limit ${max}) s)`;
}
export async function addPeople(list) {
  // Make sure names that were tagged exist in the team list (like the page does). Never removes anyone.
  if (!list.length) return;
  const rows = await sql`select data from atom_board where key = 'people'`;
  const cur = normPeople(rows[0]?.data);
  const add = list.filter(n => !cur.some(p => p.name.toLowerCase() === n.toLowerCase()));
  if (!add.length) return;
  const next = [...cur, ...add.map(name => ({ name, email: '' }))];
  await sql`insert into atom_board (key, data, updated_at) values ('people', ${JSON.stringify(next)}::jsonb, clock_timestamp())
            on conflict (key) do update set data = excluded.data, updated_at = clock_timestamp()`;
}

export const rid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
export const newProspectId = () => 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
/** "29 Dec 2026, 4:57 pm" in India time — how updates and notes show a date. */
export function stamp(d = new Date()) {
  return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).format(d);
}
export function day(d = new Date()) {
  return new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(d);
}
export function todayISO(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Kolkata' }).format(d);
}
