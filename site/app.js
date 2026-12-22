/* S&P 500 Date Analyzer — 100% Client-Side Static Engine */
const HISTORY_KEY = "sp500_date_analyzer_history_v1";
const PERIOD_SPANS = { day: 0, week: 7, month: 30, quarter: 90 };
const PERIOD_LABELS = {
  day: "Day (Single session)",
  week: "Week (7 calendar days)",
  month: "Month (30 calendar days)",
  quarter: "Quarter (90 calendar days)",
};
const ANCHOR_LABELS = {
  end: "Date is end of period",
  start: "Date is start of period",
  middle: "Date is middle of period",
};

const METRICS = {
  total_return: {
    id: "total_return",
    label: "Total Return (Compounded)",
    description: "Compounded close-to-close adjusted return across all selected dates: Π(1 + rᵢ) − 1.",
  },
  event_consistency: {
    id: "event_consistency",
    label: "Event Consistency (Up on All / Most Dates)",
    description: "Finds stocks that went up on all (or ≥ k/N) selected dates and ranks by lowest binomial p-value against each stock's non-event baseline win rate.",
  },
};

const state = {
  meta: null,
  yearMap: new Map(),      // year -> YearMeta from meta.json
  loadedYears: new Map(),  // year -> Float32Array [numTickers * yr.numDates]
  allDates: [],            // full sorted list of trading dates across all available years
  // Active contiguous view built from currently loaded years (rebuilt on demand when needed)
  activeYears: [],
  prices: null,            // Float32Array [numTickers * activeDates.length]
  activeDates: [],
  dates: [],
  lastResult: null,
  sortKey: "total_return",
  sortDir: "desc",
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

function fmtPVal(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  if (val < 0.0001) return "< 0.0001";
  if (val < 0.01) return val.toFixed(4);
  return val.toFixed(3);
}

function fmtBytes(bytes) {
  if (!bytes) return "0 KB";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function retClass(val) {
  if (val === null || val === undefined) return "";
  return val >= 0 ? "pos-text" : "neg-text";
}

function addDaysISO(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function diffDaysISO(a, b) {
  const [ya, ma, da] = a.split("-").map(Number);
  const [yb, mb, db] = b.split("-").map(Number);
  return Math.round((Date.UTC(yb, mb - 1, db) - Date.UTC(ya, ma - 1, da)) / 86400000);
}

// Binary search helpers over sorted YYYY-MM-DD array `meta.dates`
function lowerBound(arr, target) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(arr, target) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Log-gamma (Lanczos approximation) for numerically stable exact binomial p-values
function logGamma(z) {
  const p = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  z -= 1;
  let x = 0.99999999999980993;
  for (let i = 0; i < p.length; i++) x += p[i] / (z + i + 1);
  const t = z + p.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

function binomialUpperTail(k, n, p) {
  if (n <= 0 || k <= 0) return 1.0;
  if (k > n) return 0.0;
  if (p <= 0.0) return 0.0;
  if (p >= 1.0) return 1.0;
  const logN = logGamma(n + 1);
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);
  let total = 0.0;
  for (let i = k; i <= n; i++) {
    const logTerm = logN - logGamma(i + 1) - logGamma(n - i + 1) + i * logP + (n - i) * logQ;
    total += Math.exp(logTerm);
  }
  return Math.min(1.0, Math.max(0.0, total));
}

function getPrice(tickerIdx, dateIdx) {
  const val = state.prices[tickerIdx * state.activeDates.length + dateIdx];
  return Number.isFinite(val) ? val : null;
}

function computeCalendarWindow(dateStr, period, anchor) {
  if (period === "day") return [dateStr, dateStr];
  const span = PERIOD_SPANS[period] || 7;
  const offset = span - 1;
  if (anchor === "start") return [dateStr, addDaysISO(dateStr, offset)];
  if (anchor === "middle") {
    const before = Math.floor(offset / 2);
    const after = offset - before;
    return [addDaysISO(dateStr, -before), addDaysISO(dateStr, after)];
  }
  return [addDaysISO(dateStr, -offset), dateStr];
}

function resolvePeriods(requestedDates, period, anchor) {
  const allDates = state.activeDates;
  const out = [];
  const outOfRange = [];

  for (const ds of requestedDates) {
    const [wStart, wEnd] = computeCalendarWindow(ds, period, anchor);
    if (wEnd < allDates[0] || wStart > allDates[allDates.length - 1]) {
      outOfRange.push(ds);
      continue;
    }

    const endPos = upperBound(allDates, wEnd) - 1;
    if (endPos < 1) {
      outOfRange.push(ds);
      continue;
    }
    const endTrading = allDates[endPos];

    let startPos, basePos, tradingDaysCount, isExact;
    if (period === "day") {
      startPos = endPos;
      basePos = endPos - 1;
      tradingDaysCount = 1;
      isExact = endTrading === ds;
    } else {
      const firstInWin = lowerBound(allDates, wStart);
      startPos = firstInWin <= endPos ? firstInWin : endPos;
      basePos = startPos - 1;
      if (basePos < 0) {
        outOfRange.push(ds);
        continue;
      }
      tradingDaysCount = endPos - startPos + 1;
      isExact = allDates[startPos] === wStart && endTrading === wEnd;
    }

    out.push({
      requested_date: ds,
      period,
      anchor,
      window_start: wStart,
      window_end: wEnd,
      start_trading_date: allDates[startPos],
      trading_date: endTrading,
      prev_trading_date: allDates[basePos],
      start_idx: startPos,
      end_idx: endPos,
      base_idx: basePos,
      trading_days_count: tradingDaysCount,
      is_exact_match: isExact,
    });
  }

  return { resolved: out, outOfRange };
}

function aggregateStock(tickerIdx, resolvedPeriods) {
  const metaT = state.meta.tickers[tickerIdx];
  const entries = [];
  let compounded = 1.0;
  let sumRet = 0.0;
  let winCount = 0;
  let validDays = 0;
  let bestDay = null;
  let worstDay = null;

  for (const info of resolvedPeriods) {
    const prevC = getPrice(tickerIdx, info.base_idx);
    const curC = getPrice(tickerIdx, info.end_idx);
    if (prevC !== null && prevC > 0 && curC !== null) {
      const ret = (curC - prevC) / prevC;
      compounded *= 1.0 + ret;
      sumRet += ret;
      validDays += 1;
      if (ret > 0) winCount += 1;
      if (!bestDay || ret > bestDay.return) bestDay = { date: info.trading_date, return: ret };
      if (!worstDay || ret < worstDay.return) worstDay = { date: info.trading_date, return: ret };
      entries.push({
        requested_date: info.requested_date,
        start_date: info.start_trading_date,
        trading_date: info.trading_date,
        prev_date: info.prev_trading_date,
        trading_days_count: info.trading_days_count,
        prev_close: prevC,
        close: curC,
        return: ret,
      });
    } else {
      entries.push({
        requested_date: info.requested_date,
        start_date: info.start_trading_date,
        trading_date: info.trading_date,
        prev_date: info.prev_trading_date,
        trading_days_count: info.trading_days_count,
        prev_close: prevC,
        close: curC,
        return: null,
      });
    }
  }

  if (validDays === 0) return null;
  return {
    symbol: metaT.symbol,
    name: metaT.name,
    sector: metaT.sector,
    sub_industry: metaT.subIndustry || "",
    total_return: compounded - 1.0,
    avg_return: sumRet / validDays,
    sum_return: sumRet,
    win_count: winCount,
    total_days: validDays,
    win_rate: winCount / validDays,
    best_day: bestDay,
    worst_day: worstDay,
    per_date: entries,
  };
}

function overlapsAny(sIdx, eIdx, intervals) {
  for (let i = 0; i < intervals.length; i++) {
    const [a, b] = intervals[i];
    if (sIdx <= b && eIdx >= a) return true;
  }
  return false;
}

function computeAnalysis({ dates, topN, metricId, sector, direction, period, anchor, minWinRate, upMode }) {
  const t0 = performance.now();
  const { resolved, outOfRange } = resolvePeriods(dates, period, anchor);
  if (!resolved.length) {
    throw new Error(
      `None of the selected dates fall within this snapshot (${state.meta.startDate} to ${state.meta.endDate}).`
    );
  }

  const allDates = state.activeDates;
  const benchIdx = state.meta.benchmarkIndex;
  const benchmark = aggregateStock(benchIdx, resolved);
  const spyEventRetByDate = {};
  if (benchmark) {
    benchmark.per_date.forEach((d) => {
      spyEventRetByDate[d.trading_date] = d.return;
    });
  }

  const sectorFilter = sector && sector !== "All" ? sector : null;
  const requiredDays = resolved.length;
  const isConsistency = metricId === "event_consistency";

  let bStartIdx = 0;
  let bEndIdx = allDates.length - 1;
  let stepDays = 1;
  let eventIntervals = [];
  let consistencyMeta = null;

  if (isConsistency) {
    const evStartIdx = Math.min(...resolved.map((r) => r.start_idx));
    const evEndIdx = Math.max(...resolved.map((r) => r.end_idx));
    let bStartStr = allDates[Math.max(0, evStartIdx - 1)];
    let bEndStr = allDates[evEndIdx];

    const spanDays = diffDaysISO(bStartStr, bEndStr);
    if (spanDays < 365) {
      const deficit = 365 - spanDays;
      const latestDate = allDates[allDates.length - 1];
      const maxFwd = Math.max(0, diffDaysISO(bEndStr, latestDate));
      const padFwd = maxFwd >= 15 ? Math.min(Math.floor(deficit / 2), maxFwd) : 0;
      const padBack = deficit - padFwd;
      bStartStr = addDaysISO(bStartStr, -padBack);
      bEndStr = addDaysISO(bEndStr, padFwd);
    }

    bStartIdx = Math.max(0, lowerBound(allDates, bStartStr));
    bEndIdx = Math.min(allDates.length - 1, upperBound(allDates, bEndStr) - 1);

    if (period === "day") {
      stepDays = 1;
    } else {
      const counts = resolved.map((r) => r.trading_days_count).sort((a, b) => a - b);
      const mid = Math.floor(counts.length / 2);
      stepDays = Math.max(1, counts.length % 2 ? counts[mid] : Math.round((counts[mid - 1] + counts[mid]) / 2));
    }
    eventIntervals = resolved.map((r) => [r.start_idx, r.end_idx]);

    consistencyMeta = {
      up_mode: upMode,
      min_win_rate: minWinRate,
      baseline_start: allDates[bStartIdx],
      baseline_end: allDates[bEndIdx],
      baseline_step_days: stepDays,
      total_universe_evaluated: 0,
      actual_matches: 0,
      expected_random_matches: 0,
      avg_baseline_win_rate: null,
    };
  }

  const results = [];
  const universeReturns = [];
  const baselineWinRates = [];
  let expectedRandomSum = 0;
  let evaluatedCount = 0;
  const numDates = state.activeDates.length;
  const benchBaseOffset = benchIdx * numDates;

  for (let ti = 0; ti < state.meta.numTickers; ti++) {
    if (ti === benchIdx) continue;
    const tMeta = state.meta.tickers[ti];
    if (sectorFilter && tMeta.sector !== sectorFilter) continue;

    const agg = aggregateStock(ti, resolved);
    if (!agg || agg.total_days < requiredDays) continue;

    evaluatedCount += 1;
    universeReturns.push(agg.total_return);

    if (isConsistency) {
      let eventWins = 0;
      let nEvents = 0;
      for (const d of agg.per_date) {
        if (d.return === null) continue;
        nEvents += 1;
        if (upMode === "beat_spy") {
          const sRet = spyEventRetByDate[d.trading_date];
          if (sRet !== null && sRet !== undefined && d.return > sRet) eventWins += 1;
        } else if (d.return > 0) {
          eventWins += 1;
        }
      }

      const eventWinRate = nEvents > 0 ? eventWins / nEvents : 0;
      const baseOffset = ti * numDates;
      let bWins = 0;
      let bTotal = 0;
      let bRetSum = 0;

      for (let i = bStartIdx + stepDays; i <= bEndIdx; i++) {
        const baseC = state.prices[baseOffset + (i - stepDays)];
        const endC = state.prices[baseOffset + i];
        if (!Number.isFinite(baseC) || baseC <= 0 || !Number.isFinite(endC)) continue;
        if (overlapsAny(i - stepDays + 1, i, eventIntervals)) continue;

        const ret = (endC - baseC) / baseC;
        let isWin = false;
        if (upMode === "beat_spy") {
          const sb = state.prices[benchBaseOffset + (i - stepDays)];
          const se = state.prices[benchBaseOffset + i];
          if (!Number.isFinite(sb) || sb <= 0 || !Number.isFinite(se)) continue;
          isWin = ret > (se - sb) / sb;
        } else {
          isWin = ret > 0;
        }
        bTotal += 1;
        bRetSum += ret;
        if (isWin) bWins += 1;
      }

      const bWinRate = bTotal > 0 ? bWins / bTotal : 0.5;
      const bAvgRet = bTotal > 0 ? bRetSum / bTotal : null;
      baselineWinRates.push(bWinRate);

      const kMin = nEvents > 0 ? Math.ceil(minWinRate * nEvents) : 0;
      expectedRandomSum += binomialUpperTail(kMin, nEvents, bWinRate);
      const pVal = binomialUpperTail(eventWins, nEvents, bWinRate);
      const lift = eventWinRate - bWinRate;

      agg.win_count = eventWins;
      agg.win_rate = eventWinRate;
      agg.baseline_win_rate = bWinRate;
      agg.baseline_sample_count = bTotal;
      agg.baseline_avg_return = bAvgRet;
      agg.win_rate_lift = lift;
      agg.return_lift = bAvgRet !== null ? agg.avg_return - bAvgRet : null;
      agg.p_value = pVal;
      agg.up_mode = upMode;

      if (eventWins < kMin) continue;
    }

    results.push(agg);
  }

  if (isConsistency) {
    const mult = direction === "worst" ? -1 : 1;
    results.sort((a, b) => {
      if (a.p_value !== b.p_value) return (a.p_value - b.p_value) * mult;
      if (a.win_rate_lift !== b.win_rate_lift) return (b.win_rate_lift - a.win_rate_lift) * mult;
      return (b.total_return - a.total_return) * mult;
    });
    consistencyMeta.total_universe_evaluated = evaluatedCount;
    consistencyMeta.actual_matches = results.length;
    consistencyMeta.expected_random_matches = Number(expectedRandomSum.toFixed(2));
    consistencyMeta.avg_baseline_win_rate = baselineWinRates.length
      ? baselineWinRates.reduce((a, b) => a + b, 0) / baselineWinRates.length
      : null;
  } else {
    const mult = direction === "worst" ? 1 : -1;
    results.sort((a, b) => (a.total_return - b.total_return) * mult);
  }

  const topResults = results.slice(0, topN);
  const benchRet = benchmark ? benchmark.total_return : null;
  topResults.forEach((r, idx) => {
    r.rank = idx + 1;
    r.vs_benchmark = benchRet !== null ? r.total_return - benchRet : null;
  });

  const avgUniverse = universeReturns.length
    ? universeReturns.reduce((a, b) => a + b, 0) / universeReturns.length
    : null;
  const positiveCount = universeReturns.filter((r) => r > 0).length;

  saveHistory({
    dates,
    top_n: topN,
    metric: metricId,
    sector: sectorFilter || "All",
    period,
    anchor,
    created_at: new Date().toISOString(),
  });

  return {
    dates: resolved,
    outOfRange,
    period,
    period_label: PERIOD_LABELS[period] || period,
    anchor,
    anchor_label: ANCHOR_LABELS[anchor] || anchor,
    consistency: consistencyMeta,
    metric: METRICS[metricId],
    top_n: topN,
    direction,
    sector: sectorFilter || "All",
    universe_count: evaluatedCount,
    positive_count: positiveCount,
    avg_universe_return: avgUniverse,
    benchmark,
    results: topResults,
    elapsedMs: Math.round(performance.now() - t0),
  };
}

// LocalStorage History
function loadHistoryItems() {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
  } catch {
    return [];
  }
}

function saveHistory(entry) {
  const list = loadHistoryItems();
  list.unshift(entry);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 30)));
  } catch {
    // Ignore storage quota errors
  }
}

