/* EasyTrack Reports: charts, service worker registration, clearing saved reports on logout. */
(function () {
  'use strict';

  function clearSaved() {
    var jobs = [];
    if (window.caches) jobs.push(caches.keys().then(function (ks) {
      return Promise.all(ks.filter(function (k) { return k.indexOf('etr-pages') === 0; }).map(function (k) { return caches.delete(k); }));
    }));
    if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage('clear-pages');
    return Promise.all(jobs).catch(function () {});
  }

  // Saved reports are removed on logout, and on the login page after being signed out.
  var form = document.getElementById('logoutForm');
  if (form) form.addEventListener('submit', function (e) {
    if (form.dataset.done) return;
    e.preventDefault();
    clearSaved().then(function () { form.dataset.done = '1'; form.submit(); });
  });
  if (/^\/login/.test(location.pathname)) clearSaved();

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
  }

  // Charts (data comes from <script type="application/json"> blocks)
  function money(v) { return 'GH₵' + Number(v).toLocaleString('en-GH', { minimumFractionDigits: 2 }); }
  function draw(dataId, canvasId) {
    var el = document.getElementById(dataId), cv = document.getElementById(canvasId);
    if (!el || !cv || !window.Chart) return;
    var d = JSON.parse(el.textContent);
    var rgba = d.color === '#dc3545' ? 'rgba(220,53,69,0.08)' : 'rgba(13,110,253,0.08)';
    new Chart(cv.getContext('2d'), {
      type: d.type,
      data: { labels: d.labels, datasets: [{ label: d.label, data: d.data, fill: d.type === 'line', borderColor: d.color, backgroundColor: d.type === 'line' ? rgba : d.color, borderWidth: 2, tension: 0.3, pointRadius: 3, pointHoverRadius: 6 }] },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: function (c) { return ' ' + money(c.parsed.y); } } } },
        scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 10 } }, y: { beginAtZero: true, ticks: { callback: function (v) { return 'GH₵' + v.toLocaleString('en-GH'); } } } }
      }
    });
  }
  draw('chartSales', 'salesChart');
  draw('chartExpenses', 'expensesChart');
  draw('chartSalesBar', 'salesBarChart');
  draw('chartProfit', 'profitChart');
})();
