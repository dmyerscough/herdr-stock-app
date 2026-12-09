// Stocks: Robinhood market data and chart math. No Herdr imports, so the
// tests run it under Node. Every endpoint used here is one the robinhood.com
// stock pages call themselves, and none of them need a login.
//
// Verified against api.robinhood.com on 2026-12-08:
//   GET /instruments/?symbol=<SYM>      -> { results: [{ id, symbol, simple_name, list_date }] }
//   GET /instruments/?symbols=A,B       -> { results: [{ id, symbol, simple_name, list_date }, ...] }
//   GET /quotes/?symbols=A,B            -> { results: [{ symbol, last_trade_price,
//                                          last_extended_hours_trade_price, previous_close }] }
//   GET /marketdata/historicals/<id>/?span=&interval=&bounds=
//   GET /marketdata/historicals/?symbols=A,B&span=&interval=&bounds=
//     Batch historicals return { results: [{ symbol, previous_close_price, historicals: [...] }] }
//     for up to 75 symbols per request (chunked at MAX_BATCH_SYMBOLS = 50); invalid symbols return
//     empty entries without failing valid symbols.
//     span:     day | week | month | 3month | year | 5year | all   ("ytd" does NOT exist)
//     interval: 5minute | 10minute | hour | day | week | month (month: span=all only)
//     bounds:   regular | trading | extended | 24_5 | 24_7
//       regular  = 9:30-16:00 ET, trading = 9:00-18:00, extended = 4:00-20:00,
//       24_5     = Robinhood 24 Hour Market for equities (real 5m overnight bars from 00:00 ET!)
//       24_7     = crypto-style bounds (freezes equities with interpolated=true after 20:00 ET)
//     spans >= 3month reject bounds != regular; span=all needs an explicit
//     `start` and caps the candle count, so ALL anchors monthly candles at
//     the instrument's own list_date.
//
// Ticker news (unauthenticated Yahoo Finance RSS + Search JSON; Robinhood's
// /midlands/news/ returns empty results without auth):
//   GET https://feeds.finance.yahoo.com/rss/2.0/headline?s=<SYM>&region=US&lang=en-US
//   GET https://query2.finance.yahoo.com/v1/finance/search?q=<SYM>&quotesCount=0&newsCount=12

export const RANGES = ["1D", "1W", "1M", "3M", "YTD", "1Y", "5Y", "ALL"];

const API = "https://api.robinhood.com";
const YAHOO_RSS_URL = "https://feeds.finance.yahoo.com/rss/2.0/headline";
const YAHOO_SEARCH_URL = "https://query2.finance.yahoo.com/v1/finance/search";
const HEADERS = { "User-Agent": "herdr-stocks/0.1.0", Accept: "application/json" };
const RSS_HEADERS = { "User-Agent": HEADERS["User-Agent"], Accept: "application/rss+xml, text/xml, */*" };
const MAX_BATCH_SYMBOLS = 50;

// Primary request per tab, then fallbacks when Robinhood rejects a combo
// with HTTP 400 (bounds/interval validity has shifted before).
// 1D uses bounds=24_5 so overnight 24 Hour Market candles are real trades
// from 12:01 AM ET onward (bounds=24_7 freezes equities at 8 PM ET).
// Every wider range uses bounds=regular so weekends stay out of the feed.
const RANGE_REQUESTS = {
  "1D": [["day", "5minute", "24_5"], ["day", "5minute", "24_7"], ["day", "5minute", "extended"], ["day", "5minute", "regular"]],
  "1W": [["week", "10minute", "regular"], ["week", "hour", "regular"], ["week", "10minute", "extended"]],
  "1M": [["month", "hour", "regular"], ["month", "hour", "extended"]],
  "3M": [["3month", "day", "regular"]],
  "YTD": [["year", "day", "regular"]], // trimmed to Jan 1 below, like the site
  "1Y": [["year", "day", "regular"]],
  "5Y": [["5year", "week", "regular"], ["5year", "day", "regular"]],
  "ALL": [["all", "month", "regular"]],
};

export class RobinhoodError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.status = options.status;
  }
}

/** A ticker symbol, never a name or URL. Throws a message for people. */
export function normalizeSymbol(input) {
  const symbol = String(input ?? "").trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9.\-]{0,11}$/.test(symbol)) {
    throw new RobinhoodError("Enter a ticker, such as VOO, NVDA or BRK.B.");
  }
  return symbol;
}

function uniqueSymbols(symbols) {
  const seen = new Set();
  const out = [];
  for (const raw of symbols) {
    const sym = normalizeSymbol(raw);
    if (!seen.has(sym)) {
      seen.add(sym);
      out.push(sym);
    }
  }
  return out;
}

function chunkSymbols(symbols, size = MAX_BATCH_SYMBOLS) {
  const chunks = [];
  for (let i = 0; i < symbols.length; i += size) {
    chunks.push(symbols.slice(i, i + size));
  }
  return chunks;
}

async function getJson(url) {
  let response;
  try {
    response = await fetch(url, { headers: HEADERS });
  } catch {
    throw new RobinhoodError("Could not reach Robinhood.");
  }
  const text = await response.text();
  if (!response.ok) {
    throw new RobinhoodError(`Robinhood returned HTTP ${response.status}.`, { status: response.status });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new RobinhoodError("Robinhood returned an unreadable response.");
  }
}

const instruments = new Map();
const inflightInstruments = new Map();
// `bounds=24_5` historicals roll `previous_close_price` to the just-completed
// session at midnight ET, whereas `/quotes/` `previous_close` lags on the
// prior day until 4 AM pre-market (making overnight gains read against two
// days ago). Cache the 1D historical baseline per symbol so quotes & charts
// match robinhood.com overnight.
const dayPrevCloses = new Map();

