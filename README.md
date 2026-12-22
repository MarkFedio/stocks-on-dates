# S&P 500 Date Analyzer

Analyze aggregate performance of S&P 500 stocks across any custom list of dates—featuring compounded **Total Return**, configurable **Time Ranges & Anchors** (`day` / `week` / `month` / `quarter` × `start` / `middle` / `end`), and **Event Consistency** with non-event baseline win rates and exact binomial p-values.

Runs **100% client-side on GitHub Pages** using a compact 10-year `Float32Array` binary snapshot (`prices.f32` + `meta.json`), with a local Python exporter (`scripts/export_static.py`) and optional FastAPI dev server (`run.py`).

## Static Deployment (GitHub Pages)

The static site lives in [`site/`](site/) and is deployed by [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) (weekly Sunday refresh + manual trigger + push to `main`). Binary snapshots are **not** committed to git history—they are exported fresh into the Pages build artifact, and any failed `yfinance` fetch leaves the previous deployed site untouched.

### Manual local snapshot export
```bash
source .venv/bin/activate

# Export last 10 years from existing local SQLite cache (fast, offline)
python scripts/export_static.py --years 10 --out site/data

# Or refresh from Yahoo Finance first, then export
python scripts/export_static.py --years 10 --fetch --out site/data

# Preview the static site locally
python -m http.server 8080 --directory site
```

### Push to a new `stocks-on-dates` GitHub repo
```bash
git init -b main
git add .
git commit -m "Initial commit: static S&P 500 Date Analyzer"
gh repo create MarkFedio/stocks-on-dates --public --source=. --push
```
Then in GitHub → **Settings → Pages → Build and deployment**, set **Source** to **GitHub Actions**. It will publish to `https://markfed.io/stocks-on-dates/`.

## Optional Local Python Dev App
```bash
source .venv/bin/activate
python run.py
```
Opens the FastAPI + SQLite cached backend at `http://127.0.0.1:8000`.
