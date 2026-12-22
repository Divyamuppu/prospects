#!/usr/bin/env node
/*
 * One-time migration: old stages (New, Contacted, Pitch, Proposal, Negotiation, Won, Lost, Postponed)
 * → qualification + probability stages.
 *
 *   node --env-file=.env scripts/migrate-probability.mjs            # dry run: report only, nothing written
 *   node --env-file=.env scripts/migrate-probability.mjs --apply    # backup, then migrate
 *
 * Before writing it (1) copies the whole atom_board table into atom_board_backup_<timestamp> in Neon and
 * (2) saves the same rows to backups/atom_board-<timestamp>.json on this machine.
 * Gates are not enforced; every migrated record gets a "migrated" stage-history entry and is flagged
 * Needs review. Records already migrated are left untouched, so running it twice is safe.
 */
import fs from 'node:fs';
import path from 'node:path';
import { neon } from '@neondatabase/serverless';
import '../pipeline.js';

const P = globalThis.AtomPipeline;
const apply = process.argv.includes('--apply');
const raw = String(process.env.DATABASE_URL || '');
const m = raw.match(/postgres(?:ql)?:\/\/[^\s'"]+/);
if (!m) { console.error('DATABASE_URL is not set. Run with: node --env-file=.env scripts/migrate-probability.mjs'); process.exit(1); }
const sql = neon(m[0]);

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const rows = await sql`select key, data, updated_at from atom_board`;
const byKey = Object.fromEntries(rows.map(r => [r.key, r.data]));
const prospects = Array.isArray(byKey.prospects) ? byKey.prospects : [];
if (!prospects.length) { console.log('No prospects found — nothing to migrate.'); process.exit(0); }

const now = Date.now();
const results = prospects.map(p => P.migrateProspect(p, { now, by: 'Migration' }));
const migrated = results.filter(r => r.report);
const invalid = results.filter(r => r.report && P.validateProspect(r.prospect).length);

const tally = {};
migrated.forEach(r => { const k = (r.report.from || 'no stage') + ' → ' + r.report.to + (r.report.status !== 'active' ? ' (' + r.report.status + ')' : ''); tally[k] = (tally[k] || 0) + 1; });
const reasons = {};
migrated.forEach(r => r.report.reasons.forEach(x => { reasons[x] = (reasons[x] || 0) + 1; }));

console.log(`\n${prospects.length} prospects · ${migrated.length} to migrate · ${prospects.length - migrated.length} already migrated\n`);
console.table(Object.entries(tally).map(([move, count]) => ({ move, count })));
console.log('Needs review:');
Object.entries(reasons).forEach(([k, v]) => console.log(`  ${String(v).padStart(3)} × ${P.REVIEW_LABELS[k] || k}`));
const won = migrated.filter(r => r.report.reasons.includes('missing_contract')).map(r => r.report.brand);
if (won.length) console.log('\nWon without a Contract doc (upload these):\n  ' + won.join('\n  '));

if (invalid.length) {
  console.error('\nThese records would be invalid after migration — fix them first:');
  invalid.forEach(r => console.error('  ' + r.report.brand + ': ' + P.validateProspect(r.prospect).join('; ')));
  process.exit(1);
}

fs.mkdirSync('backups', { recursive: true });
const plan = path.join('backups', `migration-plan-${stamp}.json`);
fs.writeFileSync(plan, JSON.stringify(migrated.map(r => r.report), null, 2));
console.log(`\nFull per-prospect plan: ${plan}`);

if (!apply) { console.log('\nDry run only — nothing was written. Re-run with --apply to migrate.\n'); process.exit(0); }
if (!migrated.length) { console.log('\nNothing to migrate.\n'); process.exit(0); }

// 1) Backups — in Neon and on disk — before anything changes.
const backupTable = `atom_board_backup_${stamp}`;
const file = path.join('backups', `atom_board-${stamp}.json`);
fs.writeFileSync(file, JSON.stringify(rows, null, 2));
console.log(`\nBackup saved to ${file}`);

const docTypes = Array.isArray(byKey.docTypes) && byKey.docTypes.length ? [...byKey.docTypes] : ['Brief', 'Deck', 'Proposal', 'Contract', 'Other'];
P.REQUIRED_DOC_TYPES.forEach(t => { if (!docTypes.some(x => String(x).toLowerCase() === t.toLowerCase())) docTypes.push(t); });
const next = results.map(r => r.prospect);
const schema = { version: 2, migratedAt: new Date(now).toISOString(), migrated: migrated.length };

// 2) Backup table + writes in one transaction: all or nothing.
await sql.transaction([
  sql(`create table ${backupTable} as select * from atom_board`),
  sql`insert into atom_board (key, data, updated_at) values ('prospects', ${JSON.stringify(next)}::jsonb, clock_timestamp())
      on conflict (key) do update set data = excluded.data, updated_at = clock_timestamp()`,
  sql`insert into atom_board (key, data, updated_at) values ('docTypes', ${JSON.stringify(docTypes)}::jsonb, clock_timestamp())
      on conflict (key) do update set data = excluded.data, updated_at = clock_timestamp()`,
  sql`insert into atom_board (key, data, updated_at) values ('schema', ${JSON.stringify(schema)}::jsonb, clock_timestamp())
      on conflict (key) do update set data = excluded.data, updated_at = clock_timestamp()`
]);
console.log(`Backup table created in Neon: ${backupTable}`);
console.log(`\n✓ Migrated ${migrated.length} prospects. Open the board and use the "Needs review" filter.\n`);
console.log(`To undo:  node --env-file=.env scripts/restore-board.mjs ${backupTable}\n`);
