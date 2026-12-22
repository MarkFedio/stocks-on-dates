from __future__ import annotations

import math
import threading
import time
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable

import pandas as pd
import requests
import yfinance as yf
import yfinance.shared as yf_shared
from bs4 import BeautifulSoup

try:
    from yfinance.exceptions import YFRateLimitError
except ImportError:  # pragma: no cover
    YFRateLimitError = type("YFRateLimitError", (Exception,), {})

from app import cache
from app.config import (
    BATCH_PAUSE_SECONDS,
    BENCHMARK_SYMBOL,
    CONSTITUENT_TTL_DAYS,
    DATE_LOOKAHEAD_DAYS,
    DATE_LOOKBACK_DAYS,
    DOWNLOAD_BATCH_SIZE,
    FALLBACK_SP500_CSV_URL,
    HTTP_USER_AGENT,
    PERIOD_DAYS,
    RETRY_BACKOFF_SECONDS,
    WIKIPEDIA_SP500_URL,
)

ProgressCallback = Callable[[str, float, dict[str, Any] | None], None]

_yf_errors_lock = threading.Lock()


class RateLimitExceededError(RuntimeError):
    """Raised when Yahoo Finance rate limits persist after exponential backoff retries."""


_NO_DATA_PATTERNS = (
    "no price data found",
    "no data found",
    "possibly delisted",
    "data doesn't exist for startdate",
    "symbol may be delisted",
    "no timezone found",
    "period 'max' is invalid",
    "doesn't exist for start date",
)

_RETRYABLE_PATTERNS = (
    "too many requests",
    "429",
    "rate limit",
    "yfratelimiterror",
    "timeout",
    "timed out",
    "connection",
    "503",
    "502",
    "500",
    "bad gateway",
    "service unavailable",
    "temporarily unavailable",
)


def _classify_yf_error(message: str) -> str:
    """Classify a yfinance error string as 'no_data' (pre-IPO/delisted) or 'retryable' (429/transient)."""
    low = (message or "").lower()
    if any(p in low for p in _RETRYABLE_PATTERNS):
        return "retryable"
    if any(p in low for p in _NO_DATA_PATTERNS):
        return "no_data"
    # Unknown errors are treated conservatively as retryable so we never silently cache a bad result.
    return "retryable"


def _normalize_ticker(symbol: str) -> str:
    return symbol.strip().upper().replace(".", "-")


def _safe_float(val: Any) -> float | None:
    if val is None:
        return None
    try:
        f = float(val)
        return None if math.isnan(f) or math.isinf(f) else f
    except (TypeError, ValueError):
        return None


def _is_stale(iso_ts: str | None, ttl_days: int) -> bool:
    if not iso_ts:
        return True
    try:
        dt = datetime.fromisoformat(iso_ts)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return datetime.now(timezone.utc) - dt > timedelta(days=ttl_days)
    except ValueError:
        return True


def _fetch_constituents_from_wikipedia() -> list[dict[str, str]]:
    resp = requests.get(
        WIKIPEDIA_SP500_URL,
        headers={"User-Agent": HTTP_USER_AGENT},
        timeout=20,
    )
    resp.raise_for_status()
    soup = BeautifulSoup(resp.text, "html.parser")
    table = soup.find("table", {"id": "constituents"}) or soup.find("table", {"class": "wikitable"})
    if table is None:
        raise ValueError("Could not locate S&P 500 constituents table on Wikipedia page.")

    header_cells = [th.get_text(strip=True) for th in table.find_all("tr")[0].find_all(["th", "td"])]
    col_idx = {name: i for i, name in enumerate(header_cells)}

    rows: list[dict[str, str]] = []
    for tr in table.find_all("tr")[1:]:
        cells = tr.find_all("td")
        if len(cells) < 2:
            continue
        raw_sym = cells[col_idx.get("Symbol", 0)].get_text(strip=True)
        if not raw_sym:
            continue
        name_i = col_idx.get("Security", 1)
        sec_i = col_idx.get("GICS Sector", 2)
        sub_i = col_idx.get("GICS Sub-Industry", 3)
        rows.append(
            {
                "symbol": _normalize_ticker(raw_sym),
                "name": cells[name_i].get_text(strip=True) if name_i < len(cells) else raw_sym,
                "sector": cells[sec_i].get_text(strip=True) if sec_i < len(cells) else "",
                "sub_industry": cells[sub_i].get_text(strip=True) if sub_i < len(cells) else "",
            }
        )
    if len(rows) < 400:
        raise ValueError(f"Unexpectedly few S&P 500 rows parsed: {len(rows)}")
    return rows


