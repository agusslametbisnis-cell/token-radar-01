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
    meta: $('snapshot-meta'), stats: $('stats'), evidence: $('evidence'),
    search: $('f-search'), category: $('f-category'), chain: $('f-chain'),
    tvl: $('f-tvl'), segment: $('f-segment'), sort: $('f-sort'), verdict: $('f-verdict'),
    boardTable: $('board'), boardBody: $('board-body'),
    liveTable: $('live-table'), liveBody: $('live-body'), liveNote: $('live-note'),
    vBoard: $('v-board'), vLive: $('v-live'),
    rowCount: $('row-count'), detail: $('detail'),
    sbBase: $('sb-base'), sbBaseVal: $('sb-base-val'),
    sbGrowth: $('sb-growth'), sbGrowthVal: $('sb-growth-val'),
    sbReset: $('sandbox-reset'),
    formula: $('model-formula'), version: $('model-version'), methodology: $('methodology'),
  };

  var state = {
    view: 'board',
    search: '', category: '', chain: '', minTvl: 0, segment: 'all', sort: 'implied', verdict: 'all',
    baseScale: 1, probScale: 1,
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

  // ---------- sandbox scoring (what-if scales over the shipped model outputs) ----------

  function rescored(row) {
    return Math.max(1, Math.round(row.implied_value_usd * state.baseScale));
  }

  function farmPerHour(row) {
    if (!sandboxActive()) return row.farm.usd_per_hour;
    var gross = row.farm.expected_gross_usd * state.baseScale * state.probScale;
    return (gross - row.farm.gas_usd) / row.farm.hours;
  }

  function sandboxActive() {
    return state.baseScale !== 1 || state.probScale !== 1;
  }

  // ---------- header + stats ----------

  function renderMeta() {
    els.version.textContent = R.model_version;
    els.meta.innerHTML = 'Snapshot <b>' + esc(R.as_of) + '</b> · source <b>' + esc(R.source) + '</b>' +
      '<br>watchlist floor <b>' + fmtUsd(R.floor_usd) + '</b> TVL';
    var total = R.rows.reduce(function (a, r) { return a + r.implied_value_usd; }, 0);
    var top = R.rows.slice().sort(function (a, b) { return b.farm.usd_per_hour - a.farm.usd_per_hour; })[0];
    var v = R.validation, f = R.funnel;
    els.evidence.innerHTML =
      '<div class="evidence-head"><h2>Evidence first: how well do these models actually do?</h2>' +
      '<p>Two ensembles trained in main.ts from this snapshot alone (odds: logistic + extra-trees with ' +
      'leave-one-out group encodings, Platt-calibrated; pricing: pinball quantile regression + extra-trees ' +
      'on log(mcap/TVL), blended by out-of-fold median |log error|). Odds label: protocol already records a token ' +
      '(gecko_id/symbol, ' + Math.round(v.odds_label_rate * 100) + '% of ' + v.odds_members + ') — a propensity ' +
      'proxy, not a launch forecast. Pricing target: log market cap of ' + v.pricing_members + ' live protocols.</p></div>' +
      '<div class="evidence-grid">' +
      '<div class="ev"><div class="k">Odds AUC / Brier — 5-fold out-of-fold</div><div class="v">' + v.odds_oof_auc + ' / ' + v.odds_oof_brier +
      '</div><div class="s">all ' + v.odds_members + ' protocols, encodings refit per fold</div></div>' +
      '<div class="ev"><div class="k">Odds held-out / walk-forward</div><div class="v">' + v.odds_heldout_auc + ' / ' + v.odds_walkforward_auc +
      '</div><div class="s">AUC; Brier ' + v.odds_heldout_brier + ' (slug-hash 70/30, n=' + v.odds_heldout_size + ') and ' +
      v.odds_walkforward_brier + ' (oldest 70% by listing date \u2192 newest 30%, n=' + v.odds_walkforward_size + ')</div></div>' +
      '<div class="ev"><div class="k">Pricing typical miss</div><div class="v">\u00d7' + v.pricing_oof_typical_factor +
      '</div><div class="s">median |log error| out-of-fold; held-out \u00d7' + v.pricing_heldout_typical_factor +
      ' (n=' + v.pricing_heldout_size + '), walk-forward \u00d7' + v.pricing_walkforward_typical_factor +
      ' (n=' + v.pricing_walkforward_size + '), p10\u2013p90 coverage ' + Math.round(v.interval_coverage * 100) + '% of 80% nominal</div></div>' +
      '<div class="ev funnel"><div class="k">Coverage funnel — all ' + f.total + ' protocols accounted for</div>' +
      '<div class="funnel-line"><b>' + f.total + '</b> snapshot \u2192 <b>' + f.watchlist + '</b> watchlist + <b>' +
      f.early_ranked + '</b> early ranked + <b>' + f.live_token + '</b> live token + <b>' + f.excluded + '</b> excluded</div>' +
      '<div class="s">' + f.excluded_reasons.map(function (r) { return r.count + ' ' + esc(r.reason); }).join(' · ') + '</div></div>' +
      '</div>';
    var farmCount = R.rows.filter(function (r) { return r.farm.verdict === 'FARM'; }).length;
    var watchCount = R.rows.filter(function (r) { return r.farm.verdict === 'WATCH'; }).length;
    var cards = [
      ['Board rows', R.board_size, R.watchlist_size + ' watchlist + ' + R.early_size + ' early — every eligible pre-token protocol'],
      ['Protocols scanned', R.protocols_size, 'the whole snapshot; funnel above accounts for each one'],
      ['Combined implied', fmtUsd(total), 'sum of the board\u2019s implied values'],
      ['Best farm $/hour', top ? esc(top.name) : '—', top ? '$' + top.farm.usd_per_hour.toFixed(2) + '/h · ' + top.farm.verdict + ' · odds ' + Math.round(top.launch_odds * 100) + '% · rank #' + top.rank : ''],
      ['Farm verdicts', farmCount + ' FARM', watchCount + ' WATCH · ' + (R.board_size - farmCount - watchCount) + ' SKIP at stated capital'],
      ['Live tokens aside', R.live_size, 'all of them, at market value, never scored'],
    ];
    els.stats.innerHTML = cards.map(function (c) {
      return '<div class="stat"><div class="k">' + c[0] + '</div><div class="v">' + c[1] + '</div><div class="s">' + c[2] + '</div></div>';
    }).join('');
    els.formula.innerHTML =
      '<code>implied = exp(pricing ensemble) · launch odds = calibrated P(record carries a token) · ' +
      'farm $/h from odds scaled to the hold horizon</code>';
    var topCats = R.category_multiples.slice(0, 5).map(function (c) {
      return esc(c.category) + ' \u00d7' + c.multiple + ' (n=' + c.live_members + ')';
    }).join(', ');
    els.methodology.innerHTML =
      'Odds features: log-TVL polynomial, age, 7d momentum, chain breadth and per-chain launched-rates, name shape ' +
      'and keywords, TVL/age ranks inside the category, category and first-chain one-hots, and target ' +
      'encodings for category, brand, brand-pair, strip-version, slug-head, first-chain, category\u00d7first-chain ' +
      'and chain-pair — leave-one-out on training rows, so a protocol never sees its own label. Pricing reads ' +
      'base features without encodings or first-chain one-hots: a pinball (quantile) linear model for log mcap, ' +
      'because squared error let extreme mcap/TVL ratios drag the surface, blended with extra-trees on ' +
      'log(mcap/TVL). Blend weights are chosen out-of-fold (odds linear weight ' + v.odds_linear_weight +
      ', pricing pinball weight ' + v.pricing_linear_weight +
      '); no gradient boosting, which overfits a table this small. For scale, descriptive median mcap/TVL by ' +
      'category (shrunk to the global \u00d7' + R.global_multiple + '): ' + topCats + '. Early rows are every ' +
      'remaining eligible pre-token protocol by implied value — the watchlist rule\u2019s eligibility without its ' +
      'floor — so above-floor protocols the watchlist left out are ranked and flagged.';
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
      if (state.verdict !== 'all' && r.farm.verdict !== state.verdict) return false;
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
      farm: function (a, b) { return farmPerHour(b) - farmPerHour(a); },
      odds: function (a, b) { return b.launch_odds - a.launch_odds; },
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
      (sandboxActive() ? ' — sandbox re-ranking (implied ×' + state.baseScale.toFixed(2) + ', probability ×' + state.probScale.toFixed(2) + ')' : '');
    els.boardBody.innerHTML = items.map(function (x) {
      var r = x.row;
      var pct = r.change_7d == null ? '' : ' class="' + (r.change_7d >= 0 ? 'pos' : 'neg') + '"';
      var width = Math.max(4, Math.round(100 * Math.log10(Math.max(x.value, 1)) / maxLog));
      return '<tr data-slug="' + esc(r.slug) + '"' + (state.selected === r.slug ? ' class="selected"' : '') + '>' +
        '<td class="num">' + x.rank + '</td>' +
        '<td><span class="name">' + esc(r.name) + '</span>' +
        (r.watchlist ? '<span class="badge watch">Watchlist</span>' : '<span class="badge early">Early</span>') +
        (r.above_floor_not_watchlisted ? '<span class="badge above">Above floor</span>' : '') +
        '<br><span class="slug">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td>' + chainChips(r.chains) + '</td>' +
        '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>' +
        '<td class="num"><span' + pct + '>' + fmtPct(r.change_7d) + '</span></td>' +
        '<td class="num"><b>' + fmtUsd(x.value) + '</b><br><span class="range">' + fmtUsd(r.implied_p10_usd) + '–' + fmtUsd(r.implied_p90_usd) + '</span></td>' +
        '<td class="num"><b>' + Math.round(r.launch_odds * 100) + '%</b></td>' +
        '<td class="num"><b>$' + farmPerHour(r).toFixed(2) + '</b><br><span class="badge verdict-' + r.farm.verdict.toLowerCase() + '">' + r.farm.verdict + '</span></td>' +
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
    var factors = [
      ['TVL (snapshot)', fmtFull(r.tvl_usd)],
      ['Implied multiple (implied / TVL)', fmtMult(r.implied_multiple * state.baseScale)],
      ['Launch odds — propensity proxy', Math.round(r.launch_odds * 100) + '%'],
      ['Age — ' + (r.age_days == null ? 'unknown' : r.age_days + ' days'), r.listed_at || '—'],
      ['Breadth — ' + r.chains.length + ' chain' + (r.chains.length === 1 ? '' : 's'), esc(r.chains.join(', ') || '—')],
    ];
    els.detail.innerHTML =
      '<h2>' + esc(r.name) + (r.watchlist ? '<span class="badge watch">Watchlist</span>' : '<span class="badge early">Early radar</span>') + '</h2>' +
      '<p class="sub">' + esc(r.slug) + ' · board rank #' + r.rank + ' of ' + R.board_size + '</p>' +
      '<div class="big-label">Implied launch value' + (sandboxActive() ? ' (sandbox)' : '') + '</div>' +
      '<div class="big">' + fmtFull(value) + '</div>' +
      '<p class="range-line">p10–p90 range (out-of-fold residual deciles): <b>' + fmtFull(r.implied_p10_usd) + ' – ' + fmtFull(r.implied_p90_usd) + '</b></p>' +
      (r.data_flags.length ? '<p class="flags">Data flags: ' + r.data_flags.map(esc).join('; ') + '</p>' : '') +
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
      '<h3>Farm economics — <span class="badge verdict-' + r.farm.verdict.toLowerCase() + '">' + r.farm.verdict + '</span></h3>' +
      '<dl class="kv">' +
       '<dt>Expected $/hour</dt><dd>$' + farmPerHour(r).toFixed(2) + '</dd>' +
      '<dt>Expected net</dt><dd>' + fmtFull(r.farm.expected_net_usd) + ' (gross ' + fmtFull(r.farm.expected_gross_usd) + ' − gas ' + fmtFull(r.farm.gas_usd) + ')</dd>' +
       '<dt>Launch chance (odds, horizon-scaled)</dt><dd>' + Math.round(r.farm.launch_probability * 100) + '%</dd>' +
      '<dt>Capital / hold / hours</dt><dd>' + fmtFull(r.farm.capital_usd) + ' · ' + r.farm.hold_days + 'd · ' + r.farm.hours.toFixed(1) + 'h</dd>' +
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
    els.verdict.addEventListener('change', function () { state.verdict = this.value; renderBoard(); });
    els.sort.addEventListener('change', function () { state.sort = this.value; renderBoard(); });
    els.vBoard.addEventListener('click', function () { setView('board'); });
    els.vLive.addEventListener('click', function () { setView('live'); });
    els.sbBase.addEventListener('input', function () {
      state.baseScale = Number(this.value);
      els.sbBaseVal.textContent = '×' + state.baseScale.toFixed(2);
      renderBoard(); if (state.selected) select(state.selected);
    });
    els.sbGrowth.addEventListener('input', function () {
      state.probScale = Number(this.value);
      els.sbGrowthVal.textContent = '×' + state.probScale.toFixed(2);
      renderBoard(); if (state.selected) select(state.selected);
    });
    els.sbReset.addEventListener('click', function () {
      state.baseScale = 1; state.probScale = 1;
      els.sbBase.value = '1'; els.sbBaseVal.textContent = '×1.00';
      els.sbGrowth.value = '1';
      els.sbGrowthVal.textContent = '×1.00';
      renderBoard(); if (state.selected) select(state.selected);
    });
  }

  function applyDeepLink() {
    var p = new URLSearchParams(window.location.search);
    if (p.get('q')) { state.search = p.get('q'); els.search.value = state.search; }
    if (p.get('category')) { state.category = p.get('category'); els.category.value = state.category; }
    if (p.get('chain')) { state.chain = p.get('chain'); els.chain.value = state.chain; }
    if (p.get('segment')) { state.segment = p.get('segment'); els.segment.value = state.segment; }
    if (p.get('verdict')) { state.verdict = p.get('verdict'); els.verdict.value = state.verdict; }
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
