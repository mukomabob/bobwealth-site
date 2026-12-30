#!/usr/bin/env python3
"""
Builds the `valuation` rows for the chatbot from two inputs:
  - the prices table in fbc_history.db (build_dataset.py), for the latest
    price and the price evidence (returns, range, volatility, biggest fall);
  - stock-agent/fundamentals.csv, hand-entered EPS / dividends / NAV per unit
    with the period and the source of each figure.

The P/E of each counter is compared with the median P/E of its group
(Consumer, Financials, Mining, ...). This is a comparison with peers, not a
fair value: "Cheaper than peers" means a P/E 25% or more below the group median.

Usage (for a check by hand):
    python3 valuation.py fbc_history.db
"""
import csv
import io
import os
import sqlite3
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
FUNDAMENTALS_PATH = os.path.join(HERE, "fundamentals.csv")
BAND = 0.25          # P/E this far from the group median counts as cheaper / more expensive

COLUMNS = [
    "counter", "market", "valuation_group", "price_date", "usd_price",
    "pe", "group_median_pe", "pe_vs_median_pct", "vs_peers", "earnings_trend",
    "div_yield_pct", "price_to_nav", "eps", "eps_basis", "dps_12m", "nav_per_unit",
    "figures_currency", "eps_period", "eps_method", "confidence", "note", "source",
    "first_date", "return_since_first_pct", "return_3m_pct", "pct_from_high",
    "pct_above_low", "daily_volatility_pct", "biggest_fall_pct",
]


def _num(s):
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


def read_fundamentals(path=FUNDAMENTALS_PATH):
    """The rows of fundamentals.csv, without its '#' comment lines."""
    with open(path) as f:
        text = "".join(line for line in f if not line.startswith("#"))
    return list(csv.DictReader(io.StringIO(text)))


def price_evidence(conn, counter):
    """Latest price and price evidence for one counter, from the prices table."""
    rows = conn.execute(
        "SELECT date, market, close, usd_price_ibr FROM prices "
        "WHERE counter = ? AND usd_price_ibr > 0 ORDER BY date", (counter,)).fetchall()
    if not rows:
        return None
    last = rows[-1]
    prices = [r[3] for r in rows]
    # 3-month return: the first price on or after the date three months before the last.
    y, m, d = map(int, last[0].split("-"))
    m -= 3
    if m <= 0:
        y, m = y - 1, m + 12
    cutoff = f"{y:04d}-{m:02d}-{d:02d}"
    three = next((r[3] for r in rows if r[0] >= cutoff), prices[0])
    daily = [prices[i] / prices[i - 1] - 1 for i in range(1, len(prices)) if prices[i - 1]]
    peak, worst = prices[0], 0.0
    for p in prices:
        peak = max(peak, p)
        worst = min(worst, p / peak - 1)
    return {
        "market": last[1], "price_date": last[0], "usd_price": round(last[3], 4), "close_zig": last[2],
        "first_date": rows[0][0],
        "return_since_first_pct": round((last[3] / prices[0] - 1) * 100, 1),
        "return_3m_pct": round((last[3] / three - 1) * 100, 1),
        "pct_from_high": round((last[3] / max(prices) - 1) * 100, 1),
        "pct_above_low": round((last[3] / min(prices) - 1) * 100, 1),
        "daily_volatility_pct": round(statistics.pstdev(daily) * 100, 2) if len(daily) > 1 else None,
        "biggest_fall_pct": round(worst * 100, 1),
    }


def build_rows(conn, fundamentals_path=FUNDAMENTALS_PATH):
    out = []
    for f in read_fundamentals(fundamentals_path):
        ev = price_evidence(conn, f["counter"])
        if ev is None:
            print(f"valuation: no prices for {f['counter']!r} -- skipped")
            continue
        eps, dps, nav = _num(f["eps"]), _num(f["dps_12m"]), _num(f["nav_per_unit"])
        price_c = ev["usd_price"] * 100
        pe = None
        if eps and eps > 0:
            # EPS in ZiG cents (CBZ): P/E from the ZiG price, so no exchange rate is needed.
            pe = (ev["close_zig"] * 100 / eps) if f["currency"].startswith("ZWG") else price_c / eps
        out.append({
            "counter": f["counter"], "market": ev["market"], "valuation_group": f["valuation_group"],
            "price_date": ev["price_date"], "usd_price": ev["usd_price"],
            "pe": round(pe, 1) if pe else None,
            "earnings_trend": f["earnings_trend"] or "No data",
            "div_yield_pct": round(dps / price_c * 100, 1) if dps else None,
            "price_to_nav": round(price_c / nav, 2) if nav else None,
            "eps": eps, "eps_basis": f["eps_basis"] or None, "dps_12m": dps, "nav_per_unit": nav,
            "figures_currency": f["currency"] or None, "eps_period": f["period"] or None,
            "eps_method": f["eps_method"] or None, "confidence": f["confidence"] or "None",
            "note": f["note"] or None, "source": f["source"] or None,
            **{k: ev[k] for k in ("first_date", "return_since_first_pct", "return_3m_pct", "pct_from_high",
                                  "pct_above_low", "daily_volatility_pct", "biggest_fall_pct")},
        })
    # Compare each P/E with the median P/E of its group (needs 2 or more P/Es).
    for group in {r["valuation_group"] for r in out}:
        members = [r for r in out if r["valuation_group"] == group]
        pes = [r["pe"] for r in members if r["pe"]]
        median = statistics.median(pes) if len(pes) >= 2 else None
        for r in members:
            r["group_median_pe"] = round(median, 1) if median else None
            if r["pe"] and median:
                diff = r["pe"] / median - 1
                r["pe_vs_median_pct"] = round(diff * 100)
                r["vs_peers"] = ("Cheaper than peers" if diff <= -BAND else
                                 "More expensive than peers" if diff >= BAND else "In line with peers")
            else:
                r["pe_vs_median_pct"] = None
                r["vs_peers"] = "No data" if r["confidence"] == "None" else "No P/E comparison"
    return [{c: r.get(c) for c in COLUMNS} for r in out]


if __name__ == "__main__":
    conn = sqlite3.connect(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "fbc_history.db"))
    for r in build_rows(conn):
        print(f"{r['counter'][:22]:22} {r['valuation_group']:14} P/E {r['pe']!s:6} median {r['group_median_pe']!s:5} "
              f"{r['vs_peers']:26} yield {r['div_yield_pct']!s:5} P/NAV {r['price_to_nav']!s:5} {r['earnings_trend']}")
