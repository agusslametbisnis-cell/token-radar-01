// Token Launch Radar — dashboard logic. Everything renders from window.RADAR (data.js, written
// by main.ts from the same board as board.json). No fetch, no network: the page works offline.
//
// Views: the launch board (pre-token, model-ranked) and the live tokens (already trading, shown
// at market value). Filters and sorting re-render the board; the sandbox sliders re-score every
// row in the browser with two model knobs changed, without touching the shipped board.
// Deep links: ?category= ?chain= ?q= ?segment= ?sort= ?detail=<slug> are applied on load.

(function () {
  'use strict';
  var R = window.RADAR;
  if (!R) return;

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    meta: $('snapshot-meta'), stats: $('stats'),
    search: $('f-search'), category: $('f-category'), chain: $('f-chain'),
    tvl: $('f-tvl'), segment: $('f-segment'), sort: $('f-sort'),
    boardTable: $('board'), boardBody: $('board-body'),
    liveTable: $('live-table'), liveBody: $('live-body'), liveNote: $('live-note'),
    vBoard: $('v-board'), vLive: $('v-live'),
    rowCount: $('row-count'), detail: $('detail'),
    sbBase: $('sb-base'), sbBaseVal: $('sb-base-val'),
    sbGrowth: $('sb-growth'), sbGrowthVal: $('sb-growth-val'),
    sbReset: $('sandbox-reset'),
    formula: $('model-formula'), version: $('model-version'),
  };

  var state = {
    view: 'board',
    search: '', category: '', chain: '', minTvl: 0, segment: 'all', sort: 'implied',
    baseScale: 1, growthWeight: R.model.growth_weight,
    selected: null,
  };

  // ---------- formatting ----------

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtUsd(n) {
    if (n == null) return '—';
    var abs = Math.abs(n);
    if (abs >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (abs >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (abs >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(n);
  }

  function fmtFull(n) {
    return '$' + Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function fmtPct(n) {
    if (n == null) return '—';
    return (n > 0 ? '+' : '') + n.toFixed(1) + '%';
  }

  function fmtMult(n) { return '×' + Number(n).toFixed(3); }

  // ---------- sandbox scoring (mirrors lib/model.ts, two knobs free) ----------

  function rescored(row) {
    var growthMult = 1 + (row.growth_pct / 100) * state.growthWeight;
    var v = row.tvl_usd * (row.base_multiple * state.baseScale) * growthMult *
      row.maturity_multiplier * row.breadth_multiplier * row.size_multiplier;
    return Math.max(1, Math.round(v));
  }

  function sandboxActive() {
    return state.baseScale !== 1 || state.growthWeight !== R.model.growth_weight;
  }

  // ---------- header + stats ----------

  function renderMeta() {
    els.version.textContent = R.model_version;
    els.meta.innerHTML = 'Snapshot <b>' + esc(R.as_of) + '</b> · source <b>' + esc(R.source) + '</b>' +
      '<br>watchlist floor <b>' + fmtUsd(R.floor_usd) + '</b> TVL';
    var total = R.rows.reduce(function (a, r) { return a + r.implied_value_usd; }, 0);
    var top = R.rows[0];
    var cards = [
      ['Board rows', R.board_size, R.watchlist_size + ' watchlist + ' + R.early_size + ' early'],
      ['Protocols scanned', R.protocols_size, 'the whole snapshot, before any filter'],
      ['Combined implied', fmtUsd(total), 'sum of the board\u2019s implied values'],
      ['Top signal', top ? esc(top.name) : '—', top ? fmtFull(top.implied_value_usd) + ' implied' : ''],
      ['Live tokens aside', R.live_size, 'shown at market value, never scored'],
    ];
    els.stats.innerHTML = cards.map(function (c) {
      return '<div class="stat"><div class="k">' + c[0] + '</div><div class="v">' + c[1] + '</div><div class="s">' + c[2] + '</div></div>';
    }).join('');
    els.formula.innerHTML =
      '<code>implied = TVL × category base × growth × maturity × breadth × size</code> — category base runs ' +
      '0.21 (bridges) to 0.34 (liquid staking); growth clamps 7d change to [−50%, +100%] at weight ' +
      R.model.growth_weight + '; maturity rises 0.55 → 1.05 over ' + R.model.maturity_days +
      ' days; breadth adds 3% per extra chain up to 7; size adds up to 8% at $1B+ TVL.';
  }

  // ---------- filter option lists ----------

  function fillOptions() {
    var cats = {}, chains = {};
    R.rows.forEach(function (r) {
      if (r.category) cats[r.category] = 1;
      r.chains.forEach(function (c) { chains[c] = 1; });
    });
    els.category.innerHTML = '<option value="">All categories</option>' + Object.keys(cats).sort().map(function (c) {
      return '<option value="' + esc(c) + '">' + esc(c) + '</option>';
    }).join('');
    els.chain.innerHTML = '<option value="">All chains</option>' + Object.keys(chains).sort().map(function (c) {
      return '<option value="' + esc(c) + '">' + esc(c) + '</option>';
    }).join('');
  }

  // ---------- board rendering ----------

  function visibleRows() {
    var q = state.search.trim().toLowerCase();
    var rows = R.rows.filter(function (r) {
      if (state.segment === 'watchlist' && !r.watchlist) return false;
      if (state.segment === 'early' && r.watchlist) return false;
      if (state.category && r.category !== state.category) return false;
      if (state.chain && r.chains.indexOf(state.chain) === -1) return false;
      if (r.tvl_usd < state.minTvl) return false;
      if (q && r.name.toLowerCase().indexOf(q) === -1 && r.slug.indexOf(q) === -1) return false;
      return true;
    });
    var val = function (r) { return sandboxActive() ? rescored(r) : r.implied_value_usd; };
    var by = {
      implied: function (a, b) { return val(b) - val(a); },
      tvl: function (a, b) { return b.tvl_usd - a.tvl_usd; },
      growth: function (a, b) { return (b.change_7d == null ? -1e9 : b.change_7d) - (a.change_7d == null ? -1e9 : a.change_7d); },
      age: function (a, b) { return (b.age_days == null ? -1 : b.age_days) - (a.age_days == null ? -1 : a.age_days); },
      name: function (a, b) { return a.name < b.name ? -1 : 1; },
    };
    rows.sort(by[state.sort] || by.implied);
    return rows.map(function (r, i) { return { row: r, rank: i + 1, value: val(r) }; });
  }

  function chainChips(chains) {
    var shown = chains.slice(0, 3).map(function (c) { return '<span class="chip">' + esc(c) + '</span>'; }).join('');
    if (chains.length > 3) shown += '<span class="chip">+' + (chains.length - 3) + '</span>';
    return '<div class="chips">' + shown + '</div>';
  }

  function renderBoard() {
    var items = visibleRows();
    var maxLog = items.length ? Math.log10(Math.max.apply(null, items.map(function (x) { return x.value; }))) : 1;
    els.rowCount.textContent = items.length + ' of ' + R.board_size + ' rows' +
      (sandboxActive() ? ' — sandbox re-ranking (base ×' + state.baseScale.toFixed(2) + ', growth weight ' + state.growthWeight.toFixed(2) + ')' : '');
    els.boardBody.innerHTML = items.map(function (x) {
      var r = x.row;
      var pct = r.change_7d == null ? '' : ' class="' + (r.change_7d >= 0 ? 'pos' : 'neg') + '"';
      var width = Math.max(4, Math.round(100 * Math.log10(Math.max(x.value, 1)) / maxLog));
      return '<tr data-slug="' + esc(r.slug) + '"' + (state.selected === r.slug ? ' class="selected"' : '') + '>' +
        '<td class="num">' + x.rank + '</td>' +
        '<td><span class="name">' + esc(r.name) + '</span>' +
        (r.watchlist ? '<span class="badge watch">Watchlist</span>' : '<span class="badge early">Early</span>') +
        '<br><span class="slug">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td>' + chainChips(r.chains) + '</td>' +
        '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>' +
        '<td class="num"><span' + pct + '>' + fmtPct(r.change_7d) + '</span></td>' +
        '<td class="num"><b>' + fmtUsd(x.value) + '</b></td>' +
        '<td class="bar-cell"><div class="bar"><i style="width:' + width + '%"></i></div></td>' +
        '</tr>';
    }).join('');
    var trs = els.boardBody.querySelectorAll('tr');
    for (var i = 0; i < trs.length; i++) {
      trs[i].addEventListener('click', function () { select(this.getAttribute('data-slug')); });
    }
  }

  function renderLive() {
    els.liveBody.innerHTML = R.live.map(function (r) {
      var pct = r.change_7d == null ? '' : ' class="' + (r.change_7d >= 0 ? 'pos' : 'neg') + '"';
      return '<tr>' +
        '<td><span class="name">' + esc(r.name) + '</span><br><span class="slug">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td>' + chainChips(r.chains) + '</td>' +
        '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>' +
        '<td class="num"><span' + pct + '>' + fmtPct(r.change_7d) + '</span></td>' +
        '<td class="num"><b>' + fmtUsd(r.mcap_usd) + '</b></td>' +
        '</tr>';
    }).join('');
  }

  // ---------- detail panel ----------

  function select(slug) {
    state.selected = slug;
    var r = null;
    R.rows.forEach(function (x) { if (x.slug === slug) r = x; });
    if (!r) { els.detail.innerHTML = '<p class="detail-empty">Pick a row to see its model breakdown and farm plan.</p>'; renderBoard(); return; }
    var value = sandboxActive() ? rescored(r) : r.implied_value_usd;
    var growthMult = 1 + (r.growth_pct / 100) * state.growthWeight;
    var factors = [
      ['TVL (snapshot)', fmtFull(r.tvl_usd)],
      ['Category base — ' + (r.category || 'uncategorised'), fmtMult(r.base_multiple * state.baseScale)],
      ['Growth — 7d ' + fmtPct(r.change_7d) + ' (clamped ' + fmtPct(r.growth_pct) + ')', fmtMult(growthMult)],
      ['Maturity — ' + (r.age_days == null ? 'age unknown' : r.age_days + ' days'), fmtMult(r.maturity_multiplier)],
      ['Breadth — ' + r.chains.length + ' chain' + (r.chains.length === 1 ? '' : 's'), fmtMult(r.breadth_multiplier)],
      ['Size band', fmtMult(r.size_multiplier)],
    ];
    els.detail.innerHTML =
      '<h2>' + esc(r.name) + (r.watchlist ? '<span class="badge watch">Watchlist</span>' : '<span class="badge early">Early radar</span>') + '</h2>' +
      '<p class="sub">' + esc(r.slug) + ' · board rank #' + r.rank + ' of ' + R.board_size + '</p>' +
      '<div class="big-label">Implied launch value' + (sandboxActive() ? ' (sandbox)' : '') + '</div>' +
      '<div class="big">' + fmtFull(value) + '</div>' +
      '<table class="factors">' + factors.map(function (f) {
        return '<tr><td>' + esc(f[0]) + '</td><td>' + f[1] + '</td></tr>';
      }).join('') + '</table>' +
      '<dl class="kv">' +
      '<dt>Category</dt><dd>' + esc(r.category || '—') + '</dd>' +
      '<dt>Chains</dt><dd>' + esc(r.chains.join(', ') || '—') + '</dd>' +
      '<dt>Listed</dt><dd>' + esc(r.listed_at || '—') + '</dd>' +
      '<dt>Age</dt><dd>' + (r.age_days == null ? 'unknown' : r.age_days + ' days') + '</dd>' +
      '<dt>TVL</dt><dd>' + fmtFull(r.tvl_usd) + '</dd>' +
      '</dl>' +
      '<h3>Farm plan</h3>' +
      '<ol class="farm">' + r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>';
    renderBoard();
  }

  // ---------- view switching ----------

  function setView(view) {
    state.view = view;
    var board = view === 'board';
    els.boardTable.classList.toggle('hidden', !board);
    els.liveTable.classList.toggle('hidden', board);
    els.liveNote.classList.toggle('hidden', board);
    els.rowCount.classList.toggle('hidden', !board);
    els.vBoard.classList.toggle('active', board);
    els.vLive.classList.toggle('active', !board);
  }

  // ---------- wiring ----------

  function bind() {
    els.search.addEventListener('input', function () { state.search = this.value; renderBoard(); });
    els.category.addEventListener('change', function () { state.category = this.value; renderBoard(); });
    els.chain.addEventListener('change', function () { state.chain = this.value; renderBoard(); });
    els.tvl.addEventListener('change', function () { state.minTvl = Number(this.value); renderBoard(); });
    els.segment.addEventListener('change', function () { state.segment = this.value; renderBoard(); });
    els.sort.addEventListener('change', function () { state.sort = this.value; renderBoard(); });
    els.vBoard.addEventListener('click', function () { setView('board'); });
    els.vLive.addEventListener('click', function () { setView('live'); });
    els.sbBase.addEventListener('input', function () {
      state.baseScale = Number(this.value);
      els.sbBaseVal.textContent = '×' + state.baseScale.toFixed(2);
      renderBoard(); if (state.selected) select(state.selected);
    });
    els.sbGrowth.addEventListener('input', function () {
      state.growthWeight = Number(this.value);
      els.sbGrowthVal.textContent = state.growthWeight.toFixed(2);
      renderBoard(); if (state.selected) select(state.selected);
    });
    els.sbReset.addEventListener('click', function () {
      state.baseScale = 1; state.growthWeight = R.model.growth_weight;
      els.sbBase.value = '1'; els.sbBaseVal.textContent = '×1.00';
      els.sbGrowth.value = String(R.model.growth_weight);
      els.sbGrowthVal.textContent = R.model.growth_weight.toFixed(2);
      renderBoard(); if (state.selected) select(state.selected);
    });
  }

  function applyDeepLink() {
    var p = new URLSearchParams(window.location.search);
    if (p.get('q')) { state.search = p.get('q'); els.search.value = state.search; }
    if (p.get('category')) { state.category = p.get('category'); els.category.value = state.category; }
    if (p.get('chain')) { state.chain = p.get('chain'); els.chain.value = state.chain; }
    if (p.get('segment')) { state.segment = p.get('segment'); els.segment.value = state.segment; }
    if (p.get('sort')) { state.sort = p.get('sort'); els.sort.value = state.sort; }
    if (p.get('tvl')) { state.minTvl = Number(p.get('tvl')) || 0; els.tvl.value = String(state.minTvl); }
  }

  renderMeta();
  fillOptions();
  bind();
  applyDeepLink();
  renderBoard();
  renderLive();
  var startDetail = new URLSearchParams(window.location.search).get('detail');
  select(startDetail || (R.rows[0] && R.rows[0].slug) || null);
})();
