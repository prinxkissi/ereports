// EasyTrack read-only reports. Cloudflare Pages Function (all dynamic routes).
// Reads a mirror in D1. Nothing here can write to the shop database.

const PAGE_SIZE = 50;
const STALE_MINUTES = 20;          // no laptop push for this long => "Shop offline"
const SESSION_DAYS = 7;
const PBKDF2_ITER = 100000;        // Cloudflare Workers maximum
const RETAIN_MONTHS = 3;           // item-level sales kept: this calendar month and the two before it (Ghana date = UTC)
const DAYS_PER_PAGE = 30;          // sales summary and receiving report

// ---- columns the laptop is allowed to push (must match schema.sql) ----
const SYNC_TABLES = {
  sales_tranx: { key: 'SalesTranxNo', cols: ['SalesTranxNo','ItemCode','ItemName','QtySold','DateSold','BuyerName','SaleType','CredCustName','Amount','SoldBy','RecieptNo','Paymode','TranxType','RetailPrice','DiscountAmount','VAT','AmountPayable'] },
  expense: { key: 'TransactionID', cols: ['TransactionID','TransactionDate','Particulars','Amount','Category','Description','PaymentMethod','Shopname','Shopno','ActiveUser'] },
  inventory_ledger: { key: 'TranxID', cols: ['TranxID','ItemCode','ItemName','TranxType','QtyRecieved','QtyIssued','StockBalance','LedgerDate','LedgerTime'] },
  stock_mast: { key: 'ProdCode', cols: ['ProdCode','ProdName','ItemName','ProdQty','RetailPrice','CostPrice','LeastQtyReminder','ProdCat','ProdLine','Units'] },
  customer: { key: 'CustomerNo', cols: ['CustomerNo','CustomerName','CurrentBalance','CreditLimit'] },
  profit_daily: { key: 'Day', cols: ['Day','Sales','Cost','Discount','NoCostLines','NoCostSales'] },
  receiving: { key: 'GoodsId', cols: ['GoodsId','DateReceived','InvoiceNo','Supplier','ProdCode','ItemName','Qty','UnitCost','Amount','Discount','Vat','TranxType','ReceivedBy'] },
};
const META_KEYS = new Set(['shop_name', 'active_stocktakes', 'row_counts']);

// ---------------------------------------------------------------- helpers
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const money = (v) => 'GH₵' + num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (v) => num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const whole = (v) => num(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const DOW = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const fmtDate = (d) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || ''); return m ? `${m[3]} ${MON[+m[2] - 1]} ${m[1]}` : ''; };
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(Date.parse(s));
const todayStr = () => new Date().toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fmtStamp = (iso) => { const d = new Date(iso); if (isNaN(d)) return ''; let h = d.getUTCHours(); const ap = h >= 12 ? 'pm' : 'am'; h = h % 12 || 12; return `${String(d.getUTCDate()).padStart(2, '0')} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${h}:${String(d.getUTCMinutes()).padStart(2, '0')} ${ap}`; };
const jsonForScript = (o) => JSON.stringify(o).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, '');
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const enc = new TextEncoder();

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};
function htmlResponse(body, status = 200, extra = {}) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', ...SECURITY_HEADERS, ...extra } });
}
const redirect = (loc, extra = {}) => new Response(null, { status: 302, headers: { Location: loc, 'Cache-Control': 'no-store', ...extra } });
const jsonResponse = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

// ---------------------------------------------------------------- auth
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}
async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256));
}
function sameBytes(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a[i] ^ b[i]; return r === 0; }
async function verifyPassword(password, stored) {
  const p = String(stored || '').split('$');
  if (p.length !== 4 || p[0] !== 'pbkdf2') { await pbkdf2(password, new Uint8Array(16), PBKDF2_ITER); return false; } // keep timing similar
  const got = await pbkdf2(password, unb64u(p[2]), parseInt(p[1], 10));
  return sameBytes(got, unb64u(p[3]));
}
async function makeSession(env, username) {
  const payload = b64u(enc.encode(JSON.stringify({ u: username, e: Date.now() + SESSION_DAYS * 864e5 })));
  return payload + '.' + (await hmac(env.SESSION_SECRET, payload));
}
async function readSession(env, request) {
  const m = /(?:^|;\s*)etr_s=([^;]+)/.exec(request.headers.get('Cookie') || '');
  if (!m) return null;
  const [payload, sig] = m[1].split('.');
  if (!payload || !sig || sig !== (await hmac(env.SESSION_SECRET, payload))) return null;
  try {
    const s = JSON.parse(new TextDecoder().decode(unb64u(payload)));
    if (!s.u || s.e < Date.now()) return null;
    const row = await env.DB.prepare('SELECT username, display FROM web_users WHERE username=? AND active=1').bind(s.u).first();
    return row ? { username: row.username, display: row.display || row.username } : null;
  } catch { return null; }
}
const cookie = (v, maxAge) => `etr_s=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

// ---------------------------------------------------------------- layout
const NAV = [
  ['Reports', [['/Reports', 'bi-speedometer2', 'Dashboard'], ['/Reports/Sales', 'bi-graph-up', 'Sales'], ['/Reports/Profit', 'bi-cash-stack', 'Profit'], ['/Reports/Expenses', 'bi-receipt-cutoff', 'Expenses'], ['/Reports/Receiving', 'bi-truck', 'Receiving'], ['/StockArea', 'bi-box-seam', 'Stock Area']]],
  ['Customers', [['/Customers', 'bi-person-lines-fill', 'Customers'], ['/Customers/Credit', 'bi-credit-card-2-front', 'Credit Sales']]],
];
async function getMeta(env) {
  const { results } = await env.DB.prepare('SELECT k, v FROM meta').all();
  const m = {}; for (const r of results) m[r.k] = r.v; return m;
}
function bannerHtml(meta) {
  const last = meta.last_sync;
  const ageMin = last ? (Date.now() - Date.parse(last)) / 60000 : Infinity;
  if (!last) return '<div class="alert alert-warning mb-3" id="staleBanner" role="status"><i class="bi bi-wifi-off me-2"></i>Shop offline, no data received yet</div>';
  if (ageMin > STALE_MINUTES) return `<div class="alert alert-warning mb-3" id="staleBanner" role="status"><i class="bi bi-wifi-off me-2"></i>Shop offline, last updated ${esc(fmtStamp(last))}</div>`;
  return '';
}
function layout({ title, active, main, user, meta, extraScripts = '' }) {
  const nav = NAV.map(([sec, items]) => `<li class="nav-item mt-2"><span class="sidebar-section-label">${sec}</span></li>` +
    items.map(([href, ic, label]) => `<li class="nav-item"><a class="nav-link sidebar-link ${active === href ? 'active' : ''}" href="${href}"><i class="bi ${ic} me-2"></i>${label}</a></li>`).join('')).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#0d6efd"><meta name="etr-synced" content="${esc(meta.last_sync || '')}">
<title>${esc(title)} - EasyTrack Reports</title>
<link href="/vendor/bootstrap.min.css" rel="stylesheet"><link href="/vendor/bootstrap-icons.min.css" rel="stylesheet"><link rel="stylesheet" href="/css/site.css"><link rel="stylesheet" href="/css/app.css">
<link rel="manifest" href="/manifest.webmanifest"></head><body>
<nav class="navbar navbar-expand-md navbar-light bg-white shadow-sm fixed-top" id="topNavbar"><div class="container-fluid">
<button class="btn btn-outline-secondary me-2 d-md-none" id="sidebarToggle" type="button" aria-label="Toggle sidebar"><i class="bi bi-list"></i></button>
<a class="navbar-brand fw-bold text-dark" href="/"><i class="bi bi-boxes me-1 text-primary"></i>EasyTrack Reports</a>
<div class="ms-auto d-flex align-items-center gap-3"><span class="text-muted small d-none d-sm-inline"><i class="bi bi-person-circle me-1"></i> ${esc(user.display)}</span>
<form method="post" class="m-0" action="/logout" id="logoutForm"><button type="submit" class="btn btn-outline-danger btn-sm"><i class="bi bi-box-arrow-right me-1"></i>Logout</button></form></div></div></nav>
<div class="d-flex" id="pageWrapper"><nav class="sidebar d-flex flex-column flex-shrink-0 p-3" id="sidebar">
<div class="sidebar-header mb-3 d-none d-md-block"><span class="text-white-50 small text-uppercase fw-semibold"><i class="bi bi-person me-1"></i> ${esc(user.display)}</span><br><span class="badge bg-secondary mt-1"> ${esc(meta.shop_name || 'shop')} </span></div>
<hr class="sidebar-divider d-none d-md-block"><ul class="nav nav-pills flex-column mb-auto">${nav}</ul></nav>
<div class="sidebar-overlay d-md-none" id="sidebarOverlay"></div>
<main class="main-content flex-grow-1"><!--BANNER-->${bannerHtml(meta)}${main}</main></div>
<script src="/vendor/bootstrap.bundle.min.js"></script><script src="/vendor/chart.umd.min.js"></script><script src="/js/site.js"></script><script src="/js/app.js"></script>${extraScripts}</body></html>`;
}
const chartData = (id, obj) => `<script type="application/json" id="${id}">${jsonForScript(obj)}</script>`;
const header = (icon, title, sub = '') => `<div class="page-header"><h1><i class="bi ${icon} me-2 text-primary"></i>${esc(title)}</h1>${sub ? `<p class="text-muted mb-0 small">${sub}</p>` : ''}</div>`;
const statCard = (value, label, cls, col = 'col-6 col-md-4') => `<div class="${col}"><div class="card stat-card p-3 text-center"><div class="stat-value ${cls}">${value}</div><div class="stat-label">${esc(label)}</div></div></div>`;
const iconCard = (icon, color, value, label, valueCls, col = 'col-6 col-xl-3') => `<div class="${col}"><div class="card stat-card h-100"><div class="card-body d-flex align-items-center gap-3"><div class="stat-icon bg-${color} bg-opacity-10 text-${color}"><i class="bi ${icon}"></i></div><div><div class="stat-value ${valueCls || 'text-' + color}">${value}</div><div class="stat-label">${esc(label)}</div></div></div></div></div>`;
function rangeForm(action, from, to, resetLabel = 'Reset') {
  return `<div class="card mb-4"><div class="card-body py-3"><form method="get" class="row g-2 align-items-end"><div class="col-auto"><label class="form-label fw-semibold small mb-1">From</label><input type="date" name="from" class="form-control" value="${from}"></div><div class="col-auto"><label class="form-label fw-semibold small mb-1">To</label><input type="date" name="to" class="form-control" value="${to}"></div><div class="col-auto"><button type="submit" class="btn btn-primary"><i class="bi bi-funnel me-1"></i>Apply</button><a href="${action}" class="btn btn-outline-secondary ms-1">${resetLabel}</a></div></form></div></div>`;
}
function range(url) {
  let to = url.searchParams.get('to'), from = url.searchParams.get('from');
  if (!isDate(to)) to = todayStr();
  if (!isDate(from)) from = addDays(to, -29);
  if (from > to) [from, to] = [to, from];
  return { from, to };
}
// First day that still keeps item-level sales. Everything before it is daily totals only.
function salesCutoff(today = todayStr()) {
  const d = new Date(today + 'T00:00:00Z');
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (RETAIN_MONTHS - 1), 1)).toISOString().slice(0, 10);
}
// Every sale once: rolled-up days come from sales_daily, all other days from the detail lines.
const SALES = `(SELECT DateSold d, COALESCE(SaleType,'Unknown') st, Amount a, QtySold q, 0 r FROM sales_tranx
  WHERE NOT EXISTS (SELECT 1 FROM sales_daily x WHERE x.DateSold = sales_tranx.DateSold)
  UNION ALL SELECT DateSold, SaleType, Amount, Units, 1 FROM sales_daily)`;
