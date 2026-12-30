# EasyTrack Reports (read-only online copy)

The shop database stays on the shop laptop. A scheduled script copies the report tables
(sales, expenses, stock, ledger, customers) to a free Cloudflare database. The website reads that
copy. If the laptop is off the site still works and says "Shop offline, last updated <time>".
If the owner's phone has no signal, the browser opens the last saved report with the same message.

Nothing here writes to EasyTrack. The sync script only runs SELECT queries.

## Files
- `functions/[[path]].js`  pages, login, sync endpoint (one file)
- `public/`                CSS/JS (Bootstrap and Chart.js are self-hosted), service worker `sw.js`
- `schema.sql`             database tables (mirror + website logins)
- `sync/Sync-EasyTrack.ps1` laptop script (reads EasyTrack, sends only changed rows)
- `tools/make-user.mjs`    creates a website login with a hashed password

## Run locally (already tested)
```
wrangler d1 execute easytrack-reports --local --file schema.sql
wrangler pages dev public --port 8788 --ip 127.0.0.1
powershell -File sync\Sync-EasyTrack.ps1 -SiteUrl http://127.0.0.1:8788
```
Local test login is in `.local-test-login.txt` (git-ignored, local only, never used online).

## Deploy without CLI (Cloudflare Dashboard)
See [`docs/cloudflare-pages-d1-runbook.md`](docs/cloudflare-pages-d1-runbook.md) for the complete GitHub → Cloudflare Pages + D1 dashboard-only runbook, troubleshooting table, and shop laptop sync commands (`-FullResync` and `Install-SyncTask.ps1`).

## Deploy (needs your Cloudflare login; each step can be undone)
1. `wrangler login` (opens a browser; you sign in). Undo: `wrangler logout`.
2. `wrangler d1 create easytrack-reports` then paste the `database_id` into `wrangler.toml`.
   Undo: `wrangler d1 delete easytrack-reports`.
3. `wrangler d1 execute easytrack-reports --remote --file schema.sql`
4. `wrangler pages project create easytrack-reports --production-branch main`
   Undo: `wrangler pages project delete easytrack-reports`.
5. Two secrets (long random strings; keep the sync token in `sync/sync-token.txt`):
   `wrangler pages secret put SESSION_SECRET --project-name easytrack-reports`
   `wrangler pages secret put SYNC_TOKEN --project-name easytrack-reports`
   To cancel a leaked token: put a new SYNC_TOKEN and update `sync/sync-token.txt`.
6. `wrangler pages deploy public --project-name easytrack-reports`
   The site is then at `https://easytrack-reports.pages.dev`.
7. Create each owner login: `node tools/make-user.mjs owner "Owner Name"` then
   `wrangler d1 execute easytrack-reports --remote --file tools/new-user.sql`, then delete `tools/new-user.sql`.
   Disable a login: `UPDATE web_users SET active=0 WHERE username='owner';`
8. First push (on the shop laptop): `powershell -File sync\Sync-EasyTrack.ps1 -SiteUrl https://easytrack-reports.pages.dev`
   Use `-ConnectionString` if the shop laptop's database is named differently.
9. Schedule it in the background, with no window. This also replaces step 8 on a shop laptop:
```
powershell -ExecutionPolicy Bypass -File .\sync\Install-SyncTask.ps1 -SiteUrl https://easytrack-reports.pages.dev
```

## Notes
- "Shop offline" appears when no push has arrived for 20 minutes (`STALE_MINUTES` in the function).
- Saved reports in the browser are deleted on Logout. A lost phone can still show the last saved
  report until logout or until the browser data is cleared, so only use it on the owner's own device.
- Re-sync everything: `Sync-EasyTrack.ps1 -FullResync`.
- Not included on purpose: Sales Entry, Receive Payment, Transfers, Admin, stocktaking, Variance.
