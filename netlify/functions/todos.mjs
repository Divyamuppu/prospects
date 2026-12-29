import { sql, json } from './_db.mjs';
import { requireSession } from './_auth.mjs';
import { initTodos as init, listTodos, createTodo, updateTodo } from './_todos.mjs';

// Private to-do lists: every query is scoped to the signed-in person (shared logic in _todos.mjs).
export default async (req) => {
  try {
    const auth = await requireSession(req);
    if (auth.response) return auth.response;
    const uid = auth.session.userId;
    await init();
    const list = () => listTodos(uid);

    if (req.method === 'GET') return json({ todos: await list() });
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    let b;
    try { b = await req.json(); } catch (e) { return json({ error: 'invalid_json' }, 400); }
    const action = String(b?.action || '');

    if (action === 'create') {
      const r = await createTodo(uid, b.text, b.due);
      return r.error ? json({ error: r.error }, 400) : json({ todo: r.todo });
    }
    if (action === 'update') {
      const r = await updateTodo(uid, b.id, { text: b.text, due: b.due, done: b.done });
      return r.error ? json({ error: r.error }, r.status || 400) : json({ todo: r.todo });
    }
    if (action === 'delete') {
      await sql`delete from atom_todos where id = ${String(b.id || '')} and user_id = ${uid}`;
      return json({ ok: true });
    }
    if (action === 'clear-done') {
      await sql`delete from atom_todos where user_id = ${uid} and done`;
      return json({ todos: await list() });
    }
    return json({ error: 'unknown_action' }, 400);
  } catch (e) { return json({ error: String(e.message || e) }, 500); }
};
export const config = { path: '/api/todos' };