export function previousCloseFor(symbol, quote) {
  return dayPrevCloses.get(symbol) ?? quote?.previousClose ?? null;
}

function toInstrument(row, fallbackSymbol = "") {
  const symbol = typeof row.symbol === "string" && row.symbol ? row.symbol : fallbackSymbol;
  return {
    id: row.id,
    symbol,
    name: typeof row.simple_name === "string" && row.simple_name ? row.simple_name
      : typeof row.name === "string" && row.name ? row.name : symbol,
    listDate: typeof row.list_date === "string" ? row.list_date : null,
  };
}

export async function getInstrument(symbol) {
  symbol = normalizeSymbol(symbol);
  if (instruments.has(symbol)) return instruments.get(symbol);
  let pending = inflightInstruments.get(symbol);
  if (!pending) {
    pending = (async () => {
      try {
        const body = await getJson(`${API}/instruments/?symbol=${encodeURIComponent(symbol)}`);
        const row = Array.isArray(body?.results) ? body.results[0] : null;
        if (!row?.id) return {};
        const instrument = toInstrument(row, symbol);
        instruments.set(symbol, instrument);
        instruments.set(instrument.symbol, instrument);
        return { [symbol]: instrument, [instrument.symbol]: instrument };
      } finally {
        if (inflightInstruments.get(symbol) === pending) inflightInstruments.delete(symbol);
      }
    })();
    inflightInstruments.set(symbol, pending);
  }
  const found = await pending;
  const instrument = found[symbol] ?? instruments.get(symbol);
  if (!instrument) throw new RobinhoodError(`Robinhood has no ticker ${symbol}.`);
  return instrument;
}

/** Instruments for many symbols in parallel batches. Keyed by symbol. */
export async function getInstruments(symbols) {
  const wanted = uniqueSymbols(symbols);
  if (!wanted.length) return {};
  const out = {};
  const tasks = [];
  const missing = [];
  for (const sym of wanted) {
    if (instruments.has(sym)) {
      out[sym] = instruments.get(sym);
    } else if (inflightInstruments.has(sym)) {
      tasks.push(inflightInstruments.get(sym).then((found) => {
        const inst = found[sym] ?? instruments.get(sym);
        if (inst) out[sym] = inst;
      }));
    } else {
      missing.push(sym);
    }
  }
  for (const chunk of chunkSymbols(missing)) {
    const batchPromise = (async () => {
      try {
        const body = await getJson(`${API}/instruments/?symbols=${encodeURIComponent(chunk.join(","))}`);
        const found = {};
        for (const row of Array.isArray(body?.results) ? body.results : []) {
          if (!row?.id) continue;
          const inst = toInstrument(row);
          if (!inst.symbol) continue;
          instruments.set(inst.symbol, inst);
          found[inst.symbol] = inst;
        }
        for (const sym of chunk) {
          if (found[sym]) {
            instruments.set(sym, found[sym]);
            out[sym] = found[sym];
          }
        }
        return found;
      } finally {
        for (const sym of chunk) {
          if (inflightInstruments.get(sym) === batchPromise) inflightInstruments.delete(sym);
        }
      }
    })();
    for (const sym of chunk) inflightInstruments.set(sym, batchPromise);
    tasks.push(batchPromise);
  }
  if (tasks.length) await Promise.all(tasks);
  return out;
}

const number = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Quotes for many symbols in parallel batches. Keyed by symbol. */
export async function getQuotes(symbols) {
  const wanted = uniqueSymbols(symbols);
  if (!wanted.length) return {};
  // Venue timestamps carry nanoseconds, which QuickJS Date.parse may reject.
  const at = (s) => {
    if (typeof s !== "string") return null;
    const parsed = Date.parse(s.replace(/(\.\d{3})\d+Z$/, "$1Z"));
    return Number.isFinite(parsed) ? parsed : null;
  };
  const quotes = {};
  await Promise.all(chunkSymbols(wanted).map(async (chunk) => {
    const body = await getJson(`${API}/quotes/?symbols=${encodeURIComponent(chunk.join(","))}`);
    for (const row of Array.isArray(body?.results) ? body.results : []) {
      if (!row?.symbol) continue;
      const last = number(row.last_trade_price);
      const extended = number(row.last_extended_hours_trade_price ?? row.last_non_reg_trade_price);
      quotes[row.symbol] = {
        symbol: row.symbol,
        lastTrade: last,
        lastTradeAt: at(row.venue_last_trade_time),
        extended,
        extendedAt: at(row.venue_last_non_reg_trade_time),
        bid: number(row.bid_price),
        ask: number(row.ask_price),
        quotedAt: Math.max(at(row.venue_bid_time) ?? 0, at(row.venue_ask_time) ?? 0) || null,
        // Session-blind default; prefer currentPrice() at render time.
        price: extended ?? last,
        // Carry `previous_close` from the fresh 1D feed when present (see dayPrevCloses).
        previousClose: dayPrevCloses.get(row.symbol) ?? number(row.previous_close),
      };
    }
  }));
  return quotes;
}

/**
 * The price Robinhood would show right now. Outside regular hours the trade
 * fields go stale in different ways per symbol: `last_trade_price` updates
 * with overnight 24 Hour Market trades only for some symbols (NVDA printed
 * 130.82 at 12:55 AM), `last_extended_hours_trade_price` freezes at the 8 PM
 * after-hours print, and for the rest the live signal is the bid/ask (VOO sat
 * at a 3:59 PM last trade while bid/ask quoted 665.31/665.41). So show the
 * freshest print, by venue timestamp; ties break toward the field that moves
 * in this session.
 */