def _fetch_constituents_from_csv_fallback() -> list[dict[str, str]]:
    import csv
    from io import StringIO

    resp = requests.get(
        FALLBACK_SP500_CSV_URL,
        headers={"User-Agent": HTTP_USER_AGENT},
        timeout=20,
    )
    resp.raise_for_status()
    reader = csv.DictReader(StringIO(resp.text))
    rows: list[dict[str, str]] = []
    for rec in reader:
        raw_sym = (rec.get("Symbol") or "").strip()
        if not raw_sym:
            continue
        rows.append(
            {
                "symbol": _normalize_ticker(raw_sym),
                "name": (rec.get("Security") or rec.get("Name") or raw_sym).strip(),
                "sector": (rec.get("GICS Sector") or rec.get("Sector") or "").strip(),
                "sub_industry": (rec.get("GICS Sub-Industry") or "").strip(),
            }
        )
    if len(rows) < 400:
        raise ValueError(f"Unexpectedly few S&P 500 CSV rows parsed: {len(rows)}")
    return rows


def refresh_sp500_constituents(force: bool = False) -> list[dict[str, Any]]:
    """Fetch S&P 500 constituents (Wikipedia primary, GitHub CSV fallback) and cache in SQLite."""
    existing = cache.get_constituents()
    updated_at = cache.get_constituents_updated_at()
    if existing and not force and not _is_stale(updated_at, CONSTITUENT_TTL_DAYS):
        return existing

    errors: list[str] = []
    for fetcher in (_fetch_constituents_from_wikipedia, _fetch_constituents_from_csv_fallback):
        try:
            rows = fetcher()
            cache.save_constituents(rows)
            return cache.get_constituents()
        except Exception as exc:
            errors.append(f"{fetcher.__name__}: {exc}")

    if existing:
        return existing
    raise RuntimeError("Failed to fetch S&P 500 constituents: " + "; ".join(errors))


def _parse_date(date_str: str) -> date:
    return datetime.strptime(date_str, "%Y-%m-%d").date()


def compute_calendar_window(date_str: str, period: str = "day", anchor: str = "end") -> tuple[date, date]:
    """Compute inclusive (window_start, window_end) calendar dates for a requested date, period, and anchor."""
    d = _parse_date(date_str)
    if period == "day":
        return d, d

    span = PERIOD_DAYS.get(period, 0)
    if span <= 1:
        return d, d

    offset = span - 1
    if anchor == "start":
        return d, d + timedelta(days=offset)
    if anchor == "middle":
        before = offset // 2
        after = offset - before
        return d - timedelta(days=before), d + timedelta(days=after)
    # default: anchor == "end"
    return d - timedelta(days=offset), d


def _merge_period_windows(
    dates: list[str],
    period: str,
    anchor: str,
) -> list[tuple[date, date, list[tuple[str, date, date]]]]:
    """Merge nearby requested period windows to minimize yfinance API requests."""
    if not dates:
        return []
    items: list[tuple[date, date, str, date, date]] = []
    for ds in sorted(set(dates)):
        w_start, w_end = compute_calendar_window(ds, period, anchor)
        fetch_start = w_start - timedelta(days=DATE_LOOKBACK_DAYS)
        fetch_end = w_end + timedelta(days=DATE_LOOKAHEAD_DAYS)
        items.append((fetch_start, fetch_end, ds, w_start, w_end))

    items.sort(key=lambda x: x[0])
    merged: list[tuple[date, date, list[tuple[str, date, date]]]] = []
    cur_start, cur_end = items[0][0], items[0][1]
    cur_items = [(items[0][2], items[0][3], items[0][4])]

    for f_start, f_end, ds, w_start, w_end in items[1:]:
        if f_start <= cur_end + timedelta(days=5):
            cur_end = max(cur_end, f_end)
            cur_items.append((ds, w_start, w_end))
        else:
            merged.append((cur_start, cur_end, cur_items))
            cur_start, cur_end = f_start, f_end
            cur_items = [(ds, w_start, w_end)]
    merged.append((cur_start, cur_end, cur_items))
    return merged


