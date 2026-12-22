from __future__ import annotations

import json
import math
import re
import statistics
import threading
import uuid
from datetime import datetime
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app import cache
from app.config import ANCHOR_LABELS, BENCHMARK_SYMBOL, PERIOD_DAYS, PERIOD_LABELS, STATIC_DIR
from app.data_fetcher import (
    RateLimitExceededError,
    compute_baseline_range,
    ensure_baseline_range_cached,
    ensure_periods_cached,
    refresh_sp500_constituents,
)
from app.metrics import (
    aggregate_stock_performance,
    binomial_upper_tail,
    get_metric,
    list_metrics,
)

app = FastAPI(title="S&P 500 Date Analyzer", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# In-memory job tracker for background fetches with live progress
_jobs: dict[str, dict[str, Any]] = {}
_jobs_lock = threading.Lock()


@app.on_event("startup")
def on_startup() -> None:
    cache.init_db()


class AnalyzeRequest(BaseModel):
    dates: list[str] = Field(..., min_length=1, max_length=60)
    top_n: int = Field(default=10, ge=1, le=500)
    metric: str = Field(default="total_return")
    sector: str | None = Field(default=None)
    direction: str = Field(default="best")  # "best" or "worst"
    min_days_present: int = Field(default=0, ge=0)
    period: str = Field(default="day")  # "day", "week", "month", "quarter"
    anchor: str = Field(default="end")  # "end", "start", "middle"
    min_win_rate: float = Field(default=1.0, ge=0.0, le=1.0)
    up_mode: str = Field(default="absolute")  # "absolute" or "beat_spy"


_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _validate_dates(raw_dates: list[str]) -> list[str]:
    cleaned: list[str] = []
    seen: set[str] = set()
    for d in raw_dates:
        ds = d.strip()
        if not ds:
            continue
        if not _DATE_RE.match(ds):
            raise HTTPException(status_code=400, detail=f"Invalid date format '{ds}'. Use YYYY-MM-DD.")
        try:
            datetime.strptime(ds, "%Y-%m-%d")
        except ValueError:
            raise HTTPException(status_code=400, detail=f"Invalid calendar date '{ds}'.")
        if ds not in seen:
            seen.add(ds)
            cleaned.append(ds)
    if not cleaned:
        raise HTTPException(status_code=400, detail="Please provide at least one valid date.")
    return sorted(cleaned)


def _overlaps_any(start_d: str, end_d: str, intervals: list[tuple[str, str]]) -> bool:
    for iv_start, iv_end in intervals:
        if start_d <= iv_end and end_d >= iv_start:
            return True
    return False


def _compute_analysis(
    dates: list[str],
    top_n: int,
    metric_id: str,
    sector: str | None,
    direction: str,
    min_days_present: int,
    period: str = "day",
    anchor: str = "end",
    min_win_rate: float = 1.0,
    up_mode: str = "absolute",
    progress_cb=None,
) -> dict[str, Any]:
    metric_def = get_metric(metric_id)
    if not metric_def.enabled:
        raise ValueError(f"Metric '{metric_id}' is not enabled yet.")

    date_meta_map = ensure_periods_cached(
        dates, period=period, anchor=anchor, progress_cb=progress_cb
    )
    constituents = cache.get_constituents()
    constituent_map = {c["symbol"]: c for c in constituents}

    # Collect all trading dates and baseline prior trading dates needed
    needed_dates: set[str] = set()
    ordered_date_info: list[dict[str, Any]] = []
    for ds in dates:
        m = date_meta_map[ds]
        needed_dates.add(m["end_trading_date"])
        needed_dates.add(m["base_trading_date"])
        ordered_date_info.append(
            {
                "requested_date": ds,
                "period": period,
                "anchor": anchor,
                "window_start": m["window_start"],
                "window_end": m["window_end"],
                "start_trading_date": m["start_trading_date"],
                "trading_date": m["end_trading_date"],
                "prev_trading_date": m["base_trading_date"],
                "trading_days_count": m["trading_days_count"],
                "is_exact_match": bool(m["is_exact_match"]),
                "symbol_count": m["symbol_count"],
            }
        )

    prices = cache.get_prices_for_dates(sorted(needed_dates))

    def build_day_entries(symbol: str) -> list[dict[str, Any]]:
        entries: list[dict[str, Any]] = []
        for info in ordered_date_info:
            cur = prices.get((symbol, info["trading_date"]))
            prev = prices.get((symbol, info["prev_trading_date"]))
            if cur and prev and prev["close"] and prev["close"] > 0 and cur["close"] is not None:
                ret = (cur["close"] - prev["close"]) / prev["close"]
                entries.append(
                    {
                        "requested_date": info["requested_date"],
                        "start_date": info["start_trading_date"],
                        "trading_date": info["trading_date"],
                        "prev_date": info["prev_trading_date"],
                        "trading_days_count": info["trading_days_count"],
                        "prev_close": prev["close"],
                        "open": cur["open"],
                        "close": cur["close"],
                        "volume": cur["volume"],
                        "return": ret,
                    }
                )
            else:
                entries.append(
                    {
                        "requested_date": info["requested_date"],
                        "start_date": info["start_trading_date"],
                        "trading_date": info["trading_date"],
                        "prev_date": info["prev_trading_date"],
                        "trading_days_count": info["trading_days_count"],
                        "prev_close": prev["close"] if prev else None,
                        "open": cur["open"] if cur else None,
                        "close": cur["close"] if cur else None,
                        "volume": cur["volume"] if cur else None,
                        "return": None,
                    }
                )
        return entries

    # Benchmark (SPY) aggregate on the exact same dates
    benchmark_entries = build_day_entries(BENCHMARK_SYMBOL)
    benchmark = aggregate_stock_performance(
        BENCHMARK_SYMBOL,
        {"name": "SPDR S&P 500 ETF Trust", "sector": "Benchmark", "sub_industry": "Index ETF"},
        benchmark_entries,
    )

    sector_filter = sector.strip() if sector and sector.strip() and sector.strip().lower() != "all" else None
    required_days = min_days_present if min_days_present > 0 else len(ordered_date_info)

    # Optional baseline computation for Event Consistency metric
    consistency_meta: dict[str, Any] | None = None
    prices_by_sym: dict[str, list[tuple[str, float]]] | None = None
    spy_close_map: dict[str, float] = {}
    event_intervals: list[tuple[str, str]] = []
    step_days = 1
    spy_event_ret_by_date: dict[str, float | None] = {}

    if benchmark:
        for d in benchmark["per_date"]:
            spy_event_ret_by_date[d["trading_date"]] = d["return"]

    if metric_id == "event_consistency":
        ev_start = min(info["start_trading_date"] for info in ordered_date_info)
        ev_end = max(info["trading_date"] for info in ordered_date_info)
        b_start, b_end = compute_baseline_range(ev_start, ev_end, min_days=365)
        baseline_cache_hit = ensure_baseline_range_cached(b_start, b_end, progress_cb=progress_cb)
        if progress_cb:
            progress_cb("Computing non-event baseline win rates & p-values...", 0.94, None)
        prices_by_sym = cache.get_prices_in_range(b_start, b_end)
        spy_series = prices_by_sym.get(BENCHMARK_SYMBOL, [])
        spy_close_map = {dt: c for dt, c in spy_series}
        event_intervals = [(info["start_trading_date"], info["trading_date"]) for info in ordered_date_info]
        if period == "day":
            step_days = 1
        else:
            counts = [info["trading_days_count"] for info in ordered_date_info if info["trading_days_count"] > 0]
            step_days = max(1, int(round(statistics.median(counts)))) if counts else 5

        consistency_meta = {
            "up_mode": up_mode,
            "min_win_rate": min_win_rate,
            "baseline_start": b_start,
            "baseline_end": b_end,
            "baseline_step_days": step_days,
            "baseline_cache_hit": baseline_cache_hit,
            "total_universe_evaluated": 0,
            "actual_matches": 0,
            "expected_random_matches": 0.0,
            "avg_baseline_win_rate": None,
        }

    results: list[dict[str, Any]] = []
    universe_returns: list[float] = []
    baseline_win_rates: list[float] = []
    expected_random_sum = 0.0
    evaluated_count = 0

    for sym, meta in constituent_map.items():
        if sector_filter and meta.get("sector") != sector_filter:
            continue
        entries = build_day_entries(sym)
        agg = aggregate_stock_performance(sym, meta, entries)
        if not agg:
            continue
        if agg["total_days"] < required_days:
            continue

        evaluated_count += 1
        universe_returns.append(agg["total_return"])

        if metric_id == "event_consistency" and prices_by_sym is not None:
            # Event wins under chosen definition ("absolute" vs "beat_spy")
            valid_entries = [d for d in entries if d["return"] is not None]
            if up_mode == "beat_spy":
                event_wins = sum(
                    1
                    for d in valid_entries
                    if (spy_r := spy_event_ret_by_date.get(d["trading_date"])) is not None and d["return"] > spy_r
                )
            else:
                event_wins = sum(1 for d in valid_entries if d["return"] > 0)

            n_events = len(valid_entries)
            event_win_rate = event_wins / n_events if n_events else 0.0

            # Compute stock's non-event baseline win rate & average return
            series = prices_by_sym.get(sym, [])
            b_wins = 0
            b_total = 0
            b_rets_sum = 0.0
            for i in range(step_days, len(series)):
                base_dt, base_c = series[i - step_days]
                win_start_dt = series[i - step_days + 1][0]
                end_dt, end_c = series[i]
                if base_c is None or base_c <= 0 or end_c is None:
                    continue
                if _overlaps_any(win_start_dt, end_dt, event_intervals):
                    continue
                ret = (end_c - base_c) / base_c
                if up_mode == "beat_spy":
                    s_base = spy_close_map.get(base_dt)
                    s_end = spy_close_map.get(end_dt)
                    if s_base is None or s_base <= 0 or s_end is None:
                        continue
                    s_ret = (s_end - s_base) / s_base
                    is_win = ret > s_ret
                else:
                    is_win = ret > 0
                b_total += 1
                b_rets_sum += ret
                if is_win:
                    b_wins += 1

            b_win_rate = (b_wins / b_total) if b_total > 0 else 0.5
            b_avg_ret = (b_rets_sum / b_total) if b_total > 0 else None
            baseline_win_rates.append(b_win_rate)

            k_min = math.ceil(min_win_rate * n_events) if n_events > 0 else 0
            expected_random_sum += binomial_upper_tail(k_min, n_events, b_win_rate)
            p_val = binomial_upper_tail(event_wins, n_events, b_win_rate)
            lift = event_win_rate - b_win_rate

            # Store consistency fields (override win_count/win_rate to reflect chosen up_mode)
            agg["win_count"] = event_wins
            agg["win_rate"] = event_win_rate
            agg["baseline_win_rate"] = b_win_rate
            agg["baseline_sample_count"] = b_total
            agg["baseline_avg_return"] = b_avg_ret
            agg["win_rate_lift"] = lift
            agg["return_lift"] = (agg["avg_return"] - b_avg_ret) if b_avg_ret is not None else None
            agg["p_value"] = p_val
            agg["up_mode"] = up_mode

            # Apply consistency threshold filter
            if event_wins < k_min:
                continue

        results.append(agg)

    if metric_id == "event_consistency":
        # Sort by lowest p-value first, tie-break by highest win-rate lift then total return
        results.sort(
            key=lambda r: (r["p_value"], -r["win_rate_lift"], -r["total_return"]),
            reverse=(direction == "worst"),
        )
        if consistency_meta is not None:
            consistency_meta["total_universe_evaluated"] = evaluated_count
            consistency_meta["actual_matches"] = len(results)
            consistency_meta["expected_random_matches"] = round(expected_random_sum, 2)
            consistency_meta["avg_baseline_win_rate"] = (
                sum(baseline_win_rates) / len(baseline_win_rates) if baseline_win_rates else None
            )
    else:
        reverse = direction != "worst"
        results.sort(key=metric_def.sort_fn, reverse=reverse)

    top_results = results[:top_n]

    # Add rank & alpha vs benchmark
    bench_ret = benchmark["total_return"] if benchmark else None
    for idx, row in enumerate(top_results, start=1):
        row["rank"] = idx
        row["vs_benchmark"] = (row["total_return"] - bench_ret) if bench_ret is not None else None

    avg_universe = (sum(universe_returns) / len(universe_returns)) if universe_returns else None
    positive_count = sum(1 for r in universe_returns if r > 0)

    cache.add_query_history(
        json.dumps(dates), top_n, metric_id, sector_filter, period=period, anchor=anchor
    )

    return {
        "dates": ordered_date_info,
        "period": period,
        "period_label": PERIOD_LABELS.get(period, period),
        "anchor": anchor,
        "anchor_label": ANCHOR_LABELS.get(anchor, anchor),
        "consistency": consistency_meta,
        "metric": {
            "id": metric_def.id,
            "label": metric_def.label,
            "description": metric_def.description,
        },
        "top_n": top_n,
        "direction": direction,
        "sector": sector_filter or "All",
        "universe_count": evaluated_count,
        "positive_count": positive_count,
        "avg_universe_return": avg_universe,
        "benchmark": benchmark,
        "results": top_results,
    }


def _run_job(job_id: str, req: AnalyzeRequest, dates: list[str]) -> None:
    def progress_cb(message: str, progress: float, extra: dict[str, Any] | None = None) -> None:
        with _jobs_lock:
            job = _jobs.get(job_id)
            if job:
                job["message"] = message
                job["progress"] = round(progress, 3)
                if extra:
                    job["meta"] = extra

    try:
        data = _compute_analysis(
            dates=dates,
            top_n=req.top_n,
            metric_id=req.metric,
            sector=req.sector,
            direction=req.direction,
            min_days_present=req.min_days_present,
            period=req.period,
            anchor=req.anchor,
            min_win_rate=req.min_win_rate,
            up_mode=req.up_mode,
            progress_cb=progress_cb,
        )
        with _jobs_lock:
            _jobs[job_id]["status"] = "done"
            _jobs[job_id]["progress"] = 1.0
            _jobs[job_id]["message"] = "Analysis complete."
            _jobs[job_id]["result"] = data
    except RateLimitExceededError as exc:
        with _jobs_lock:
            _jobs[job_id]["status"] = "error"
            _jobs[job_id]["error_code"] = "rate_limited"
            _jobs[job_id]["error"] = str(exc)
            _jobs[job_id]["message"] = str(exc)
    except Exception as exc:
        with _jobs_lock:
            _jobs[job_id]["status"] = "error"
            _jobs[job_id]["error"] = str(exc)
            _jobs[job_id]["message"] = f"Error: {exc}"


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/metrics")
def api_metrics() -> dict[str, Any]:
    return {"metrics": list_metrics()}


@app.get("/api/sectors")
def api_sectors() -> dict[str, Any]:
    return {"sectors": cache.get_sectors()}


@app.post("/api/analyze")
def api_analyze(req: AnalyzeRequest) -> dict[str, Any]:
    dates = _validate_dates(req.dates)
    if req.period not in PERIOD_DAYS:
        raise HTTPException(status_code=400, detail=f"Invalid period '{req.period}'. Choose one of {list(PERIOD_DAYS.keys())}.")
    if req.anchor not in ANCHOR_LABELS:
        raise HTTPException(status_code=400, detail=f"Invalid anchor '{req.anchor}'. Choose one of {list(ANCHOR_LABELS.keys())}.")
    if req.up_mode not in ("absolute", "beat_spy"):
        raise HTTPException(status_code=400, detail="Invalid up_mode. Choose 'absolute' or 'beat_spy'.")
    try:
        get_metric(req.metric)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    # If every date/period (and baseline range if needed) is COMPLETELY cached, compute synchronously!
    if req.period == "day":
        all_cached = all(
            (m := cache.get_date_meta(ds)) is not None and bool(m.get("is_complete"))
            for ds in dates
        )
    else:
        all_cached = all(
            (m := cache.get_period_meta(ds, req.period, req.anchor)) is not None and bool(m.get("is_complete"))
            for ds in dates
        )

    baseline_ready = True
    if req.metric == "event_consistency":
        b_start, b_end = compute_baseline_range(dates[0], dates[-1], min_days=365)
        baseline_ready = cache.has_covering_baseline_range(b_start, b_end)

    if all_cached and baseline_ready and cache.get_constituents():
        try:
            data = _compute_analysis(
                dates=dates,
                top_n=req.top_n,
                metric_id=req.metric,
                sector=req.sector,
                direction=req.direction,
                min_days_present=req.min_days_present,
                period=req.period,
                anchor=req.anchor,
                min_win_rate=req.min_win_rate,
                up_mode=req.up_mode,
            )
            return {"status": "done", "cache_hit": True, "result": data}
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))

    job_id = str(uuid.uuid4())
    with _jobs_lock:
        _jobs[job_id] = {
            "job_id": job_id,
            "status": "running",
            "progress": 0.02,
            "message": "Starting market data fetch...",
            "result": None,
            "error": None,
            "meta": None,
        }

    t = threading.Thread(target=_run_job, args=(job_id, req, dates), daemon=True)
    t.start()
    return {"status": "running", "cache_hit": False, "job_id": job_id}


