from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Callable


@dataclass(frozen=True)
class MetricDefinition:
    id: str
    label: str
    description: str
    enabled: bool
    value_format: str  # "percent", "number"
    sort_fn: Callable[[dict[str, Any]], float]


# Extensible registry of "best performing" ranking metrics.
# For now, Total Return is the active metric; additional metrics can be
# enabled here without changing the frontend or caching layer.
METRICS: dict[str, MetricDefinition] = {
    "total_return": MetricDefinition(
        id="total_return",
        label="Total Return (Compounded)",
        description="Compounded close-to-close adjusted return across all selected dates: Π(1 + rᵢ) − 1.",
        enabled=True,
        value_format="percent",
        sort_fn=lambda row: row["total_return"],
    ),
    "event_consistency": MetricDefinition(
        id="event_consistency",
        label="Event Consistency (Up on All / Most Dates)",
        description="Finds stocks that went up on all (or ≥ k/N) selected dates and ranks by lowest binomial p-value against each stock's non-event baseline win rate.",
        enabled=True,
        value_format="percent",
        # Lower p-value is better; sort_fn returns -p_value so descending sorts best first
        sort_fn=lambda row: -(row["p_value"] if row.get("p_value") is not None else 1.0),
    ),
}


def binomial_upper_tail(k: int, n: int, p: float) -> float:
    """Exact probability P(X >= k) for X ~ Binomial(n, p)."""
    if n <= 0:
        return 1.0
    if k <= 0:
        return 1.0
    if k > n:
        return 0.0
    if p <= 0.0:
        return 0.0
    if p >= 1.0:
        return 1.0
    total = 0.0
    q = 1.0 - p
    for i in range(k, n + 1):
        total += math.comb(n, i) * (p ** i) * (q ** (n - i))
    return min(1.0, max(0.0, total))


def list_metrics() -> list[dict[str, Any]]:
    return [
        {
            "id": m.id,
            "label": m.label,
            "description": m.description,
            "enabled": m.enabled,
            "value_format": m.value_format,
        }
        for m in METRICS.values()
    ]


def get_metric(metric_id: str) -> MetricDefinition:
    if metric_id not in METRICS:
        raise ValueError(f"Unknown metric: {metric_id}")
    return METRICS[metric_id]


def aggregate_stock_performance(
    symbol: str,
    meta: dict[str, Any],
    day_entries: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """Compute aggregate performance statistics for a single stock across selected dates."""
    valid_days = [d for d in day_entries if d["return"] is not None]
    if not valid_days:
        return None

    compounded = 1.0
    for d in valid_days:
        compounded *= 1.0 + d["return"]
    total_return = compounded - 1.0

    returns = [d["return"] for d in valid_days]
    avg_return = sum(returns) / len(returns)
    sum_return = sum(returns)
    win_count = sum(1 for r in returns if r > 0)

    best_day = max(valid_days, key=lambda d: d["return"])
    worst_day = min(valid_days, key=lambda d: d["return"])

    return {
        "symbol": symbol,
        "name": meta.get("name", symbol),
        "sector": meta.get("sector", ""),
        "sub_industry": meta.get("sub_industry", ""),
        "total_return": total_return,
        "avg_return": avg_return,
        "sum_return": sum_return,
        "win_count": win_count,
        "total_days": len(valid_days),
        "win_rate": win_count / len(valid_days),
        "best_day": {
            "date": best_day["trading_date"],
            "return": best_day["return"],
        },
        "worst_day": {
            "date": worst_day["trading_date"],
            "return": worst_day["return"],
        },
        "per_date": day_entries,
    }
