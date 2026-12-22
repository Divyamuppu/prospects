#!/usr/bin/env node
/*
 * Restore atom_board from a backup table made by migrate-probability.mjs.
 *   node --env-file=.env scripts/restore-board.mjs atom_board_backup_20261221120000
 */
import { neon } from '@neondatabase/serverless';

const table = process.argv[2] || '';
if (!/^atom_board_backup_\d{14}$/.test(table)) { console.error('Usage: node --env-file=.env scripts/restore-board.mjs atom_board_backup_YYYYMMDDHHMMSS'); process.exit(1); }
const m = String(process.env.DATABASE_URL || '').match(/postgres(?:ql)?:\/\/[^\s'"]+/);
if (!m) { console.error('DATABASE_URL is not set.'); process.exit(1); }
const sql = neon(m[0]);

const exists = await sql`select 1 from information_schema.tables where table_name = ${table}`;
if (!exists.length) { console.error(`No table named ${table}.`); process.exit(1); }
await sql.transaction([
  sql`delete from atom_board`,
  sql(`insert into atom_board (key, data, updated_at) select key, data, clock_timestamp() from ${table}`)
]);
console.log(`✓ Restored atom_board from ${table}. Reload the board.`);