@app.get("/api/jobs/{job_id}")
def api_job_status(job_id: str) -> dict[str, Any]:
    with _jobs_lock:
        job = _jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job not found")
        return dict(job)


@app.get("/api/cache/stats")
def api_cache_stats() -> dict[str, Any]:
    return {
        "stats": cache.get_cache_stats(),
        "cached_dates": cache.get_all_cached_dates(),
    }


@app.post("/api/cache/refresh-constituents")
def api_refresh_constituents() -> dict[str, Any]:
    try:
        rows = refresh_sp500_constituents(force=True)
        return {"count": len(rows), "updated_at": cache.get_constituents_updated_at()}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.delete("/api/cache/dates/{requested_date}")
def api_delete_cached_date(requested_date: str) -> dict[str, str]:
    cache.delete_cached_date(requested_date)
    return {"deleted": requested_date}


@app.post("/api/cache/clear")
def api_clear_cache() -> dict[str, str]:
    cache.clear_price_cache()
    return {"status": "cleared"}


@app.get("/api/history")
def api_history() -> dict[str, Any]:
    rows = cache.get_query_history()
    for r in rows:
        try:
            r["dates"] = json.loads(r["dates_json"])
        except json.JSONDecodeError:
            r["dates"] = []
    return {"history": rows}


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def serve_index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")
