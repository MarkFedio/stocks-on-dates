/* S&P 500 Date Analyzer — Frontend */
const state = {
  dates: [],
  lastResult: null,
  sortKey: "total_return",
  sortDir: "desc",
  pollTimer: null,
};

const $ = (id) => document.getElementById(id);

function fmtPct(val, signed = true) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  const pct = val * 100;
  const sign = signed && pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(2)}%`;
}

function fmtPrice(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  return `$${Number(val).toFixed(2)}`;
}

function fmtBytes(bytes) {
  if (!bytes) return "0 KB";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function retClass(val) {
  if (val === null || val === undefined) return "";
  return val >= 0 ? "pos-text" : "neg-text";
}

function markResultsStale() {
  if (!state.lastResult) return;
  const notice = $("dateNotice");
  if (notice && !notice.dataset.staleShown) {
    notice.dataset.staleShown = "1";
    const existing = notice.textContent.replace(/^Inputs changed — click Analyze to update\.\s*\|\s*/, "");
    notice.textContent = `Inputs changed — click Analyze to update. | ${existing}`;
    notice.classList.remove("hidden");
  }
}

function addDate(ds) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ds)) return false;
  if (!state.dates.includes(ds)) {
    state.dates.push(ds);
    state.dates.sort();
    renderChips();
    markResultsStale();
    return true;
  }
  return false;
}

function removeDate(ds) {
  state.dates = state.dates.filter((d) => d !== ds);
  renderChips();
  markResultsStale();
}

function applyPastedDates(replace = false) {
  const raw = $("pasteInput").value;
  const matches = [...new Set(raw.match(/\d{4}-\d{2}-\d{2}/g) || [])].sort();
  if (!matches.length) return 0;
  if (replace) {
    state.dates = matches;
  } else {
    matches.forEach((d) => {
      if (!state.dates.includes(d)) state.dates.push(d);
    });
    state.dates.sort();
  }
  $("pasteInput").value = "";
  $("pasteArea").classList.add("hidden");
  renderChips();
  markResultsStale();
  return matches.length;
}

const PERIOD_SPANS = { day: 0, week: 7, month: 30, quarter: 90 };

function addDaysISO(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function updatePeriodHint() {
  const period = $("periodSelect").value;
  const anchor = $("anchorSelect").value;
  const anchorSel = $("anchorSelect");
  const hint = $("periodHint");

  if (period === "day") {
    anchorSel.disabled = true;
    hint.textContent = "Evaluates the single trading day return for each selected date.";
    return;
  }

  anchorSel.disabled = false;
  const span = PERIOD_SPANS[period] || 7;
  const offset = span - 1;
  const sample = state.dates[0] || "2025-04-09";
  let start = sample;
  let end = sample;
  if (anchor === "start") {
    end = addDaysISO(sample, offset);
  } else if (anchor === "middle") {
    const before = Math.floor(offset / 2);
    const after = offset - before;
    start = addDaysISO(sample, -before);
    end = addDaysISO(sample, after);
  } else {
    start = addDaysISO(sample, -offset);
  }
  hint.textContent = `Example: ${sample} → ${start} to ${end} (${span} calendar days, close-to-close return).`;
}

function renderChips() {
  const container = $("dateChips");
  if (!state.dates.length) {
    container.innerHTML = `<span class="muted" style="font-size:12.5px;">No dates added yet. Pick a date or choose a preset below.</span>`;
    updatePeriodHint();
    return;
  }
  container.innerHTML = state.dates
    .map(
      (ds) =>
        `<span class="chip">${ds}<button type="button" data-remove="${ds}" aria-label="Remove ${ds}">&times;</button></span>`
    )
    .join("");
  container.querySelectorAll("button[data-remove]").forEach((btn) => {
    btn.addEventListener("click", () => removeDate(btn.dataset.remove));
  });
  updatePeriodHint();
}

function getLastNWeekdays(n) {
  const dates = [];
  const d = new Date();
  // Step back 1 day so we don't pick an incomplete future/today session
  d.setDate(d.getDate() - 1);
  while (dates.length < n) {
    const day = d.getDay();
    if (day !== 0 && day !== 6) {
      dates.push(d.toISOString().slice(0, 10));
    }
    d.setDate(d.getDate() - 1);
  }
  return dates.sort();
}

const PRESETS = {
  recent5: () => getLastNWeekdays(5),
  fed2024: () => ["2024-09-18", "2024-09-19", "2024-11-07", "2024-12-18"],
  tariffs2025: () => ["2025-04-03", "2025-04-04", "2025-04-09", "2025-04-10", "2025-05-12"],
};

function switchTab(tabName) {
  document.querySelectorAll(".nav-tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.tab === tabName);
  });
  document.querySelectorAll(".view").forEach((v) => {
    v.classList.toggle("active", v.id === `view-${tabName}`);
  });
  if (tabName === "history") loadHistory();
  if (tabName === "cache") loadCacheStats();
}

async function fetchJSON(url, opts = {}) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || `Request failed (${res.status})`);
  }
  return data;
}

function fmtPVal(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  if (val < 0.0001) return "< 0.0001";
  if (val < 0.01) return val.toFixed(4);
  return val.toFixed(3);
}

function updateConsistencyVisibility() {
  const isCons = $("metricSelect").value === "event_consistency";
  $("consistencyControls").classList.toggle("hidden", !isCons);
}

async function loadMetricsAndSectors() {
  try {
    const [mData, sData] = await Promise.all([
      fetchJSON("/api/metrics"),
      fetchJSON("/api/sectors"),
    ]);
    const metricSelect = $("metricSelect");
    const prevVal = metricSelect.value;
    metricSelect.innerHTML = mData.metrics
      .map(
        (m) =>
          `<option value="${m.id}" ${m.enabled ? "" : "disabled"}>${m.label}${m.enabled ? "" : " (coming soon)"}</option>`
      )
      .join("");
    if ([...metricSelect.options].some((o) => o.value === prevVal)) {
      metricSelect.value = prevVal;
    }
    metricSelect.onchange = () => {
      const chosen = mData.metrics.find((m) => m.id === metricSelect.value);
      $("metricHint").textContent = chosen ? chosen.description : "";
      updateConsistencyVisibility();
    };
    const chosen = mData.metrics.find((m) => m.id === metricSelect.value) || mData.metrics[0];
    if (chosen) $("metricHint").textContent = chosen.description;
    updateConsistencyVisibility();

    const sectorSelect = $("sectorSelect");
    const current = sectorSelect.value;
    sectorSelect.innerHTML =
      `<option value="All">All S&amp;P 500 Sectors</option>` +
      sData.sectors.map((s) => `<option value="${s}">${s}</option>`).join("");
    if ([...sectorSelect.options].some((o) => o.value === current)) {
      sectorSelect.value = current;
    }
  } catch (err) {
    console.warn("Could not load metadata:", err);
  }
}

async function loadCacheStats() {
  try {
    const data = await fetchJSON("/api/cache/stats");
    const s = data.stats;
    $("headerCacheText").textContent = `${s.constituent_count || 0} tickers • ${s.cached_date_count} dates cached`;

    $("cacheConstituents").textContent = s.constituent_count.toLocaleString();
    $("cacheConstituentsUpdated").textContent = s.constituents_updated_at
      ? `Updated ${s.constituents_updated_at.slice(0, 10)}`
      : "Fetched on first scan";
    $("cacheDatesCount").textContent = s.cached_date_count.toLocaleString();
    $("cachePriceRows").textContent = s.price_row_count.toLocaleString();
    $("cacheDistinctSymbols").textContent = `${s.distinct_cached_symbols} symbols stored`;
    $("cacheDbSize").textContent = fmtBytes(s.db_size_bytes);

    const tbody = $("cacheDatesBody");
    if (!data.cached_dates.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="muted" style="text-align:center;padding:24px;">No dates cached yet. Run an analysis to populate the local SQLite cache.</td></tr>`;
    } else {
      tbody.innerHTML = data.cached_dates
        .map(
          (row) => `
          <tr>
            <td class="mono">${row.requested_date}</td>
            <td class="mono">${row.trading_date}${row.is_exact_match ? "" : ' <span class="muted">(snapped)</span>'}</td>
            <td class="mono">${row.prev_trading_date}</td>
            <td class="num">${row.symbol_count}</td>
            <td class="mono muted">${(row.fetched_at || "").replace("T", " ").slice(0, 19)}</td>
            <td class="num">
              <button type="button" class="btn btn-ghost btn-sm" data-del-date="${row.requested_date}">Remove</button>
            </td>
          </tr>`
        )
        .join("");
      tbody.querySelectorAll("button[data-del-date]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await fetchJSON(`/api/cache/dates/${encodeURIComponent(btn.dataset.delDate)}`, {
            method: "DELETE",
          });
          loadCacheStats();
        });
      });
    }
  } catch (err) {
    $("headerCacheText").textContent = "Cache offline";
  }
}

