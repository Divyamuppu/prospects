import { randomBytes } from 'node:crypto';
import { S3Client, PutObjectCommand, GetBucketCorsCommand, PutBucketCorsCommand } from '@aws-sdk/client-s3';
import { sql } from './_db.mjs';

// Files attached to prospects, kept in Neon Object Storage (S3-compatible). The browser uploads straight to storage with a
// short-lived signed link; the board keeps /api/files?id=… which only signed-in people can open.
export const ENV = (k) => String(process.env[k] || '').trim();
// The storage address as pasted: quotes, spaces and a missing https:// are forgiven; anything else that isn't a web address is refused.
export function cleanEndpoint(v) {
  let e = String(v || '').trim().replace(/^['"]+|['"]+$/g, '').trim().replace(/\/+$/, '');
  if (!e) return '';
  if (!/^https?:\/\//i.test(e)) e = 'https://' + e;
  try { const u = new URL(e); return /\./.test(u.hostname) || u.hostname === 'localhost' || u.hostname === '127.0.0.1' ? u.origin + u.pathname.replace(/\/+$/, '') : ''; } catch (x) { return ''; }
}
const RAW_ENDPOINT = ENV('NEON_S3_ENDPOINT');
export const ENDPOINT_BAD = !!RAW_ENDPOINT && !cleanEndpoint(RAW_ENDPOINT);
export const CFG = {
  endpoint: cleanEndpoint(RAW_ENDPOINT), region: ENV('NEON_S3_REGION').replace(/^['"]+|['"]+$/g, '') || 'us-east-2', bucket: ENV('NEON_S3_BUCKET').replace(/^['"]+|['"]+$/g, ''),
  key: ENV('NEON_S3_ACCESS_KEY_ID').replace(/^['"]+|['"]+$/g, ''), secret: ENV('NEON_S3_SECRET_ACCESS_KEY').replace(/^['"]+|['"]+$/g, ''),
};
export const MAX_BYTES = (Number(ENV('FILES_MAX_MB')) || 25) * 1024 * 1024;
export const QUOTA_BYTES = (Number(ENV('FILES_QUOTA_MB')) || 4500) * 1024 * 1024;   // stays under Neon Free's 5 GB
export const UPLOAD_TTL = 15 * 60;   // seconds a signed upload link works
export const OPEN_TTL = 5 * 60;      // seconds a signed download link works

// Only document and image types; the type stored comes from the extension, never from the browser.
export const TYPES = {
  pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', key: 'application/vnd.apple.keynote',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv', txt: 'text/plain', md: 'text/markdown', rtf: 'application/rtf',
  odt: 'application/vnd.oasis.opendocument.text', odp: 'application/vnd.oasis.opendocument.presentation', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', zip: 'application/zip',
};
export const INLINE = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'txt']);
export const configured = () => !!(CFG.endpoint && CFG.bucket && CFG.key && CFG.secret);

let s3 = null;
export const client = () => s3 || (s3 = new S3Client({
  region: CFG.region, endpoint: CFG.endpoint, forcePathStyle: true, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
  credentials: { accessKeyId: CFG.key, secretAccessKey: CFG.secret },
}));

let ready = false;
export async function initFiles() {
  if (ready) return;
  await sql`create table if not exists atom_files (
    id text primary key, prospect_id text not null, object_key text not null, name text not null, ext text not null, mime text not null,
    size bigint not null, status text not null default 'pending', uploaded_by text not null,
    created_at timestamptz not null default now(), ready_at timestamptz, deleted_at timestamptz
  )`;
  await sql`create index if not exists atom_files_prospect_idx on atom_files (prospect_id)`;
  ready = true;
}

// A bucket made with plain S3 calls has no CORS rule, so browsers could not upload. Add one for this site if it has none.
let corsChecked = false;
export async function ensureCors(origin) {
  if (corsChecked || ENV('FILES_SET_CORS') === 'off') return;
  corsChecked = true;
  try { await client().send(new GetBucketCorsCommand({ Bucket: CFG.bucket })); return; } catch (e) { if (e?.name !== 'NoSuchCORSConfiguration' && e?.$metadata?.httpStatusCode !== 404) return; }
  const origins = [...new Set([ENV('URL'), origin].filter(o => /^https:\/\//.test(o || '') || /^http:\/\/localhost(:\d+)?$/.test(o || '')))];
  if (!origins.length) return;
  try {
    await client().send(new PutBucketCorsCommand({ Bucket: CFG.bucket, CORSConfiguration: { CORSRules: [{ AllowedOrigins: origins, AllowedMethods: ['PUT', 'GET', 'HEAD'], AllowedHeaders: ['*'], MaxAgeSeconds: 3600 }] } }));
  } catch (e) { /* the credential may not be allowed to change CORS; Neon-made buckets already allow browsers */ }
}

export const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f\u007f"\\/]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
export const extOf = (n) => { const m = /\.([a-z0-9]{1,5})$/i.exec(n); return m ? m[1].toLowerCase() : ''; };
export const safeKeyPart = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'file';
export const fmtMB = (b) => (b / 1048576 >= 100 ? Math.round(b / 1048576) : Math.round((b / 1048576) * 10) / 10) + ' MB';

export async function boardProspect(id) {
  const rows = await sql`select key, data from atom_board where key = any(${['prospects', 'people']})`;
  const of = (k) => { const r = rows.find(x => x.key === k); return r && Array.isArray(r.data) ? r.data : []; };
  return { prospect: of('prospects').find(p => p && String(p.id) === String(id)) || null, people: of('people') };
}
export async function usedBytes() {
  const [{ n }] = await sql`select coalesce(sum(size), 0)::bigint as n from atom_files
                           where deleted_at is null and (status = 'ready' or created_at > now() - interval '1 hour')`;
  return Number(n);
}


/** Store a file sent through the server (the Claude plug-in): checks type, size and quota, then saves it as ready. */
export async function storeFromServer({ prospectId, name, bytes, uploadedBy }) {
  if (ENDPOINT_BAD) return { error: 'The file storage address (NEON_S3_ENDPOINT in Netlify) is not a web address. Ask Master to fix it.' };
  if (!configured()) return { error: 'File storage is not set up yet, so only links can be added. Ask Master to finish the storage setup.' };
  await initFiles();
  const clean = cleanName(name);
  const ext = extOf(clean);
  if (!clean || !ext) return { error: 'The file needs a name with an extension, like brief.pdf.' };
  if (!TYPES[ext]) return { error: '.' + ext + ' files are not allowed. Use PDF, Word, PowerPoint, Keynote, Excel, images, text or ZIP.' };
  const size = bytes.length;
  if (!size) return { error: 'That file is empty.' };
  if (size > MAX_BYTES) return { error: 'That file is ' + fmtMB(size) + '. The limit is ' + fmtMB(MAX_BYTES) + '.' };
  const used = await usedBytes();
  if (used + size > QUOTA_BYTES) return { error: 'File storage is full (' + fmtMB(used) + ' of ' + fmtMB(QUOTA_BYTES) + '). Add a link instead.' };
  const id = randomBytes(12).toString('base64url');
  const key = 'prospects/' + safeKeyPart(prospectId) + '/' + id + '-' + safeKeyPart(clean);
  await client().send(new PutObjectCommand({ Bucket: CFG.bucket, Key: key, Body: bytes, ContentType: TYPES[ext] }));
  await sql`insert into atom_files (id, prospect_id, object_key, name, ext, mime, size, status, uploaded_by, ready_at)
            values (${id}, ${String(prospectId)}, ${key}, ${clean}, ${ext}, ${TYPES[ext]}, ${size}, 'ready', ${uploadedBy}, now())`;
  return { file: { id, name: clean, size, mime: TYPES[ext], url: '/api/files?id=' + id } };
}
