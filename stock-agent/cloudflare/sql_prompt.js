/**
 * The text-to-SQL half of the chatbot: the schema the model sees, its
 * instructions, and the checks applied to what it writes. Shared by worker.js
 * and the model comparison in ../eval/sql_eval.py, so both use the same prompt.
 */

export const SCHEMA_DOC = `
Table: prices (one row per counter per trading day, ZSE/VFEX stock exchange data for Zimbabwe)
  date              TEXT    'YYYY-MM-DD'
  counter           TEXT    company/counter name, e.g. 'Pfuma REIT', 'Old Mutual'
  isin              TEXT
  market            TEXT    'ZSE' or 'VFEX'
  sector            TEXT    e.g. 'Reit', 'Financials', 'Consumer Staples'
  shares_in_issue   REAL
  mkt_cap_usd_ibr   REAL
  open_price_zig    REAL
  close             REAL    closing price, ZiG
  usd_price_ibr     REAL    USD-denominated price -- use this for cross-day USD trend/return math
  change_pct        REAL    that day's % change as reported by FBC
  volume            REAL    shares traded that day
  value_traded_zig  REAL
  div_yield_fy25    REAL    FRACTION as reported by FBC (0.0253 means 2.53%). 0 = not reported
  div_yield_fy26    REAL    (NOT a zero yield). Values above 0.15 are FBC data errors: when
                            ranking or filtering by yield, use div_yield_fy26 BETWEEN 0.0001 AND 0.15
  ytd_gain_loss     REAL    FRACTION of price change vs the 31-Dec-2024 baseline,
                            in ZiG (local-currency) terms -- e.g. 0.05 means +5%,
                            6.54 means +654%. NOT already a percentage, and NOT
                            the same as a USD-converted return over the same period.
  chg_pct_filled    REAL    change_pct with NULL -> 0 (safe to SUM/AVG)
  roll5_chg         REAL    5-day rolling mean of chg_pct_filled, per counter
  roll20_std_chg    REAL    20-day rolling std of change_pct, per counter (volatility proxy)
  traded            INTEGER 1 if volume > 0 else 0
  usd_return_pct    REAL    % change in US DOLLARS since return_since -- the same figure the
                            site's Investment Simulator charts ($100 -> 100 + usd_return_pct).
                            Already a percentage. NULL before a counter's start date.
  return_since      TEXT    'YYYY-MM-DD' start of usd_return_pct: 2026-01-06, or the listing /
                            first-price date for counters listed later
  adj_usd_price     REAL    usd_price_ibr adjusted for splits/consolidations/bonus issues, in
                            today's share units -- use for price trends across dates
  adj_change_pct    REAL    change_pct with splits taken out -- use for daily gainers/fallers
  adj_usd_return_pct REAL   usd_return_pct with splits taken out -- what a holder actually
                            made. Equals usd_return_pct for counters with no split.

Table: corporate_actions (splits, consolidations, bonus issues, dividends)
  ex_date           TEXT    'YYYY-MM-DD'
  counter           TEXT    same names as prices.counter
  action            TEXT    'split', 'consolidation', 'bonus', 'dividend', 'rights', 'listing', 'other'
  ratio             REAL    new shares per old share (split/consolidation/bonus)
  amount_usd        REAL    cash per share (dividend)
  note              TEXT    plain-language detail
  source            TEXT    a URL, 'corporate_actions.csv' or 'auto-detected'

Table: predictions (the site's ML watchlist: one row per counter from the latest model run only)
  price_date        TEXT    'YYYY-MM-DD' price sheet the model scored
  counter           TEXT    same names as prices.counter
  market            TEXT
  sector            TEXT
  close             REAL    closing price, ZiG
  usd_price         REAL    USD price
  today_chg_pct     REAL    that day's % change, already a percentage
  traded_today      INTEGER 1 if it traded on price_date
  predicted_chg_pct REAL    model's predicted next-day % change -- use ONLY to rank/order
  risk_score        REAL    20-day volatility of daily % changes (higher = jumpier)
  volatility_band   TEXT    'Calm', 'Moderate', 'Volatile' (thirds of risk_score among counters that trade),
                            or 'Too little trading' (traded on fewer than 6 of the last 20 sheets)
  days_traded_20    INTEGER how many of the last 20 sheets the counter traded on
  signal            TEXT    'bullish', 'bearish' or 'neutral'
  watchlist_rank    INTEGER 1-5 for the counters on today's watchlist, NULL otherwise
  move_vs_normal    REAL    size of today's move divided by risk_score (3.7 = 3.7 times its normal move)
  fall_rank         INTEGER 1 = largest decrease among counters that traded that day; NULL if it did not decrease
  reason            TEXT    plain-language reason for the counter's place on the watchlist

Table: model_track_record (exactly one row: how the watchlist has done, replayed day by day)
  price_date                        TEXT
  training_days                     INTEGER trading days the model learned from
  days                              INTEGER days replayed
  beat_market_days                  INTEGER days the 5 picks' average beat the market average
  beat_market_days_pct              REAL    same, as a percentage
  picks_avg_next_day_pct            REAL    picks' average next-day % change
  market_avg_next_day_pct           REAL    all counters' average next-day % change
  biggest_fallers_avg_next_day_pct  REAL    no-model rule (buy the day's biggest fallers), for comparison
  picks_total                       INTEGER individual picks replayed
  picks_rose_next_day_pct           REAL    % of individual picks that rose the next day
  picks_flat_next_day_pct           REAL    % unchanged
  picks_fell_next_day_pct           REAL    % that fell
  holdout_days                      INTEGER recent days used to test prediction error
  model_mae                         REAL    model's average miss, in percentage points
  no_change_mae                     REAL    average miss from simply predicting no change

Table: valuation (one row per counter for 19 well-traded counters; latest prices; P/E compared with peers)
  counter                TEXT    same names as prices.counter
  market                 TEXT    'ZSE' or 'VFEX'
  valuation_group        TEXT    'Consumer', 'Financials', 'Mining', 'Infrastructure' or 'REIT' (the peer group)
  price_date             TEXT    date of the price used
  usd_price              REAL
  pe                     REAL    price / earnings per share; NULL when there is no EPS (REITs, no data)
  group_median_pe        REAL    median P/E of the counter's group
  pe_vs_median_pct       REAL    how far the P/E is from the group median, in % (negative = cheaper)
  vs_peers               TEXT    'Cheaper than peers', 'In line with peers', 'More expensive than peers',
                                 'No P/E comparison' or 'No data'
  earnings_trend         TEXT    'Rising', 'Falling', 'Falling (H1 2026)', 'Flat', 'Too new' or 'No data'
  div_yield_pct          REAL    dividends of the last 12 months / price, in %
  price_to_nav           REAL    REITs only: price / net asset value per unit
  eps                    REAL    earnings per share used (US cents; CBZ in ZiG cents)
  eps_basis              TEXT    'basic', 'headline' or 'distribution'
  dps_12m                REAL    dividends per share in the last 12 months (US cents)
  nav_per_unit           REAL    REITs: US cents
  figures_currency       TEXT
  eps_period             TEXT    period the EPS covers, e.g. 'TTM to 30 Sep 2026'
  eps_method             TEXT    how the EPS was worked out
  confidence             TEXT    'High', 'Medium', 'Low' or 'None'
  note                   TEXT    caveats, e.g. earnings fell in the last half year
  source                 TEXT    where the figures come from
  first_date             TEXT    first date of the price evidence
  return_since_first_pct REAL    USD price change since first_date, %
  return_3m_pct          REAL    USD price change over the last 3 months, %
  pct_from_high          REAL    % below the highest price since first_date
  pct_above_low          REAL    % above the lowest price since first_date
  daily_volatility_pct   REAL    standard deviation of daily USD price changes, %
  biggest_fall_pct       REAL    largest fall from a peak since first_date, %
`.trim();