async function loadHistory() {
  const list = $("historyList");
  try {
    const data = await fetchJSON("/api/history");
    if (!data.history.length) {
      list.innerHTML = `<p class="muted">No queries yet. Run an analysis from the Analyzer tab.</p>`;
      return;
    }
    list.innerHTML = data.history
      .map(
        (h) => {
          const pLabel = h.period && h.period !== "day" ? ` • ${h.period} (${h.anchor || "end"})` : " • day";
          return `
        <div class="history-item">
          <div>
            <div class="history-dates">${h.dates.join(", ")}</div>
            <div class="history-meta">Top ${h.top_n}${pLabel} &bull; ${h.metric} &bull; Sector: ${h.sector || "All"} &bull; ${(h.created_at || "").replace("T", " ").slice(0, 16)} UTC</div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-rerun='${JSON.stringify(h)}'>Load &amp; Run</button>
        </div>`;
        }
      )
      .join("");
    list.querySelectorAll("button[data-rerun]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const h = JSON.parse(btn.dataset.rerun);
        state.dates = [...h.dates].sort();
        $("periodSelect").value = h.period || "day";
        $("anchorSelect").value = h.anchor || "end";
        renderChips();
        $("topNInput").value = h.top_n;
        $("metricSelect").value = h.metric;
        $("sectorSelect").value = h.sector || "All";
        switchTab("analyzer");
        runAnalysis();
      });
    });
  } catch (err) {
    list.innerHTML = `<p class="neg-text">Failed to load history: ${err.message}</p>`;
  }
}

