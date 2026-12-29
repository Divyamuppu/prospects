import { randomBytes } from 'node:crypto';
import { sql } from './_db.mjs';

// Private to-do lists: every query is scoped to the signed-in person, so nobody else (Master included) can read them.
export const MAX_TEXT = 300;
export const MAX_ITEMS = 300;

let ready = false;
export async function initTodos() {
  if (ready) return;
  await sql`create table if not exists atom_todos (
    id text primary key,
    user_id text not null references atom_users(id) on delete cascade,
    text text not null,
    due date,
    done boolean not null default false,
    done_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`;
  await sql`create index if not exists atom_todos_user_idx on atom_todos (user_id)`;
  ready = true;
}

// A Postgres date comes back as local midnight (or as text): read it back without shifting the day.
export const dayOf = (v) => {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  const d = new Date(v);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
};
export const shape = (r) => ({
  id: r.id, text: r.text, due: dayOf(r.due), done: !!r.done,
  doneAt: r.done_at ? new Date(r.done_at).toISOString() : null, createdAt: new Date(r.created_at).toISOString(),
});
export function cleanText(v) {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return { error: 'Write what needs doing.' };
  if (t.length > MAX_TEXT) return { error: 'Keep a to-do under ' + MAX_TEXT + ' characters.' };
  return { value: t };
}
export function cleanDue(v) {
  if (v == null || v === '') return { value: null };
  const s = String(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(Date.parse(s + 'T00:00:00Z'))) return { error: 'The due date is not a valid date.' };
  return { value: s };
}


export const listTodos = async (uid) => { await initTodos(); return (await sql`select * from atom_todos where user_id = ${uid} order by done, due nulls last, created_at`).map(shape); };
export async function createTodo(uid, text, due) {
  await initTodos();
  const t = cleanText(text); if (t.error) return { error: t.error };
  const d = cleanDue(due); if (d.error) return { error: d.error };
  const [{ n }] = await sql`select count(*)::int as n from atom_todos where user_id = ${uid}`;
  if (n >= MAX_ITEMS) return { error: 'Your list is full (' + MAX_ITEMS + '). Clear some done items first.' };
  const id = randomBytes(9).toString('base64url');
  const rows = await sql`insert into atom_todos (id, user_id, text, due) values (${id}, ${uid}, ${t.value}, ${d.value}) returning *`;
  return { todo: shape(rows[0]) };
}
export async function updateTodo(uid, id, patch) {
  await initTodos();
  const cur = (await sql`select * from atom_todos where id = ${String(id || '')} and user_id = ${uid}`)[0];
  if (!cur) return { error: 'That to-do no longer exists.', status: 404 };
  let text = cur.text, due = dayOf(cur.due), done = cur.done;
  if (patch.text !== undefined) { const t = cleanText(patch.text); if (t.error) return { error: t.error }; text = t.value; }
  if (patch.due !== undefined) { const d = cleanDue(patch.due); if (d.error) return { error: d.error }; due = d.value; }
  if (patch.done !== undefined) done = patch.done === true;
  const rows = await sql`update atom_todos set text = ${text}, due = ${due}, done = ${done},
                         done_at = case when ${done} and not done then now() when not ${done} then null else done_at end,
                         updated_at = now() where id = ${cur.id} and user_id = ${uid} returning *`;
  return { todo: shape(rows[0]) };
}