const emptyBox = (icon, text) => `<div class="text-center text-muted py-5"><i class="bi ${icon} fs-1 d-block mb-3"></i><p class="mb-0">${esc(text)}</p></div>`;

// Newest-first days, DAYS_PER_PAGE at a time. Totals shown above the list always cover the whole range.
function pageOf(list, wanted) {
  const pages = Math.max(1, Math.ceil(list.length / DAYS_PER_PAGE));
  const page = Math.min(pages, Math.max(1, parseInt(wanted || '1', 10) || 1));
  return { page, pages, items: list.slice((page - 1) * DAYS_PER_PAGE, page * DAYS_PER_PAGE) };
}
function dayPager(p, total, href) {
  if (p.pages < 2) return '';
  const first = (p.page - 1) * DAYS_PER_PAGE + 1, last = first + p.items.length - 1;
  const btn = (to, label, off) => off ? `<span class="btn btn-sm btn-outline-secondary disabled" aria-disabled="true">${label}</span>` : `<a class="btn btn-sm btn-outline-secondary" href="${href(to)}">${label}</a>`;
  return `<nav class="day-pager" aria-label="Pages of days">${btn(p.page - 1, 'Newer', p.page <= 1)}<span class="small text-muted">Days ${first}–${last} of ${total}</span>${btn(p.page + 1, 'Older', p.page >= p.pages)}</nav>`;
}
// One compact row per day that opens in place (<details> needs no script and works offline).
const dayRow = (date, note, total, body) => `<details class="day"><summary><i class="bi bi-chevron-right day-caret" aria-hidden="true"></i><span class="day-date">${fmtDate(date)}<small>${DOW[new Date(date + 'T00:00:00Z').getUTCDay()].slice(0, 3)}</small></span><span class="day-note">${note}</span><span class="day-total">${money(total)}</span></summary><div class="day-body">${body}</div></details>`;

// ---------------------------------------------------------------- pages
async function dashboard(env, ctx) {
  const today = todayStr(), first = today.slice(0, 8) + '01', from30 = addDays(today, -29);
  const one = async (sql, ...b) => num((await env.DB.prepare(sql).bind(...b).first())?.v);
  const [salesToday, salesMonth, expToday, expMonth] = await Promise.all([
    one(`SELECT COALESCE(SUM(a),0) v FROM ${SALES} WHERE d=?`, today),
    one(`SELECT COALESCE(SUM(a),0) v FROM ${SALES} WHERE d>=? AND d<=?`, first, today),
    one('SELECT COALESCE(SUM(Amount),0) v FROM expense WHERE TransactionDate=?', today),
    one('SELECT COALESCE(SUM(Amount),0) v FROM expense WHERE TransactionDate>=? AND TransactionDate<=?', first, today),
  ]);
  const s30 = (await env.DB.prepare(`SELECT d, SUM(a) t FROM ${SALES} WHERE d>=? AND d<=? GROUP BY d ORDER BY d`).bind(from30, today).all()).results;
  const e30 = (await env.DB.prepare('SELECT TransactionDate d, SUM(Amount) t FROM expense WHERE TransactionDate>=? AND TransactionDate<=? GROUP BY TransactionDate ORDER BY TransactionDate').bind(from30, today).all()).results;
  // The same figure as the Profit page and EasyTrack's report. No figures yet (or an older site): a dash.
  let profitToday = null, profitMonth = null;
  try {
    if (await env.DB.prepare('SELECT 1 v FROM profit_daily LIMIT 1').first()) {
      const made = (f) => one('SELECT COALESCE(SUM(Sales - Cost),0) v FROM profit_daily WHERE Day>=? AND Day<=?', f, today);
      profitToday = await made(today); profitMonth = await made(first);
    }
  } catch (e) { if (!/no such table/i.test(String(e && e.message))) throw e; }
  const profitCard = (icon, value, label) => value === null
    ? iconCard(icon, 'secondary', '—', label)
    : iconCard(icon, num(value) < -0.004 ? 'danger' : 'success', signed(value), label, tone(value));
  const d = new Date();
  const main = `<div class="page-header"><h1><i class="bi bi-speedometer2 me-2 text-primary"></i>Dashboard</h1><p class="text-muted mb-0 small">Overview for today • ${DOW[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}</p></div>
<div class="row g-3 mb-4">${iconCard('bi-currency-dollar', 'primary', money(salesToday), 'Sales Today', '', 'col-6')}${iconCard('bi-calendar-month', 'success', money(salesMonth), 'This Month', '', 'col-6')}</div>
<div class="row g-3 mb-4">${iconCard('bi-receipt-cutoff', 'danger', money(expToday), 'Expenses Today')}${iconCard('bi-calendar2-minus', 'secondary', money(expMonth), 'Expenses This Month')}${profitCard('bi-graph-up-arrow', profitToday, 'Profit Today')}${profitCard('bi-piggy-bank', profitMonth, 'Profit This Month')}</div>
<div class="card mb-4"><div class="card-header bg-white py-3 d-flex align-items-center justify-content-between"><h5 class="mb-0 fw-bold"><i class="bi bi-graph-up me-2 text-primary"></i>Sales — Last 30 Days</h5><a href="/Reports/Sales" class="btn btn-sm btn-outline-primary">View Details</a></div><div class="card-body"><div class="chart-container" style="height: 300px;"><canvas id="salesChart"></canvas></div></div></div>
<div class="card"><div class="card-header bg-white py-3 d-flex align-items-center justify-content-between"><h5 class="mb-0 fw-bold"><i class="bi bi-receipt-cutoff me-2 text-danger"></i>Expenses — Last 30 Days</h5><a href="/Reports/Expenses" class="btn btn-sm btn-outline-danger">View Details</a></div><div class="card-body"><div class="chart-container" style="height: 300px;"><canvas id="expensesChart"></canvas></div></div></div>
${chartData('chartSales', { type: 'line', color: '#0d6efd', label: 'Daily Sales', labels: s30.map((r) => fmtDate(r.d).slice(0, 6)), data: s30.map((r) => num(r.t)) })}
${chartData('chartExpenses', { type: 'line', color: '#dc3545', label: 'Daily Expenses', labels: e30.map((r) => fmtDate(r.d).slice(0, 6)), data: e30.map((r) => num(r.t)) })}`;
  return layout({ title: 'Dashboard', active: '/Reports', main, ...ctx });
}