function showError(msg) {
  const el = $("errorBox");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
  } else {
    el.textContent = msg;
    el.classList.remove("hidden");
  }
}

function setProgress(visible, message = "", pct = 0) {
  const box = $("progressBox");
  if (!visible) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  $("progressMessage").textContent = message;
  const clamped = Math.max(0, Math.min(100, Math.round(pct * 100)));
  $("progressPct").textContent = `${clamped}%`;
  $("progressFill").style.width = `${clamped}%`;
}

async function runAnalysis() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  showError("");

  // If the user pasted dates into the box and clicked Analyze directly, apply them automatically
  if ($("pasteInput").value.trim().length > 0 && !$("pasteArea").classList.contains("hidden")) {
    applyPastedDates(true);
  }

  if (!state.dates.length) {
    showError("Please add at least one date to analyze.");
    return;
  }

  const payload = {
    dates: state.dates,
    top_n: Number($("topNInput").value) || 10,
    metric: $("metricSelect").value || "total_return",
    sector: $("sectorSelect").value || "All",
    direction: $("directionSelect").value || "best",
    period: $("periodSelect").value || "day",
    anchor: $("anchorSelect").value || "end",
    min_win_rate: parseFloat($("minWinRateSelect").value || "1.0"),
    up_mode: $("upModeSelect").value || "absolute",
  };

  $("runAnalyzeBtn").disabled = true;
  setProgress(true, "Checking local cache…", 0.05);

  try {
    const res = await fetchJSON("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (res.status === "done") {
      setProgress(false);
      $("runAnalyzeBtn").disabled = false;
      renderResults(res.result, res.cache_hit);
      loadMetricsAndSectors();
      loadCacheStats();
      return;
    }

    // Poll background download job
    const jobId = res.job_id;
    state.pollTimer = setInterval(async () => {
      try {
        const job = await fetchJSON(`/api/jobs/${jobId}`);
        setProgress(true, job.message || "Fetching market data…", job.progress || 0.1);
        if (job.status === "done") {
          clearInterval(state.pollTimer);
          state.pollTimer = null;
          setProgress(false);
          $("runAnalyzeBtn").disabled = false;
          renderResults(job.result, false);
          loadMetricsAndSectors();
          loadCacheStats();
        } else if (job.status === "error") {
          clearInterval(state.pollTimer);
          state.pollTimer = null;
          setProgress(false);
          $("runAnalyzeBtn").disabled = false;
          showError(job.error || "Analysis failed.");
        }
      } catch (pollErr) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        setProgress(false);
        $("runAnalyzeBtn").disabled = false;
        showError(pollErr.message);
      }
    }, 400);
  } catch (err) {
    setProgress(false);
    $("runAnalyzeBtn").disabled = false;
    showError(err.message);
  }
}