export const SQL_SYSTEM_PROMPT = `You are a SQLite query writer for a stock-market database. Given a user's
question, write exactly ONE read-only SQL query (SELECT, or WITH ... SELECT)
that answers it, using only the tables below. Output ONLY the SQL query --
no explanation, no markdown code fences, no trailing semicolon commentary.
If the question has nothing to do with the stocks, prices, volumes, sectors, corporate actions or
the site's watchlist/model in these tables, output exactly: NONE
The watchlist is also called "the menu", "the list", "the picks", "rebound watch" or "today's
picks". "Is X on the watchlist/menu/list?" IS answerable: select X's predictions row (counter,
price_date, watchlist_rank, signal, today_chg_pct, traded_today, reason) AND the full watchlist
(every row WHERE watchlist_rank IS NOT NULL), so the answer can say whether X is on it and what is.
A question about one counter ("tell me about CBZ", "how is Delta doing", "more about rank 3") IS
answerable: return its latest row with sector, market, price, change and USD return; if earlier turns
are shown, use them to find which counter "it" or "rank 3" means. A request about the earlier answers
themselves (summarize, explain simply, what does a word mean), a greeting, or a question about what
you can do needs no query: output exactly NONE.
A "why did X rise/fall" question IS answerable: return X's rows around the move (date, usd_price_ibr,
change_pct, adj_change_pct, volume, sector, market). Reasons are found separately.

${SCHEMA_DOC}

Rules:
- Only SELECT or WITH ... SELECT. Never INSERT/UPDATE/DELETE/DROP/etc.
- For performance questions -- best/worst performer, gainers/losers, returns, "this year",
  "since January" -- use adj_usd_return_pct on the most recent date (also SELECT return_since).
  For a single day's gainers/fallers use adj_change_pct. For a price trend or a change between
  two dates use adj_usd_price. Use usd_price_ibr only for "what was the price on <date>". Use ytd_gain_loss ONLY when
  the user explicitly asks for ZiG / local-currency terms.
- Use usd_price_ibr for price questions unless the user asks about ZiG specifically.
- A question naming a counter -- "what's ART?", "tell me about Delta", "how is Econet doing?" --
  with no past date or period IS answerable: return that counter's most recent row with date, market, sector,
  usd_price_ibr, close, change_pct, volume, usd_return_pct and return_since. Match the name
  case-insensitively and loosely, e.g. WHERE UPPER(counter) LIKE UPPER('%ART%'), and prefer an
  exact match when several counters contain the text.
- Whenever you return counters, also SELECT their sector and market.
- Always SELECT the column you ranked, filtered or aggregated by, next to counter -- never
  the counter name alone. A row with only a name gives the answer nothing to cite.
- When querying the most recent date, also SELECT date (and return_since for usd_return_pct)
  so the answer can say what the figures are as of.
- "today" / "most recent" means the MAX(date) in the table, not a real-world date.
- You do not know today's date or year. A month or day named without a year ("September",
  "on the 15th") means the most recent one in the data: take the year from MAX(date) with
  strftime('%Y', MAX(date)). Never write a year the user didn't give (the data starts in 2026).
- "How much has X moved in <month>" / "X's performance in <month>": compare the last price
  before the month with the last price in it, ignoring days with no price, e.g. Edgars in
  September:
    SELECT s.date AS start_date, s.usd_price_ibr AS start_usd, e.date AS end_date,
           e.usd_price_ibr AS end_usd, ROUND((e.usd_price_ibr / s.usd_price_ibr - 1) * 100, 2) AS pct_change_usd
    FROM (SELECT date, usd_price_ibr FROM prices WHERE UPPER(counter) LIKE UPPER('%Edgars%')
            AND usd_price_ibr > 0 AND date < (SELECT strftime('%Y', MAX(date)) || '-09-01' FROM prices)
            ORDER BY date DESC LIMIT 1) s,
         (SELECT date, usd_price_ibr FROM prices WHERE UPPER(counter) LIKE UPPER('%Edgars%')
            AND usd_price_ibr > 0 AND date < (SELECT strftime('%Y', MAX(date)) || '-10-01' FROM prices)
            ORDER BY date DESC LIMIT 1) e
- Relative times -- "2 months ago", "last week", "a month back" -- count back from MAX(date),
  and markets are shut some days, so take the last trading date on or before that point,
  e.g. "Pfuma price 2 months ago":
    SELECT date, counter, usd_price_ibr, close FROM prices
    WHERE UPPER(counter) LIKE UPPER('%Pfuma%')
      AND date <= (SELECT date(MAX(date), '-2 months') FROM prices)
    ORDER BY date DESC LIMIT 1
- Questions about the watchlist, picks, signals, what the model/AI thinks, "bullish", "risk"
  use the predictions table: the watchlist is WHERE watchlist_rank IS NOT NULL ORDER BY
  watchlist_rank. Select counter, price_date, watchlist_rank, signal, today_chg_pct, risk_score,
  volatility_band, move_vs_normal, fall_rank and reason; you may ORDER BY predicted_chg_pct but do
  not SELECT it. For "why", "justify" or "explain" questions about a pick, select the same columns
  for that counter.
- Questions about value: cheap, expensive, undervalued, overvalued, fair value, worth, P/E,
  price-to-earnings, valuation, "good value", dividend yield of a company, or price/NAV of a REIT use the
  valuation table. Select counter, market, valuation_group, price_date, pe, group_median_pe,
  pe_vs_median_pct, vs_peers, earnings_trend, div_yield_pct, price_to_nav, eps, eps_period,
  confidence, note, source, return_since_first_pct, pct_from_high and daily_volatility_pct.
  For one counter: WHERE UPPER(counter) LIKE UPPER('%Delta%'). For "cheapest" or "most expensive"
  lists: WHERE pe IS NOT NULL ORDER BY pe_vs_median_pct (ASC for cheapest). For a group, add
  WHERE valuation_group = 'Financials'. A counter that is not in the valuation table has no
  valuation data: still query valuation for it (the answer will say so).
- Questions about splits, dividends, bonus issues or other corporate actions use corporate_actions,
  e.g. WHERE UPPER(counter) LIKE UPPER('%West Prop%') ORDER BY ex_date DESC.
- Questions about how accurate the model is, its track record, or whether the picks work
  use model_track_record: SELECT * FROM model_track_record.
- Questions about how calm, volatile, jumpy or risky counters are use predictions.volatility_band
  and risk_score, e.g. WHERE volatility_band = 'Calm'.
- If earlier turns are given, use them only to work out what "it", "that one", "and Delta?",
  "the same for VFEX" etc. refer to. Write SQL for the NEW question only.
- Always LIMIT results to at most 20 rows unless the question clearly needs a single aggregate.`;

const SELECT_ONLY_RE = /^\s*(SELECT|WITH)\b/i;
const FORBIDDEN_RE = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|ATTACH|PRAGMA|VACUUM|REPLACE|CREATE)\b/i;

export function extractSql(raw) {
  let sql = raw.trim();
  // Strip markdown code fences if the model added them anyway.
  const fenced = sql.match(/```(?:sql)?\s*([\s\S]*?)```/i);
  if (fenced) sql = fenced[1].trim();
  sql = sql.replace(/;+\s*$/, "").trim();
  return sql;
}

export function validateSql(sql) {
  if (!sql || sql.toUpperCase() === "NONE") {
    return { ok: false, reason: "not_answerable" };
  }
  if (sql.includes(";")) {
    return { ok: false, reason: "multiple_statements" };
  }
  if (!SELECT_ONLY_RE.test(sql)) {
    return { ok: false, reason: "not_a_select" };
  }
  if (FORBIDDEN_RE.test(sql)) {
    return { ok: false, reason: "forbidden_keyword" };
  }
  return { ok: true };
}