async function salesPage(env, url, ctx) {
  const { from, to } = range(url);
  const view = url.searchParams.get('view') === 'details' ? 'details' : 'summary';
  const cutoff = salesCutoff();
  const tot = await env.DB.prepare(`SELECT COALESCE(SUM(a),0) a, COALESCE(SUM(q),0) q FROM ${SALES} WHERE d>=? AND d<=?`).bind(from, to).first();
  // product names only exist for detailed days
  const uniq = num((await env.DB.prepare('SELECT COUNT(DISTINCT ItemCode) u FROM sales_tranx WHERE DateSold>=? AND DateSold<=? AND DateSold>=?').bind(from, to, cutoff).first()).u);
  const uniqLabel = from >= cutoff ? 'Unique Products' : `Unique Products since ${fmtDate(cutoff)}`;
  const perDay = (await env.DB.prepare(`SELECT d, SUM(a) t FROM ${SALES} WHERE d>=? AND d<=? GROUP BY d ORDER BY d`).bind(from, to).all()).results;
  const qs = (o) => '?' + new URLSearchParams(o).toString();
  const sp = url.searchParams.get('sp') || '1';   // page of days in the summary
  const back = qs({ from, to, view: 'summary', sp });
  let table;
  const askedDay = url.searchParams.get('day');
  const rolled = view === 'details' && isDate(askedDay)
    ? (await env.DB.prepare('SELECT SaleType st, Amount a, Units q FROM sales_daily WHERE DateSold=? ORDER BY Amount DESC').bind(askedDay).all()).results : [];
  if (rolled.length) {
    table = `<div class="card"><div class="card-header bg-white py-3 d-flex align-items-center justify-content-between flex-wrap gap-2"><div><h5 class="mb-0 fw-bold"><i class="bi bi-calendar3 me-2"></i>Daily total</h5><small class="text-muted">${fmtDate(askedDay)}</small></div><a class="btn btn-sm btn-outline-secondary" href="${back}">Back to summary</a></div><div class="card-body"><p class="text-muted small">Item lines are kept for three calendar months. Older days keep their totals only.</p><ul class="list-group list-group-flush">${rolled.map((r) => `<li class="list-group-item d-flex justify-content-between px-0"><span>${esc(r.st)} <span class="text-muted small">(${whole(r.q)} units)</span></span><strong class="text-success">${money(r.a)}</strong></li>`).join('')}</ul></div></div>`;
  } else if (view === 'details' && isDate(askedDay)) {
    const day = url.searchParams.get('day'), st = url.searchParams.get('saleType') || '';
    const sort = ['date', 'item', 'qty', 'amount'].includes(url.searchParams.get('sort')) ? url.searchParams.get('sort') : 'date';
    const orderBy = { date: 'SalesTranxNo ASC', item: 'ItemCode ASC', qty: 'QtySold DESC', amount: 'Amount DESC' }[sort];
    const where = "DateSold=? AND COALESCE(SaleType,'Unknown')=?";
    const total = num((await env.DB.prepare(`SELECT COUNT(*) v FROM sales_tranx WHERE ${where}`).bind(day, st).first()).v);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const page = Math.min(pages, Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1));
    const rows = (await env.DB.prepare(`SELECT ItemCode, ItemName, QtySold, DateSold, Amount, SoldBy, BuyerName FROM sales_tranx WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`).bind(day, st, PAGE_SIZE, (page - 1) * PAGE_SIZE).all()).results;
    const base = { from, to, view: 'details', day, saleType: st, sort, sp };
    const th = (label, s, end) => `<th${end ? ' class="text-end"' : ''}><a href="${qs({ ...base, sort: s, page: 1 })}" class="text-decoration-none text-muted">${label}${sort === s ? ' ▲' : ''}</a></th>`;
    const pager = pages > 1 ? `<a class="btn btn-sm btn-outline-secondary ${page <= 1 ? 'disabled' : ''}" href="${qs({ ...base, page: page - 1 })}">Prev</a><a class="btn btn-sm btn-outline-secondary ${page >= pages ? 'disabled' : ''}" href="${qs({ ...base, page: page + 1 })}">Next</a>` : '';
    table = `<div class="card"><div class="card-header bg-white py-3 d-flex align-items-center justify-content-between flex-wrap gap-2"><div><h5 class="mb-0 fw-bold"><i class="bi bi-table me-2"></i>Transactions <span class="badge bg-secondary ms-1">${total}</span></h5><small class="text-muted"> ${fmtDate(day)} • ${esc(st)} </small></div><div class="d-flex align-items-center gap-2"><a class="btn btn-sm btn-outline-secondary" href="${back}">Back to summary</a>${pager}<small class="text-muted">Page ${page} of ${pages}</small></div></div><div class="card-body p-0"><div class="d-sm-none d-flex flex-wrap gap-2 p-3 border-bottom">${[['Date', 'date'], ['Item code', 'item'], ['Qty', 'qty'], ['Amount', 'amount']].map(([l, v]) => `<a class="btn btn-sm ${sort === v ? 'btn-primary' : 'btn-outline-secondary'}" href="${qs({ ...base, sort: v, page: 1 })}">${l}</a>`).join('')}</div><div class="table-responsive"><table class="table table-hover align-middle mb-0 table-cards"><thead><tr>${th('Date', 'date')}${th('Item Code', 'item')}<th>Item Name</th>${th('Qty Sold', 'qty', 1)}${th('Amount', 'amount', 1)}<th>Sold By</th><th>Buyer</th></tr></thead><tbody>${rows.map((r) => `<tr><td class="text-nowrap text-muted small" data-label="Date">${fmtDate(r.DateSold)}</td><td class="fw-600" data-label="Code">${esc(r.ItemCode)}</td><td class="cell-name" title="${esc(r.ItemName)}">${esc(r.ItemName)}</td><td class="text-end" data-label="Qty sold">${qty(r.QtySold)}</td><td class="text-end fw-semibold text-success" data-label="Amount">${money(r.Amount)}</td><td class="small text-muted" data-label="Sold by">${esc(r.SoldBy)}</td><td class="small text-muted" data-label="Buyer">${esc(r.BuyerName)}</td></tr>`).join('')}</tbody></table></div></div></div>`;
  } else {
    const newest = perDay.slice().reverse();
    const p = pageOf(newest, sp);
    const types = p.items.length ? (await env.DB.prepare(`SELECT d, st, SUM(a) t, MAX(r) r FROM ${SALES} WHERE d>=? AND d<=? GROUP BY d, st ORDER BY d DESC, SUM(a) DESC`).bind(p.items[p.items.length - 1].d, p.items[0].d).all()).results : [];
    const rowsHtml = p.items.map((day) => {
      const mine = types.filter((t) => t.d === day.d), compacted = mine.some((t) => t.r);
      const list = `<ul class="type-list">${mine.map((t) => `<li><span class="type-name">${esc(t.st)}</span><span class="type-amount">${money(t.t)}</span>${t.r ? '' : `<a class="btn btn-sm btn-outline-primary" href="${qs({ from, to, view: 'details', day: t.d, saleType: t.st, sort: 'date', page: 1, sp: p.page })}">View details</a>`}</li>`).join('')}</ul>`;
      const note = compacted ? '<span class="badge text-bg-light border">Totals only</span>' : `${mine.length} sale type${mine.length === 1 ? '' : 's'}`;
      return dayRow(day.d, note, day.t, list + (compacted ? '<p class="small text-muted mb-0 mt-2">Item details for this day have been compacted. The daily totals are kept.</p>' : ''));
    }).join('');
    table = `<div class="card"><div class="card-header bg-white py-3 d-flex align-items-center justify-content-between flex-wrap gap-2"><h5 class="mb-0 fw-bold"><i class="bi bi-collection me-2"></i>Sales Summary <span class="badge bg-secondary ms-1">${newest.length} day${newest.length === 1 ? '' : 's'}</span></h5><small class="text-muted">Open a day to see sale types</small></div><div class="card-body p-0">${newest.length ? `<div class="day-head" aria-hidden="true"><span></span><span>Date</span><span>Breakdown</span><span>Total</span></div>${rowsHtml}${dayPager(p, newest.length, (n) => qs({ from, to, view: 'summary', sp: n }))}` : emptyBox('bi-inboxes', 'No sales found for the selected range.')}</div></div>`;
  }
  const main = `${header('bi-graph-up', 'Sales Report')}${rangeForm('/Reports/Sales', from, to)}
<div class="row g-3 mb-4">${statCard(money(tot.a), 'Total Sales', 'text-success', 'col-12 col-md-4')}${statCard(whole(tot.q), 'Total Units Sold', 'text-primary', 'col-6 col-md-4')}${statCard(from < cutoff && to < cutoff ? '—' : whole(uniq), uniqLabel, 'text-info')}</div>
<div class="card mb-4"><div class="card-header bg-white py-3"><h5 class="mb-0 fw-bold"><i class="bi bi-bar-chart me-2 text-primary"></i>Sales by Day</h5></div><div class="card-body"><div class="chart-container" style="height: 250px;"><canvas id="salesBarChart"></canvas></div></div></div>
${table}${chartData('chartSalesBar', { type: 'bar', color: '#0d6efd', label: 'Daily Sales', labels: perDay.map((r) => fmtDate(r.d).slice(0, 6)), data: perDay.map((r) => num(r.t)) })}`;
  return layout({ title: 'Sales Report', active: '/Reports/Sales', main, ...ctx });
}

