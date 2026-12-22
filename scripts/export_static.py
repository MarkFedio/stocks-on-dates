#!/usr/bin/env python3
"""Export yearly Float32Array price chunks (prices-YYYY.f32 + meta.json) for GitHub Pages.

Binary format (each `prices-YYYY.f32`):
  - Flat contiguous little-endian IEEE 754 float32 array.
  - Row-major by ticker: index = tickerIndex * year.numDates + dateIndexInYear.
  - Value is split- and dividend-adjusted close price (NaN if missing / pre-IPO).

Usage:
  # Export 2008..today from existing local SQLite cache (fast, offline):
  python scripts/export_static.py --from-year 2008 --out site/data

  # Incremental refresh from Yahoo Finance into SQLite first, then export (CI):
  python scripts/export_static.py --from-year 2008 --fetch --incremental --out site/data
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from app import cache
from app.config import BENCHMARK_SYMBOL
from app.data_fetcher import _fetch_range_resumable, ensure_baseline_range_cached, refresh_sp500_constituents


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


def _validate_year_chunk(year: int, num_tickers: int, num_dates: int, arr: np.ndarray, is_edge: bool) -> None:
    if num_tickers < 400:
        raise RuntimeError(f"Refusing to export {year}: only {num_tickers} tickers (expected >= 400).")
    min_dates = 1 if is_edge else 200
    if num_dates < min_dates:
        raise RuntimeError(f"Refusing to export {year}: only {num_dates} dates (expected >= {min_dates}).")
    finite_ratio = float(np.isfinite(arr).mean())
    min_finite = 0.50 if year < 2015 else 0.70
    if finite_ratio < min_finite:
        raise RuntimeError(
            f"Refusing to export {year}: only {finite_ratio * 100:.1f}% finite values (expected >= {min_finite * 100:.0f}%)."
        )


def export_snapshot(
    out_dir: Path,
    from_year: int = 2008,
    default_years_count: int = 5,
    fetch: bool = False,
    incremental: bool = False,
    delta_days: int = 14,
) -> dict:
    cache.init_db()

    end_d = date.today()
    start_str = f"{from_year}-01-01"
    end_str = end_d.strftime("%Y-%m-%d")

    if fetch:
        print("[export] Refreshing S&P 500 constituents...")
        constituents = refresh_sp500_constituents(force=True)
        all_symbols = sorted({c["symbol"] for c in constituents} | {BENCHMARK_SYMBOL})

        def _log_progress(msg: str, frac: float, _extra) -> None:
            print(f"  [{int(frac * 100):3d}%] {msg}")

        cached_max = _get_cached_max_date(start_str) if incremental else None
        if cached_max:
            delta_start_d = max(date(from_year, 1, 1), date.fromisoformat(cached_max) - timedelta(days=delta_days))
            delta_start_str = delta_start_d.strftime("%Y-%m-%d")
            print(
                f"[export] Incremental refresh: cached through {cached_max}. "
                f"Fetching delta {delta_start_str}..{end_str} ({len(all_symbols)} symbols)..."
            )
            ensure_baseline_range_cached(delta_start_str, end_str, progress_cb=_log_progress)

            new_missing = cache.get_missing_symbols_for_range(all_symbols, start_str, cached_max)
            if new_missing:
                print(f"[export] Backfilling {len(new_missing)} newly added symbols for {start_str}..{end_str}...")
                _fetch_range_resumable(
                    all_symbols=new_missing,
                    start_str=start_str,
                    end_str=end_str,
                    progress_cb=_log_progress,
                    label=f"new tickers {start_str} to {end_str}",
                )

            if not cache.get_missing_symbols_for_range(all_symbols, start_str, end_str):
                cache.save_baseline_range(start_str, end_str, len(all_symbols), is_complete=True)
        else:
            print(f"[export] Full refresh: ensuring {start_str}..{end_str} is cached ({len(all_symbols)} symbols)...")
            ensure_baseline_range_cached(start_str, end_str, progress_cb=_log_progress)
    else:
        constituents = cache.get_constituents()
        if not constituents:
            raise RuntimeError("No constituents in SQLite cache. Re-run with --fetch.")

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
    num_tickers = len(ordered_symbols)

    spy_dates = cache.get_available_dates_for_symbol(BENCHMARK_SYMBOL, start_str, end_str)
    if not spy_dates:
        raise RuntimeError(f"No {BENCHMARK_SYMBOL} trading dates found between {start_str} and {end_str}.")

    dates_by_year: dict[int, list[str]] = defaultdict(list)
    for ds in spy_dates:
        dates_by_year[int(ds[:4])].append(ds)

    sorted_years = sorted(dates_by_year.keys())
    first_year, last_year = sorted_years[0], sorted_years[-1]

    out_dir.mkdir(parents=True, exist_ok=True)
    # Clean up old monolithic prices.f32 if present
    old_mono = out_dir / "prices.f32"
    if old_mono.exists():
        old_mono.unlink()

    conn = cache.get_connection()
    year_entries: list[dict] = []
    total_bytes = 0

    for yr in sorted_years:
        yr_dates = dates_by_year[yr]
        yr_date_to_idx = {d: i for i, d in enumerate(yr_dates)}
        yr_num_dates = len(yr_dates)
        arr = np.full((num_tickers, yr_num_dates), np.nan, dtype="<f4")

        cur = conn.execute(
            """
            SELECT symbol, date, close
            FROM daily_prices
            WHERE date >= ? AND date <= ? AND close IS NOT NULL
            """,
            (yr_dates[0], yr_dates[-1]),
        )
        for row in cur:
            ti = sym_to_idx.get(row["symbol"])
            di = yr_date_to_idx.get(row["date"])
            if ti is not None and di is not None:
                arr[ti, di] = row["close"]

        _validate_year_chunk(yr, num_tickers, yr_num_dates, arr, is_edge=(yr == first_year or yr == last_year))

        filename = f"prices-{yr}.f32"
        out_path = out_dir / filename
        arr.tofile(out_path)
        size_bytes = out_path.stat().st_size
        total_bytes += size_bytes

        year_entries.append(
            {
                "year": yr,
                "file": filename,
                "startDate": yr_dates[0],
                "endDate": yr_dates[-1],
                "numDates": yr_num_dates,
                "bytes": size_bytes,
                "dates": yr_dates,
            }
        )

    default_years = sorted_years[-default_years_count:] if len(sorted_years) >= default_years_count else sorted_years

    meta = {
        "version": 2,
        "layout": "yearly-ticker-major-f32-le",
        "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "startDate": spy_dates[0],
        "endDate": spy_dates[-1],
        "numTickers": num_tickers,
        "numDates": len(spy_dates),
        "benchmarkSymbol": BENCHMARK_SYMBOL,
        "benchmarkIndex": benchmark_idx,
        "defaultYears": default_years,
        "years": year_entries,
        "tickers": [ticker_map[s] for s in ordered_symbols],
    }

    meta_path = out_dir / "meta.json"
    meta_path.write_text(json.dumps(meta, separators=(",", ":")), encoding="utf-8")

    print(
        f"[export] Done! Exported {len(year_entries)} yearly chunks ({first_year}–{last_year}, "
        f"{total_bytes / (1024 * 1024):.2f} MB total raw) and {meta_path} ({meta_path.stat().st_size / 1024:.1f} KB). "
        f"Default startup years: {default_years}"
    )
    return meta


def main() -> None:
    parser = argparse.ArgumentParser(description="Export yearly Float32Array stock chunks for GitHub Pages.")
    parser.add_argument("--from-year", type=int, default=2008, help="First calendar year to include (default: 2008).")
    parser.add_argument("--default-years", type=int, default=5, help="Number of recent years loaded on startup (default: 5).")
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
        from_year=args.from_year,
        default_years_count=args.default_years,
        fetch=args.fetch,
        incremental=args.incremental,
        delta_days=args.delta_days,
    )


if __name__ == "__main__":
    main()