function renderResults(data, cacheHit) {
  state.lastResult = data;
  const isConsistency = Boolean(data.consistency);
  state.sortKey = isConsistency ? "p_value" : "total_return";
  state.sortDir = isConsistency
    ? (data.direction === "worst" ? "desc" : "asc")
    : (data.direction === "worst" ? "asc" : "desc");

  $("emptyState").classList.add("hidden");
  $("resultsSection").classList.remove("hidden");

  const isMultiDay = data.period && data.period !== "day";

  // Period / snapped dates notice
  const notice = $("dateNotice");
  delete notice.dataset.staleShown;
  if (isMultiDay) {
    const details = data.dates
      .map((d) => `${d.requested_date} → ${d.start_trading_date} to ${d.trading_date} (${d.trading_days_count}d)`)
      .join(" • ");
    notice.textContent = `${data.period_label} (${data.anchor_label}): ${details}`;
    notice.classList.remove("hidden");
  } else {
    const snapped = data.dates.filter((d) => !d.is_exact_match);
    if (snapped.length) {
      const details = snapped
        .map((d) => `${d.requested_date} → ${d.trading_date}`)
        .join(", ");
      notice.textContent = `Some requested dates were weekends or market holidays and snapped to the previous trading day: ${details}.`;
      notice.classList.remove("hidden");
    } else {
      notice.classList.add("hidden");
    }
  }

  // Expected random matches vs actual matches banner for Event Consistency
  const cBanner = $("consistencyBanner");
  if (isConsistency) {
    const c = data.consistency;
    const modeLabel = c.up_mode === "beat_spy" ? "Beat SPY" : "Return > 0%";
    const avgBase = c.avg_baseline_win_rate !== null ? `${(c.avg_baseline_win_rate * 100).toFixed(1)}%` : "—";
    const ratio = c.expected_random_matches > 0 ? (c.actual_matches / c.expected_random_matches).toFixed(1) : "∞";
    cBanner.innerHTML =
      `<strong>Expected by chance: ~${c.expected_random_matches.toFixed(1)} stocks</strong> &bull; ` +
      `<strong>Actual matches found: ${c.actual_matches}</strong> (${ratio}&times; random expectation) &bull; ` +
      `Threshold: &ge; ${Math.round(c.min_win_rate * 100)}% (${modeLabel}) &bull; ` +
      `Baseline: <span class="mono">${c.baseline_start}</span> to <span class="mono">${c.baseline_end}</span> (avg baseline win rate ${avgBase}, step ${c.baseline_step_days}d)`;
    cBanner.classList.remove("hidden");
  } else {
    cBanner.classList.add("hidden");
  }

  // KPIs
  $("kpiDates").textContent = isMultiDay ? `${data.dates.length} ${data.period}s` : data.dates.length;
  $("kpiCacheStatus").textContent = cacheHit ? "⚡ Served instantly from cache" : "Cached to SQLite for reuse";

  const benchRet = data.benchmark ? data.benchmark.total_return : null;
  const kpiBench = $("kpiBenchmark");
  kpiBench.textContent = fmtPct(benchRet);
  kpiBench.className = `kpi-value mono ${retClass(benchRet)}`;

  const kpiAvg = $("kpiAvg");
  kpiAvg.textContent = fmtPct(data.avg_universe_return);
  kpiAvg.className = `kpi-value mono ${retClass(data.avg_universe_return)}`;
  $("kpiUniverse").textContent = `Across ${data.universe_count} stocks (${data.sector})`;

  $("kpiPositive").textContent = `${data.positive_count} / ${data.universe_count}`;
  const posPct = data.universe_count ? (data.positive_count / data.universe_count) * 100 : 0;
  $("kpiPositivePct").textContent = `${posPct.toFixed(1)}% had positive total return`;

  const dirLabel = data.direction === "worst" ? "Worst" : "Top";
  const periodSuffix = isMultiDay ? ` • ${data.period_label} (${data.anchor})` : "";
  $("chartTitle").textContent = `${dirLabel} ${data.results.length} Performers — ${data.metric.label}${periodSuffix}`;
  $("tableMeta").textContent = isConsistency
    ? `Showing ${data.results.length} of ${data.consistency.actual_matches} matching stocks (${data.universe_count} evaluated) • Ranked by lowest binomial p-value${periodSuffix}`
    : `Showing ${data.results.length} of ${data.universe_count} eligible stocks • Sorted by ${data.metric.label}${periodSuffix}`;

  renderBarChart(data.results, benchRet);
  renderTableHeader(isConsistency, isMultiDay);
  renderTable();
}