function renderHistory() {
  const list = $("historyList");
  const items = loadHistoryItems();
  if (!items.length) {
    list.innerHTML = `<p class="muted">No queries yet. Run an analysis from the Analyzer tab.</p>`;
    return;
  }
  list.innerHTML = items
    .map((h, i) => {
      const pLabel = h.period && h.period !== "day" ? ` • ${h.period} (${h.anchor || "end"})` : " • day";
      return `
        <div class="history-item">
          <div>
            <div class="history-dates">${h.dates.join(", ")}</div>
            <div class="history-meta">Top ${h.top_n}${pLabel} &bull; ${h.metric} &bull; Sector: ${h.sector || "All"} &bull; ${(h.created_at || "").replace("T", " ").slice(0, 16)} UTC</div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-rerun="${i}">Load &amp; Run</button>
        </div>`;
    })
    .join("");
  list.querySelectorAll("button[data-rerun]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const h = items[Number(btn.dataset.rerun)];
      state.dates = [...h.dates].sort();
      $("periodSelect").value = h.period || "day";
      $("anchorSelect").value = h.anchor || "end";
      $("topNInput").value = h.top_n;
      $("metricSelect").value = h.metric;
      $("sectorSelect").value = h.sector || "All";
      updateConsistencyVisibility();
      renderChips();
      switchTab("analyzer");
      runAnalysis();
    });
  });
}