export function currentPrice(quote, now = Date.now()) {
  if (!quote) return null;
  const mid = quote.bid > 0 && quote.ask > 0 ? (quote.bid + quote.ask) / 2 : null;
  const session = sessionBucket(now);
  if (session === "reg") return quote.lastTrade ?? mid ?? quote.extended ?? null;
  const overnight = session === "overnight";
  const candidates = [];
  if (mid) candidates.push({ price: mid, at: quote.quotedAt ?? 0, rank: 0 });
  if (quote.extended) candidates.push({ price: quote.extended, at: quote.extendedAt ?? 0, rank: overnight ? 2 : 1 });
  if (quote.lastTrade) candidates.push({ price: quote.lastTrade, at: quote.lastTradeAt ?? 0, rank: overnight ? 1 : 2 });
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.at - a.at || a.rank - b.rank);
  return candidates[0].price;
}

// ---------------------------------------------------------------------------
// US Eastern wall clock. Herdr's QuickJS runtime has no Intl, so the EST/EDT
// rule is applied by hand: DST runs from the second Sunday of March at
// 07:00 UTC (2:00 EST) to the first Sunday of November at 06:00 UTC (2:00 EDT).

function nthWeekdayOfMonth(year, month0, weekday, n) {
  const first = new Date(Date.UTC(year, month0, 1)).getUTCDay();
  return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
}

const dstCache = new Map();

function dstBounds(year) {
  let bounds = dstCache.get(year);
  if (!bounds) {
    bounds = [
      Date.UTC(year, 2, nthWeekdayOfMonth(year, 2, 0, 2), 7, 0),
      Date.UTC(year, 10, nthWeekdayOfMonth(year, 10, 0, 1), 6, 0),
    ];
    dstCache.set(year, bounds);
  }
  return bounds;
}

export function etOffsetMs(epochMs) {
  const [dstStart, dstEnd] = dstBounds(new Date(epochMs).getUTCFullYear());
  return (epochMs >= dstStart && epochMs < dstEnd ? -4 : -5) * 3_600_000;
}

export function etParts(epochMs) {
  const offset = etOffsetMs(epochMs);
  const d = new Date(epochMs + offset);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(), // 0 = Sunday
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
    zone: offset === -4 * 3_600_000 ? "EDT" : "EST",
  };
}

/** The zone label for an instant: "EST" or "EDT", per the DST rule above. */
export function etZone(epochMs) {
  return etOffsetMs(epochMs) === -4 * 3_600_000 ? "EDT" : "EST";
}

/** Convert an ET civil time to UTC epoch ms (single correction pass is safe
 *  away from the 2 AM DST transitions). */
function etToUtcMs(year, month, day, minutes) {
  const civil = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  return civil - etOffsetMs(civil + 5 * 3_600_000);
}

/** Where an ET wall-clock minute falls in Robinhood's trading week.
 *  The 24 Hour Market runs Sunday 8 PM ET through Friday 4 AM, plus the
 *  Monday-Thursday evening sessions; after-hours ends 8 PM ET and the market
 *  is closed from Friday 8 PM to Sunday 8 PM. */
export function sessionBucket(epochMs) {
  const p = etParts(epochMs);
  const m = p.minutes;
  const reg = m >= 570 && m < 960; // 9:30-16:00
  const pre = m >= 240 && m < 570; // 4:00-9:30
  const post = m >= 960 && m < 1200; // 16:00-20:00
  const evening = m >= 1200; // 20:00-midnight
  const early = m < 240; // midnight-4:00
  if (p.weekday === 0) return evening ? "overnight" : "closed"; // opens Sunday 8 PM
  if (p.weekday === 6) return "closed";
  if (p.weekday === 5) {
    if (reg) return "reg";
    if (pre) return "pre";
    if (post) return "post";
    return early ? "overnight" : "closed"; // closes Friday 8 PM
  }
  if (reg) return "reg";
  if (pre) return "pre";
  if (post) return "post";
  return "overnight"; // Monday-Thursday 8 PM - 4 AM
}

// ---------------------------------------------------------------------------
// NYSE trading-day calendar (weekends + all 10 observed market holidays).
// Used to strip non-trading days from 1W..1Y so multi-day charts have no
// weekend or holiday flatlines.

function lastMondayOfMay(year) {
  const may31 = new Date(Date.UTC(year, 4, 31)).getUTCDay();
  return 31 - ((may31 - 1 + 7) % 7);
}

/** Good Friday (2 days before Gregorian Easter Sunday, Meeus/Jones/Butcher). */
function goodFridayMonthDay(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const easterMonth0 = Math.floor((h + l - 7 * m + 114) / 31) - 1;
  const easterDay = ((h + l - 7 * m + 114) % 31) + 1;
  const gf = new Date(Date.UTC(year, easterMonth0, easterDay - 2));
  return [gf.getUTCMonth() + 1, gf.getUTCDate()];
}

const holidayCache = new Map();