function bindTableHeaderSort() {
  document.querySelectorAll("#resultsTable thead th[data-sort]").forEach((th) => {
    th.addEventListener("click", () => {
      const key = th.dataset.sort;
      if (state.sortKey === key) {
        state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
      } else {
        state.sortKey = key;
        state.sortDir =
          key === "symbol" || key === "sector" || key === "rank" || key === "p_value"
            ? "asc"
            : "desc";
      }
      renderTable();
    });
  });
}

function renderTableHeader(isConsistency, isMultiDay) {
  const thead = $("resultsHead");
  if (isConsistency) {
    thead.innerHTML = `
      <tr>
        <th data-sort="rank" class="num">#</th>
        <th data-sort="symbol">Stock</th>
        <th data-sort="sector">Sector</th>
        <th data-sort="win_rate" class="num">Event Hits</th>
        <th data-sort="baseline_win_rate" class="num">Base Win %</th>
        <th data-sort="win_rate_lift" class="num">Lift</th>
        <th data-sort="p_value" class="num sorted-asc">p-value</th>
        <th data-sort="total_return" class="num">Total Return</th>
        <th data-sort="vs_benchmark" class="num">vs SPY</th>
      </tr>`;
  } else {
    thead.innerHTML = `
      <tr>
        <th data-sort="rank" class="num">#</th>
        <th data-sort="symbol">Stock</th>
        <th data-sort="sector">Sector</th>
        <th data-sort="total_return" class="num sorted-desc">Total Return</th>
        <th data-sort="avg_return" class="num">${isMultiDay ? "Avg / Period" : "Avg / Day"}</th>
        <th data-sort="win_rate" class="num">Win Rate</th>
        <th data-sort="vs_benchmark" class="num">vs SPY</th>
        <th data-sort="best_day" class="num">${isMultiDay ? "Best Period" : "Best Day"}</th>
        <th data-sort="worst_day" class="num">${isMultiDay ? "Worst Period" : "Worst Day"}</th>
      </tr>`;
  }
  bindTableHeaderSort();
}

