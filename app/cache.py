from __future__ import annotations

import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from app.config import DB_PATH

_local = threading.local()


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def get_connection(db_path: Path = DB_PATH) -> sqlite3.Connection:
    conn = getattr(_local, "conn", None)
    if conn is None:
        conn = sqlite3.connect(str(db_path), timeout=30.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        _local.conn = conn
    return conn


def init_db(db_path: Path = DB_PATH) -> None:
    conn = get_connection(db_path)
    with conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS constituents (
                symbol TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                sector TEXT NOT NULL DEFAULT '',
                sub_industry TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS daily_prices (
                symbol TEXT NOT NULL,
                date TEXT NOT NULL,
                open REAL,
                high REAL,
                low REAL,
                close REAL,
                volume REAL,
                fetched_at TEXT NOT NULL,
                PRIMARY KEY (symbol, date)
            );

            CREATE INDEX IF NOT EXISTS idx_daily_prices_date
                ON daily_prices(date);

            CREATE TABLE IF NOT EXISTS date_cache_meta (
                requested_date TEXT PRIMARY KEY,
                trading_date TEXT NOT NULL,
                prev_trading_date TEXT NOT NULL,
                symbol_count INTEGER NOT NULL,
                is_exact_match INTEGER NOT NULL DEFAULT 1,
                is_complete INTEGER NOT NULL DEFAULT 0,
                fetched_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS period_cache_meta (
                requested_date TEXT NOT NULL,
                period TEXT NOT NULL,
                anchor TEXT NOT NULL,
                window_start TEXT NOT NULL,
                window_end TEXT NOT NULL,
                base_trading_date TEXT NOT NULL,
                start_trading_date TEXT NOT NULL,
                end_trading_date TEXT NOT NULL,
                trading_days_count INTEGER NOT NULL,
                symbol_count INTEGER NOT NULL,
                is_exact_match INTEGER NOT NULL DEFAULT 1,
                is_complete INTEGER NOT NULL DEFAULT 0,
                fetched_at TEXT NOT NULL,
                PRIMARY KEY (requested_date, period, anchor)
            );

            CREATE TABLE IF NOT EXISTS baseline_ranges (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                start_date TEXT NOT NULL,
                end_date TEXT NOT NULL,
                symbol_count INTEGER NOT NULL,
                is_complete INTEGER NOT NULL DEFAULT 0,
                fetched_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS symbol_fetch_ranges (
                symbol TEXT NOT NULL,
                start_date TEXT NOT NULL,
                end_date TEXT NOT NULL,
                fetched_at TEXT NOT NULL,
                PRIMARY KEY (symbol, start_date, end_date)
            );

            CREATE INDEX IF NOT EXISTS idx_symbol_fetch_ranges_sym
                ON symbol_fetch_ranges(symbol);

            CREATE TABLE IF NOT EXISTS query_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dates_json TEXT NOT NULL,
                top_n INTEGER NOT NULL,
                metric TEXT NOT NULL,
                sector TEXT,
                period TEXT NOT NULL DEFAULT 'day',
                anchor TEXT NOT NULL DEFAULT 'end',
                created_at TEXT NOT NULL
            );
            """
        )
        # Safe migrations for existing databases
        for tbl in ("date_cache_meta", "period_cache_meta", "baseline_ranges"):
            tcols = {row["name"] for row in conn.execute(f"PRAGMA table_info({tbl})").fetchall()}
            if "is_complete" not in tcols:
                conn.execute(f"ALTER TABLE {tbl} ADD COLUMN is_complete INTEGER NOT NULL DEFAULT 0")

        cols = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(query_history)").fetchall()
        }
        if "period" not in cols:
            conn.execute("ALTER TABLE query_history ADD COLUMN period TEXT NOT NULL DEFAULT 'day'")
        if "anchor" not in cols:
            conn.execute("ALTER TABLE query_history ADD COLUMN anchor TEXT NOT NULL DEFAULT 'end'")


def save_constituents(rows: Iterable[dict[str, str]]) -> int:
    conn = get_connection()
    now = _utc_now()
    data = [
        (
            r["symbol"],
            r.get("name", r["symbol"]),
            r.get("sector", ""),
            r.get("sub_industry", ""),
            now,
        )
        for r in rows
    ]
    with conn:
        conn.execute("DELETE FROM constituents")
        conn.executemany(
            """
            INSERT INTO constituents (symbol, name, sector, sub_industry, updated_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            data,
        )
    return len(data)


def get_constituents() -> list[dict[str, Any]]:
    conn = get_connection()
    cur = conn.execute(
        "SELECT symbol, name, sector, sub_industry, updated_at FROM constituents ORDER BY symbol"
    )
    return [dict(row) for row in cur.fetchall()]


def get_constituents_updated_at() -> str | None:
    conn = get_connection()
    row = conn.execute("SELECT MAX(updated_at) AS ts FROM constituents").fetchone()
    return row["ts"] if row and row["ts"] else None


def get_sectors() -> list[str]:
    conn = get_connection()
    cur = conn.execute(
        "SELECT DISTINCT sector FROM constituents WHERE sector != '' ORDER BY sector"
    )
    return [row["sector"] for row in cur.fetchall()]


def upsert_daily_prices(rows: Iterable[tuple[str, str, float | None, float | None, float | None, float | None, float | None]]) -> int:
    conn = get_connection()
    now = _utc_now()
    payload = [(sym, dt, o, h, l, c, v, now) for (sym, dt, o, h, l, c, v) in rows]
    if not payload:
        return 0
    with conn:
        conn.executemany(
            """
            INSERT INTO daily_prices (symbol, date, open, high, low, close, volume, fetched_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(symbol, date) DO UPDATE SET
                open = excluded.open,
                high = excluded.high,
                low = excluded.low,
                close = excluded.close,
                volume = excluded.volume,
                fetched_at = excluded.fetched_at
            """,
            payload,
        )
    return len(payload)


def save_date_meta(
    requested_date: str,
    trading_date: str,
    prev_trading_date: str,
    symbol_count: int,
    is_exact_match: bool,
    is_complete: bool = True,
) -> None:
    conn = get_connection()
    now = _utc_now()
    with conn:
        conn.execute(
            """
            INSERT INTO date_cache_meta
                (requested_date, trading_date, prev_trading_date, symbol_count, is_exact_match, is_complete, fetched_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(requested_date) DO UPDATE SET
                trading_date = excluded.trading_date,
                prev_trading_date = excluded.prev_trading_date,
                symbol_count = excluded.symbol_count,
                is_exact_match = excluded.is_exact_match,
                is_complete = excluded.is_complete,
                fetched_at = excluded.fetched_at
            """,
            (
                requested_date,
                trading_date,
                prev_trading_date,
                symbol_count,
                1 if is_exact_match else 0,
                1 if is_complete else 0,
                now,
            ),
        )


def get_date_meta(requested_date: str) -> dict[str, Any] | None:
    conn = get_connection()
    row = conn.execute(
        "SELECT * FROM date_cache_meta WHERE requested_date = ?",
        (requested_date,),
    ).fetchone()
    return dict(row) if row else None


def get_all_cached_dates() -> list[dict[str, Any]]:
    conn = get_connection()
    cur = conn.execute(
        "SELECT * FROM date_cache_meta ORDER BY requested_date DESC"
    )
    return [dict(row) for row in cur.fetchall()]


def get_prices_for_dates(dates: list[str]) -> dict[tuple[str, str], dict[str, Any]]:
    if not dates:
        return {}
    conn = get_connection()
    placeholders = ",".join("?" for _ in dates)
    cur = conn.execute(
        f"SELECT symbol, date, open, high, low, close, volume FROM daily_prices WHERE date IN ({placeholders})",
        dates,
    )
    result: dict[tuple[str, str], dict[str, Any]] = {}
    for row in cur.fetchall():
        result[(row["symbol"], row["date"])] = dict(row)
    return result


def get_available_dates_for_symbol(symbol: str, start: str, end: str) -> list[str]:
    conn = get_connection()
    cur = conn.execute(
        """
        SELECT date FROM daily_prices
        WHERE symbol = ? AND date >= ? AND date <= ? AND close IS NOT NULL
        ORDER BY date ASC
        """,
        (symbol, start, end),
    )
    return [row["date"] for row in cur.fetchall()]


def delete_cached_date(requested_date: str) -> None:
    conn = get_connection()
    with conn:
        conn.execute(
            "DELETE FROM date_cache_meta WHERE requested_date = ?",
            (requested_date,),
        )


def save_period_meta(
    requested_date: str,
    period: str,
    anchor: str,
    window_start: str,
    window_end: str,
    base_trading_date: str,
    start_trading_date: str,
    end_trading_date: str,
    trading_days_count: int,
    symbol_count: int,
    is_exact_match: bool,
    is_complete: bool = True,
) -> None:
    conn = get_connection()
    now = _utc_now()
    with conn:
        conn.execute(
            """
            INSERT INTO period_cache_meta (
                requested_date, period, anchor,
                window_start, window_end,
                base_trading_date, start_trading_date, end_trading_date,
                trading_days_count, symbol_count, is_exact_match, is_complete, fetched_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(requested_date, period, anchor) DO UPDATE SET
                window_start = excluded.window_start,
                window_end = excluded.window_end,
                base_trading_date = excluded.base_trading_date,
                start_trading_date = excluded.start_trading_date,
                end_trading_date = excluded.end_trading_date,
                trading_days_count = excluded.trading_days_count,
                symbol_count = excluded.symbol_count,
                is_exact_match = excluded.is_exact_match,
                is_complete = excluded.is_complete,
                fetched_at = excluded.fetched_at
            """,
            (
                requested_date,
                period,
                anchor,
                window_start,
                window_end,
                base_trading_date,
                start_trading_date,
                end_trading_date,
                trading_days_count,
                symbol_count,
                1 if is_exact_match else 0,
                1 if is_complete else 0,
                now,
            ),
        )


def get_period_meta(requested_date: str, period: str, anchor: str) -> dict[str, Any] | None:
    conn = get_connection()
    row = conn.execute(
        """
        SELECT * FROM period_cache_meta
        WHERE requested_date = ? AND period = ? AND anchor = ?
        """,
        (requested_date, period, anchor),
    ).fetchone()
    return dict(row) if row else None


def mark_symbols_fetched(symbols: Iterable[str], start_date: str, end_date: str) -> int:
    """Record that each symbol in `symbols` completed cleanly for [start_date, end_date]."""
    conn = get_connection()
    now = _utc_now()
    payload = [(sym, start_date, end_date, now) for sym in symbols]
    if not payload:
        return 0
    with conn:
        conn.executemany(
            """
            INSERT INTO symbol_fetch_ranges (symbol, start_date, end_date, fetched_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(symbol, start_date, end_date) DO UPDATE SET
                fetched_at = excluded.fetched_at
            """,
            payload,
        )
    return len(payload)


def get_missing_symbols_for_range(
    symbols: list[str],
    start_date: str,
    end_date: str,
) -> list[str]:
    """Return symbols that do NOT yet have a clean cached fetch covering [start_date, end_date]."""
    if not symbols:
        return []
    conn = get_connection()
    cur = conn.execute(
        """
        SELECT DISTINCT symbol FROM symbol_fetch_ranges
        WHERE start_date <= ? AND end_date >= ?
        """,
        (start_date, end_date),
    )
    covered = {row["symbol"] for row in cur.fetchall()}
    return [s for s in symbols if s not in covered]


def save_baseline_range(
    start_date: str,
    end_date: str,
    symbol_count: int,
    is_complete: bool = True,
) -> None:
    conn = get_connection()
    now = _utc_now()
    with conn:
        conn.execute(
            """
            INSERT INTO baseline_ranges (start_date, end_date, symbol_count, is_complete, fetched_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (start_date, end_date, symbol_count, 1 if is_complete else 0, now),
        )


def has_covering_baseline_range(start_date: str, end_date: str) -> bool:
    conn = get_connection()
    row = conn.execute(
        """
        SELECT 1 FROM baseline_ranges
        WHERE start_date <= ? AND end_date >= ? AND is_complete = 1
        LIMIT 1
        """,
        (start_date, end_date),
    ).fetchone()
    return row is not None


def get_prices_in_range(start_date: str, end_date: str) -> dict[str, list[tuple[str, float]]]:
    """Return {symbol: [(date, close), ...]} sorted ascending for all non-null closes in range."""
    conn = get_connection()
    cur = conn.execute(
        """
        SELECT symbol, date, close FROM daily_prices
        WHERE date >= ? AND date <= ? AND close IS NOT NULL
        ORDER BY symbol ASC, date ASC
        """,
        (start_date, end_date),
    )
    by_sym: dict[str, list[tuple[str, float]]] = {}
    for row in cur.fetchall():
        sym = row["symbol"]
        lst = by_sym.get(sym)
        if lst is None:
            by_sym[sym] = [(row["date"], row["close"])]
        else:
            lst.append((row["date"], row["close"]))
    return by_sym


def clear_price_cache() -> None:
    conn = get_connection()
    with conn:
        conn.execute("DELETE FROM date_cache_meta")
        conn.execute("DELETE FROM period_cache_meta")
        conn.execute("DELETE FROM baseline_ranges")
        conn.execute("DELETE FROM symbol_fetch_ranges")
        conn.execute("DELETE FROM daily_prices")


def get_cache_stats() -> dict[str, Any]:
    conn = get_connection()
    constituent_count = conn.execute("SELECT COUNT(*) AS c FROM constituents").fetchone()["c"]
    constituents_updated = get_constituents_updated_at()
    cached_date_count = conn.execute("SELECT COUNT(*) AS c FROM date_cache_meta").fetchone()["c"]
    price_row_count = conn.execute("SELECT COUNT(*) AS c FROM daily_prices").fetchone()["c"]
    distinct_symbols = conn.execute("SELECT COUNT(DISTINCT symbol) AS c FROM daily_prices").fetchone()["c"]
    db_size_bytes = DB_PATH.stat().st_size if DB_PATH.exists() else 0
    return {
        "constituent_count": constituent_count,
        "constituents_updated_at": constituents_updated,
        "cached_date_count": cached_date_count,
        "price_row_count": price_row_count,
        "distinct_cached_symbols": distinct_symbols,
        "db_size_bytes": db_size_bytes,
        "db_path": str(DB_PATH),
    }


def add_query_history(
    dates_json: str,
    top_n: int,
    metric: str,
    sector: str | None,
    period: str = "day",
    anchor: str = "end",
) -> None:
    conn = get_connection()
    now = _utc_now()
    with conn:
        conn.execute(
            """
            INSERT INTO query_history (dates_json, top_n, metric, sector, period, anchor, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (dates_json, top_n, metric, sector or "", period, anchor, now),
        )
        # Keep last 30 history entries
        conn.execute(
            """
            DELETE FROM query_history
            WHERE id NOT IN (
                SELECT id FROM query_history ORDER BY id DESC LIMIT 30
            )
            """
        )


def get_query_history() -> list[dict[str, Any]]:
    conn = get_connection()
    cur = conn.execute(
        """
        SELECT id, dates_json, top_n, metric, sector, period, anchor, created_at
        FROM query_history
        ORDER BY id DESC LIMIT 30
        """
    )
    return [dict(row) for row in cur.fetchall()]