def _extract_rows_from_df(
    df: pd.DataFrame,
    symbols: list[str],
) -> list[tuple[str, str, float | None, float | None, float | None, float | None, float | None]]:
    """Extract normalized OHLCV tuples from a yfinance download DataFrame."""
    rows: list[tuple[str, str, float | None, float | None, float | None, float | None, float | None]] = []
    if df is None or df.empty:
        return rows

    if len(symbols) == 1 and not isinstance(df.columns, pd.MultiIndex):
        sym = symbols[0]
        for idx, rec in df.iterrows():
            dt = pd.Timestamp(idx).strftime("%Y-%m-%d")
            c = _safe_float(rec.get("Close"))
            if c is None:
                continue
            rows.append(
                (
                    sym,
                    dt,
                    _safe_float(rec.get("Open")),
                    _safe_float(rec.get("High")),
                    _safe_float(rec.get("Low")),
                    c,
                    _safe_float(rec.get("Volume")),
                )
            )
        return rows

    # MultiIndex columns when group_by='ticker'
    top_level = set(df.columns.get_level_values(0))
    for sym in symbols:
        if sym not in top_level:
            continue
        sub = df[sym]
        if sub.empty or "Close" not in sub.columns:
            continue
        sub = sub.dropna(subset=["Close"])
        for idx, rec in sub.iterrows():
            c = _safe_float(rec.get("Close"))
            if c is None:
                continue
            dt = pd.Timestamp(idx).strftime("%Y-%m-%d")
            rows.append(
                (
                    sym,
                    dt,
                    _safe_float(rec.get("Open")),
                    _safe_float(rec.get("High")),
                    _safe_float(rec.get("Low")),
                    c,
                    _safe_float(rec.get("Volume")),
                )
            )
    return rows


