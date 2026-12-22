# Probability pipeline — rollout

1. **Netlify env vars:** add `MASTER_PIN` (pick a new one, 8+ characters). Local: add the same line to `.env`.
2. **Deploy** this code (`git push`, or `npx netlify-cli deploy --prod`).
3. **Dry run:** `node --env-file=.env scripts/migrate-probability.mjs` and check the report.
4. **Migrate:** `node --env-file=.env scripts/migrate-probability.mjs --apply` (backs up to Neon + `backups/` first).
5. **Review:** each owner opens the board → "Needs review" filter → fixes each one → "Mark as reviewed".

Undo: `node --env-file=.env scripts/restore-board.mjs atom_board_backup_<timestamp>` (ask everyone to close the board first).

Rules live in `pipeline.js` and run in the page and on the server (`/api/board`), so a gate can't be skipped from any screen.
