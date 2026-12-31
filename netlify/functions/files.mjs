import { randomBytes } from 'node:crypto';
import { HeadObjectCommand, DeleteObjectCommand, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import '../../rules.js';
import { sql, json } from './_db.mjs';
import { requireSession } from './_auth.mjs';
import { ENDPOINT_BAD, CFG, MAX_BYTES, QUOTA_BYTES, UPLOAD_TTL, OPEN_TTL, TYPES, INLINE, configured, client, initFiles as init, ensureCors, cleanName, extOf, safeKeyPart, fmtMB, boardProspect, usedBytes } from './_storage.mjs';

// Files attached to prospects, kept in Neon Object Storage (S3-compatible). Shared parts live in _storage.mjs.
const R = globalThis.AtomRules;

export default async (req) => {
  try {
    const auth = await requireSession(req);
    if (auth.response) return auth.response;
    const me = auth.session;
    await init();
    const url = new URL(req.url);

    // Open a file: only through a signed-in session, as a short-lived signed link.
    if (req.method === 'GET') {
      if (url.searchParams.get('usage')) return json({ configured: configured(), usedBytes: await usedBytes(), quotaBytes: QUOTA_BYTES, maxBytes: MAX_BYTES });
      if (!configured()) return json({ error: 'files_not_configured' }, 503);
      const id = String(url.searchParams.get('id') || '').slice(0, 64);
      const f = (await sql`select * from atom_files where id = ${id} and status = 'ready' and deleted_at is null`)[0];
      if (!f) return new Response('This file was removed or never finished uploading.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      const disp = (INLINE.has(f.ext) ? 'inline' : 'attachment') + `; filename*=UTF-8''${encodeURIComponent(f.name)}`;
      const signed = await getSignedUrl(client(), new GetObjectCommand({ Bucket: CFG.bucket, Key: f.object_key, ResponseContentDisposition: disp, ResponseContentType: f.mime }), { expiresIn: OPEN_TTL });
      return new Response(null, { status: 302, headers: { Location: signed, 'Cache-Control': 'no-store' } });
    }
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    let b;
    try { b = await req.json(); } catch (e) { return json({ error: 'invalid_json' }, 400); }
    const action = String(b?.action || '');
    if (ENDPOINT_BAD) return json({ error: 'files_misconfigured', message: 'The file storage address (NEON_S3_ENDPOINT in Netlify) is not a web address. It should look like https://br-….storage….neon.tech. Fix it in Netlify and redeploy.' }, 503);
    if (!configured()) return json({ error: 'files_not_configured', message: 'File uploads are not set up yet. Paste a link instead, or ask Master to finish the storage setup.' }, 503);

    if (action === 'start') {
      const name = cleanName(b.name);
      const ext = extOf(name);
      const size = Number(b.size);
      if (!name || !ext) return json({ error: 'The file needs a name with an extension, like brief.pdf.' }, 400);
      if (!TYPES[ext]) return json({ error: '.' + ext + ' files are not allowed. Use PDF, Word, PowerPoint, Keynote, Excel, images or ZIP.' }, 400);
      if (!Number.isFinite(size) || size <= 0) return json({ error: 'That file is empty.' }, 400);
      if (size > MAX_BYTES) return json({ error: 'That file is ' + fmtMB(size) + '. The limit is ' + fmtMB(MAX_BYTES) + ' — share a Drive link for bigger files.' }, 413);
      const { prospect, people } = await boardProspect(b.prospectId);
      if (!prospect) return json({ error: 'Save the prospect first, then attach files.' }, 404);
      if (!me.isMaster && !R.canEditDeal(prospect, me.name, people)) return json({ error: 'Only the people assigned to ' + prospect.brand + ', its creator or Master can attach files.' }, 403);
      const used = await usedBytes();
      if (used + size > QUOTA_BYTES) return json({ error: 'File storage is full (' + fmtMB(used) + ' of ' + fmtMB(QUOTA_BYTES) + '). Ask Master to remove old files, or paste a link instead.' }, 507);
      await ensureCors(req.headers.get('origin') || '');
      const id = randomBytes(12).toString('base64url');
      const key = 'prospects/' + safeKeyPart(prospect.id) + '/' + id + '-' + safeKeyPart(name);
      await sql`insert into atom_files (id, prospect_id, object_key, name, ext, mime, size, uploaded_by)
                values (${id}, ${String(prospect.id)}, ${key}, ${name}, ${ext}, ${TYPES[ext]}, ${size}, ${me.name})`;
      const uploadUrl = await getSignedUrl(client(), new PutObjectCommand({ Bucket: CFG.bucket, Key: key, ContentType: TYPES[ext] }), { expiresIn: UPLOAD_TTL, signableHeaders: new Set(['content-type']) });
      return json({ fileId: id, uploadUrl, headers: { 'Content-Type': TYPES[ext] } });
    }

    if (action === 'finish') {
      const f = (await sql`select * from atom_files where id = ${String(b.fileId || '')} and deleted_at is null`)[0];
      if (!f) return json({ error: 'That upload was not found. Try again.' }, 404);
      if (f.uploaded_by !== me.name && !me.isMaster) return json({ error: 'Only the person who uploaded it can finish it.' }, 403);
      let head;
      try { head = await client().send(new HeadObjectCommand({ Bucket: CFG.bucket, Key: f.object_key })); }
      catch (e) { return json({ error: 'The file did not reach storage. Check your connection and try again.' }, 409); }
      const got = Number(head.ContentLength || 0);
      if (got > MAX_BYTES || got <= 0) {
        await client().send(new DeleteObjectCommand({ Bucket: CFG.bucket, Key: f.object_key })).catch(() => {});
        await sql`update atom_files set deleted_at = now() where id = ${f.id}`;
        return json({ error: 'The uploaded file was not accepted (size ' + fmtMB(got) + ').' }, 413);
      }
      await sql`update atom_files set status = 'ready', size = ${got}, ready_at = now() where id = ${f.id}`;
      return json({ file: { id: f.id, name: f.name, size: got, mime: f.mime, url: '/api/files?id=' + f.id } });
    }

    if (action === 'delete') {
      const f = (await sql`select * from atom_files where id = ${String(b.fileId || '')} and deleted_at is null`)[0];
      if (!f) return json({ ok: true });
      const { prospect, people } = await boardProspect(f.prospect_id);
      const allowed = me.isMaster || f.uploaded_by === me.name || (prospect && R.canEditDeal(prospect, me.name, people));
      if (!allowed) return json({ error: 'Only the uploader, the people assigned to the deal or Master can delete this file.' }, 403);
      await client().send(new DeleteObjectCommand({ Bucket: CFG.bucket, Key: f.object_key })).catch(() => {});
      await sql`update atom_files set deleted_at = now() where id = ${f.id}`;
      return json({ ok: true });
    }

    return json({ error: 'unknown_action' }, 400);
  } catch (e) {
    console.error('[files]', e);
    const m = String((e && (e.name || e.Code)) || '');
    const msg = /InvalidAccessKeyId|SignatureDoesNotMatch|AccessDenied|Forbidden/i.test(m + ' ' + (e && e.message))
      ? 'File storage refused the keys. Check NEON_S3_ACCESS_KEY_ID and NEON_S3_SECRET_ACCESS_KEY in Netlify.'
      : /NoSuchBucket/i.test(m) ? 'The storage bucket was not found. Check NEON_S3_BUCKET in Netlify (it should be prospect-docs).'
      : /ENOTFOUND|getaddrinfo|Invalid URL/i.test(String(e && e.message)) ? 'The file storage address could not be reached. Check NEON_S3_ENDPOINT in Netlify.'
      : 'File storage had a problem. Try again in a moment.';
    return json({ error: msg }, 500);
  }
};
export const config = { path: '/api/files' };