def _download_chunk_checked(
    chunk: list[str],
    start_str: str,
    yf_end_str: str,
) -> tuple[pd.DataFrame, set[str], set[str]]:
    """Run one yfinance batch download and inspect yf.shared._ERRORS.

    Returns:
        (dataframe, clean_symbols, retryable_symbols)
    clean_symbols includes tickers that returned data OR legitimately had no data (e.g., pre-IPO).
    retryable_symbols includes tickers hit by 429 / rate limit / transient errors.
    """
    with _yf_errors_lock:
        if hasattr(yf_shared, "_ERRORS") and isinstance(yf_shared._ERRORS, dict):
            yf_shared._ERRORS.clear()

        try:
            df = yf.download(
                tickers=chunk,
                start=start_str,
                end=yf_end_str,
                auto_adjust=True,
                group_by="ticker",
                threads=True,
                progress=False,
            )
            errors = (
                dict(yf_shared._ERRORS)
                if hasattr(yf_shared, "_ERRORS") and isinstance(yf_shared._ERRORS, dict)
                else {}
            )
        except YFRateLimitError:
            return pd.DataFrame(), set(), set(chunk)
        except Exception as exc:
            if _classify_yf_error(str(exc)) == "retryable":
                return pd.DataFrame(), set(), set(chunk)
            return pd.DataFrame(), set(chunk), set()

    clean: set[str] = set()
    retryable: set[str] = set()

    # Check which symbols actually appeared with non-empty Close rows
    rows = _extract_rows_from_df(df, chunk) if df is not None and not df.empty else []
    symbols_with_rows = {r[0] for r in rows}

    # Silent empty response with no recorded errors often signals Yahoo throttling
    if not rows and not errors:
        return pd.DataFrame(), set(), set(chunk)

    for sym in chunk:
        err_msg = errors.get(sym)
        if err_msg:
            if _classify_yf_error(str(err_msg)) == "retryable":
                retryable.add(sym)
            else:
                # Legitimately no data for that historical window (e.g. pre-IPO)
                clean.add(sym)
        elif sym in symbols_with_rows:
            clean.add(sym)
        else:
            # Symbol wasn't in rows AND wasn't in _ERRORS:
            # If the batch mostly succeeded, treat as legitimately absent; otherwise retry.
            if len(symbols_with_rows) >= max(1, len(chunk) // 2):
                clean.add(sym)
            else:
                retryable.add(sym)

    return df, clean, retryable


def _fetch_range_resumable(
    all_symbols: list[str],
    start_str: str,
    end_str: str,
    progress_cb: ProgressCallback | None = None,
    progress_base: float = 0.05,
    progress_span: float = 0.85,
    label: str | None = None,
    dates_saved: int = 0,
    dates_total: int = 0,
) -> tuple[int, bool]:
    """Download all missing symbols for [start_str, end_str] with per-symbol resumability.

    Saves successful prices and marks clean symbols in `symbol_fetch_ranges` after EVERY batch.
    Raises RateLimitExceededError if rate limiting persists after exponential backoff.

    Returns:
        (covered_symbol_count, downloaded_anything)
    """
    missing = cache.get_missing_symbols_for_range(all_symbols, start_str, end_str)
    already_done = len(all_symbols) - len(missing)
    if not missing:
        return already_done, False

    range_label = label or f"{start_str} to {end_str}"
    yf_end_str = (_parse_date(end_str) + timedelta(days=1)).strftime("%Y-%m-%d")

    chunks = [
        missing[i : i + DOWNLOAD_BATCH_SIZE]
        for i in range(0, len(missing), DOWNLOAD_BATCH_SIZE)
    ]
    total_to_fetch = len(missing)
    fetched_now = 0

    for c_idx, initial_chunk in enumerate(chunks):
        pending = list(initial_chunk)
        for attempt in range(len(RETRY_BACKOFF_SECONDS) + 1):
            frac = progress_base + progress_span * ((already_done + fetched_now) / max(len(all_symbols), 1))
            if progress_cb:
                retry_note = f" (retry {attempt}/{len(RETRY_BACKOFF_SECONDS)})" if attempt > 0 else ""
                progress_cb(
                    f"Downloading {range_label} — batch {c_idx + 1}/{len(chunks)} ({already_done + fetched_now}/{len(all_symbols)} tickers cached){retry_note}...",
                    frac,
                    {
                        "cached_symbols": already_done + fetched_now,
                        "total_symbols": len(all_symbols),
                        "batch": c_idx + 1,
                        "batches_total": len(chunks),
                    },
                )

            df, clean_syms, retry_syms = _download_chunk_checked(pending, start_str, yf_end_str)
            if df is not None and not df.empty:
                rows = _extract_rows_from_df(df, list(clean_syms))
                cache.upsert_daily_prices(rows)
            if clean_syms:
                cache.mark_symbols_fetched(sorted(clean_syms), start_str, end_str)
                fetched_now += len(clean_syms)

            if not retry_syms:
                pending = []
                break

            pending = sorted(retry_syms)
            if attempt < len(RETRY_BACKOFF_SECONDS):
                wait_s = RETRY_BACKOFF_SECONDS[attempt]
                if progress_cb:
                    progress_cb(
                        f"Yahoo Finance rate limit hit on {len(pending)} tickers — waiting {int(wait_s)}s before retrying ({already_done + fetched_now}/{len(all_symbols)} saved)...",
                        frac,
                        {"waiting_seconds": int(wait_s), "retrying_symbols": len(pending)},
                    )
                time.sleep(wait_s)

        if pending:
            saved_total = already_done + fetched_now
            remaining = len(all_symbols) - saved_total
            date_note = f" ({dates_saved}/{dates_total} dates completed)" if dates_total > 0 else ""
            raise RateLimitExceededError(
                f"Saved {saved_total}/{len(all_symbols)} tickers for {range_label}{date_note} "
                f"before Yahoo Finance rate-limited requests ({remaining} remaining). "
                "Try again in a minute to resume from where it stopped."
            )

        if c_idx < len(chunks) - 1 and BATCH_PAUSE_SECONDS > 0:
            time.sleep(BATCH_PAUSE_SECONDS)

    return already_done + fetched_now, True


def _download_batch_with_retry(
    chunk: list[str],
    start_str: str,
    end_str: str,
    max_retries: int = 3,
) -> pd.DataFrame:
    """Download a batch of tickers from yfinance with retry/backoff for rate limiting."""
    for attempt in range(max_retries):
        df, _, retry_syms = _download_chunk_checked(chunk, start_str, end_str)
        if not retry_syms:
            return df
        if attempt < max_retries - 1:
            wait_s = RETRY_BACKOFF_SECONDS[min(attempt, len(RETRY_BACKOFF_SECONDS) - 1)]
            time.sleep(wait_s)
    return pd.DataFrame()


def ensure_periods_cached(
    requested_dates: list[str],
    period: str = "day",
    anchor: str = "end",
    progress_cb: ProgressCallback | None = None,
) -> dict[str, dict[str, Any]]:
    """Ensure all requested dates/periods and their baseline prior closes are cached in SQLite.

    Returns a mapping of requested_date -> resolved period metadata dict containing:
    requested_date, period, anchor, window_start, window_end,
    base_trading_date, start_trading_date, end_trading_date,
    trading_days_count, symbol_count, is_exact_match.
    """
    if progress_cb:
        progress_cb("Loading S&P 500 constituent list...", 0.03, None)

    constituents = refresh_sp500_constituents(force=False)
    all_symbols = [c["symbol"] for c in constituents]
    if BENCHMARK_SYMBOL not in all_symbols:
        all_symbols = [BENCHMARK_SYMBOL] + all_symbols

    unique_dates = sorted(set(requested_dates))
    resolved: dict[str, dict[str, Any]] = {}
    missing_dates: list[str] = []

    for ds in unique_dates:
        if period == "day":
            meta = cache.get_date_meta(ds)
            if meta and meta.get("is_complete"):
                resolved[ds] = {
                    "requested_date": ds,
                    "period": "day",
                    "anchor": "end",
                    "window_start": ds,
                    "window_end": ds,
                    "base_trading_date": meta["prev_trading_date"],
                    "start_trading_date": meta["trading_date"],
                    "end_trading_date": meta["trading_date"],
                    "trading_days_count": 1,
                    "symbol_count": meta["symbol_count"],
                    "is_exact_match": meta["is_exact_match"],
                }
            else:
                missing_dates.append(ds)
        else:
            pmeta = cache.get_period_meta(ds, period, anchor)
            if pmeta and pmeta.get("is_complete"):
                resolved[ds] = pmeta
            else:
                missing_dates.append(ds)

    if not missing_dates:
        if progress_cb:
            progress_cb("All dates served from local SQLite cache.", 1.0, {"cache_hit": True})
        return resolved

    windows = _merge_period_windows(missing_dates, period, anchor)

    # Collapse 3+ separate missing windows into one contiguous span so each ticker
    # is fetched once (e.g. ~504 tickers across 12 eclipse dates instead of 12×504).
    used_single_span = False
    if len(windows) >= 3:
        all_items = [item for _, _, items in windows for item in items]
        span_start = min(w[0] for w in windows)
        span_end = max(w[1] for w in windows)
        windows = [(span_start, span_end, all_items)]
        used_single_span = True

    total_windows = len(windows)
    for w_idx, (w_start, w_end, w_items) in enumerate(windows):
        start_str = w_start.strftime("%Y-%m-%d")
        end_str = w_end.strftime("%Y-%m-%d")
        yf_end_str = (w_end + timedelta(days=1)).strftime("%Y-%m-%d")
        label_dates = (
            f"{start_str} to {end_str}"
            if used_single_span
            else ", ".join(item[0] for item in w_items)
        )

        # Download only symbols not yet cleanly cached for [start_str, end_str].
        # Raises RateLimitExceededError cleanly if throttling persists after backoff.
        p_base = 0.05 + 0.85 * (w_idx / max(total_windows, 1))
        p_span = 0.85 / max(total_windows, 1)
        covered_count, _ = _fetch_range_resumable(
            all_symbols=all_symbols,
            start_str=start_str,
            end_str=end_str,
            progress_cb=progress_cb,
            progress_base=p_base,
            progress_span=p_span,
            label=label_dates,
            dates_saved=len(resolved),
            dates_total=len(unique_dates),
        )

        is_window_complete = len(cache.get_missing_symbols_for_range(all_symbols, start_str, end_str)) == 0
        if used_single_span and is_window_complete:
            cache.save_baseline_range(start_str, end_str, covered_count, is_complete=True)

        # Resolve each missing date/period in this window using benchmark trading calendar
        spy_dates = cache.get_available_dates_for_symbol(BENCHMARK_SYMBOL, start_str, yf_end_str)
        if not spy_dates:
            spy_dates = cache.get_available_dates_for_symbol("AAPL", start_str, yf_end_str)
        if not spy_dates:
            solo_df, solo_clean, _ = _download_chunk_checked([BENCHMARK_SYMBOL], start_str, yf_end_str)
            if solo_df is not None and not solo_df.empty:
                cache.upsert_daily_prices(_extract_rows_from_df(solo_df, [BENCHMARK_SYMBOL]))
            if BENCHMARK_SYMBOL in solo_clean:
                cache.mark_symbols_fetched([BENCHMARK_SYMBOL], start_str, end_str)
            spy_dates = cache.get_available_dates_for_symbol(BENCHMARK_SYMBOL, start_str, yf_end_str)

        for ds, cal_start, cal_end in w_items:
            cal_start_str = cal_start.strftime("%Y-%m-%d")
            cal_end_str = cal_end.strftime("%Y-%m-%d")

            win_lo = (cal_start - timedelta(days=DATE_LOOKBACK_DAYS)).strftime("%Y-%m-%d")
            win_hi = (cal_end + timedelta(days=DATE_LOOKAHEAD_DAYS)).strftime("%Y-%m-%d")
            local_dates = [d for d in spy_dates if win_lo <= d <= win_hi] or spy_dates

            eligible_end = [d for d in local_dates if d <= cal_end_str]
            if not eligible_end:
                if local_dates:
                    end_trading = local_dates[0]
                else:
                    raise RuntimeError(
                        f"No market trading data found around {ds}. Please verify the date is not in the future or too far in the past."
                    )
            else:
                end_trading = eligible_end[-1]

            if period == "day":
                end_idx = local_dates.index(end_trading)
                if end_idx == 0:
                    raise RuntimeError(
                        f"Could not find prior trading day before {end_trading} to calculate total return."
                    )
                base_trading = local_dates[end_idx - 1]
                start_trading = end_trading
                trading_days_count = 1
                is_exact = end_trading == ds
            else:
                in_window = [d for d in local_dates if cal_start_str <= d <= end_trading]
                if in_window:
                    start_trading = in_window[0]
                    trading_days_count = len(in_window)
                else:
                    start_trading = end_trading
                    trading_days_count = 1
                start_idx = local_dates.index(start_trading)
                if start_idx == 0:
                    raise RuntimeError(
                        f"Could not find prior trading day before {start_trading} to calculate period return."
                    )
                base_trading = local_dates[start_idx - 1]
                is_exact = (start_trading == cal_start_str) and (end_trading == cal_end_str)

            prices = cache.get_prices_for_dates([base_trading, end_trading])
            sym_count = 0
            for sym in all_symbols:
                if sym == BENCHMARK_SYMBOL:
                    continue
                if (sym, base_trading) in prices and (sym, end_trading) in prices:
                    sym_count += 1

            if period == "day":
                cache.save_date_meta(
                    requested_date=ds,
                    trading_date=end_trading,
                    prev_trading_date=base_trading,
                    symbol_count=sym_count,
                    is_exact_match=is_exact,
                    is_complete=is_window_complete,
                )
            else:
                cache.save_period_meta(
                    requested_date=ds,
                    period=period,
                    anchor=anchor,
                    window_start=cal_start_str,
                    window_end=cal_end_str,
                    base_trading_date=base_trading,
                    start_trading_date=start_trading,
                    end_trading_date=end_trading,
                    trading_days_count=trading_days_count,
                    symbol_count=sym_count,
                    is_exact_match=is_exact,
                    is_complete=is_window_complete,
                )

            resolved[ds] = {
                "requested_date": ds,
                "period": period,
                "anchor": anchor,
                "window_start": cal_start_str,
                "window_end": cal_end_str,
                "base_trading_date": base_trading,
                "start_trading_date": start_trading,
                "end_trading_date": end_trading,
                "trading_days_count": trading_days_count,
                "symbol_count": sym_count,
                "is_exact_match": 1 if is_exact else 0,
            }

    if progress_cb:
        progress_cb("Computing aggregate rankings...", 0.96, None)

    return resolved


def ensure_dates_cached(
    requested_dates: list[str],
    progress_cb: ProgressCallback | None = None,
) -> dict[str, dict[str, Any]]:
    """Backwards-compatible wrapper for single-day caching."""
    return ensure_periods_cached(requested_dates, period="day", anchor="end", progress_cb=progress_cb)


def compute_baseline_range(
    event_start_str: str,
    event_end_str: str,
    min_days: int = 365,
) -> tuple[str, str]:
    """Compute baseline date span [start, end] covering all events, padded to >= min_days if needed."""
    start_d = _parse_date(event_start_str) - timedelta(days=DATE_LOOKBACK_DAYS)
    end_d = _parse_date(event_end_str)
    today = date.today()
    if end_d > today:
        end_d = today

    span = (end_d - start_d).days
    if span < min_days:
        deficit = min_days - span
        # Prefer padding backward so we stay safely in the past
        pad_back = deficit
        pad_fwd = 0
        if end_d + timedelta(days=15) <= today:
            pad_fwd = min(deficit // 2, (today - end_d).days)
            pad_back = deficit - pad_fwd
        start_d = start_d - timedelta(days=pad_back)
        end_d = end_d + timedelta(days=pad_fwd)

    return start_d.strftime("%Y-%m-%d"), end_d.strftime("%Y-%m-%d")


def ensure_baseline_range_cached(
    start_str: str,
    end_str: str,
    progress_cb: ProgressCallback | None = None,
) -> bool:
    """Ensure the contiguous baseline price range [start_str, end_str] is cached in SQLite.

    Returns True if already completely cached, False if newly downloaded.
    """
    if cache.has_covering_baseline_range(start_str, end_str):
        if progress_cb:
            progress_cb("Baseline range served from local SQLite cache.", 0.92, {"baseline_cache_hit": True})
        return True

    constituents = refresh_sp500_constituents(force=False)
    all_symbols = [c["symbol"] for c in constituents]
    if BENCHMARK_SYMBOL not in all_symbols:
        all_symbols = [BENCHMARK_SYMBOL] + all_symbols

    covered_count, downloaded_any = _fetch_range_resumable(
        all_symbols=all_symbols,
        start_str=start_str,
        end_str=end_str,
        progress_cb=progress_cb,
        progress_base=0.25,
        progress_span=0.65,
        label=f"baseline {start_str} to {end_str}",
    )

    missing_after = cache.get_missing_symbols_for_range(all_symbols, start_str, end_str)
    if not missing_after:
        cache.save_baseline_range(start_str, end_str, covered_count, is_complete=True)
    return not downloaded_any
