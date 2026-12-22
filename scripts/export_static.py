#!/usr/bin/env python3
"""Export a compact 10-year static snapshot (prices.f32 + meta.json) for GitHub Pages.

Binary format (`prices.f32`):
  - Flat contiguous little-endian IEEE 754 float32 array.
  - Row-major by ticker: index = tickerIndex * numDates + dateIndex.
  - Value is split- and dividend-adjusted close price (NaN if missing / pre-IPO).

Usage:
  # Export from existing local SQLite cache (fast, no network needed):
  python scripts/export_static.py --years 10 --out site/data

  # Refresh from Yahoo Finance into SQLite first, then export (e.g. for CI or manual refresh):
  python scripts/export_static.py --years 10 --fetch --out site/data
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np

# Ensure repo root is on sys.path when executed as `python scripts/export_static.py`
REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from app import cache
from app.config import BENCHMARK_SYMBOL
from app.data_fetcher import ensure_baseline_range_cached, refresh_sp500_constituents


def _validate_snapshot(num_tickers: int, num_dates: int, arr: np.ndarray) -> None:
    if num_tickers < 400:
        raise RuntimeError(f"Refusing to export snapshot: only {num_tickers} tickers (expected >= 400).")
    if num_dates < 500:
        raise RuntimeError(f"Refusing to export snapshot: only {num_dates} trading dates (expected >= 500).")
    finite_ratio = float(np.isfinite(arr).mean())
    if finite_ratio < 0.70:
        raise RuntimeError(
            f"Refusing to export snapshot: only {finite_ratio * 100:.1f}% finite values (expected >= 70%)."
        )


def _get_cached_max_date(start_str: str) -> str | None:
    conn = cache.get_connection()
    row = conn.execute(
        """
        SELECT MAX(end_date) AS max_d FROM baseline_ranges
        WHERE start_date <= ? AND is_complete = 1
        """,
        (start_str,),
    ).fetchone()
    return row["max_d"] if row and row["max_d"] else None


def export_snapshot(
    out_dir: Path,
    years: int = 10,
    fetch: bool = False,
    incremental: bool = False,
    delta_days: int = 14,
) -> dict:
    cache.init_db()

    end_d = date.today()
    start_d = end_d - timedelta(days=int(round(years * 365.25)))
    start_str = start_d.strftime("%Y-%m-%d")
    end_str = end_d.strftime("%Y-%m-%d")

    if fetch:
        print("[export] Refreshing S&P 500 constituents...")
        constituents = refresh_sp500_constituents(force=True)
        all_symbols = sorted({c["symbol"] for c in constituents} | {BENCHMARK_SYMBOL})

        def _log_progress(msg: str, frac: float, _extra) -> None:
            print(f"  [{int(frac * 100):3d}%] {msg}")

        cached_max = _get_cached_max_date(start_str) if incremental else None
        if cached_max:
            delta_start_d = max(start_d, date.fromisoformat(cached_max) - timedelta(days=delta_days))
            delta_start_str = delta_start_d.strftime("%Y-%m-%d")
            print(
                f"[export] Incremental refresh: cached through {cached_max}. "
                f"Fetching delta {delta_start_str}..{end_str} ({len(all_symbols)} symbols)..."
            )
            ensure_baseline_range_cached(delta_start_str, end_str, progress_cb=_log_progress)

            # Backfill full 10-year history only for any newly added S&P 500 tickers
            new_missing = cache.get_missing_symbols_for_range(all_symbols, start_str, cached_max)
            if new_missing:
                print(f"[export] Backfilling {len(new_missing)} newly added symbols for {start_str}..{end_str}...")
                from app.data_fetcher import _fetch_range_resumable
                _fetch_range_resumable(
                    all_symbols=new_missing,
                    start_str=start_str,
                    end_str=end_str,
                    progress_cb=_log_progress,
                    label=f"new tickers {start_str} to {end_str}",
                )

            # Update baseline_ranges watermark so the next run picks up from today
            if not cache.get_missing_symbols_for_range(all_symbols, start_str, end_str):
                cache.save_baseline_range(start_str, end_str, len(all_symbols), is_complete=True)
        else:
            print(f"[export] Full refresh: ensuring {start_str}..{end_str} is cached ({len(constituents)} constituents + {BENCHMARK_SYMBOL})...")
            ensure_baseline_range_cached(start_str, end_str, progress_cb=_log_progress)
    else:
        constituents = cache.get_constituents()
        if not constituents:
            raise RuntimeError("No constituents in SQLite cache. Re-run with --fetch.")

    # Build ordered ticker list (sorted alphabetically, ensuring SPY is included)
    ticker_map: dict[str, dict[str, str]] = {}
    for c in constituents:
        ticker_map[c["symbol"]] = {
            "symbol": c["symbol"],
            "name": c.get("name", c["symbol"]),
            "sector": c.get("sector", ""),
            "subIndustry": c.get("sub_industry", ""),
        }
    if BENCHMARK_SYMBOL not in ticker_map:
        ticker_map[BENCHMARK_SYMBOL] = {
            "symbol": BENCHMARK_SYMBOL,
            "name": "SPDR S&P 500 ETF Trust",
            "sector": "Benchmark",
            "subIndustry": "Index ETF",
        }

    ordered_symbols = sorted(ticker_map.keys())
    sym_to_idx = {s: i for i, s in enumerate(ordered_symbols)}
    benchmark_idx = sym_to_idx[BENCHMARK_SYMBOL]

    # Use SPY's trading dates as the canonical trading calendar
    spy_dates = cache.get_available_dates_for_symbol(BENCHMARK_SYMBOL, start_str, end_str)
    if not spy_dates:
        raise RuntimeError(
            f"No {BENCHMARK_SYMBOL} trading dates found between {start_str} and {end_str}. Re-run with --fetch."
        )
    date_to_idx = {d: i for i, d in enumerate(spy_dates)}

    num_tickers = len(ordered_symbols)
    num_dates = len(spy_dates)
    arr = np.full((num_tickers, num_dates), np.nan, dtype="<f4")

    print(f"[export] Reading daily_prices for {spy_dates[0]} to {spy_dates[-1]} ({num_tickers} tickers × {num_dates} dates)...")
    conn = cache.get_connection()
    cur = conn.execute(
        """
        SELECT symbol, date, close
        FROM daily_prices
        WHERE date >= ? AND date <= ? AND close IS NOT NULL
        """,
        (spy_dates[0], spy_dates[-1]),
    )
    filled = 0
    for row in cur:
        ti = sym_to_idx.get(row["symbol"])
        di = date_to_idx.get(row["date"])
        if ti is not None and di is not None:
            arr[ti, di] = row["close"]
            filled += 1

    _validate_snapshot(num_tickers, num_dates, arr)

    out_dir.mkdir(parents=True, exist_ok=True)
    prices_path = out_dir / "prices.f32"
    meta_path = out_dir / "meta.json"

    arr.tofile(prices_path)

    meta = {
        "version": 1,
        "layout": "ticker-major-f32-le",
        "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "startDate": spy_dates[0],
        "endDate": spy_dates[-1],
        "numTickers": num_tickers,
        "numDates": num_dates,
        "benchmarkSymbol": BENCHMARK_SYMBOL,
        "benchmarkIndex": benchmark_idx,
        "dates": spy_dates,
        "tickers": [ticker_map[s] for s in ordered_symbols],
    }
    meta_path.write_text(json.dumps(meta, separators=(",", ":")), encoding="utf-8")

    raw_mb = prices_path.stat().st_size / (1024 * 1024)
    meta_kb = meta_path.stat().st_size / 1024
    print(
        f"[export] Done! Wrote {prices_path} ({raw_mb:.2f} MB, {filled:,}/{num_tickers * num_dates:,} cells filled) "
        f"and {meta_path} ({meta_kb:.1f} KB)."
    )
    return meta


def main() -> None:
    parser = argparse.ArgumentParser(description="Export static Float32Array stock snapshot for GitHub Pages.")
    parser.add_argument("--years", type=int, default=10, help="Number of trailing years to include (default: 10).")
    parser.add_argument("--out", type=Path, default=REPO_ROOT / "site" / "data", help="Output directory (default: site/data).")
    parser.add_argument("--fetch", action="store_true", help="Refresh constituents & prices via yfinance before exporting.")
    parser.add_argument(
        "--incremental",
        action="store_true",
        help="When --fetch is set and a cached SQLite baseline exists, only download the recent delta + any new tickers.",
    )
    parser.add_argument(
        "--delta-days",
        type=int,
        default=14,
        help="Overlap window in calendar days for incremental refreshes (default: 14).",
    )
    args = parser.parse_args()
    export_snapshot(
        args.out,
        years=args.years,
        fetch=args.fetch,
        incremental=args.incremental,
        delta_days=args.delta_days,
    )


if __name__ == "__main__":
    main()