function nyseHolidays(year) {
  if (holidayCache.has(year)) return holidayCache.get(year);
  const set = new Set();
  const key = (m, d) => `${m}-${d}`;
  const addObserved = (month, day, { saturdayFriday = true } = {}) => {
    const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (wd === 6) {
      if (saturdayFriday) set.add(key(month, day - 1));
    } else if (wd === 0) {
      set.add(key(month, day + 1));
    } else {
      set.add(key(month, day));
    }
  };
  // NYSE Rule 7.2: Saturday Jan 1 is NOT observed on Friday Dec 31.
  addObserved(1, 1, { saturdayFriday: false });
  if (year >= 1998) set.add(key(1, nthWeekdayOfMonth(year, 0, 1, 3))); // MLK Jr. Day
  set.add(key(2, nthWeekdayOfMonth(year, 1, 1, 3)));                   // Presidents' Day
  const [gfMonth, gfDay] = goodFridayMonthDay(year);
  set.add(key(gfMonth, gfDay));                                        // Good Friday
  set.add(key(5, lastMondayOfMay(year)));                              // Memorial Day
  if (year >= 2022) addObserved(6, 19);                                // Juneteenth
  addObserved(7, 4);                                                   // Independence Day
  set.add(key(9, nthWeekdayOfMonth(year, 8, 1, 1)));                   // Labor Day
  set.add(key(11, nthWeekdayOfMonth(year, 10, 4, 4)));                 // Thanksgiving
  addObserved(12, 25);                                                 // Christmas
  holidayCache.set(year, set);
  return set;
}

/** True when `year-month-day` (1-based month) is an open NYSE trading day. */
export function isTradingDay(year, month, day) {
  const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  if (wd === 0 || wd === 6) return false;
  return !nyseHolidays(year).has(`${month}-${day}`);
}

/** 00:01 AM ET of the active 24-hour trading day, in UTC ms. Before 00:01 ET
 *  (during 00:00:00–00:00:59) the previous day's 24h window is still finishing;
 *  at 00:01 AM ET the 1D chart resets for the new day. */
export const RESET_MINUTE_ET = 1;

function tradingDayStartFromParts(p) {
  if (p.minutes >= RESET_MINUTE_ET) return etToUtcMs(p.year, p.month, p.day, RESET_MINUTE_ET);
  const prev = new Date(Date.UTC(p.year, p.month - 1, p.day - 1));
  return etToUtcMs(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate(), RESET_MINUTE_ET);
}

export function tradingDayStart(now) {
  return tradingDayStartFromParts(etParts(now));
}

function nextTradingDayStart(dayStartMs) {
  const p = etParts(dayStartMs);
  const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  return etToUtcMs(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), RESET_MINUTE_ET);
}

/**
 * What the 1D chart should show: the active 24-hour window starting at
 * 00:01 AM ET — never the rolling 24 hours the API returns (which leaks
 * yesterday into today). Right after the 00:01 AM reset, carry the 00:00 bar's
 * price across the boundary so the new day starts cleanly at 12:01 AM instead
 * of flashing yesterday's chart. When the market is closed for a weekend or
 * holiday and no prints exist today, show the last session's 24-hour day.
 */
export function trimForSession(candles, range, now) {
  if (range !== "1D" || !candles?.length) return candles;
  const p = etParts(now);
  const start = tradingDayStartFromParts(p);
  const last = candles[candles.length - 1];
  const marketClosedOrHoliday = sessionBucket(now) === "closed" || !isTradingDay(p.year, p.month, p.day);
  // Weekend or holiday with no activity in today's window: keep the last active 24h day.
  if (last.t < start && (marketClosedOrHoliday || now - last.t > 30 * 60_000)) {
    const fallbackStart = tradingDayStart(last.t);
    const prevDay = candles.filter((c) => c.t >= fallbackStart);
    return prevDay.length ? prevDay : candles;
  }
  const trimmed = candles.filter((c) => c.t >= start);
  // Carry the bar straddling 00:01 AM (e.g. the 00:00 5-min candle) to 00:01 AM
  // so the line starts at x=0 and resets promptly at 00:01 AM.
  let prior = null;
  for (const c of candles) {
    if (c.t < start) prior = c;
    else break;
  }
  if (prior && start - prior.t <= 15 * 60_000 && (!trimmed.length || trimmed[0].t > start)) {
    return [{ ...prior, t: start }, ...trimmed];
  }
  return trimmed.length ? trimmed : candles;
}

/**
 * The 1D chart's 24-hour x-axis domain: 00:01 AM ET -> next 00:01 AM ET.
 * If `candles` belong to an earlier day (e.g. viewing Friday's session on
 * Saturday), frame that session's 24-hour window so the candles stay in view.
 */
export function sessionWindow1D(now, candles = null) {
  let start = tradingDayStart(now);
  if (candles?.length && candles[candles.length - 1].t < start) {
    start = tradingDayStart(candles[candles.length - 1].t);
  }
  return { t0: start, t1: nextTradingDayStart(start) };
}

export const SESSION_LABELS = {
  reg: "Market open",
  pre: "Pre-market",
  post: "After hours",
  overnight: "Overnight · 24 Hour Market",
  closed: "Market closed",
};

/** Parse a Robinhood `begins_at` timestamp. Daily/weekly/monthly bars are
 *  date-only (`YYYY-MM-DDT00:00:00Z`); anchor them at 12:00 PM ET of that
 *  calendar date so UTC-5/UTC-4 never shifts Monday's bar onto Sunday evening. */
function parseBarTime(iso, interval) {
  if (typeof iso !== "string") return NaN;
  if (interval === "day" || interval === "week" || interval === "month") {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
    if (m) return etToUtcMs(Number(m[1]), Number(m[2]), Number(m[3]), 12 * 60);
  }
  return Date.parse(iso);
}

/** Remove weekend and NYSE-holiday bars from multi-day ranges (1W..1Y).
 *  1D keeps 24h overnight activity (e.g. Sunday 8 PM ET open); 5Y/ALL use
 *  weekly/monthly aggregate bars stamped on week-start / 1st-of-month dates. */