async function expensesPage(env, url, ctx) {
  const { from, to } = range(url);
  const rows = (await env.DB.prepare('SELECT TransactionDate, Category, Particulars, Description, Amount, PaymentMethod, ActiveUser FROM expense WHERE TransactionDate>=? AND TransactionDate<=? ORDER BY TransactionDate DESC, TransactionID DESC').bind(from, to).all()).results;
  if (url.searchParams.get('export') === '1') {
    const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const csv = ['Date,Category,Payee,Description,Amount,Mode,By', ...rows.map((r) => [r.TransactionDate, r.Category, r.Particulars, r.Description, r.Amount, r.PaymentMethod, r.ActiveUser].map(q).join(','))].join('\r\n');
    return new Response('\ufeff' + csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="expenses_${from}_${to}.csv"`, 'Cache-Control': 'private, no-store' } });
  }
  const total = rows.reduce((a, r) => a + num(r.Amount), 0);
  const cats = new Map(); for (const r of rows) cats.set(r.Category, (cats.get(r.Category) || 0) + num(r.Amount));
  const catRows = [...cats].sort((a, b) => b[1] - a[1]);
  const main = `<div class="page-header d-flex align-items-center justify-content-between flex-wrap gap-2"><div><h1><i class="bi bi-receipt-cutoff me-2 text-primary"></i>Expense Report</h1><p class="text-muted mb-0 small">From the expense records in EasyTrack.</p></div><a class="btn btn-outline-success" href="?from=${from}&to=${to}&export=1"><i class="bi bi-download me-1"></i>Export CSV</a></div>
${rangeForm('/Reports/Expenses', from, to)}
<div class="row g-3 mb-4">${statCard(money(total), 'Total Expenses', 'text-danger')}${statCard(whole(rows.length), 'Transactions', 'text-primary')}${statCard(whole(cats.size), 'Categories', 'text-info')}</div>
<div class="row g-3 mb-4"><div class="col-12 col-lg-6"><div class="card h-100"><div class="card-header bg-white py-3"><h6 class="mb-0 fw-bold"><i class="bi bi-tags me-2 text-primary"></i>By Category</h6></div><div class="card-body p-0">${catRows.length ? `<div class="table-responsive"><table class="table table-sm table-hover align-middle mb-0 table-cards"><thead><tr><th>Category</th><th class="text-end">Total</th></tr></thead><tbody>${catRows.map(([c, t]) => `<tr><td class="fw-600" data-label="Category">${esc(c)}</td><td class="text-end fw-semibold text-danger" data-label="Total">${money(t)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="p-3 text-muted">No data.</div>'}</div></div></div></div>
<div class="card"><div class="card-header bg-white py-3 d-flex align-items-center justify-content-between flex-wrap gap-2"><h5 class="mb-0 fw-bold"><i class="bi bi-table me-2"></i>Expense Detail <span class="badge bg-secondary ms-1">${rows.length}</span></h5><small class="text-muted"> ${fmtDate(from)} → ${fmtDate(to)} </small></div><div class="card-body p-0">${rows.length ? `<div class="table-responsive"><table class="table table-hover align-middle mb-0 table-cards"><thead><tr><th>Date</th><th>Category</th><th>Payee</th><th>Description</th><th class="text-end">Amount</th><th>Mode</th><th class="text-muted small">By</th></tr></thead><tbody>${rows.map((r) => `<tr><td class="text-nowrap text-muted small" data-label="Date">${fmtDate(r.TransactionDate)}</td><td class="fw-600" data-label="Category">${esc(r.Category)}</td><td data-label="Payee">${esc(r.Particulars)}</td><td class="text-muted small" data-label="Description" title="${esc(r.Description)}">${esc(r.Description)}</td><td class="text-end fw-semibold text-danger" data-label="Amount">${money(r.Amount)}</td><td data-label="Mode">${esc(r.PaymentMethod)}</td><td class="text-muted small" data-label="By">${esc(r.ActiveUser)}</td></tr>`).join('')}</tbody><tfoot class="table-light fw-bold"><tr><td colspan="4" class="text-end cell-action">Total:</td><td class="text-end text-danger cell-action">${money(total)}</td><td colspan="2"></td></tr></tfoot></table></div>` : emptyBox('bi-inboxes', 'No expenses found for the selected range.')}</div></div>`;
  return layout({ title: 'Expense Report', active: '/Reports/Expenses', main, ...ctx });
}

// Goods received at stored line cost. Returns are left out: EasyTrack's return screens save "Invoice Returns" and
// "Invoice Cancellation" rows in the same table. A receipt is one invoice number from one supplier on one day.
async function receivingPage(env, url, ctx) {
  const { from, to } = range(url);
  const RETURN = "(COALESCE(TranxType,'') LIKE '%return%' OR COALESCE(TranxType,'') LIKE '%cancel%')";
  let tot, days;
  try {
    tot = await env.DB.prepare(`SELECT COALESCE(SUM(a),0) a, COALESCE(SUM(q),0) q, COUNT(*) n, COALESCE(SUM(disc),0) disc, COALESCE(SUM(vat),0) vat
      FROM (SELECT SUM(Amount) a, SUM(Qty) q, MAX(Discount) disc, SUM(Vat) vat FROM receiving WHERE DateReceived>=? AND DateReceived<=? AND NOT ${RETURN} GROUP BY DateReceived, COALESCE(InvoiceNo,''), COALESCE(Supplier,''))`).bind(from, to).first();
    days = (await env.DB.prepare(`SELECT DateReceived d, COALESCE(SUM(Amount),0) t, COUNT(DISTINCT COALESCE(InvoiceNo,'') || char(31) || COALESCE(Supplier,'')) n FROM receiving WHERE DateReceived>=? AND DateReceived<=? AND NOT ${RETURN} GROUP BY DateReceived ORDER BY DateReceived DESC`).bind(from, to).all()).results;
  } catch (e) {
    if (!/no such table/i.test(String(e && e.message))) throw e;
    return layout({ title: 'Receiving', active: '/Reports/Receiving', main: header('bi-truck', 'Receiving') + '<div class="alert alert-info">Receiving is not set up on this site yet.</div>', ...ctx });
  }
  const left = await env.DB.prepare(`SELECT COUNT(*) n, COALESCE(SUM(Amount),0) a FROM receiving WHERE DateReceived>=? AND DateReceived<=? AND ${RETURN}`).bind(from, to).first();
  const p = pageOf(days, url.searchParams.get('page'));
  const lines = p.items.length ? (await env.DB.prepare(`SELECT * FROM receiving WHERE DateReceived>=? AND DateReceived<=? AND NOT ${RETURN} ORDER BY DateReceived DESC, InvoiceNo, Supplier, GoodsId`).bind(p.items[p.items.length - 1].d, p.items[0].d).all()).results : [];
  const rowsHtml = p.items.map((day) => {
    const receipts = new Map();
    for (const l of lines) if (l.DateReceived === day.d) { const k = (l.InvoiceNo || '') + '\u001f' + (l.Supplier || ''); if (!receipts.has(k)) receipts.set(k, []); receipts.get(k).push(l); }
    const body = [...receipts.values()].map((ls) => {
      const h = ls[0], sum = ls.reduce((a, l) => a + num(l.Amount), 0), disc = Math.max(...ls.map((l) => num(l.Discount))), vat = ls.reduce((a, l) => a + num(l.Vat), 0);
      const by = [...new Set(ls.map((l) => l.ReceivedBy).filter(Boolean))].join(', ');
      const extra = [disc ? `Receipt discount ${money(disc)}` : '', vat ? `VAT ${money(vat)}` : ''].filter(Boolean).join(' · ');
      return `<section class="receipt"><div class="receipt-head"><h3>${h.InvoiceNo ? 'Ref ' + esc(h.InvoiceNo) : 'No reference'}</h3><strong>${money(sum)}</strong></div><p class="small text-muted mb-2">${esc(h.Supplier || 'No supplier recorded')}${by ? ' · received by ' + esc(by) : ''}${extra ? ' · ' + extra : ''}</p><table class="table table-sm align-middle mb-0 table-cards"><thead><tr><th>Item</th><th class="text-end">Qty received</th><th class="text-end">Unit cost</th><th class="text-end">Line amount (cost)</th></tr></thead><tbody>${ls.map((l) => `<tr><td class="cell-name">${esc(l.ItemName)}<span class="item-cat">${esc(l.ProdCode)}${l.TranxType && l.TranxType !== 'Goods Received' ? ' · ' + esc(l.TranxType) : ''}</span></td>${td('Qty received', whole(l.Qty), 'text-end')}${td('Unit cost', money(l.UnitCost), 'text-end')}${td('Line amount (cost)', money(l.Amount), 'text-end fw-semibold')}</tr>`).join('')}</tbody></table></section>`;
    }).join('');
    return dayRow(day.d, `${day.n} receipt${day.n === 1 ? '' : 's'}`, day.t, body);
  }).join('');
  const href = (n) => '?' + new URLSearchParams({ from, to, page: n });
  const main = `${header('bi-truck', 'Receiving', 'Goods received, at cost. Selling prices are not recorded on receipts.')}${rangeForm('/Reports/Receiving', from, to, 'Last 30 days')}
<div class="row g-3 mb-4">${statCard(money(tot.a), 'Goods received (cost)', 'text-primary', 'col-12 col-md-4')}${statCard(whole(tot.n), 'Receipts', 'text-info')}${statCard(whole(tot.q), 'Quantity received', 'text-success')}${num(tot.disc) ? statCard(money(tot.disc), 'Receipt discounts (not deducted)', 'text-secondary') : ''}${num(tot.vat) ? statCard(money(tot.vat), 'VAT (not included)', 'text-secondary') : ''}</div>
${num(left.n) ? `<p class="small text-muted">Not included: ${whole(left.n)} return line${num(left.n) === 1 ? '' : 's'} (${money(left.a)}).</p>` : ''}
<div class="card"><div class="card-header bg-white py-3 d-flex align-items-center justify-content-between flex-wrap gap-2"><h5 class="mb-0 fw-bold"><i class="bi bi-collection me-2"></i>By day <span class="badge bg-secondary ms-1">${days.length} day${days.length === 1 ? '' : 's'}</span></h5><small class="text-muted">Open a day to see its receipts</small></div><div class="card-body p-0">${days.length ? `<div class="day-head" aria-hidden="true"><span></span><span>Date</span><span>Receipts</span><span>Amount (cost)</span></div>${rowsHtml}${dayPager(p, days.length, href)}` : emptyBox('bi-inboxes', 'No goods received in the selected range.')}</div></div>`;
  return layout({ title: 'Receiving', active: '/Reports/Receiving', main, ...ctx });
}

// Profit per day is worked out on the shop laptop, by the same rule as EasyTrack's "Sales Profit" report:
// (selling price - cost price) x quantity, and no profit on a line without a cost price. Kept for every date.
const signed = (v) => (num(v) < -0.004 ? '−' : '') + money(Math.abs(num(v)));
const tone = (v) => (num(v) < -0.004 ? 'text-danger' : 'text-success');
async function profitPage(env, url, ctx) {
  const today = todayStr(), month = today.slice(0, 8) + '01';
  let from = url.searchParams.get('from'), to = url.searchParams.get('to');
  if (!isDate(to)) to = today;
  if (!isDate(from)) from = to.slice(0, 8) + '01';
  if (from > to) [from, to] = [to, from];
  const qs = (o) => '?' + new URLSearchParams(o).toString();
  const head = header('bi-cash-stack', 'Profit', 'Sales less the cost of the goods, worked out as in EasyTrack\'s Sales Profit report.');
  const page = (body) => layout({ title: 'Profit', active: '/Reports/Profit', main: head + body, ...ctx });
  let first, sold;
  try {
    first = (await env.DB.prepare('SELECT MIN(Day) d FROM profit_daily').first())?.d;
    sold = (await env.DB.prepare('SELECT Day d, Sales s, Cost c, Discount x, NoCostLines n, NoCostSales u FROM profit_daily WHERE Day>=? AND Day<=?').bind(from, to).all()).results;
  } catch (e) {
    if (!/no such table/i.test(String(e && e.message))) throw e;
    return page('<div class="alert alert-info">Profit is not set up on this site yet.</div>');
  }
  if (!first) return page('<div class="alert alert-info">Profit figures have not arrived from the shop yet. They appear after the next copy from the shop computer.</div>');
  const spent = (await env.DB.prepare('SELECT TransactionDate d, SUM(Amount) e FROM expense WHERE TransactionDate>=? AND TransactionDate<=? GROUP BY TransactionDate').bind(from, to).all()).results;

  const byDay = new Map();
  const dayOf = (d) => byDay.get(d) || byDay.set(d, { d, s: 0, c: 0, x: 0, u: 0, n: 0, e: 0 }).get(d);
  for (const r of sold) Object.assign(dayOf(r.d), { s: num(r.s), c: num(r.c), x: num(r.x), u: num(r.u), n: num(r.n) });
  for (const r of spent) dayOf(r.d).e = num(r.e);
  const days = [...byDay.values()].sort((a, b) => (a.d < b.d ? 1 : -1));
  const net = (r) => r.s - r.c;   // EasyTrack's Sales Profit: amount less the cost saved on each line. Expenses are shown apart.
  const t = days.reduce((a, r) => { for (const k of ['s', 'c', 'x', 'u', 'n', 'e']) a[k] += r[k]; return a; }, { s: 0, c: 0, x: 0, u: 0, n: 0, e: 0 });

  const lastEnd = addDays(month, -1);
  const presets = [['Today', today, today], ['This month', month, today], ['Last month', lastEnd.slice(0, 8) + '01', lastEnd], ['This year', today.slice(0, 4) + '-01-01', today], ['All time', first, today]];
  const chips = `<div class="preset-row" role="group" aria-label="Quick date ranges">${presets.map(([label, f, e]) => { const on = f === from && e === to; return `<a class="btn btn-sm ${on ? 'btn-primary' : 'btn-outline-secondary'}"${on ? ' aria-current="true"' : ''} href="${qs({ from: f, to: e })}">${label}</a>`; }).join('')}</div>`;

  const line = (label, value, cls = '') => `<div class="${cls}"><dt>${label}</dt><dd>${value}</dd></div>`;
  const less = (v) => (v < 0 ? '+ ' + money(-v) : '− ' + money(v));
  const summary = `<div class="card mb-4"><div class="card-body"><p class="stat-label mb-1">Profit, ${fmtDate(from)} to ${fmtDate(to)}</p><p class="profit-net ${tone(net(t))}">${signed(net(t))}</p><dl class="profit-lines">${
    line('Sales amount', money(t.s))}${line('Cost of the goods sold', less(t.c))}${line('Profit', signed(net(t)), 'is-total')}${
    line('Expenses', less(t.e))}${line('Left after expenses', signed(net(t) - t.e), 'is-total')}</dl></div></div>`;

  // One bar a day, or one a month for long ranges.
  const long = (Date.parse(to) - Date.parse(from)) / 86400000 > 62;
  const bars = new Map();
  for (const r of days.slice().reverse()) { const k = long ? r.d.slice(0, 7) : r.d; bars.set(k, (bars.get(k) || 0) + net(r)); }
  const labels = [...bars.keys()].map((k) => (long ? `${MON[+k.slice(5) - 1]} ${k.slice(2, 4)}` : fmtDate(k).slice(0, 6)));
  const chart = days.length ? `<div class="card mb-4"><div class="card-header bg-white py-3"><h5 class="mb-0 fw-bold"><i class="bi bi-bar-chart me-2 text-primary"></i>Profit by ${long ? 'month' : 'day'}</h5></div><div class="card-body"><div class="chart-container" style="height: 250px;"><canvas id="profitChart" role="img" aria-label="Profit by ${long ? 'month' : 'day'}. The same figures are in the table below."></canvas></div></div></div>${
    chartData('chartProfit', { type: 'bar', color: '#198754', label: 'Profit', labels, data: [...bars.values()].map((v) => Math.round(v * 100) / 100) })}` : '';

  const soldDays = days.filter((r) => r.s || r.c);
  const p = pageOf(soldDays, url.searchParams.get('pp'));
  const cell = (label, value, cls = '') => `<td data-label="${label}" class="text-end ${cls}">${value}</td>`;
  const table = `<div class="card"><div class="card-header bg-white py-3"><h5 class="mb-0 fw-bold"><i class="bi bi-table me-2"></i>Day by day <span class="badge bg-secondary ms-1">${soldDays.length}</span></h5></div><div class="card-body p-0">${soldDays.length
    ? `<table class="table table-hover table-cards mb-0"><thead><tr><th>Date</th><th class="text-end">Sales</th><th class="text-end">Cost</th><th class="text-end">Profit</th></tr></thead><tbody>${
      p.items.map((r) => `<tr><td class="cell-name">${fmtDate(r.d)} <span class="text-muted fw-normal small">${DOW[new Date(r.d + 'T00:00:00Z').getUTCDay()].slice(0, 3)}</span></td>${
        cell('Sales', money(r.s))}${cell('Cost', money(r.c))}${cell('Profit', signed(net(r)), 'fw-bold ' + tone(net(r)))}</tr>`).join('')
    }</tbody></table>${dayPager(p, soldDays.length, (n) => qs({ from, to, pp: n }))}`
    : emptyBox('bi-inboxes', 'No sales or expenses in this range.')}</div></div>`;

  return page(chips + rangeForm('/Reports/Profit', from, to, 'This month') + summary + chart + table);
}

const searchBox = () => `<div class="mb-3" data-item-search><label for="itemSearch" class="form-label fw-semibold small mb-1">Search by item name</label><div class="position-relative"><input id="itemSearch" type="search" class="form-control" placeholder="Start typing an item name" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="itemSuggest" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="search"><ul id="itemSuggest" class="item-suggest" role="listbox" aria-label="Matching items" hidden></ul></div><div class="small text-muted mt-1" role="status" aria-live="polite" data-search-status></div></div>`;
const SEARCH_JS = '<script src="/js/search.js"></script>';
const itemRow = (name, cat, cells) => `<tr data-name="${esc(name)}" data-cat="${esc(cat || '')}">${cells}</tr>`;
const nameCell = (name, cat) => `<td class="cell-name">${esc(name)}${cat ? `<span class="item-cat">${esc(cat)}</span>` : ''}</td>`;
const td = (label, value, cls = '') => `<td${cls ? ` class="${cls}"` : ''} data-label="${label}">${value}</td>`;
function stockTable(rows, cols) {
  if (!rows.length) return emptyBox('bi-inboxes', 'No balances found.');
  return `<div class="table-responsive"><table class="table table-hover align-middle mb-0 table-cards"><thead><tr>${cols.map(([h, end]) => `<th${end ? ' class="text-end"' : ''}>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}
async function stockArea(ctx) {
  const main = `${header('bi-box-seam', 'Stock Area', 'Stock balances and stock account reports')}<div class="row g-3">
<div class="col-12 col-lg-6"><div class="card h-100"><div class="card-body"><h5 class="card-title mb-2"><i class="bi bi-list-check me-2 text-primary"></i>Stock Balances</h5><p class="card-text text-muted small mb-3">The quantity on hand for each item now.</p><a class="btn btn-primary" href="/StockArea/StockMastBalances">View balances</a></div></div></div>
<div class="col-12 col-lg-6"><div class="card h-100"><div class="card-body"><h5 class="card-title mb-2"><i class="bi bi-journal-text me-2 text-primary"></i>Stock Account</h5><p class="card-text text-muted small mb-3">Balance B/F, Stock In, Stock Out, and Balance for a selected date range.</p><a class="btn btn-primary" href="/StockArea/Account">View stock account</a></div></div></div></div>`;
  return layout({ title: 'Stock Area', active: '/StockArea', main, ...ctx });
}
async function stockMastBalances(env, ctx) {
  const rows = (await env.DB.prepare("SELECT ProdCode, COALESCE(NULLIF(TRIM(ItemName),''), ProdName) n, ProdQty, TRIM(ProdCat) cat FROM stock_mast ORDER BY COALESCE(NULLIF(TRIM(ItemName),''), ProdName), ProdCode").all()).results;
  const body = stockTable(rows.map((r) => itemRow(r.n, r.cat, td('Code', esc(r.ProdCode)) + nameCell(r.n, r.cat) + td('Balance', qty(r.ProdQty), 'text-end fw-semibold'))), [['Item Code'], ['Item Name'], ['Balance', 1]]);
  const main = `<div class="page-header d-flex align-items-center justify-content-between flex-wrap gap-2"><div><h1><i class="bi bi-database me-2 text-primary"></i>StockMast Balances</h1><p class="text-muted mb-0 small">Current on-hand per item from StockMast.</p></div><a class="btn btn-outline-secondary" href="/StockArea"><i class="bi bi-arrow-left me-1"></i>Back</a></div>
${searchBox()}<div class="card"><div class="card-header bg-white py-3"><h5 class="mb-0 fw-bold">Items <span class="badge bg-secondary ms-1">${rows.length}</span></h5><small class="text-muted">Sorted by item name</small></div><div class="card-body p-0">${body}</div></div>`;
  return layout({ title: 'StockMast Balances', active: '/StockArea', main, extraScripts: SEARCH_JS, ...ctx });
}
async function stockAccount(env, url, ctx) {
  const { from, to } = range(url);
  const sub = (extra, order) => `(SELECT StockBalance FROM inventory_ledger l WHERE l.ItemCode=i.ItemCode ${extra} ORDER BY l.LedgerDate DESC, l.LedgerTime DESC, l.TranxID DESC LIMIT 1)`;
  const all = (await env.DB.prepare(`SELECT i.ItemCode, i.n,
    ${sub('AND l.LedgerDate<?1')} bf,
    (SELECT COALESCE(SUM(COALESCE(QtyRecieved,0)),0) FROM inventory_ledger l WHERE l.ItemCode=i.ItemCode AND l.LedgerDate>=?1 AND l.LedgerDate<=?2) sin,
    (SELECT COALESCE(SUM(COALESCE(QtyIssued,0)),0) FROM inventory_ledger l WHERE l.ItemCode=i.ItemCode AND l.LedgerDate>=?1 AND l.LedgerDate<=?2) sout,
    ${sub('AND l.LedgerDate>=?1 AND l.LedgerDate<=?2')} endb,
    (SELECT TRIM(ProdCat) FROM stock_mast s WHERE s.ProdCode=i.ItemCode) cat
    FROM (SELECT ItemCode, COALESCE(NULLIF(TRIM(MAX(ItemName)),''), ItemCode) n FROM inventory_ledger GROUP BY ItemCode) i ORDER BY i.n, i.ItemCode`).bind(from, to).all()).results;
  const rows = all.map((r) => ({ ...r, bf: num(r.bf), bal: r.endb === null ? num(r.bf) : num(r.endb) })).filter((r) => r.sin !== 0 || r.sout !== 0 || r.bf !== 0 || r.bal !== 0);
  const tIn = rows.reduce((a, r) => a + num(r.sin), 0), tOut = rows.reduce((a, r) => a + num(r.sout), 0);
  const body = rows.length ? `<div class="table-responsive"><table class="table table-hover align-middle mb-0 table-cards"><thead><tr><th>Item Code</th><th>Item Name</th><th class="text-end">Balance B/F</th><th class="text-end">Stock In</th><th class="text-end">Stock Out</th><th class="text-end">Balance</th></tr></thead><tbody>${rows.map((r) => itemRow(r.n, r.cat, td('Code', esc(r.ItemCode)) + nameCell(r.n, r.cat) + td('Balance B/F', qty(r.bf), 'text-end') + td('Stock in', qty(r.sin), 'text-end text-success') + td('Stock out', qty(r.sout), 'text-end text-danger') + td('Balance', qty(r.bal), 'text-end fw-semibold'))).join('')}</tbody></table></div>` : emptyBox('bi-inboxes', 'No stock account lines found for the selected range.');
  const main = `<div class="page-header d-flex align-items-center justify-content-between flex-wrap gap-2"><div><h1><i class="bi bi-journal-text me-2 text-primary"></i>Stock Account</h1><p class="text-muted mb-0 small">Balance brought forward, stock in, stock out, and closing balance</p></div><a class="btn btn-outline-secondary" href="/StockArea"><i class="bi bi-arrow-left me-1"></i>Back</a></div>
${rangeForm('/StockArea/Account', from, to, 'Last 30 days')}
<div class="row g-3 mb-4">${statCard(whole(rows.length), 'Items', 'text-primary', 'col-6 col-md-4')}${statCard(qty(tIn), 'Total In', 'text-success', 'col-6 col-md-4')}${statCard(qty(tOut), 'Total Out', 'text-danger', 'col-6 col-md-4')}</div>
${rows.length ? searchBox() : ''}<div class="card"><div class="card-body p-0">${body}</div></div>`;
  return layout({ title: 'Stock Account', active: '/StockArea', main, extraScripts: SEARCH_JS, ...ctx });
}

async function customersPage(env, url, ctx) {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 60);
  const like = '%' + q.replace(/[%_\\]/g, '\\$&') + '%';
  const rows = (await env.DB.prepare("SELECT CustomerNo, CustomerName, CurrentBalance, CreditLimit FROM customer WHERE (?1='' OR CustomerName LIKE ?2 ESCAPE '\\') ORDER BY CustomerName").bind(q, like).all()).results;
  const main = `${header('bi-person-lines-fill', 'Customers', 'Customer balances & credit limits')}
<div class="card mb-4"><div class="card-body py-3"><form method="get" class="row g-2 align-items-end"><div class="col-auto"><label class="form-label fw-semibold small mb-1">Search</label><input type="text" name="q" class="form-control" value="${esc(q)}" maxlength="60"></div><div class="col-auto"><button type="submit" class="btn btn-primary"><i class="bi bi-funnel me-1"></i>Apply</button><a href="/Customers" class="btn btn-outline-secondary ms-1">Reset</a></div></form></div></div>
<div class="row g-3 mb-4">${statCard(whole(rows.length), 'Customers', 'text-primary')}${statCard(qty(rows.reduce((a, r) => a + num(r.CurrentBalance), 0)), 'Total Current Balance', 'text-danger')}${statCard(qty(rows.reduce((a, r) => a + num(r.CreditLimit), 0)), 'Total Credit Limit', 'text-info')}</div>
<div class="card"><div class="card-header bg-white py-3"><h5 class="mb-0 fw-bold">Customers <span class="badge bg-secondary ms-1">${rows.length}</span></h5></div><div class="card-body p-0">${rows.length ? `<div class="table-responsive"><table class="table table-hover align-middle mb-0 table-cards"><thead><tr><th>Customer No</th><th>Customer Name</th><th class="text-end">Current Balance</th><th class="text-end">Credit Limit</th></tr></thead><tbody>${rows.map((r) => `<tr><td data-label="Customer no">${esc(r.CustomerNo)}</td><td class="cell-name">${esc(r.CustomerName)}</td><td class="text-end" data-label="Current balance">${qty(r.CurrentBalance)}</td><td class="text-end" data-label="Credit limit">${qty(r.CreditLimit)}</td></tr>`).join('')}</tbody></table></div>` : emptyBox('bi-inboxes', 'No customers found.')}</div></div>`;
  return layout({ title: 'Customers', active: '/Customers', main, ...ctx });
}
async function creditPage(env, url, ctx) {
  const { from, to } = range(url);
  const rows = (await env.DB.prepare("SELECT COALESCE(NULLIF(TRIM(CredCustName),''), NULLIF(TRIM(BuyerName),''), 'Unknown') c, COUNT(DISTINCT COALESCE(RecieptNo, SalesTranxNo)) tx, SUM(Amount) amt FROM sales_tranx WHERE DateSold>=? AND DateSold<=? AND LOWER(COALESCE(SaleType,'')) LIKE '%credit%' AND NOT EXISTS (SELECT 1 FROM sales_daily x WHERE x.DateSold = sales_tranx.DateSold) GROUP BY 1 ORDER BY SUM(Amount) DESC").bind(from, to).all()).results;
  const older = await env.DB.prepare("SELECT COALESCE(SUM(Receipts),0) tx, COALESCE(SUM(Amount),0) amt FROM sales_daily WHERE DateSold>=? AND DateSold<=? AND LOWER(SaleType) LIKE '%credit%'").bind(from, to).first();
  const customers = rows.length;
  if (num(older.tx) || num(older.amt)) rows.push({ c: 'Older credit sales (customer not kept)', tx: older.tx, amt: older.amt });
  const main = `${header('bi-credit-card-2-front', 'Credit Sales', 'Credit sales summary for the selected date range')}${rangeForm('/Customers/Credit', from, to)}
<div class="row g-3 mb-4">${statCard(whole(rows.reduce((a, r) => a + num(r.tx), 0)), 'Credit Transactions', 'text-primary')}${statCard(money(rows.reduce((a, r) => a + num(r.amt), 0)), 'Credit Amount', 'text-danger')}${statCard(whole(customers), 'Credit Customers', 'text-info')}</div>
<div class="card"><div class="card-header bg-white py-3"><small class="text-muted">Source: SalesTranx</small></div><div class="card-body p-0">${rows.length ? `<div class="table-responsive"><table class="table table-hover align-middle mb-0 table-cards"><thead><tr><th>Customer</th><th class="text-end">Transactions</th><th class="text-end">Amount</th></tr></thead><tbody>${rows.map((r) => `<tr><td class="cell-name">${esc(r.c)}</td><td class="text-end" data-label="Transactions">${whole(r.tx)}</td><td class="text-end fw-semibold text-danger" data-label="Amount">${money(r.amt)}</td></tr>`).join('')}</tbody></table></div>` : emptyBox('bi-inboxes', 'No credit sales found for the selected range.')}</div></div>`;
  return layout({ title: 'Credit Sales', active: '/Customers/Credit', main, ...ctx });
}

// ---------------------------------------------------------------- login
function loginPage(error = '', loggedOut = false) {
  return htmlResponse(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Sign in - EasyTrack Reports</title>
<link href="/vendor/bootstrap.min.css" rel="stylesheet"><link href="/vendor/bootstrap-icons.min.css" rel="stylesheet"><link rel="stylesheet" href="/css/site.css"><link rel="stylesheet" href="/css/app.css"><link rel="manifest" href="/manifest.webmanifest"></head>
<body><main class="login-wrapper"><div class="login-card card p-4 p-md-5">
<div class="text-center mb-4"><div class="login-logo mb-2"><i class="bi bi-boxes" aria-hidden="true"></i></div><h1 class="h3 fw-bold text-dark">EasyTrack</h1><p class="text-muted small">Sign in to your account</p></div>
${error ? `<div class="alert alert-danger py-2 small" role="alert">${esc(error)}</div>` : ''}${loggedOut ? '<div class="alert alert-info py-2 small" role="status">You have been signed out.</div>' : ''}
<form method="post" action="/login" autocomplete="on">
<div class="mb-3"><label class="form-label fw-semibold" for="u">Username</label><div class="input-group"><span class="input-group-text bg-light"><i class="bi bi-person text-muted" aria-hidden="true"></i></span><input class="form-control form-control-lg" id="u" name="username" type="text" placeholder="Enter your username" autocomplete="username" autocapitalize="none" spellcheck="false" autofocus required maxlength="100"></div></div>
<div class="mb-4"><label class="form-label fw-semibold" for="p">Password</label><div class="input-group"><span class="input-group-text bg-light"><i class="bi bi-lock text-muted" aria-hidden="true"></i></span><input class="form-control form-control-lg" id="p" name="password" type="password" placeholder="Enter your password" autocomplete="current-password" required maxlength="200"></div></div>
<button type="submit" class="btn btn-primary w-100 btn-lg fw-semibold"><i class="bi bi-box-arrow-in-right me-2" aria-hidden="true"></i>Sign In</button></form>
<p class="text-center text-muted small mt-4 mb-0">&copy; ${new Date().getUTCFullYear()} EasyTrack Reports &middot; Read-only</p></div></main>
<script src="/js/app.js"></script></body></html>`, error ? 401 : 200);
}
async function doLogin(env, request) {
  const form = await request.formData();
  const username = String(form.get('username') || '').trim().toLowerCase().slice(0, 100);
  const password = String(form.get('password') || '').slice(0, 200);
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  // Two limits: 5 failures per (IP + name), and 10 failures per name from anywhere (protects short passwords from guessing).
  const keys = [[ip + '|' + username, 5], ['any|' + username, 10]], now = Date.now(), WINDOW = 15 * 60000;
  const atts = [];
  for (const [k, max] of keys) {
    const a = await env.DB.prepare('SELECT n, first_ts FROM login_attempts WHERE k=?').bind(k).first();
    atts.push(a);
    if (a && a.n >= max && now - a.first_ts < WINDOW) return loginPage('Too many attempts. Try again in 15 minutes.');
  }
  // sign in with the EasyTrack username or UserID; a username match wins over an alias match
  const u = username ? await env.DB.prepare('SELECT username, pw_hash, active FROM web_users WHERE username=?1 OR alias=?1 ORDER BY (username=?1) DESC LIMIT 1').bind(username).first() : null;
  const ok = await verifyPassword(password, u?.pw_hash);
  if (!ok || !u || !u.active) {
    for (let i = 0; i < keys.length; i++) {
      const a = atts[i], fresh = !a || now - a.first_ts >= WINDOW;
      await env.DB.prepare('INSERT INTO login_attempts(k,n,first_ts) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=?, first_ts=?').bind(keys[i][0], now, fresh ? 1 : a.n + 1, fresh ? now : a.first_ts).run();
    }
    return loginPage('Invalid username or password.');
  }
  for (const [k] of keys) await env.DB.prepare('DELETE FROM login_attempts WHERE k=?').bind(k).run();
  return redirect('/Reports', { 'Set-Cookie': cookie(await makeSession(env, u.username), SESSION_DAYS * 86400) });
}

// ---------------------------------------------------------------- sync (laptop -> D1)
async function doSync(env, request) {
  const auth = request.headers.get('Authorization') || '';
  const given = enc.encode(auth.replace(/^Bearer /, '')), want = enc.encode(env.SYNC_TOKEN || '');
  if (!env.SYNC_TOKEN || !sameBytes(given, want)) return jsonResponse({ error: 'unauthorized' }, 401);
  let body; try { body = await request.json(); } catch { return jsonResponse({ error: 'bad json' }, 400); }
  const stmts = []; let rows = 0, dels = 0, skipped = 0;
  const cutoff = salesCutoff();
  if (body.ask === 'cutoff') return jsonResponse({ ok: true, cutoff });
  if (body.table === 'sales_daily') {
    // Replace whole days: totals go in and the detail lines of that day go out in ONE transaction,
    // so a repeated or interrupted sync can never double-count or leave a day empty.
    const days = Array.isArray(body.days) ? body.days : [];
    if (days.length > 10) return jsonResponse({ error: 'too many days in one request' }, 400);
    for (const day of days) {
      if (!isDate(day.day) || day.day >= cutoff) return jsonResponse({ error: 'day is not older than the cutoff', day: day.day, cutoff }, 409);
      const tx = [env.DB.prepare('DELETE FROM sales_daily WHERE DateSold=?').bind(day.day)];
      for (const r of Array.isArray(day.rows) ? day.rows : []) {
        tx.push(env.DB.prepare('INSERT INTO sales_daily (DateSold,SaleType,Amount,Units,Receipts) VALUES (?,?,?,?,?)')
          .bind(day.day, String(r.SaleType || 'Unknown').slice(0, 100), num(r.Amount), num(r.Units), Math.round(num(r.Receipts))));
        rows++;
      }
      tx.push(env.DB.prepare('DELETE FROM sales_tranx WHERE DateSold=?').bind(day.day));
      const keys = Array.isArray(day.detailKeys) ? day.detailKeys : [];   // lines whose date was changed in the POS
      for (let i = 0; i < keys.length; i += 90) {
        const part = keys.slice(i, i + 90);
        tx.push(env.DB.prepare(`DELETE FROM sales_tranx WHERE SalesTranxNo IN (${part.map(() => '?').join(',')})`).bind(...part));
      }
      await env.DB.batch(tx);
    }
  } else if (body.table === 'receiving' && Array.isArray(body.keepKeys)) {
    // full resync: drop lines that no longer exist in EasyTrack. One bound value, so any count of ids works.
    if (!body.keepKeys.length) return jsonResponse({ error: 'refusing to empty the receiving table' }, 400);
    const r = await env.DB.prepare('DELETE FROM receiving WHERE GoodsId NOT IN (SELECT value FROM json_each(?))').bind(JSON.stringify(body.keepKeys.map(Number))).run();
    dels += r.meta?.changes || 0;
  } else if (body.table === 'web_users') {
    // Logins copied from EasyTrack UserProfiles. Only a salted PBKDF2 hash arrives, never the password.
    for (const r of Array.isArray(body.rows) ? body.rows : []) {
      const u = String(r.username || '').trim().toLowerCase().slice(0, 100);
      if (!u || !/^pbkdf2\$\d{4,7}\$[\w-]{16,}\$[\w-]{32,}$/.test(String(r.pw_hash || ''))) return jsonResponse({ error: 'bad user row' }, 400);
      const alias = String(r.alias || '').trim().toLowerCase().slice(0, 100) || null;   // EasyTrack UserID: also accepted as a login name
      stmts.push(env.DB.prepare("INSERT INTO web_users(username,pw_hash,display,active,source,alias) VALUES(?,?,?,1,'easytrack',?) ON CONFLICT(username) DO UPDATE SET pw_hash=excluded.pw_hash, display=excluded.display, alias=excluded.alias, active=1 WHERE web_users.source='easytrack'")
        .bind(u, r.pw_hash, String(r.display || r.username).slice(0, 100), alias)); rows++;
    }
    for (const k of Array.isArray(body.deleteKeys) ? body.deleteKeys : []) { stmts.push(env.DB.prepare("DELETE FROM web_users WHERE username=? AND source='easytrack'").bind(String(k).toLowerCase())); dels++; }
  } else if (body.table) {
    const t = SYNC_TABLES[body.table]; if (!t) return jsonResponse({ error: 'unknown table' }, 400);
    const sql = `INSERT OR REPLACE INTO ${body.table} (${t.cols.join(',')}) VALUES (${t.cols.map(() => '?').join(',')})`;
    for (const r of Array.isArray(body.rows) ? body.rows : []) {
      // old item lines are never accepted again, whatever script sends them
      if (body.table === 'sales_tranx' && r.DateSold && r.DateSold < cutoff) { skipped++; continue; }
      stmts.push(env.DB.prepare(sql).bind(...t.cols.map((c) => { const v = r[c]; return v === undefined || v === null ? null : (typeof v === 'number' || typeof v === 'string' ? v : String(v)); }))); rows++;
    }
    for (const k of Array.isArray(body.deleteKeys) ? body.deleteKeys : []) { stmts.push(env.DB.prepare(`DELETE FROM ${body.table} WHERE ${t.key}=?`).bind(k)); dels++; }
  }
  if (body.meta && typeof body.meta === 'object') {
    for (const [k, v] of Object.entries(body.meta)) if (META_KEYS.has(k)) stmts.push(env.DB.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').bind(k, String(v).slice(0, 500)));
  }
  if (body.heartbeat) stmts.push(env.DB.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').bind('last_sync', new Date().toISOString()));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return jsonResponse({ ok: true, rows, deleted: dels, skipped });
}

// ---------------------------------------------------------------- router
export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (path === '/api/sync') return request.method === 'POST' ? await doSync(env, request) : jsonResponse({ error: 'method' }, 405);
    if (path === '/login') return request.method === 'POST' ? await doLogin(env, request) : loginPage('', url.searchParams.get('out') === '1');
    if (path === '/logout') {
      if (request.method !== 'POST') return redirect('/login');
      return redirect('/login?out=1', { 'Set-Cookie': cookie('', 0), 'Clear-Site-Data': '"cache"' });
    }
    const user = await readSession(env, request);
    if (!user) return redirect('/login');
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    const ctx = { user, meta: await getMeta(env) };
    switch (path) {
      case '/': return redirect('/Reports');
      case '/Reports': return htmlResponse(await dashboard(env, ctx));
      case '/Reports/Sales': return htmlResponse(await salesPage(env, url, ctx));
      case '/Reports/Expenses': { const r = await expensesPage(env, url, ctx); return typeof r === 'string' ? htmlResponse(r) : r; }
      case '/Reports/Profit': return htmlResponse(await profitPage(env, url, ctx));
      case '/Reports/Receiving': return htmlResponse(await receivingPage(env, url, ctx));
      case '/StockArea': return htmlResponse(await stockArea(ctx));
      case '/StockArea/StockMastBalances': return htmlResponse(await stockMastBalances(env, ctx));
      case '/StockArea/Account': return htmlResponse(await stockAccount(env, url, ctx));
      case '/Customers': return htmlResponse(await customersPage(env, url, ctx));
      case '/Customers/Credit': return htmlResponse(await creditPage(env, url, ctx));
      default: return htmlResponse(layout({ title: 'Not found', active: '', main: header('bi-question-circle', 'Page not found') + '<p><a href="/Reports">Back to dashboard</a></p>', ...ctx }), 404);
    }
  } catch (e) {
    console.error('request failed', path, e && e.stack || e);
    return htmlResponse('<!DOCTYPE html><meta charset="utf-8"><title>Error</title><body style="font-family:sans-serif;padding:2rem"><h1>Something went wrong</h1><p>The report could not be loaded. Please try again in a moment.</p><p><a href="/Reports">Back to dashboard</a></p></body>', 500);
  }
}