function renderBarChart(rows, benchRet) {
  const el = $("barChart");
  if (!rows.length) {
    el.innerHTML = `<p class="muted">No matching stocks found.</p>`;
    return;
  }
  const absVals = rows.map((r) => Math.abs(r.total_return));
  if (benchRet !== null && benchRet !== undefined) absVals.push(Math.abs(benchRet));
  const maxAbs = Math.max(...absVals, 0.001);

  const spyLine =
    benchRet !== null && benchRet !== undefined
      ? `<div class="spy-marker" style="left:${Math.min(100, (Math.abs(benchRet) / maxAbs) * 100).toFixed(2)}%" title="SPY: ${fmtPct(benchRet)}"></div>`
      : "";

  el.innerHTML = rows
    .slice(0, 20)
    .map((r) => {
      const width = Math.min(100, (Math.abs(r.total_return) / maxAbs) * 100);
      const cls = r.total_return >= 0 ? "pos" : "neg";
      return `
        <div class="bar-row" data-sym="${r.symbol}" title="${r.name}: ${fmtPct(r.total_return)}">
          <div class="bar-label">${r.symbol}</div>
          <div class="bar-track">
            <div class="bar-fill ${cls}" style="width:${width.toFixed(2)}%"></div>
            ${spyLine}
          </div>
          <div class="bar-val ${retClass(r.total_return)}">${fmtPct(r.total_return)}</div>
        </div>`;
    })
    .join("");

  el.querySelectorAll(".bar-row").forEach((row) => {
    row.addEventListener("click", () => {
      const item = rows.find((x) => x.symbol === row.dataset.sym);
      if (item) openDrawer(item);
    });
  });
}

