from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
STATIC_DIR = BASE_DIR / "static"
DB_PATH = DATA_DIR / "stock_cache.db"

DATA_DIR.mkdir(parents=True, exist_ok=True)

CONSTITUENT_TTL_DAYS = 7
BENCHMARK_SYMBOL = "SPY"
WIKIPEDIA_SP500_URL = "https://en.wikipedia.org/wiki/List_of_S%26P_500_companies"
FALLBACK_SP500_CSV_URL = (
    "https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv"
)
HTTP_USER_AGENT = "SP500DateAnalyzer/1.0 (localhost research tool)"

# Number of tickers per yfinance batch download (smaller batches reduce 429 risk)
DOWNLOAD_BATCH_SIZE = 45

# Polite pacing & exponential backoff for Yahoo Finance rate limits
BATCH_PAUSE_SECONDS = 1.0
RETRY_BACKOFF_SECONDS: tuple[float, ...] = (5.0, 15.0, 45.0)

# Calendar-day buffer fetched around each requested date/window so weekends/holidays
# and prior trading day closes are always available.
DATE_LOOKBACK_DAYS = 10
DATE_LOOKAHEAD_DAYS = 4

# Supported time-range periods around each requested date (calendar days).
PERIOD_DAYS: dict[str, int] = {
    "day": 0,
    "week": 7,
    "month": 30,
    "quarter": 90,
}

PERIOD_LABELS: dict[str, str] = {
    "day": "Day (Single session)",
    "week": "Week (7 calendar days)",
    "month": "Month (30 calendar days)",
    "quarter": "Quarter (90 calendar days)",
}

ANCHOR_LABELS: dict[str, str] = {
    "end": "Date is end of period",
    "start": "Date is start of period",
    "middle": "Date is middle of period",
}