export function stripNonTradingDays(candles, range) {
  if (range === "1D" || range === "5Y" || range === "ALL" || !candles?.length) return candles;
  return candles.filter((c) => {
    const p = etParts(c.t);
    return isTradingDay(p.year, p.month, p.day);
  });
}

function parseCandles(rows, interval, minT, checkTradingDay) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const candles = [];
  let prevT = -Infinity;
  let sorted = true;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const close = number(row.close_price);
    if (close === null) continue;
    const t = parseBarTime(row.begins_at, interval);
    if (!Number.isFinite(t) || t < minT) continue;
    if (checkTradingDay) {
      const p = etParts(t);
      if (!isTradingDay(p.year, p.month, p.day)) continue;
    }
    if (t < prevT) sorted = false;
    prevT = t;
    candles.push({ t, close, interpolated: Boolean(row.interpolated) });
  }
  if (!sorted) candles.sort((a, b) => a.t - b.t);
  return candles;
}

/**
 * Candles for a chart tab, oldest first: { t, close, interpolated }.
 * YTD is span=year trimmed to Jan 1 ET, exactly what the site does.
 */
export async function getHistoricals(symbol, range) {
  if (!RANGES.includes(range)) throw new RobinhoodError(`Unknown range ${range}.`);
  symbol = normalizeSymbol(symbol);
  const instrument = await getInstrument(symbol);
  const minT = range === "YTD" ? etToUtcMs(etParts(Date.now()).year, 1, 1, 0) : -Infinity;
  const checkTradingDay = range !== "1D" && range !== "5Y" && range !== "ALL";
  let lastError = null;
  for (const [span, interval, bounds] of RANGE_REQUESTS[range]) {
    const params = new URLSearchParams({ span, interval, bounds });
    if (span === "all") params.set("start", `${instrument.listDate ?? "1970-01-01"}T00:00:00Z`);
    try {
      const body = await getJson(`${API}/marketdata/historicals/${instrument.id}/?${params}`);
      if (range === "1D") {
        const prevClose = number(body?.previous_close_price);
        if (prevClose) {
          dayPrevCloses.set(symbol, prevClose);
          dayPrevCloses.set(instrument.symbol, prevClose);
        }
      }
      const candles = parseCandles(body?.historicals, interval, minT, checkTradingDay);
      if (!candles.length) throw new RobinhoodError("Robinhood returned no prices.");
      return candles;
    } catch (error) {
      lastError = error;
      if (error instanceof RobinhoodError && error.status === 400) continue; // next combo
      throw error;
    }
  }
  throw lastError ?? new RobinhoodError("Robinhood returned no prices.");
}

/**
 * Candles for many symbols in parallel batches: { [symbol]: candles }.
 * Invalid or empty symbols are omitted rather than failing the batch.
 */
export async function getHistoricalsBatch(symbols, range = "1D") {
  if (!RANGES.includes(range)) throw new RobinhoodError(`Unknown range ${range}.`);
  const wanted = uniqueSymbols(symbols);
  if (!wanted.length) return {};
  const out = {};
  if (range === "ALL") {
    const settled = await Promise.allSettled(wanted.map(async (s) => [s, await getHistoricals(s, range)]));
    for (const item of settled) {
      if (item.status === "fulfilled") {
        const [s, candles] = item.value;
        if (candles.length) out[s] = candles;
      }
    }
    return out;
  }
  const minT = range === "YTD" ? etToUtcMs(etParts(Date.now()).year, 1, 1, 0) : -Infinity;
  const checkTradingDay = range !== "1D" && range !== "5Y" && range !== "ALL";
  await Promise.all(chunkSymbols(wanted).map(async (chunk) => {
    let lastError = null;
    for (const [span, interval, bounds] of RANGE_REQUESTS[range]) {
      const params = new URLSearchParams({ symbols: chunk.join(","), span, interval, bounds });
      try {
        const body = await getJson(`${API}/marketdata/historicals/?${params}`);
        for (const item of Array.isArray(body?.results) ? body.results : []) {
          if (!item?.symbol) continue;
          if (range === "1D") {
            const prevClose = number(item.previous_close_price);
            if (prevClose) dayPrevCloses.set(item.symbol, prevClose);
          }
          const candles = parseCandles(item.historicals, interval, minT, checkTradingDay);
          if (candles.length > 0) out[item.symbol] = candles;
        }
        return;
      } catch (error) {
        lastError = error;
        if (error instanceof RobinhoodError && error.status === 400) continue; // next combo
        throw error;
      }
    }
    if (lastError) throw lastError;
  }));
  return out;
}

/**
 * The chart's geometry: the line scaled into its box as [x%, y%] points, the
 * baseline's y% (dashed reference), and the x% of the regular session's edges
 * (1D separators). Null with fewer than 2 points.
 * - With `xDomain` ({t0, t1}, used on 1D): x is proportional to wall-clock
 *   time across the 24-hour window, so published activity fills its real share
 *   of the day from 12:01 AM ET onward.
 * - Without `xDomain` (1W..ALL): x is spaced evenly by trading-bar index so
 *   nights, weekends and market holidays collapse completely with no flat gaps.
 */
