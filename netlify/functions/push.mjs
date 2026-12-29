import webpush from 'web-push';
import { sql, json } from './_db.mjs';
import { requireSession } from './_auth.mjs';
import { PUBLIC_KEY, ensureVapid, initPush as init, clean, validSub, deliver, pushToNames } from './_push.mjs';

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  let b;
  try { b = await req.json(); } catch (e) { return json({ error: 'invalid_json' }, 400); }
  try {
    await init();
    const action = clean(b && b.action);
    // A phone renewing its own subscription proves itself with the old endpoint; everything else needs a signed-in person.
    let session = null;
    if (action !== 'resubscribe') {
      const auth = await requireSession(req);
      if (auth.response) return auth.response;
      session = auth.session;
    }

    if (action === 'status') {
      const err = ensureVapid();
      return json({ ok: !err, configured: !err, error: err || undefined, publicKey: PUBLIC_KEY });
    }

    if (action === 'subscribe') {
      const s = b.subscription;
      const name = session.name;          // alerts go to the person signed in on this phone
      if (!validSub(s)) return json({ error: 'invalid_subscription' }, 400);
      await sql`insert into push_subs (endpoint, name, sub, updated_at) values (${s.endpoint}, ${name}, ${JSON.stringify(s)}::jsonb, now())
                on conflict (endpoint) do update set name = excluded.name, sub = excluded.sub, updated_at = now()`;
      const err = ensureVapid();
      return json({ ok: true, configured: !err, error: err || undefined });
    }

    if (action === 'resubscribe') {
      const s = b.subscription;
      if (!validSub(s) || !clean(b.oldEndpoint)) return json({ error: 'invalid_subscription' }, 400);
      const rows = await sql`select name from push_subs where endpoint = ${clean(b.oldEndpoint)}`;
      if (!rows.length) return json({ error: 'unknown_endpoint' }, 404);
      await sql`delete from push_subs where endpoint = ${clean(b.oldEndpoint)}`;
      await sql`insert into push_subs (endpoint, name, sub, updated_at) values (${s.endpoint}, ${rows[0].name}, ${JSON.stringify(s)}::jsonb, now())
                on conflict (endpoint) do update set name = excluded.name, sub = excluded.sub, updated_at = now()`;
      return json({ ok: true });
    }

    if (action === 'unsubscribe') {
      if (!clean(b.endpoint)) return json({ error: 'endpoint_required' }, 400);
      await sql`delete from push_subs where endpoint = ${clean(b.endpoint)}`;
      return json({ ok: true });
    }

    if (action === 'test') {
      const err = ensureVapid();
      if (err) return json({ error: err }, 503);
      const rows = await sql`select endpoint, sub, name from push_subs where endpoint = ${clean(b.endpoint)}`;
      if (!rows.length) return json({ error: 'not_subscribed: this device is not registered on the server — turn notifications off and on again' }, 404);
      const payload = JSON.stringify({ title: 'Work in Prospects', body: 'Test notification — phone alerts are working for ' + rows[0].name + '.', url: '/', tag: 'atom-test' });
      const r = await deliver(rows, payload);
      if (!r.sent) return json({ error: 'delivery_failed: ' + (r.errors[0] ? r.errors[0].status + ' ' + r.errors[0].error : 'unknown'), ...r }, 502);
      return json({ ok: true, ...r });
    }

    if (action === 'send') {
      const err = ensureVapid();
      if (err) return json({ error: err }, 503);
      const r = await pushToNames(b.to, { title: b.title, body: b.body, url: b.url, tag: b.tag });
      return json({ ok: true, ...r });
    }

    return json({ error: 'unknown_action' }, 400);
  } catch (e) { return json({ error: String(e.message || e) }, 500); }
};
export const config = { path: '/api/push' };
