/* Item-name search with suggestions for the stock pages (ARIA combobox pattern).
   Works on the rows already in the page, so it also works on a saved page while offline. */
(function () {
  'use strict';
  var MAX = 8;
  var box = document.querySelector('[data-item-search]');
  if (!box) return;
  var input = box.querySelector('input');
  var list = box.querySelector('[role="listbox"]');
  var status = box.querySelector('[data-search-status]');
  var rows = Array.prototype.slice.call(document.querySelectorAll('tr[data-name]'));
  if (!rows.length) { input.disabled = true; return; }

  var norm = function (s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); };
  var items = rows.map(function (tr) {
    return { tr: tr, name: tr.getAttribute('data-name'), key: norm(tr.getAttribute('data-name')), cat: tr.getAttribute('data-cat') || '' };
  });
  var shown = [], active = -1;

  // 0 = name starts with the text, 1 = a word starts with it, 2 = contains it
  function rank(key, q) {
    var at = key.indexOf(q);
    if (at < 0) return -1;
    if (at === 0) return 0;
    return key.indexOf(' ' + q) >= 0 ? 1 : 2;
  }
  function suggestions(q) {
    var seen = {}, out = [];
    items.forEach(function (it) {
      var r = rank(it.key, q);
      if (r < 0 || seen[it.key]) return;
      seen[it.key] = 1;
      out.push({ r: r, it: it });
    });
    out.sort(function (a, b) { return a.r - b.r || a.it.key.localeCompare(b.it.key); });
    return out.slice(0, MAX).map(function (x) { return x.it; });
  }
  function filter(q) {
    var n = 0;
    items.forEach(function (it) { var hit = !q || it.key.indexOf(q) >= 0; it.tr.hidden = !hit; if (hit) n++; });
    status.textContent = !q ? '' : n ? n + ' of ' + items.length + ' items match' : 'No item name matches "' + input.value.trim() + '"';
  }
  function close() {
    list.hidden = true; list.textContent = ''; shown = []; active = -1;
    input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant');
  }
  function highlight(el, text, q) {
    var at = text.toLowerCase().indexOf(q);
    if (at < 0) { el.textContent = text; return; }
    el.appendChild(document.createTextNode(text.slice(0, at)));
    var m = document.createElement('mark'); m.textContent = text.slice(at, at + q.length); el.appendChild(m);
    el.appendChild(document.createTextNode(text.slice(at + q.length)));
  }
  function open(q) {
    close();
    if (!q) return;
    shown = suggestions(q);
    if (!shown.length) return;
    shown.forEach(function (it, i) {
      var li = document.createElement('li');
      li.id = list.id + '-' + i; li.setAttribute('role', 'option'); li.setAttribute('aria-selected', 'false');
      var name = document.createElement('span'); highlight(name, it.name, q); li.appendChild(name);
      if (it.cat) { var c = document.createElement('small'); c.textContent = it.cat; li.appendChild(c); }
      li.addEventListener('click', function () { choose(i); });
      list.appendChild(li);
    });
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }
  function move(to) {
    if (!shown.length) return;
    var opts = list.children;
    if (active >= 0) opts[active].setAttribute('aria-selected', 'false');
    active = (to + shown.length) % shown.length;
    opts[active].setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', opts[active].id);
    opts[active].scrollIntoView({ block: 'nearest' });
  }
  function choose(i) {
    input.value = shown[i].name;
    filter(norm(input.value));
    close();
  }

  input.addEventListener('input', function () { var q = norm(input.value); filter(q); open(q); });
  input.addEventListener('focus', function () { open(norm(input.value)); });
  input.addEventListener('blur', close);
  // keep focus in the input while a suggestion is being tapped or the list is being scrolled
  list.addEventListener('mousedown', function (e) { e.preventDefault(); });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (list.hidden) open(norm(input.value)); move(active + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (list.hidden) open(norm(input.value)); move(active < 0 ? shown.length - 1 : active - 1); }
    else if (e.key === 'Enter') { e.preventDefault(); if (active >= 0) choose(active); else close(); }
    else if (e.key === 'Escape') {
      e.stopPropagation();
      if (!list.hidden) { e.preventDefault(); close(); } else { input.value = ''; filter(''); }
    }
  });
  filter(norm(input.value));
})();