// UI Helpers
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
  const sample = state.dates[0] || "2025-04-09";
  const [start, end] = computeCalendarWindow(sample, period, anchor);
  hint.textContent = `Example: ${sample} → ${start} to ${end} (${span} calendar days, close-to-close return).`;
}

function updateConsistencyVisibility() {
  const id = $("metricSelect").value;
  $("consistencyControls").classList.toggle("hidden", id !== "event_consistency");
  $("metricHint").textContent = METRICS[id]?.description || "";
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

function getPresetDates(name) {
  if (!state.meta) return [];
  const d = state.allDates;
  if (name === "recent5") return d.slice(-5);
  if (name === "fed2024") return ["2024-09-18", "2024-09-19", "2024-11-07", "2024-12-18"];
  if (name === "tariffs2025") return ["2025-04-03", "2025-04-04", "2025-04-09", "2025-04-10", "2025-05-12"];
  if (name === "eclipses") {
    return [
      "2008-08-01", "2009-07-22", "2010-07-11", "2012-11-13",
      "2015-03-20", "2016-03-09", "2017-08-21", "2019-07-02",
      "2020-12-14", "2021-12-04", "2024-04-08", "2026-08-12",
    ];
  }
  return [];
}

function switchTab(tabName) {
  document.querySelectorAll(".nav-tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.tab === tabName);
  });
  document.querySelectorAll(".view").forEach((v) => {
    v.classList.toggle("active", v.id === `view-${tabName}`);
  });
  if (tabName === "history") renderHistory();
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

function computeNeededYears(dates, period, anchor, metricId) {
  if (!state.meta || !dates.length) return [];
  let minStr = dates[0];
  let maxStr = dates[0];
  for (const ds of dates) {
    const [ws, we] = computeCalendarWindow(ds, period, anchor);
    // Include small buffer so prior trading day close is always available across Jan 1 boundary
    const lo = addDaysISO(ws, -10);
    const hi = addDaysISO(we, 4);
    if (lo < minStr) minStr = lo;
    if (hi > maxStr) maxStr = hi;
  }

  if (metricId === "event_consistency") {
    const span = diffDaysISO(minStr, maxStr);
    if (span < 365) {
      const deficit = 365 - span;
      minStr = addDaysISO(minStr, -deficit);
    }
  }

  const startYr = Number(minStr.slice(0, 4));
  const endYr = Number(maxStr.slice(0, 4));
  const needed = [];
  for (const y of state.meta.years) {
    if (y.year >= startYr && y.year <= endYr) needed.push(y.year);
  }
  return needed;
}

async function runAnalysis() {
  if (!state.meta) {
    showError("Snapshot is still loading. Please wait a moment.");
    return;
  }
  showError("");

  if ($("pasteInput").value.trim().length > 0 && !$("pasteArea").classList.contains("hidden")) {
    applyPastedDates(true);
  }
  if (!state.dates.length) {
    showError("Please add at least one date to analyze.");
    return;
  }

  const period = $("periodSelect").value || "day";
  const anchor = $("anchorSelect").value || "end";
  const metricId = $("metricSelect").value || "total_return";
  const neededYears = computeNeededYears(state.dates, period, anchor, metricId);
  const missingYears = neededYears.filter((yr) => !state.loadedYears.has(yr));

  if (missingYears.length > 0) {
    $("runAnalyzeBtn").disabled = true;
    $("loadingBanner").classList.remove("hidden");
    $("loadingMessage").textContent = `Lazy-loading historical data for ${missingYears.join(", ")}…`;
    $("loadingFill").style.width = "30%";
    try {
      await ensureYearsLoaded(missingYears);
    } catch (err) {
      $("loadingBanner").classList.add("hidden");
      $("runAnalyzeBtn").disabled = false;
      showError(`Failed to load historical year data: ${err.message}`);
      return;
    }
    $("loadingBanner").classList.add("hidden");
    $("runAnalyzeBtn").disabled = false;
  }

  rebuildActiveMatrix();

  try {
    const result = computeAnalysis({
      dates: state.dates,
      topN: Number($("topNInput").value) || 15,
      metricId,
      sector: $("sectorSelect").value || "All",
      direction: $("directionSelect").value || "best",
      period,
      anchor,
      minWinRate: parseFloat($("minWinRateSelect").value || "1.0"),
      upMode: $("upModeSelect").value || "absolute",
    });
    renderResults(result);
  } catch (err) {
    showError(err.message);
  }
}

function renderResults(data) {
  state.lastResult = data;
  const isConsistency = Boolean(data.consistency);
  state.sortKey = isConsistency ? "p_value" : "total_return";
  state.sortDir = isConsistency
    ? (data.direction === "worst" ? "desc" : "asc")
    : (data.direction === "worst" ? "asc" : "desc");

  $("emptyState").classList.add("hidden");
  $("resultsSection").classList.remove("hidden");

  const isMultiDay = data.period && data.period !== "day";
  const notice = $("dateNotice");
  delete notice.dataset.staleShown;

  const parts = [];
  if (data.outOfRange?.length) {
    parts.push(`Skipped out-of-range dates (snapshot covers ${state.meta.startDate}–${state.meta.endDate}): ${data.outOfRange.join(", ")}`);
  }
  if (isMultiDay) {
    const details = data.dates
      .map((d) => `${d.requested_date} → ${d.start_trading_date} to ${d.trading_date} (${d.trading_days_count}d)`)
      .join(" • ");
    parts.push(`${data.period_label} (${data.anchor_label}): ${details}`);
  } else {
    const snapped = data.dates.filter((d) => !d.is_exact_match);
    if (snapped.length) {
      parts.push(`Non-trading dates snapped to prior session: ${snapped.map((d) => `${d.requested_date} → ${d.trading_date}`).join(", ")}`);
    }
  }
  if (parts.length) {
    notice.textContent = parts.join(" | ");
    notice.classList.remove("hidden");
  } else {
    notice.classList.add("hidden");
  }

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
      `Baseline: <span class="mono">${c.baseline_start}</span> to <span class="mono">${c.baseline_end}</span> (avg ${avgBase}, step ${c.baseline_step_days}d)`;
    cBanner.classList.remove("hidden");
  } else {
    cBanner.classList.add("hidden");
  }

  $("kpiDates").textContent = isMultiDay ? `${data.dates.length} ${data.period}s` : data.dates.length;
  $("kpiComputeTime").textContent = `Computed in ${data.elapsedMs} ms in browser`;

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
  const hasBaseline = item.baseline_win_rate !== undefined && item.baseline_win_rate !== null;

  $("drawerTitle").textContent = `${item.symbol} — ${item.name}`;
  $("drawerSub").textContent = `${item.sector}${item.sub_industry ? " • " + item.sub_industry : ""}`;
  $("drawerBreakdownHeading").textContent = isMultiDay ? "Period-by-Period Breakdown" : "Day-by-Day Breakdown";
  $("drawerDateCol").textContent = isMultiDay ? "Period" : "Date";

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
    .map((d) => {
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
    })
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
  const isCons = Boolean(state.lastResult.consistency);
  const headers = [
    "rank", "symbol", "name", "sector", "total_return_pct", "avg_return_pct",
    "win_count", "total_days", "vs_spy_pct",
    ...(isCons ? ["baseline_win_rate_pct", "win_rate_lift_pct", "p_value"] : ["best_day_date", "best_day_pct", "worst_day_date", "worst_day_pct"]),
  ];
  const lines = [headers.join(",")];
  for (const r of rows) {
    const base = [
      r.rank,
      r.symbol,
      `"${(r.name || "").replace(/"/g, '""')}"`,
      `"${(r.sector || "").replace(/"/g, '""')}"`,
      (r.total_return * 100).toFixed(4),
      (r.avg_return * 100).toFixed(4),
      r.win_count,
      r.total_days,
      r.vs_benchmark !== null ? (r.vs_benchmark * 100).toFixed(4) : "",
    ];
    if (isCons) {
      base.push(
        (r.baseline_win_rate * 100).toFixed(2),
        (r.win_rate_lift * 100).toFixed(2),
        r.p_value.toExponential(4)
      );
    } else {
      base.push(
        r.best_day?.date || "",
        r.best_day?.return !== undefined ? (r.best_day.return * 100).toFixed(4) : "",
        r.worst_day?.date || "",
        r.worst_day?.return !== undefined ? (r.worst_day.return * 100).toFixed(4) : ""
      );
    }
    lines.push(base.join(","));
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `sp500_top_${state.lastResult.top_n}_${state.lastResult.dates.length}dates.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

const YEARS_CACHE_NAME = "sp500-date-analyzer-years-v1";

async function fetchYearChunk(yearInfo, meta) {
  const currentYear = Number((meta.endDate || "").slice(0, 4));
  // Past completed years are immutable across weekly deploys!
  const isImmutable = yearInfo.year < currentYear;
  const cacheVersion = isImmutable ? "immutable" : (meta.updatedAt || meta.endDate);
  const versionKey = `./data/${yearInfo.file}?v=${encodeURIComponent(cacheVersion)}`;
  const expectedBytes = meta.numTickers * yearInfo.numDates * 4;

  if ("caches" in window) {
    try {
      const yCache = await caches.open(YEARS_CACHE_NAME);
      const cached = await yCache.match(versionKey);
      if (cached) {
        const cachedBuf = await cached.arrayBuffer();
        if (cachedBuf.byteLength === expectedBytes) {
          return { arr: new Float32Array(cachedBuf), fromCache: true };
        }
        await yCache.delete(versionKey);
      }

      const netRes = await fetch(versionKey);
      if (!netRes.ok) throw new Error(`Failed to load ${yearInfo.file} (${netRes.status})`);
      const cloneForCache = netRes.clone();
      const buf = await netRes.arrayBuffer();
      if (buf.byteLength !== expectedBytes) {
        throw new Error(`Unexpected ${yearInfo.file} size (${buf.byteLength} vs ${expectedBytes}).`);
      }

      // If this is the active/current year, evict previous versions of it
      if (!isImmutable) {
        const keys = await yCache.keys();
        const prefix = `/data/${yearInfo.file}?`;
        await Promise.all(
          keys
            .filter((req) => req.url.includes(prefix) || req.url.endsWith(yearInfo.file))
            .map((req) => yCache.delete(req))
        );
      }
      await yCache.put(versionKey, cloneForCache);
      return { arr: new Float32Array(buf), fromCache: false };
    } catch (cacheErr) {
      console.warn(`CacheStorage fallback for ${yearInfo.file}:`, cacheErr);
    }
  }

  const res = await fetch(`./data/${yearInfo.file}`);
  if (!res.ok) throw new Error(`Failed to load ${yearInfo.file} (${res.status})`);
  const buf = await res.arrayBuffer();
  if (buf.byteLength !== expectedBytes) {
    throw new Error(`Unexpected ${yearInfo.file} size (${buf.byteLength} vs ${expectedBytes}).`);
  }
  return { arr: new Float32Array(buf), fromCache: false };
}

async function ensureYearsLoaded(years) {
  const missing = years.filter((yr) => state.yearMap.has(yr) && !state.loadedYears.has(yr));
  if (!missing.length) return { loaded: 0, cacheHits: 0 };

  let cacheHits = 0;
  let done = 0;
  await Promise.all(
    missing.map(async (yr) => {
      const info = state.yearMap.get(yr);
      const { arr, fromCache } = await fetchYearChunk(info, state.meta);
      state.loadedYears.set(yr, arr);
      if (fromCache) cacheHits += 1;
      done += 1;
      const pct = 25 + Math.round((done / missing.length) * 70);
      $("loadingFill").style.width = `${pct}%`;
      $("loadingPct").textContent = `${done}/${missing.length} yrs`;
    })
  );
  return { loaded: missing.length, cacheHits };
}

function rebuildActiveMatrix() {
  const years = [...state.loadedYears.keys()].sort((a, b) => a - b);
  const numTickers = state.meta.numTickers;
  const activeDates = [];
  for (const yr of years) {
    const info = state.yearMap.get(yr);
    for (const d of info.dates) activeDates.push(d);
  }
  const totalCols = activeDates.length;
  const merged = new Float32Array(numTickers * totalCols);

  let colOffset = 0;
  for (const yr of years) {
    const info = state.yearMap.get(yr);
    const yrArr = state.loadedYears.get(yr);
    const cols = info.numDates;
    for (let ti = 0; ti < numTickers; ti++) {
      const srcStart = ti * cols;
      merged.set(yrArr.subarray(srcStart, srcStart + cols), ti * totalCols + colOffset);
    }
    colOffset += cols;
  }

  state.activeYears = years;
  state.activeDates = activeDates;
  state.prices = merged;

  const loadedBytes = years.reduce((s, yr) => s + (state.yearMap.get(yr)?.bytes || 0), 0);
  $("aboutSize").textContent = `${fmtBytes(loadedBytes)} (${years.length}/${state.meta.years.length} yrs)`;
}

async function loadSnapshot() {
  try {
    $("loadingMessage").textContent = "Checking snapshot metadata…";
    $("loadingFill").style.width = "15%";
    const metaRes = await fetch("./data/meta.json", { cache: "no-store" });
    if (!metaRes.ok) throw new Error(`Failed to load meta.json (${metaRes.status})`);
    const meta = await metaRes.json();

    state.meta = meta;
    state.yearMap = new Map(meta.years.map((y) => [y.year, y]));
    state.allDates = meta.years.flatMap((y) => y.dates);

    const startupYears = meta.defaultYears || meta.years.slice(-5).map((y) => y.year);
    $("loadingMessage").textContent = `Loading recent years (${startupYears[0]}–${startupYears[startupYears.length - 1]})…`;
    const { loaded, cacheHits } = await ensureYearsLoaded(startupYears);
    rebuildActiveMatrix();

    // Populate header & About tab
    const updatedShort = (meta.updatedAt || "").slice(0, 10);
    $("headerDot").className = "dot";
    $("headerSnapshotText").textContent = `${meta.startDate} → ${meta.endDate} • Updated ${updatedShort}`;
    $("headerSnapshotPill").title =
      `${cacheHits}/${loaded} startup year chunks loaded from browser cache. Older years (2008–${startupYears[0] - 1}) lazy-load on demand.`;

    $("aboutTickers").textContent = meta.numTickers.toLocaleString();
    $("aboutDates").textContent = meta.numDates.toLocaleString();
    $("aboutRange").textContent = `${meta.startDate} to ${meta.endDate}`;
    $("aboutUpdated").textContent = updatedShort || "—";

    // Populate date input bounds & sectors
    $("dateInput").min = meta.startDate;
    $("dateInput").max = meta.endDate;

    const sectors = [...new Set(meta.tickers.map((t) => t.sector).filter((s) => s && s !== "Benchmark"))].sort();
    $("sectorSelect").innerHTML =
      `<option value="All">All S&amp;P 500 Sectors</option>` +
      sectors.map((s) => `<option value="${s}">${s}</option>`).join("");

    $("loadingFill").style.width = "100%";
    $("loadingBanner").classList.add("hidden");
    $("runAnalyzeBtn").disabled = false;

    // Auto-populate and run a curated preset so visitors see live results right away
    state.dates = getPresetDates("recent5");
    renderChips();
    runAnalysis();
  } catch (err) {
    $("headerDot").className = "dot error";
    $("headerSnapshotText").textContent = "Snapshot failed to load";
    $("loadingBanner").classList.add("hidden");
    showError(`Could not load market data snapshot: ${err.message}`);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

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

  $("togglePasteBtn").addEventListener("click", () => $("pasteArea").classList.toggle("hidden"));
  $("cancelPasteBtn").addEventListener("click", () => $("pasteArea").classList.add("hidden"));
  $("replacePasteBtn").addEventListener("click", () => applyPastedDates(true));
  $("applyPasteBtn").addEventListener("click", () => applyPastedDates(false));
  $("clearDatesBtn").addEventListener("click", () => {
    state.dates = [];
    renderChips();
    markResultsStale();
  });

  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.dates = getPresetDates(btn.dataset.preset);
      renderChips();
      markResultsStale();
    });
  });

  $("periodSelect").addEventListener("change", () => {
    updatePeriodHint();
    markResultsStale();
  });
  $("anchorSelect").addEventListener("change", () => {
    updatePeriodHint();
    markResultsStale();
  });
  $("metricSelect").addEventListener("change", () => {
    updateConsistencyVisibility();
    markResultsStale();
  });
  $("runAnalyzeBtn").addEventListener("click", runAnalysis);
  $("searchInput").addEventListener("input", renderTable);
  $("exportCsvBtn").addEventListener("click", exportCsv);

  $("clearHistoryBtn").addEventListener("click", () => {
    localStorage.removeItem(HISTORY_KEY);
    renderHistory();
  });

  $("closeDrawerBtn").addEventListener("click", closeDrawer);
  $("drawerBackdrop").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDrawer();
  });

  renderChips();
  updateConsistencyVisibility();
  loadSnapshot();
});