function renderTable() {
  if (!state.lastResult) return;
  const query = $("searchInput").value.trim().toLowerCase();
  let rows = [...state.lastResult.results];

  if (query) {
    rows = rows.filter(
      (r) =>
        r.symbol.toLowerCase().includes(query) ||
        r.name.toLowerCase().includes(query) ||
        (r.sector || "").toLowerCase().includes(query)
    );
  }

  const key = state.sortKey;
  const mult = state.sortDir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    let av = a[key];
    let bv = b[key];
    if (key === "best_day") {
      av = a.best_day?.return ?? -Infinity;
      bv = b.best_day?.return ?? -Infinity;
    } else if (key === "worst_day") {
      av = a.worst_day?.return ?? Infinity;
      bv = b.worst_day?.return ?? Infinity;
    }
    if (typeof av === "string") return av.localeCompare(bv) * mult;
    return ((av ?? -Infinity) - (bv ?? -Infinity)) * mult;
  });

  // Update header sort indicators
  document.querySelectorAll("#resultsTable thead th").forEach((th) => {
    th.classList.remove("sorted-asc", "sorted-desc");
    if (th.dataset.sort === key) {
      th.classList.add(state.sortDir === "asc" ? "sorted-asc" : "sorted-desc");
    }
  });

  const tbody = $("resultsBody");
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="muted" style="text-align:center;padding:20px;">No stocks match your filter.</td></tr>`;
    return;
  }

  const isConsistency = Boolean(state.lastResult.consistency);
  if (isConsistency) {
    tbody.innerHTML = rows
      .map(
        (r) => `
        <tr data-sym="${r.symbol}">
          <td class="num muted">${r.rank}</td>
          <td>
            <div class="stock-cell">
              <span class="stock-sym">${r.symbol}</span>
              <span class="stock-name">${r.name}</span>
            </div>
          </td>
          <td><span class="sector-badge">${r.sector || "—"}</span></td>
          <td class="num pos-text" style="font-weight:700;">${r.win_count}/${r.total_days} <span class="muted" style="font-size:11px;">(${(r.win_rate * 100).toFixed(0)}%)</span></td>
          <td class="num muted">${(r.baseline_win_rate * 100).toFixed(1)}%</td>
          <td class="num ${retClass(r.win_rate_lift)}" style="font-weight:600;">${fmtPct(r.win_rate_lift)}</td>
          <td class="num" style="font-weight:700;">${fmtPVal(r.p_value)}</td>
          <td class="num ${retClass(r.total_return)}">${fmtPct(r.total_return)}</td>
          <td class="num ${retClass(r.vs_benchmark)}">${fmtPct(r.vs_benchmark)}</td>
        </tr>`
      )
      .join("");
  } else {
    tbody.innerHTML = rows
      .map(
        (r) => `
        <tr data-sym="${r.symbol}">
          <td class="num muted">${r.rank}</td>
          <td>
            <div class="stock-cell">
              <span class="stock-sym">${r.symbol}</span>
              <span class="stock-name">${r.name}</span>
            </div>
          </td>
          <td><span class="sector-badge">${r.sector || "—"}</span></td>
          <td class="num ${retClass(r.total_return)}" style="font-weight:700;">${fmtPct(r.total_return)}</td>
          <td class="num ${retClass(r.avg_return)}">${fmtPct(r.avg_return)}</td>
          <td class="num">${r.win_count}/${r.total_days}</td>
          <td class="num ${retClass(r.vs_benchmark)}">${fmtPct(r.vs_benchmark)}</td>
          <td class="num pos-text">${fmtPct(r.best_day?.return)} <span class="muted" style="font-size:11px;">${r.best_day?.date?.slice(5) || ""}</span></td>
          <td class="num neg-text">${fmtPct(r.worst_day?.return)} <span class="muted" style="font-size:11px;">${r.worst_day?.date?.slice(5) || ""}</span></td>
        </tr>`
      )
      .join("");
  }

  tbody.querySelectorAll("tr[data-sym]").forEach((tr) => {
    tr.addEventListener("click", () => {
      const item = state.lastResult.results.find((x) => x.symbol === tr.dataset.sym);
      if (item) openDrawer(item);
    });
  });
}

function openDrawer(item) {
  const isMultiDay = state.lastResult?.period && state.lastResult.period !== "day";
  $("drawerTitle").textContent = `${item.symbol} — ${item.name}`;
  $("drawerSub").textContent = `${item.sector}${item.sub_industry ? " • " + item.sub_industry : ""}`;
  $("drawerBreakdownHeading").textContent = isMultiDay ? "Period-by-Period Breakdown" : "Day-by-Day Breakdown";
  $("drawerDateCol").textContent = isMultiDay ? "Period" : "Date";

  const hasBaseline = item.baseline_win_rate !== undefined && item.baseline_win_rate !== null;
  $("drawerStats").innerHTML = `
    <div class="mini-stat"><div class="k">Total Return</div><div class="v ${retClass(item.total_return)}">${fmtPct(item.total_return)}</div></div>
    <div class="mini-stat"><div class="k">vs SPY</div><div class="v ${retClass(item.vs_benchmark)}">${fmtPct(item.vs_benchmark)}</div></div>
    <div class="mini-stat"><div class="k">${isMultiDay ? "Avg / Period" : "Avg Daily"}</div><div class="v ${retClass(item.avg_return)}">${fmtPct(item.avg_return)}</div></div>
    <div class="mini-stat"><div class="k">${item.up_mode === "beat_spy" ? "Beat SPY" : (isMultiDay ? "Positive Periods" : "Positive Days")}</div><div class="v">${item.win_count} / ${item.total_days}</div></div>
    ${hasBaseline ? `
      <div class="mini-stat"><div class="k">Baseline Win %</div><div class="v">${(item.baseline_win_rate * 100).toFixed(1)}% <span class="muted" style="font-size:11px;">(${item.baseline_sample_count})</span></div></div>
      <div class="mini-stat"><div class="k">Binomial p-value</div><div class="v">${fmtPVal(item.p_value)}</div></div>
      <div class="mini-stat"><div class="k">Win-Rate Lift</div><div class="v ${retClass(item.win_rate_lift)}">${fmtPct(item.win_rate_lift)}</div></div>
      <div class="mini-stat"><div class="k">Return Lift</div><div class="v ${retClass(item.return_lift)}">${fmtPct(item.return_lift)}</div></div>
    ` : ""}
  `;

  $("drawerTableBody").innerHTML = item.per_date
    .map(
      (d) => {
        let labelHtml = `<span class="mono">${d.trading_date}</span>`;
        if (isMultiDay && d.start_date) {
          labelHtml = `<span class="mono">${d.start_date} → ${d.trading_date}</span><br><span class="muted" style="font-size:10.5px;">anchor ${d.requested_date} • ${d.trading_days_count || ""} trading days</span>`;
        } else if (d.trading_date !== d.requested_date) {
          labelHtml = `<span class="mono">${d.trading_date}</span><br><span class="muted" style="font-size:10.5px;">req ${d.requested_date}</span>`;
        }
        return `
      <tr>
        <td>${labelHtml}</td>
        <td class="num muted">${fmtPrice(d.prev_close)}</td>
        <td class="num">${fmtPrice(d.close)}</td>
        <td class="num ${retClass(d.return)}" style="font-weight:700;">${fmtPct(d.return)}</td>
      </tr>`;
      }
    )
    .join("");

  $("drawerBackdrop").classList.remove("hidden");
  $("detailDrawer").classList.remove("hidden");
}

function closeDrawer() {
  $("drawerBackdrop").classList.add("hidden");
  $("detailDrawer").classList.add("hidden");
}

function exportCsv() {
  if (!state.lastResult) return;
  const rows = state.lastResult.results;
  const headers = [
    "rank",
    "symbol",
    "name",
    "sector",
    "total_return_pct",
    "avg_return_pct",
    "win_count",
    "total_days",
    "vs_spy_pct",
    "best_day_date",
    "best_day_pct",
    "worst_day_date",
    "worst_day_pct",
  ];
  const lines = [headers.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.rank,
        r.symbol,
        `"${(r.name || "").replace(/"/g, '""')}"`,
        `"${(r.sector || "").replace(/"/g, '""')}"`,
        (r.total_return * 100).toFixed(4),
        (r.avg_return * 100).toFixed(4),
        r.win_count,
        r.total_days,
        r.vs_benchmark !== null ? (r.vs_benchmark * 100).toFixed(4) : "",
        r.best_day?.date || "",
        r.best_day?.return !== undefined ? (r.best_day.return * 100).toFixed(4) : "",
        r.worst_day?.date || "",
        r.worst_day?.return !== undefined ? (r.worst_day.return * 100).toFixed(4) : "",
      ].join(",")
    );
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `sp500_top_${state.lastResult.top_n}_${state.lastResult.dates.length}dates.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// Event bindings
document.addEventListener("DOMContentLoaded", () => {
  // Nav tabs
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Default preset dates loaded so user can immediately click Analyze
  state.dates = PRESETS.recent5();
  renderChips();

  // Date controls
  $("addDateBtn").addEventListener("click", () => {
    const val = $("dateInput").value;
    if (val) {
      addDate(val);
      $("dateInput").value = "";
    }
  });
  $("dateInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("addDateBtn").click();
    }
  });

  $("togglePasteBtn").addEventListener("click", () => {
    $("pasteArea").classList.toggle("hidden");
  });
  $("cancelPasteBtn").addEventListener("click", () => {
    $("pasteArea").classList.add("hidden");
  });
  $("replacePasteBtn").addEventListener("click", () => {
    applyPastedDates(true);
  });
  $("applyPasteBtn").addEventListener("click", () => {
    applyPastedDates(false);
  });

  $("clearDatesBtn").addEventListener("click", () => {
    state.dates = [];
    renderChips();
    markResultsStale();
  });

  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const fn = PRESETS[btn.dataset.preset];
      if (fn) {
        state.dates = fn();
        renderChips();
        markResultsStale();
      }
    });
  });

  $("runAnalyzeBtn").addEventListener("click", runAnalysis);
  $("periodSelect").addEventListener("change", updatePeriodHint);
  $("anchorSelect").addEventListener("change", updatePeriodHint);
  $("searchInput").addEventListener("input", renderTable);
  $("exportCsvBtn").addEventListener("click", exportCsv);

  // Sortable table headers
  bindTableHeaderSort();

  // Drawer
  $("closeDrawerBtn").addEventListener("click", closeDrawer);
  $("drawerBackdrop").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDrawer();
  });

  // Cache buttons
  $("refreshConstituentsBtn").addEventListener("click", async () => {
    const btn = $("refreshConstituentsBtn");
    btn.disabled = true;
    btn.textContent = "Refreshing…";
    try {
      await fetchJSON("/api/cache/refresh-constituents", { method: "POST" });
      await loadCacheStats();
      await loadMetricsAndSectors();
    } catch (err) {
      alert("Refresh failed: " + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "Refresh S&P 500 List";
    }
  });

  $("clearCacheBtn").addEventListener("click", async () => {
    if (!confirm("Clear all cached stock prices? S&P 500 constituent list will be kept.")) return;
    await fetchJSON("/api/cache/clear", { method: "POST" });
    loadCacheStats();
  });

  // Initial load
  loadMetricsAndSectors();
  loadCacheStats();
});
