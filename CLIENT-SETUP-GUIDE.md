# EasyTrack Online Reports: setting up a new client

About 30 minutes. No programming needed. The owner gets a read-only website for sales, expenses, stock and customers.
If the shop laptop is off or the phone has no signal, the last saved report still opens with
"Shop offline, last updated <time>". The EasyTrack program is never changed.

How it works: shop laptop (EasyTrack) -> read-only copy every minute -> Cloudflare (free website + saved copy) -> owner's phone.

## Before you start
- [ ] A free Cloudflare account in the CLIENT's name: https://dash.cloudflare.com (client's own email, confirm email, turn on two-step sign-in, keep the recovery codes).
- [ ] The shop laptop: Windows, EasyTrack installed and working, internet.
- [ ] Node.js LTS from https://nodejs.org (default options).
- [ ] This kit unzipped to the Desktop and the folder renamed, e.g. `abc-mall-reports`.
- [ ] A site name: small letters, numbers and dashes, unique worldwide. `abc-mall` gives `https://abc-mall.pages.dev`.
- One normal shop uses a tiny part of the free limits. A very large mall (thousands of sales lines a day) may need a paid plan or its own database: check before promising.

## Step 1. Open PowerShell in the kit folder
Open the folder in File Explorer, click the address bar, type `powershell`, press Enter. Check Node:
```
node --version
```
If it says "node is not recognized", install Node.js, close PowerShell and open it again.

## Step 2. Install the Cloudflare tool (once per laptop)
```
npm install -g wrangler
wrangler --version
```
If Windows says "running scripts is disabled", run this once, answer Y, and try again:
```
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

## Step 3. Sign in to the client's Cloudflare account
```
wrangler login
```
A browser page opens. Sign in with the CLIENT's account (not yours) and click Allow. Then:
```
wrangler whoami
```
It must show the client's email. If it shows yours: `wrangler logout`, then log in again.

## Step 4. Create the client's site
One line, with your own site name:
```
powershell -ExecutionPolicy Bypass -File .\New-ClientSite.ps1 -Name abc-mall
```
Seven stages: 1 checks tools and sign-in, 2 creates the client's database, 3 writes its settings file, 4 loads the tables,
5 creates the site, 6 creates two secret keys, 7 publishes. It takes 1 to 2 minutes and ends with
`DONE. Client site address: https://abc-mall.pages.dev`. Write the address down.
- "Name already taken": choose another name and run again. It is safe to run again any time.
- `sync\sync-token.txt` is this shop's secret key. Never email it or send it on WhatsApp.
- More than one Cloudflare account on the login: add `-AccountId <id shown by wrangler whoami>`.

## Step 5. Check the new site is alive
Open the address. You should see "Sign in to your account". If there is an error right after creating the site, wait 3 minutes and refresh.
Nobody can sign in yet: no shop data has been copied.

## Step 6. Connect the shop laptop
Do this ON THE SHOP LAPTOP, in a normal PowerShell window, signed in as the Windows user who uses EasyTrack.
If steps 1 to 5 were done on another computer, copy the whole folder to the shop laptop with a USB drive (it contains the secret key).
```
powershell -ExecutionPolicy Bypass -File .\sync\Install-SyncTask.ps1 -SiteUrl https://abc-mall.pages.dev -ShopName "ABC Mall"
```
It (1) test-reads the EasyTrack database (nothing sent), (2) makes the first copy (a minute or two), (3) creates a Windows task
that copies again every minute in the background. Many shops? Add `-IntervalMinutes 5`. One folder per site: use a fresh copy of the kit for each.
If it cannot read the database: open `sync\sync.log`. A shop that uses a full SQL Server needs `-ConnectionString`,
for example `-ConnectionString "Server=.;Database=PoS;Integrated Security=True;TrustServerCertificate=True"`.

## Step 7. Who can sign in
EasyTrack users in the group `Management`, with their EasyTrack username (or User ID) and password. Passwords are scrambled on the
laptop before they are sent; the real password never leaves the shop. Password changes in EasyTrack reach the website within a minute or two.
To let cashiers in too, add `-WebLoginGroups Management,Operational` to the install command (they would see sales and profit figures).
Very short passwords (1 to 4 letters) are easy to guess: ask the owner to use 10 or more characters.

## Step 8. Test before you leave
- [ ] On a phone: open the address and sign in.
- [ ] Compare Sales Today, This Month, and the totals on Sales and Expenses with EasyTrack's own reports.
- [ ] Open Stock Area: a few item balances match EasyTrack.
- [ ] Offline test: open one or two reports, switch on airplane mode, refresh. You still see the report with "Shop offline, last updated <time>".
- [ ] Press Logout (this also deletes the saved reports from that phone).
The same message appears by itself when the shop laptop has been off for more than 20 minutes.

## Checking it keeps running
- Task Scheduler -> `EasyTrackReportsSync-<site>` runs in the background; no window opens.
- `sync\sync.log` lists every copy; the last line should say `sync finished OK`.
- Website says "Shop offline" but the laptop is on: check the laptop's internet, then right-click the task and choose Run.
- Do not delete or move the kit folder: the Windows task runs the script from there.

## If something goes wrong
| Message | What to do |
| --- | --- |
| Not signed in | `wrangler login` again, with the client's account |
| More than one Cloudflare account | add `-AccountId <id>` |
| Sign-in: "Too many attempts" | wait 15 minutes |
| Sign-in: "Invalid username or password" | person must be in the Management group; password must match EasyTrack exactly (capital letters count) |
| Numbers look old | check `sync\sync.log` and the Task Scheduler result |

## Removing a client
```
Unregister-ScheduledTask -TaskName EasyTrackReportsSync-abc-mall -Confirm:$false
wrangler pages project delete abc-mall
wrangler d1 delete abc-mall
```
(or the client deletes their Cloudflare account). Nothing in EasyTrack is touched.

## Keep every client safe
- The client owns the Cloudflare account, with two-step sign-in; keep the recovery codes safe.
- Never send `sync-token.txt` by email or chat; never share one client's files with another.
- Do not use the same password for every client.
- Tell the client a copy of their sales figures is stored on Cloudflare and get their agreement first.