export function chartGeometry(candles, baseline, { separators = false, xDomain = null } = {}) {
  if (!Array.isArray(candles) || candles.length < 2) return null;
  const hasBaseline = Number.isFinite(baseline) && baseline > 0;
  let min = hasBaseline ? baseline : Infinity;
  let max = hasBaseline ? baseline : -Infinity;
  for (let i = 0; i < candles.length; i++) {
    const v = candles[i].close;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (max - min < max * 1e-9) { min -= 1; max += 1; }
  const pad = (max - min) * 0.08; // keep the stroke inside the box
  min -= pad;
  max += pad;
  const y = (v) => Math.round((1 - (v - min) / (max - min)) * 10000) / 100;
  let points;
  let sep = [];
  if (xDomain) {
    const span = Math.max(1, xDomain.t1 - xDomain.t0);
    const xTime = (t) => Math.min(100, Math.max(0, Math.round(((t - xDomain.t0) / span) * 10000) / 100));
    points = candles.map((c) => [xTime(c.t), y(c.close)]);
    if (separators) {
      const day = etParts(xDomain.t0);
      if (isTradingDay(day.year, day.month, day.day)) {
        sep = [
          xTime(etToUtcMs(day.year, day.month, day.day, 9 * 60 + 30)),
          xTime(etToUtcMs(day.year, day.month, day.day, 16 * 60)),
        ];
      }
    }
  } else {
    const last = candles.length - 1;
    const xIdx = (i) => Math.round((i / last) * 10000) / 100;
    points = candles.map((c, i) => [xIdx(i), y(c.close)]);
  }
  return {
    points,
    reference: hasBaseline ? y(baseline) : null,
    separators: sep,
  };
}

/**
 * Splice live quote samples into a candle series.
 * - With `bounds=24_5`, 24-Hour-Market stocks already carry real 5-minute
 *   overnight trade candles (`interpolated: false`) starting at 12:00 AM ET:
 *   keep those real bars intact, drop any trailing `interpolated: true`
 *   placeholders past the last real trade, and append only newer live samples
 *   so the tip stays live between 5-minute bars.
 * - For non-24h symbols whose overnight bars are all `interpolated: true` (frozen
 *   at the 8 PM close), overlay `trail` onto the frozen stretch so live bid/ask
 *   quotes still draw movement while the panel is open.
 */
export function appendLive(candles, trail, now = Date.now()) {
  if (!Array.isArray(trail) || !trail.length || !candles?.length) return candles;
  const samples = trail.filter((s) => Number.isFinite(s?.t) && Number.isFinite(s?.close) && s.close > 0);
  if (!samples.length) return candles;
  let lastRealIdx = -1;
  for (let i = candles.length - 1; i >= 0; i--) {
    if (candles[i].interpolated === false) { lastRealIdx = i; break; }
  }
  if (lastRealIdx >= 0) {
    const real = candles.slice(0, lastRealIdx + 1);
    const tipT = real[real.length - 1].t;
    const newer = samples.filter((s) => s.t > tipT).map((s) => ({ t: s.t, close: s.close, interpolated: false }));
    return newer.length ? [...real, ...newer] : real;
  }
  const t0 = samples[0].t;
  const t1 = samples[samples.length - 1].t;
  const STALE_MS = 10 * 60 * 1000;
  const before = candles.filter((c) => c.t < t0);
  const after = now - t1 > STALE_MS ? candles.filter((c) => c.t > t1) : [];
  return [...before, ...samples.map((s) => ({ t: s.t, close: s.close })), ...after];
}

/**
 * Drop live-quote samples older than `since` or already superseded by closed
 * real (`interpolated === false`) 5-minute candles, keeping persisted state tiny.
 */
export function pruneLive(candles, trail, since) {
  if (!Array.isArray(trail) || !trail.length) return [];
  const real = candles ? candles.filter((c) => c.interpolated === false) : [];
  if (!real.length) return trail.filter((s) => s.t >= since);
  return trail.filter((s) => {
    if (s.t < since) return false;
    let lo = 0;
    let hi = real.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (real[mid].t <= s.t) { idx = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return idx < 0 || s.t >= real[idx].t + 5 * 60_000;
  });
}

// ---------------------------------------------------------------------------
// Formatting (no Intl in QuickJS: everything by hand).

const group = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

export function formatPrice(value) {
  if (!Number.isFinite(value) || value <= 0) return "—";
  const [whole, fraction] = value.toFixed(2).split(".");
  return `$${group(whole)}.${fraction}`;
}

export function formatChange(change, percent) {
  if (!Number.isFinite(change) || !Number.isFinite(percent)) return "—";
  const sign = change >= 0 ? "+" : "-";
  return `${sign}$${group(Math.abs(change).toFixed(2))} (${sign}${Math.abs(percent).toFixed(2)}%)`;
}

export function formatPercent(value) {
  if (!Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function clock(minutes) {
  const h24 = Math.floor(minutes / 60);
  const m = String(minutes % 60).padStart(2, "0");
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${m} ${h24 < 12 ? "AM" : "PM"}`;
}

/** Axis caption for one end of a chart, in ET: "9:30 AM EST", "Dec 7" or "Sep 2010". */
export function formatAxisET(epochMs, range) {
  const p = etParts(epochMs);
  const date = `${MONTHS[p.month - 1]} ${p.day}`;
  if (range === "1D" || range === "1W") return `${date} · ${clock(p.minutes)} ${p.zone}`;
  if (range === "5Y" || range === "ALL") return `${MONTHS[p.month - 1]} ${p.year}`;
  return date;
}

/** The chart tabs' comparison baseline: previous close for 1D, else the first close. */
export function baselineFor(range, candles, quote) {
  if (range === "1D" && Number.isFinite(quote?.previousClose) && quote.previousClose > 0) {
    return quote.previousClose;
  }
  return candles.length ? candles[0].close : null;
}

/** Relative age or ET date label for a news article (hand-rolled; no Intl in QuickJS). */
export function formatNewsAge(publishedAt, now = Date.now()) {
  if (!Number.isFinite(publishedAt) || publishedAt <= 0) return "";
  const elapsedSec = Math.max(0, Math.floor((now - publishedAt) / 1000));
  if (elapsedSec < 60) return "Just now";
  if (elapsedSec < 3600) return `${Math.floor(elapsedSec / 60)}m ago`;
  if (elapsedSec < 86_400) return `${Math.floor(elapsedSec / 3600)}h ago`;
  if (elapsedSec < 7 * 86_400) return `${Math.floor(elapsedSec / 86_400)}d ago`;
  const p = etParts(publishedAt);
  const nowYear = etParts(now).year;
  return p.year === nowYear ? `${MONTHS[p.month - 1]} ${p.day}` : `${MONTHS[p.month - 1]} ${p.day}, ${p.year}`;
}

// ---------------------------------------------------------------------------
// Ticker news (Yahoo Finance RSS + Search JSON, unauthenticated).

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  hellip: "\u2026",
};

const CDATA_RE = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
const ENTITY_RE = /&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g;
const HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^<>]*|\s*\/)?>/g;
const VALID_HTTP_URL_RE = /^https?:\/\/([^/?#\s]+)/i;
const RFC2822_DATE_RE = /(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s*(GMT|UTC|EST|EDT|[+-]\d{4})?/i;

const RSS_TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;
const RSS_DESC_RE = /<description\b[^>]*>([\s\S]*?)<\/description>/i;
const RSS_LINK_RE = /<link\b[^>]*>([\s\S]*?)<\/link>/i;
const RSS_PUBDATE_RE = /<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i;
const RSS_GUID_RE = /<guid\b[^>]*>([\s\S]*?)<\/guid>/i;

const PUBLISHER_BY_DOMAIN = {
  "finance.yahoo.com": "Yahoo Finance",
  "fool.com": "Motley Fool",
  "reuters.com": "Reuters",
  "stocktwits.com": "Stocktwits",
  "247wallst.com": "24/7 Wall St.",
  "benzinga.com": "Benzinga",
  "marketbeat.com": "MarketBeat",
  "barchart.com": "Barchart",
  "investors.com": "Investor's Business Daily",
  "barrons.com": "Barron's",
  "wsj.com": "WSJ",
  "cnbc.com": "CNBC",
  "seekingalpha.com": "Seeking Alpha",
  "investing.com": "Investing.com",
  "bloomberg.com": "Bloomberg",
  "marketwatch.com": "MarketWatch",
  "etf.com": "etf.com",
  "zacks.com": "Zacks",
  "tipranks.com": "TipRanks",
  "tikr.com": "TIKR",
};
const PUBLISHER_DOMAIN_ENTRIES = Object.entries(PUBLISHER_BY_DOMAIN);

function unwrapCdata(raw) {
  return typeof raw === "string" ? raw.replace(CDATA_RE, "$1") : "";
}

function decodeEntities(raw) {
  if (typeof raw !== "string" || !raw.includes("&")) return raw ?? "";
  return raw.replace(ENTITY_RE, (match, dec, hex, named) => {
    if (named) {
      const mapped = NAMED_ENTITIES[named] ?? NAMED_ENTITIES[named.toLowerCase()];
      return mapped !== undefined ? mapped : match;
    }
    const code = dec !== undefined ? Number(dec) : parseInt(hex, 16);
    if (code === 0xa0) return " ";
    if (Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
      return String.fromCodePoint(code);
    }
    return match;
  });
}

function normalizeTitleKey(title) {
  return String(title ?? "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, "\"")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanNewsUrl(raw) {
  if (typeof raw !== "string" || !raw) return "";
  const url = decodeEntities(unwrapCdata(raw)).trim();
  return VALID_HTTP_URL_RE.test(url) && !/\s/.test(url) ? url : "";
}

function publisherFromUrl(url) {
  const m = VALID_HTTP_URL_RE.exec(url);
  if (!m) return "Yahoo Finance";
  const host = m[1].toLowerCase().replace(/:\d+$/, "").replace(/^www\./, "");
  if (PUBLISHER_BY_DOMAIN[host]) return PUBLISHER_BY_DOMAIN[host];
  for (let i = 0; i < PUBLISHER_DOMAIN_ENTRIES.length; i++) {
    const [domain, label] = PUBLISHER_DOMAIN_ENTRIES[i];
    if (host.endsWith(`.${domain}`)) return label;
  }
  return host || "Yahoo Finance";
}

function parsePubDate(raw) {
  if (typeof raw !== "string" || !raw) return null;
  const m = RFC2822_DATE_RE.exec(raw.trim());
  if (!m) return null;
  const day = Number(m[1]);
  const mon = `${m[2][0].toUpperCase()}${m[2].slice(1, 3).toLowerCase()}`;
  const monthIdx = MONTHS.indexOf(mon);
  const year = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] ? Number(m[6]) : 0;
  if (monthIdx < 0 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null;
  const baseUtc = Date.UTC(year, monthIdx, day, hour, minute, second);
  if (!Number.isFinite(baseUtc)) return null;
  const tz = m[7] ? m[7].toUpperCase() : "UTC";
  let offsetMs = 0;
  if (tz === "EST") {
    offsetMs = -5 * 3_600_000;
  } else if (tz === "EDT") {
    offsetMs = -4 * 3_600_000;
  } else if (tz !== "GMT" && tz !== "UTC") {
    const sign = tz[0] === "-" ? -1 : 1;
    const tzH = Number(tz.slice(1, 3));
    const tzM = Number(tz.slice(3, 5));
    offsetMs = sign * (tzH * 60 + tzM) * 60_000;
  }
  return baseUtc - offsetMs;
}

function cleanSummary(rawDesc, title) {
  if (typeof rawDesc !== "string" || !rawDesc) return "";
  let text = decodeEntities(unwrapCdata(rawDesc));
  text = text.replace(HTML_TAG_RE, " ");
  text = decodeEntities(text).replace(/\s+/g, " ").trim();
  if (!text || normalizeTitleKey(text) === normalizeTitleKey(title)) return "";
  if (text.length <= 180) return text;
  const slice = text.slice(0, 181);
  const space = slice.lastIndexOf(" ");
  const cut = space >= 100 ? slice.slice(0, space) : text.slice(0, 180);
  return `${cut.replace(/[,;:\s]+$/, "")}…`;
}

function rssTag(block, re) {
  const m = re.exec(block);
  return m ? m[1] : "";
}

/** Parse Yahoo Finance RSS 2.0 XML `<item>` entries into clean article objects. */
export function parseNewsRss(xml) {
  if (typeof xml !== "string" || !xml) return [];
  const items = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRe.exec(xml)) !== null) {
    const block = match[1];
    const title = decodeEntities(unwrapCdata(rssTag(block, RSS_TITLE_RE))).replace(/\s+/g, " ").trim();
    if (!title) continue;
    const url = cleanNewsUrl(rssTag(block, RSS_LINK_RE));
    const guid = decodeEntities(unwrapCdata(rssTag(block, RSS_GUID_RE))).trim();
    const publishedAt = parsePubDate(decodeEntities(unwrapCdata(rssTag(block, RSS_PUBDATE_RE))));
    const summary = cleanSummary(rssTag(block, RSS_DESC_RE), title);
    const publisher = publisherFromUrl(url);
    items.push({
      id: guid || url || normalizeTitleKey(title),
      title,
      summary,
      publisher,
      url,
      publishedAt,
    });
  }
  return items;
}

async function fetchYahooText(url, headers) {
  const response = await fetch(url, { headers });
  const text = await response.text();
  if (!response.ok) throw new RobinhoodError(`Yahoo Finance returned HTTP ${response.status}.`, { status: response.status });
  return text;
}

async function fetchYahooJson(url) {
  const text = await fetchYahooText(url, HEADERS);
  return JSON.parse(text);
}

const inflightNews = new Map();

/** Recent news articles for a symbol, merging Yahoo Finance RSS snippets with Search metadata. */
export async function getNews(symbol, { limit = 12 } = {}) {
  symbol = normalizeSymbol(symbol);
  const yahooSymbol = symbol.replace(/\./g, "-");
  let pending = inflightNews.get(symbol);
  if (!pending) {
    pending = (async () => {
      try {
        const encoded = encodeURIComponent(yahooSymbol);
        const [rssRes, searchRes] = await Promise.allSettled([
          fetchYahooText(`${YAHOO_RSS_URL}?s=${encoded}&region=US&lang=en-US`, RSS_HEADERS),
          fetchYahooJson(`${YAHOO_SEARCH_URL}?q=${encoded}&quotesCount=0&newsCount=12`),
        ]);
        if (rssRes.status === "rejected" && searchRes.status === "rejected") {
          throw new RobinhoodError("Could not load news.");
        }
        const rssItems = rssRes.status === "fulfilled" ? parseNewsRss(rssRes.value) : [];
        const searchRows = searchRes.status === "fulfilled" && Array.isArray(searchRes.value?.news)
          ? searchRes.value.news
          : [];

        const items = [];
        const byId = new Map();
        const byTitle = new Map();
        for (const raw of rssItems) {
          const item = { ...raw };
          const tKey = normalizeTitleKey(item.title);
          if (!tKey) continue;
          if ((item.id && byId.has(item.id)) || byTitle.has(tKey)) continue;
          items.push(item);
          if (item.id) byId.set(item.id, item);
          byTitle.set(tKey, item);
        }

        for (const row of searchRows) {
          if (!row || typeof row !== "object") continue;
          const id = typeof row.uuid === "string" ? row.uuid.trim() : "";
          const title = typeof row.title === "string"
            ? decodeEntities(row.title).replace(/\s+/g, " ").trim()
            : "";
          const tKey = title ? normalizeTitleKey(title) : "";
          const publisher = typeof row.publisher === "string" ? row.publisher.trim() : "";
          const url = cleanNewsUrl(row.link);
          const pubSec = Number(row.providerPublishTime);
          const publishedAt = Number.isFinite(pubSec) && pubSec > 0 ? Math.round(pubSec * 1000) : null;

          const existing = (id && byId.get(id)) || (tKey && byTitle.get(tKey)) || null;
          if (existing) {
            if (publisher) existing.publisher = publisher;
            if (publishedAt !== null) existing.publishedAt = publishedAt;
            if (!existing.url && url) existing.url = url;
            if (id && !byId.has(id)) {
              if (!existing.id) existing.id = id;
              byId.set(id, existing);
            }
          } else if (title && url) {
            const item = {
              id: id || url || tKey,
              title,
              summary: "",
              publisher: publisher || publisherFromUrl(url),
              url,
              publishedAt,
            };
            items.push(item);
            if (item.id) byId.set(item.id, item);
            if (tKey) byTitle.set(tKey, item);
          }
        }

        items.sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0));
        return items;
      } finally {
        if (inflightNews.get(symbol) === pending) inflightNews.delete(symbol);
      }
    })();
    inflightNews.set(symbol, pending);
  }
  const all = await pending;
  return all.slice(0, Math.max(0, limit));
}
