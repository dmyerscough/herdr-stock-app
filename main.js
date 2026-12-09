// Stocks: a Robinhood watchlist panel. The list shows every ticker's price,
// day change and 24-hour sparkline; clicking a row opens its chart in place
// with the Robinhood tabs 1D 1W 1M 3M YTD 1Y 5Y ALL and recent ticker news
// below. The 1D tab spans the 24-hour day resetting at 12:01 AM ET
// (bounds=24_5), while 1W..ALL strip weekends and NYSE holidays.
import { View, div, image, svg, PathBuilder, Background } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { nextCommand, setShared, shared, theme, window as appWindow } from "herdr";
import * as RH from "./robinhood.js";

// The watchlist lives in Herdr's shared state (persisted), so every copy sees one list.
const STORE = "stocks.watchlist.v1";
// Live overnight samples bridge the gap between closed 5-minute 24_5 bars
// (and provide overnight movement for non-24h symbols whose bars stay flat).
const TRAIL_STORE = "stocks.livetrail.v1";
const STARTER = ["VOO", "NVDA", "AAPL", "MSFT", "AMZN", "TSLA"];
const QUOTE_INTERVAL_MS = 60_000;
const LIVE_SAMPLE_MS = 15_000;
const NEWS_TTL_MS = 5 * 60_000;
const LOGO = "mods/stocks/icon.svg";
const SPINNER = "mods/workspace-chrome/spinner.svg";
const PULSE = { from: 0.3, to: 0.85, period: 1100 };
const SKELETON_NAME_WIDTHS = [86, 56, 68, 78, 62, 52];
const NEWS_SKELETON_ROWS = [
  [68, 42, "94%", "70%"],
  [56, 38, "88%", "60%"],
  [74, 44, "92%", "76%"],
];
// Robinhood's up/down, through the theme so light and dark both read well.
const up = (t) => t.ansi2;
const down = (t) => t.ansi1;

function readPrefs(value) {
  if (value === undefined || value === null) return { version: 1, symbols: [...STARTER], paused: false };
  const saved = typeof value === "object" ? value : null;
  const symbols = [];
  if (saved?.version === 1 && Array.isArray(saved.symbols)) {
    for (const raw of saved.symbols) {
      try {
        const symbol = RH.normalizeSymbol(raw);
        if (!symbols.includes(symbol)) symbols.push(symbol);
      } catch { /* skip one bad entry, not the whole list */ }
    }
  }
  return { version: 1, symbols, paused: saved?.version === 1 && saved.paused === true };
}

function prefsMatch(raw, prefs) {
  if (raw === undefined || raw === null) {
    if (prefs.paused || prefs.symbols.length !== STARTER.length) return false;
    for (let i = 0; i < STARTER.length; i++) if (prefs.symbols[i] !== STARTER[i]) return false;
    return true;
  }
  if (typeof raw !== "object" || raw.version !== 1) return false;
  if (Boolean(raw.paused) !== prefs.paused) return false;
  const arr = raw.symbols;
  if (!Array.isArray(arr) || arr.length !== prefs.symbols.length) return false;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] !== prefs.symbols[i]) return false;
  }
  return true;
}

/** Validate the persisted trail and drop anything before today's 00:01 AM ET —
 *  only the 1D chart uses it, and 1D only shows the active 24-hour day. */
function readTrail(value) {
  const since = RH.tradingDayStart(Date.now());
  const trail = {};
  if (typeof value !== "object" || value === null) return trail;
  for (const [symbol, samples] of Object.entries(value)) {
    try { RH.normalizeSymbol(symbol); } catch { continue; }
    if (!Array.isArray(samples)) continue;
    const clean = samples
      .filter((s) => Number.isFinite(s?.t) && Number.isFinite(s?.close) && s.close > 0 && s.t >= since)
      .slice(-2000);
    if (clean.length) trail[symbol] = clean;
  }
  return trail;
}

/** Binary search for the candle closest in time to `targetT` (candles are sorted). */
function nearestCandleIndex(candles, targetT) {
  let lo = 0;
  let hi = candles.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].t < targetT) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(candles[lo - 1].t - targetT) <= Math.abs(candles[lo].t - targetT)) {
    return lo - 1;
  }
  return lo;
}

/** Build reusable geometry + immutable native GPUI `Path` handles for a series. */
function compilePlot(candles, baseline, { fill, separators = false, xDomain = null }) {
  const geom = RH.chartGeometry(candles, baseline, { separators, xDomain });
  if (!geom) return null;
  const refPath = geom.reference !== null
    ? PathBuilder.stroke(1).dash_array([3, 3]).move_to("0%", `${geom.reference}%`).line_to("100%", `${geom.reference}%`).build()
    : null;
  const sepPaths = geom.separators.map((sx) =>
    PathBuilder.stroke(1).dash_array([2, 3]).move_to(`${sx}%`, "0%").line_to(`${sx}%`, "100%").build());
  let fillPath = null;
  if (fill) {
    const firstX = geom.points[0][0];
    const lastX = geom.points[geom.points.length - 1][0];
    let area = PathBuilder.fill().move_to(`${firstX}%`, "100%");
    for (let i = 0; i < geom.points.length; i++) {
      area = area.line_to(`${geom.points[i][0]}%`, `${geom.points[i][1]}%`);
    }
    fillPath = area.line_to(`${lastX}%`, "100%").close().build();
  }
  let line = PathBuilder.stroke(fill ? 2 : 1.25);
  for (let i = 0; i < geom.points.length; i++) {
    const [x, y] = geom.points[i];
    line = i ? line.line_to(`${x}%`, `${y}%`) : line.move_to(`${x}%`, `${y}%`);
  }
  return { geom, refPath, sepPaths, fillPath, linePath: line.build() };
}

export default class Stocks extends View {
  init(_props, cx) {
    this.prefs = readPrefs(shared(STORE));
    this.quotes = {};
    this.errors = {};
    this.names = {};
    this.sparks = {};
    this.sparkPlots = {};
    // Live-price samples per symbol, appended to the frozen overnight candles.
    this.liveTrail = readTrail(shared(TRAIL_STORE));
    this.quotesLoading = false;
    this.pendingForceRefresh = false;
    this.lastQuoteFetch = 0;
    this.lastSparkFetch = 0;
    this.message = "";
    // Chart view state (null: the watchlist shows).
    this.selected = null;
    this.range = "1D";
    this.chart = null; // { symbol, range, candles }
    this.chartPlot = null;
    this.chartCache = new Map(); // "${symbol}:${range}" -> { candles, at }
    this.chartReqId = 0;
    this.chartLoading = false;
    this.chartError = "";
    this.hoverIndex = null; // hovered candle in the open chart
    this.newsCache = new Map(); // symbol -> { items, at }
    this.newsLoading = false;
    this.newsError = "";
    this.newsReqId = 0;
    // Add-ticker field.
    this.typed = "";
    this.notice = "";
    this.error = "";
    this.inputFocused = false;
    this.input = InputState.new({ placeholder: "Add a ticker: VOO, NVDA, BRK.B" });
    this.input.on("change", () => { this.typed = this.input.value(); });
    this.input.on("submit", (_e, cx) => this.add(cx));
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });

    cx.timer.every(LIVE_SAMPLE_MS, (cx) => this.refreshQuotes(cx));
    this.refreshQuotes(cx);
    // `stocks.refresh` and `stocks.pause` (palette entries; bindable in keys.json).
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "refresh") this.refreshQuotes(cx, { force: true });
        else if (command === "pause") this.act(cx, () => this.togglePause());
        cx.notify();
      }
    });
  }

  // ------------------------------------------------------------------ state

  sync() {
    const raw = shared(STORE);
    if (prefsMatch(raw, this.prefs)) return;
    const prefs = readPrefs(raw);
    this.prefs = prefs;
    const keep = new Set(prefs.symbols);
    for (const record of [this.quotes, this.errors, this.names, this.sparks, this.sparkPlots, this.liveTrail]) {
      for (const key of Object.keys(record)) if (!keep.has(key)) delete record[key];
    }
    for (const key of this.chartCache.keys()) {
      const sep = key.indexOf(":");
      const sym = sep >= 0 ? key.slice(0, sep) : key;
      if (!keep.has(sym)) this.chartCache.delete(key);
    }
    for (const sym of this.newsCache.keys()) {
      if (!keep.has(sym)) this.newsCache.delete(sym);
    }
    if (this.selected && !keep.has(this.selected)) {
      this.selected = null;
      this.chart = null;
      this.chartPlot = null;
      this.hoverIndex = null;
      ++this.newsReqId;
      this.newsLoading = false;
      this.newsError = "";
    }
  }

  act(cx, action) {
    this.error = "";
    try { this.notice = action() ?? ""; } catch (cause) {
      this.notice = "";
      this.error = cause instanceof Error ? cause.message : "Could not save the watchlist.";
    }
    cx.notify();
  }

  edit(change) {
    const prefs = readPrefs(shared(STORE));
    const message = change(prefs);
    setShared(STORE, prefs);
    this.prefs = prefs;
    return message;
  }

  add(cx) {
    this.act(cx, () => {
      const message = this.edit((p) => {
        const symbol = RH.normalizeSymbol(this.typed);
        if (p.symbols.includes(symbol)) return `${symbol} is already on your watchlist.`;
        p.symbols.push(symbol);
        return `Added ${symbol}.`;
      });
      this.input.set_value("");
      this.typed = "";
      this.refreshQuotes(cx, { force: true });
      return message;
    });
  }

  remove(cx, symbol) {
    this.act(cx, () => this.edit((p) => {
      if (!p.symbols.includes(symbol)) return `${symbol} is not on your watchlist.`;
      p.symbols = p.symbols.filter((s) => s !== symbol);
      return `Removed ${symbol}.`;
    }));
  }

  togglePause() {
    return this.edit((p) => {
      p.paused = !p.paused;
      return p.paused ? "Automatic refresh paused." : "Automatic refresh resumed.";
    });
  }

  select(cx, symbol) {
    this.selected = symbol;
    this.chartError = "";
    this.newsError = "";
    this.hoverIndex = null;
    this.openChart(cx);
    this.ensureNews(cx, symbol);
  }

  setRange(cx, range) {
    if (range === this.range) return;
    this.range = range;
    this.chartError = "";
    this.hoverIndex = null;
    this.openChart(cx);
  }

  openChart(cx) {
    const symbol = this.selected;
    if (!symbol) return;
    const range = this.range;
    const now = Date.now();
    if (range === "1D" && this.sparks[symbol]?.length) {
      ++this.chartReqId;
      const candles = this.mergeLive(RH.trimForSession(this.sparks[symbol], "1D", now), symbol);
      this.sparks[symbol] = candles;
      this.chart = { symbol, range: "1D", candles };
      this.chartLoading = false;
      cx.notify();
      if (now - this.lastSparkFetch >= QUOTE_INTERVAL_MS) {
        this.fetchChart(cx, { quiet: true });
      } else if (!this.names[symbol]) {
        this.ensureName(cx, symbol);
      }
      return;
    }
    const cached = this.chartCache.get(`${symbol}:${range}`);
    if (cached?.candles?.length) {
      ++this.chartReqId;
      const candles = range === "1D"
        ? this.mergeLive(RH.trimForSession(cached.candles, "1D", now), symbol)
        : cached.candles;
      this.chart = { symbol, range, candles };
      this.chartLoading = false;
      cx.notify();
      if (now - cached.at >= QUOTE_INTERVAL_MS) {
        this.fetchChart(cx, { quiet: true });
      } else if (!this.names[symbol]) {
        this.ensureName(cx, symbol);
      }
      return;
    }
    this.chart = null;
    this.fetchChart(cx);
  }

  ensureName(cx, symbol) {
    cx.spawn(async (cx) => {
      try {
        const inst = await RH.getInstrument(symbol);
        if (inst?.name && this.prefs.symbols.includes(symbol)) {
          this.names[symbol] = inst.name;
          cx.notify();
        }
      } catch { /* best-effort header subtitle */ }
    });
  }

  back(cx) {
    ++this.chartReqId;
    ++this.newsReqId;
    this.selected = null;
    this.chart = null;
    this.chartLoading = false;
    this.newsLoading = false;
    this.newsError = "";
    this.hoverIndex = null;
    cx.notify();
  }

  // Sample the live quote during the overnight session; overnight candles
  // freeze, so these points are what make the chart track the real price.
  recordLive(symbol) {
    if (RH.sessionBucket(Date.now()) !== "overnight") return;
    const live = RH.currentPrice(this.quotes[symbol]);
    if (!Number.isFinite(live) || live <= 0) return;
    const since = RH.tradingDayStart(Date.now());
    const trail = (this.liveTrail[symbol] = (this.liveTrail[symbol] ?? []).filter((s) => s.t >= since));
    trail.push({ t: Date.now(), close: live });
    if (trail.length > 2000) trail.shift();
  }

  mergeLive(candles, symbol) {
    return RH.appendLive(candles, this.liveTrail[symbol]);
  }

  // ------------------------------------------------------------------ network

  refreshQuotes(cx, { force = false } = {}) {
    if (this.quotesLoading) {
      if (force) this.pendingForceRefresh = true;
      return;
    }
    if (!force && this.prefs.paused) return;
    if (!force && appWindow()?.visible === false) return; // pause while hidden
    // Overnight the quote is the only moving data: sample it every 15s.
    // Otherwise the regular 60s cadence is enough (candles track the tape).
    if (!force && RH.sessionBucket(Date.now()) !== "overnight"
        && Date.now() - this.lastQuoteFetch < QUOTE_INTERVAL_MS) return;
    const symbols = [...this.prefs.symbols];
    if (!symbols.length) return;
    const missingNames = symbols.filter((s) => !this.names[s]);
    const needSparks = force
      || Date.now() - this.lastSparkFetch >= QUOTE_INTERVAL_MS
      || symbols.some((s) => !this.sparks[s]?.length);
    this.quotesLoading = true;
    this.lastQuoteFetch = Date.now();
    cx.spawn(async (cx) => {
      try {
        this.message = "";
        const active = (s) => this.prefs.symbols.includes(s);
        if (force && this.selected && this.range !== "1D") {
          this.fetchChart(cx, { quiet: Boolean(this.chart) });
        }
        if (force && this.selected) {
          this.ensureNews(cx, this.selected, { force: true });
        }
        const quotesTask = RH.getQuotes(symbols).then((quotes) => {
          const now = Date.now();
          for (const symbol of symbols) {
            if (!active(symbol) || !quotes[symbol]) continue;
            quotes[symbol].previousClose = RH.previousCloseFor(symbol, quotes[symbol]);
            this.quotes[symbol] = quotes[symbol];
            this.recordLive(symbol);
            if (this.sparks[symbol]?.length) {
              const merged = this.mergeLive(RH.trimForSession(this.sparks[symbol], "1D", now), symbol);
              this.sparks[symbol] = merged;
              const cached1D = this.chartCache.get(`${symbol}:1D`);
              if (cached1D) this.chartCache.set(`${symbol}:1D`, { candles: merged, at: cached1D.at });
            }
            delete this.errors[symbol];
          }
          setShared(TRAIL_STORE, this.liveTrail);
          // Extend the open chart's line with the fresh sample between candle refetches,
          // and trim across the 00:01 AM ET boundary so 1D resets promptly.
          if (this.selected && this.range === "1D" && this.chart?.symbol === this.selected && this.chart?.range === "1D") {
            const candles = this.sparks[this.selected]
              ?? this.mergeLive(RH.trimForSession(this.chart.candles, "1D", now), this.selected);
            this.chart = { symbol: this.selected, range: "1D", candles };
          }
          cx.notify();
          return quotes;
        });

        const namesTask = missingNames.length
          ? RH.getInstruments(missingNames).then((found) => {
            let changed = false;
            for (const [sym, inst] of Object.entries(found)) {
              if (active(sym) && inst?.name) {
                this.names[sym] = inst.name;
                changed = true;
              }
            }
            if (changed) cx.notify();
            return found;
          })
          : null;

        const sparksTask = needSparks
          ? RH.getHistoricalsBatch(symbols, "1D").then((batch) => {
            const now = Date.now();
            this.lastSparkFetch = now;
            const since = RH.tradingDayStart(now);
            let trailPruned = false;
            for (const sym of symbols) {
              if (!active(sym)) continue;
              const candles = batch[sym];
              if (!candles?.length) continue;
              if (this.liveTrail[sym]?.length) {
                this.liveTrail[sym] = RH.pruneLive(candles, this.liveTrail[sym], since);
                if (!this.liveTrail[sym].length) delete this.liveTrail[sym];
                trailPruned = true;
              }
              if (this.quotes[sym]) {
                this.quotes[sym].previousClose = RH.previousCloseFor(sym, this.quotes[sym]);
              }
              const merged = this.mergeLive(RH.trimForSession(candles, "1D", now), sym);
              this.sparks[sym] = merged;
              this.chartCache.set(`${sym}:1D`, { candles: merged, at: now });
              delete this.errors[sym];
            }
            if (trailPruned) setShared(TRAIL_STORE, this.liveTrail);
            if (this.selected && this.range === "1D" && this.sparks[this.selected]?.length) {
              this.chart = { symbol: this.selected, range: "1D", candles: this.sparks[this.selected] };
              this.chartError = "";
              this.chartLoading = false;
            }
            cx.notify();
            return batch;
          })
          : null;

        const [quotesRes, _namesRes, sparksRes] = await Promise.allSettled([quotesTask, namesTask, sparksTask]);
        if (quotesRes.status === "rejected") {
          const cause = quotesRes.reason;
          this.message = cause instanceof Error ? cause.message : "Could not reach Robinhood.";
        }
        const freshQuotes = quotesRes.status === "fulfilled" ? quotesRes.value : null;
        const freshSparks = needSparks && sparksRes.status === "fulfilled" ? sparksRes.value : null;
        for (const symbol of symbols) {
          if (!active(symbol)) continue;
          const gotQuote = Boolean(freshQuotes?.[symbol]);
          const gotSpark = Boolean(freshSparks?.[symbol]?.length);
          if (gotQuote || gotSpark) {
            delete this.errors[symbol];
          } else if ((!this.quotes[symbol] && !this.sparks[symbol]?.length) || (freshQuotes && !gotQuote)) {
            this.errors[symbol] = "Robinhood returned no quote.";
          }
        }
      } finally {
        this.quotesLoading = false;
        if (this.pendingForceRefresh) {
          this.pendingForceRefresh = false;
          this.refreshQuotes(cx, { force: true });
        }
        cx.notify();
      }
    });
  }

  fetchChart(cx, { quiet = false } = {}) {
    if (!this.selected) return;
    const symbol = this.selected;
    const range = this.range;
    const reqId = ++this.chartReqId;
    if (!quiet) {
      this.chartLoading = true;
      this.chartError = "";
      this.hoverIndex = null;
      cx.notify();
    }
    cx.spawn(async (cx) => {
      try {
        const [fetched, inst] = await Promise.all([
          RH.getHistoricals(symbol, range),
          this.names[symbol] ? null : RH.getInstrument(symbol),
        ]);
        if (inst?.name && this.prefs.symbols.includes(symbol)) {
          this.names[symbol] = inst.name;
        }
        const now = Date.now();
        if (range === "1D") {
          const since = RH.tradingDayStart(now);
          if (this.liveTrail[symbol]?.length) {
            this.liveTrail[symbol] = RH.pruneLive(fetched, this.liveTrail[symbol], since);
            if (!this.liveTrail[symbol].length) delete this.liveTrail[symbol];
          }
          if (this.quotes[symbol]) {
            this.quotes[symbol].previousClose = RH.previousCloseFor(symbol, this.quotes[symbol]);
          }
        }
        let candles = RH.trimForSession(fetched, range, now);
        if (range === "1D") candles = this.mergeLive(candles, symbol);
        if (this.prefs.symbols.includes(symbol)) {
          this.chartCache.set(`${symbol}:${range}`, { candles, at: now });
          if (range === "1D") {
            this.sparks[symbol] = candles;
            delete this.errors[symbol];
          }
        }
        if (reqId !== this.chartReqId || this.selected !== symbol || this.range !== range) return; // stale answer
        this.chart = { symbol, range, candles };
        this.chartError = "";
      } catch (cause) {
        if (reqId !== this.chartReqId || this.selected !== symbol || this.range !== range) return;
        if (!quiet || !this.chart || this.chart.symbol !== symbol || this.chart.range !== range) {
          this.chart = null;
          this.chartError = cause instanceof Error ? cause.message : "Could not load the chart.";
        }
      } finally {
        if (reqId === this.chartReqId && this.selected === symbol && this.range === range) {
          this.chartLoading = false;
          cx.notify();
        }
      }
    });
  }

  ensureNews(cx, symbol, { force = false } = {}) {
    if (!symbol || this.selected !== symbol) return;
    const cached = this.newsCache.get(symbol);
    if (cached && !force && Date.now() - cached.at < NEWS_TTL_MS) {
      ++this.newsReqId;
      this.newsLoading = false;
      this.newsError = "";
      cx.notify();
      return;
    }
    this.fetchNews(cx, symbol, { quiet: Boolean(cached) });
  }

  fetchNews(cx, symbol, { quiet = false } = {}) {
    if (!symbol || this.selected !== symbol) return;
    const reqId = ++this.newsReqId;
    this.newsLoading = true;
    if (!quiet) this.newsError = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const items = await RH.getNews(symbol);
        if (this.prefs.symbols.includes(symbol)) {
          this.newsCache.set(symbol, { items, at: Date.now() });
        }
        if (reqId !== this.newsReqId || this.selected !== symbol) return;
        this.newsError = "";
      } catch (cause) {
        if (reqId !== this.newsReqId || this.selected !== symbol) return;
        if (!quiet || !this.newsCache.has(symbol)) {
          this.newsError = cause instanceof Error ? cause.message : "Could not load news.";
        }
      } finally {
        if (reqId === this.newsReqId && this.selected === symbol) {
          this.newsLoading = false;
          cx.notify();
        }
      }
    });
  }

  // ------------------------------------------------------------------ drawing

  changeColor(t, change) {
    return change === null || change === undefined || !Number.isFinite(change)
      ? t.dim : change >= 0 ? up(t) : down(t);
  }

  sparkPlotFor(symbol, candles, baseline, xDomain) {
    if (!candles?.length) return null;
    const t0 = xDomain ? xDomain.t0 : null;
    const cached = this.sparkPlots[symbol];
    if (cached && cached.candles === candles && cached.baseline === baseline && cached.t0 === t0) {
      return cached.plot;
    }
    const plot = compilePlot(candles, baseline, { fill: false, xDomain });
    this.sparkPlots[symbol] = { candles, baseline, t0, plot };
    return plot;
  }

  chartPlotFor(candles, baseline, range, domain) {
    if (!candles?.length) return null;
    const t0 = domain ? domain.t0 : null;
    const cached = this.chartPlot;
    if (cached && cached.candles === candles && cached.baseline === baseline
        && cached.range === range && cached.t0 === t0) {
      return cached.plot;
    }
    const plot = compilePlot(candles, baseline, {
      fill: true,
      separators: range === "1D",
      xDomain: domain,
    });
    this.chartPlot = { candles, baseline, range, t0, plot };
    return plot;
  }

  // Pointer over the big chart: fraction across the box (0-1) or null on exit.
  hoverChart(fraction, cx) {
    const chart = this.chart;
    if (!chart || chart.symbol !== this.selected || chart.range !== this.range || !chart.candles.length) return;
    const count = chart.candles.length;
    let index = null;
    if (fraction !== null) {
      if (this.chartDomain) {
        // Fixed session axis: map the fraction to a time, then the nearest candle.
        const t = this.chartDomain.t0 + fraction * (this.chartDomain.t1 - this.chartDomain.t0);
        index = nearestCandleIndex(chart.candles, t);
      } else {
        index = Math.max(0, Math.min(count - 1, Math.round(fraction * (count - 1))));
      }
    }
    if (index !== this.hoverIndex) {
      this.hoverIndex = index;
      cx.notify();
    }
  }

  // Render precompiled GPUI `Path` handles (`plot` from `compilePlot`).
  // `hoverPoint` ([x%, y%]) draws a crosshair and dot; `onHover` makes the box
  // report pointer fractions.
  chartBox(t, plot, color, { height, hoverPoint = null, onHover = null }) {
    const box = div().relative().flex_none().w_full().h(height);
    if (onHover) {
      box.on_mouse_move((e, cx) => {
        if (!e.local_position || !e.bounds?.width) return;
        onHover(Math.min(1, Math.max(0, e.local_position.x / e.bounds.width)), cx);
      });
      box.on_hover((hovered, cx) => { if (!hovered) onHover(null, cx); });
    }
    if (!plot) return box;
    const layer = (path, paint) => window.paint_path(path, paint).absolute().top(0).left(0).size_full();
    let out = box;
    if (plot.refPath) out = out.child(layer(plot.refPath, t.border));
    for (const sepPath of plot.sepPaths) out = out.child(layer(sepPath, t.border));
    if (plot.fillPath) out = out.child(layer(plot.fillPath, Background.solid(color).opacity(0.16)));
    out = out.child(layer(plot.linePath, color));
    if (hoverPoint) {
      out = out.child(layer(
        PathBuilder.stroke(1).dash_array([2, 3]).move_to(`${hoverPoint[0]}%`, "0%").line_to(`${hoverPoint[0]}%`, "100%").build(),
        t.dim));
      out = out.child(div().absolute().flex_none().w(9).h(9).rounded_full().bg(color).border_1().border_color(t.chrome)
        .left(`${hoverPoint[0]}%`).top(`${hoverPoint[1]}%`).ml(-5).mt(-5));
    }
    return out;
  }

  button(t, id, label, onClick) {
    return h_flex().id(id).flex_none().h(22).px(8).items_center().rounded(5).border_1().border_color(t.border)
      .text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => onClick(cx)).child(label);
  }

  spinner(t, size = 13) {
    return svg(SPINNER).size(size).flex_none().text_color(t.working).spin(900);
  }

  skeletonPill(t, width, height, radius = 3) {
    return div().flex_none().w(width).h(height).rounded(radius)
      .bg(t.raised).border_1().border_color(t.border).loop("opacity", PULSE);
  }

  sparkPlaceholder(t) {
    return h_flex().flex_none().w(56).h(22).items_center()
      .child(div().w_full().h(11).rounded(4).bg(t.raised).border_1().border_color(t.border)
        .loop("opacity", PULSE));
  }

  // ------------------------------------------------------------------ views

  render() {
    const t = theme();
    this.sync();
    const root = v_flex().id("stocks").size_full().bg(t.chrome).text_color(t.foreground).text_size(12.5);
    return this.selected ? this.detail(root, t) : this.panel(root, t);
  }

  panel(root, t) {
    const { paused, symbols } = this.prefs;
    const hasAnyWatchlistData = symbols.some((s) =>
      Boolean(this.quotes[s] || this.sparks[s]?.length || this.errors[s]));
    const isColdLoading = symbols.length > 0 && this.quotesLoading && !hasAnyWatchlistData && !this.message;
    const statusColor = paused ? t.blocked : this.quotesLoading ? t.working : t.done;
    const status = paused ? "Auto-refresh paused"
      : isColdLoading ? "Fetching market data…"
      : this.quotesLoading ? "Refreshing quotes…"
      : RH.sessionBucket(Date.now()) === "overnight"
      ? `Live overnight · sampling every ${LIVE_SAMPLE_MS / 1000}s`
      : `Auto-refresh every ${QUOTE_INTERVAL_MS / 1000}s`;

    const header = v_flex().flex_none().px(12).pt(12).gap(6)
      .child(h_flex().items_center().gap(7)
        .child(image(LOGO).flex_none().w(18).h(18).rounded(5))
        .child(div().flex_none().text_size(13.5).font_semibold().child("Stocks"))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
          .child(`${symbols.length} ${symbols.length === 1 ? "ticker" : "tickers"}`))
        .child(this.button(t, "stocks-refresh", "Refresh", (cx) => { this.refreshQuotes(cx, { force: true }); cx.notify(); }))
        .child(this.button(t, "stocks-pause", paused ? "Resume" : "Pause", (cx) => this.act(cx, () => this.togglePause()))))
      .child(h_flex().items_center().gap(6)
        .child(div().flex_none().w(6).h(6).rounded_full().bg(statusColor)
          .when(this.quotesLoading, (el) => el.loop("opacity", { from: 0.35, to: 1, period: 1200 })))
        .child(div().text_size(11.5).text_color(statusColor).child(status)));

    const field = v_flex().flex_none().px(12).pt(10).gap(6)
      .child(Input.new(this.input).h(30).px(8).rounded(6).border_1()
        .border_color(this.inputFocused ? t.accent : t.input).bg(t.background).text_size(12).text_color(t.foreground))
      .when(Boolean(this.error), (el) => el.child(div().text_size(11.5).text_color(down(t)).child(this.error)))
      .when(!this.error && Boolean(this.notice), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(this.notice)))
      .when(Boolean(this.message), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(this.message)));

    const now = Date.now();
    const rows = symbols.map((symbol, index) => {
      const quote = this.quotes[symbol];
      const failed = this.errors[symbol];
      const name = this.names[symbol];
      const rowPrice = quote ? (RH.currentPrice(quote, now) ?? quote.price) : null;
      const change = rowPrice && quote?.previousClose
        ? (rowPrice - quote.previousClose) / quote.previousClose * 100 : null;
      const color = this.changeColor(t, change);
      const spark = this.sparks[symbol];
      const sparkWindow = spark ? RH.sessionWindow1D(now, spark) : null; // 24h day from 12:01 AM ET
      const plot = spark ? this.sparkPlotFor(symbol, spark, quote?.previousClose ?? null, sparkWindow) : null;
      const rowFetching = !rowPrice && !failed && this.quotesLoading;
      const sparkFetching = !plot && !failed && this.quotesLoading;
      const nameSkeletonW = SKELETON_NAME_WIDTHS[index % SKELETON_NAME_WIDTHS.length];
      return h_flex().pl(12).pr(10).gap(6).items_center().hover((s) => s.bg(t.hover))
        .child(v_flex().id(`stocks-row-${symbol}`).flex_1().min_w(0).py(7).gap(3).cursor_pointer()
          .on_click((_e, cx) => this.select(cx, symbol))
          .child(h_flex().gap(10).items_center()
            .child(v_flex().flex_1().min_w(0).gap(1)
              .child(div().font_semibold().truncate().child(symbol))
              .when(Boolean(name) || failed || !this.quotesLoading, (el) =>
                el.child(div().text_size(11).text_color(t.dim).truncate().child(name ?? "")))
              .when(!name && !failed && this.quotesLoading, (el) =>
                el.child(h_flex().h(15).items_center().child(this.skeletonPill(t, nameSkeletonW, 7, 3)))))
            .when(Boolean(plot), (el) => el.child(this.chartBox(t, plot, color, { height: 22 }).w(56).flex_none()))
            .when(sparkFetching, (el) => el.child(this.sparkPlaceholder(t)))
            .child(v_flex().flex_none().w(92).gap(1)
              .when(isColdLoading, (el) => el
                .child(h_flex().h(18).items_center().justify_end().child(this.skeletonPill(t, 54, 9, 4)))
                .child(h_flex().h(15).items_center().justify_end().child(this.skeletonPill(t, 38, 7, 3))))
              .when(!isColdLoading, (el) => el
                .when(rowFetching, (col) => col.child(h_flex().h(18).gap(5).items_center().justify_end()
                  .child(this.spinner(t, 11))
                  .child(div().text_size(11.5).text_color(t.muted).child("Fetching…"))))
                .when(!rowFetching, (col) => col.child(div().text_right().text_color(quote && !failed ? t.foreground : t.dim)
                  .child(rowPrice ? RH.formatPrice(rowPrice) : failed ? "Unavailable" : "Waiting…")))
                .child(div().text_right().text_size(11).text_color(color).child(RH.formatPercent(change))))))
          .when(Boolean(failed), (el) => el.child(div().text_size(11).text_color(t.blocked)
            .child(`${quote ? "Cached quote · " : ""}${failed}`))))
        .child(div().id(`stocks-remove-${symbol}`).flex_none().w(14).text_right().text_color(t.dim).cursor_pointer()
          .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.remove(cx, symbol))
          .child("×"));
    });

    const list = v_flex().id("stocks-list").flex_1().min_h(0).pt(8).overflow_y_scrollbar()
      .when(!symbols.length, (el) => el.child(div().px(12).py(6).text_color(t.dim)
        .child("Your watchlist is empty. Add a ticker above.")))
      .when(isColdLoading, (el) => el.child(div().px(12).pb(4).child(
        h_flex().id("stocks-cold-loading").px(10).py(7).gap(8).items_center()
          .rounded(6).bg(t.raised).border_1().border_color(t.border)
          .child(this.spinner(t, 13))
          .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.muted).truncate()
            .child("Fetching live quotes & 24h charts…")))))
      .children(rows);

    const footer = v_flex().flex_none().px(12).py(10).border_t(1).border_color(t.border)
      .child(div().text_size(10.5).text_color(t.dim)
        .child("Robinhood · 1D spans 24h, resets 12:01 AM ET"));

    return root.child(header).child(field).child(list).child(footer);
  }

  detail(root, t) {
    const symbol = this.selected;
    const quote = this.quotes[symbol];
    const name = this.names[symbol] ?? "";
    const now = Date.now();
    const session = RH.sessionBucket(now);
    const sessionColor = session === "reg" ? up(t) : session === "closed" ? t.dim : t.working;
    const candles = this.chart && this.chart.symbol === symbol && this.chart.range === this.range
      ? this.chart.candles : null;
    if (this.hoverIndex !== null && (!candles || this.hoverIndex >= candles.length)) this.hoverIndex = null;
    const hovered = candles && this.hoverIndex !== null ? candles[this.hoverIndex] : null;
    const baseline = candles ? RH.baselineFor(this.range, candles, quote)
      : (this.range === "1D" ? (quote?.previousClose ?? null) : null);
    const last = candles?.length ? candles[candles.length - 1].close : (quote?.price ?? null);
    const live = RH.currentPrice(quote, now);
    // At the line's tip (or at rest) show the live quote: overnight candle
    // closes lag real 24 Hour Market prints in Robinhood's feed.
    const atTip = hovered && candles && this.hoverIndex === candles.length - 1;
    const shown = hovered ? (atTip && live !== null ? live : hovered.close) : (live ?? last);
    const change = shown !== null && baseline ? shown - baseline : null;
    const percent = change !== null && baseline ? change / baseline * 100 : null;
    const color = this.changeColor(t, percent);
    const price = shown;
    // 1D spans the full 24h window (12:01 AM -> 12:01 AM ET), so the line
    // covers only what's been published so far today. 1W..ALL strip weekends
    // and holidays and space trading bars evenly.
    const domain = this.range === "1D" ? RH.sessionWindow1D(now, candles) : null;
    this.chartDomain = candles ? domain : null;
    const plot = candles ? this.chartPlotFor(candles, baseline, this.range, domain) : null;
    const hoverPoint = plot && hovered ? plot.geom.points[this.hoverIndex] : null;
    const chartFetching = this.chartLoading || (!candles && this.quotesLoading);
    const priceFetching = !price && (this.chartLoading || this.quotesLoading);

    const header = h_flex().flex_none().px(12).pt(12).pb(8).items_center().gap(8)
      .child(div().id("stocks-back").flex_none().w(20).text_size(15).text_color(t.dim).cursor_pointer()
        .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.back(cx)).child("‹"))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().text_size(14).font_semibold().truncate().child(symbol))
        .when(Boolean(name), (el) => el.child(div().text_size(11).text_color(t.dim).truncate().child(name)))
        .when(!name && (this.chartLoading || this.quotesLoading), (el) =>
          el.child(h_flex().h(15).items_center().child(this.skeletonPill(t, 72, 7, 3)))))
      .child(h_flex().flex_none().gap(6).items_center().px(8).h(22).rounded(11).border_1().border_color(t.border)
        .child(div().w(6).h(6).rounded_full().bg(sessionColor))
        .child(div().text_size(11).text_color(sessionColor).child(RH.SESSION_LABELS[session])));

    const baseLabel = hovered ? RH.formatAxisET(hovered.t, this.range)
      : this.range === "1D" && baseline ? `Prev close ${RH.formatPrice(baseline)}` : null;
    const priceBlock = v_flex().flex_none().px(12).pt(4).gap(2)
      .when(priceFetching, (el) => el
        .child(h_flex().h(34).gap(10).items_center()
          .child(this.skeletonPill(t, 112, 22, 6))
          .child(this.skeletonPill(t, 84, 12, 4)))
        .child(div().text_size(11).text_color(t.muted).child("Fetching latest quote…")))
      .when(!priceFetching, (el) => el
        .child(h_flex().gap(10).items_end()
          .child(div().text_size(26).font_semibold().child(price ? RH.formatPrice(price) : "—"))
          .when(Boolean(price) && change === null && chartFetching, (row) =>
            row.child(h_flex().pb(6).items_center().child(this.skeletonPill(t, 84, 12, 4))))
          .when(!price || change !== null || !chartFetching, (row) =>
            row.child(div().pb(4).text_size(12.5).font_semibold().text_color(color)
              .child(RH.formatChange(change, percent)))))
        .child(div().text_size(11).text_color(t.dim)
          .child(baseLabel ?? "—")));

    const chartArea = v_flex().flex_none().px(12).pt(8).gap(4)
      .when(Boolean(this.chartError), (el) => el
        .child(v_flex().w_full().h(170).px(14).rounded(8).border_1().border_color(t.border)
          .items_center().justify_center().text_size(11.5).text_color(down(t)).text_center()
          .child(this.chartError))
        .child(div().h(14)))
      .when(!this.chartError && !plot && chartFetching, (el) => el
        .child(v_flex().id("stocks-chart-loading").w_full().h(170).gap(8).rounded(8)
          .border_1().border_color(t.border).items_center().justify_center()
          .child(this.spinner(t, 15))
          .child(div().text_size(11.5).text_color(t.muted)
            .child(`Fetching ${this.range} chart…`)))
        .child(h_flex().h(14).items_center().justify_between()
          .child(this.skeletonPill(t, 64, 6, 3))
          .child(this.skeletonPill(t, 64, 6, 3))))
      .when(!this.chartError && !plot && !chartFetching, (el) => el
        .child(v_flex().w_full().h(170).px(14).rounded(8).border_1().border_color(t.border)
          .items_center().justify_center().text_size(11.5).text_color(t.dim)
          .child("No prices for this range."))
        .child(div().h(14)))
      .when(Boolean(plot), (el) => el
        .child(this.chartBox(t, plot, color, { height: 170, hoverPoint, onHover: (f, cx) => this.hoverChart(f, cx) }))
        .child(h_flex().h(14).items_center().text_size(10).text_color(t.dim)
          .child(div().flex_1().child(RH.formatAxisET(domain ? domain.t0 : candles[0].t, this.range)))
          .child(div().child(RH.formatAxisET(domain ? domain.t1 : candles[candles.length - 1].t, this.range)))));

    const pills = h_flex().flex_none().px(12).pt(10).pb(2).gap(2)
      .children(RH.RANGES.map((r) => {
        const active = r === this.range;
        return h_flex().id(`stocks-range-${r}`).flex_none().h(22).px(6).items_center().rounded(5)
          .text_size(10.5).cursor_pointer()
          .when(active, (el) => el.bg(t.raised).text_color(t.foreground).font_semibold())
          .when(!active, (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click((_e, cx) => this.setRange(cx, r))
          .child(r);
      }));

    const note = v_flex().flex_none().px(12).py(8)
      .child(div().text_size(10.5).text_color(t.dim).child(
        this.range === "1D"
          ? "Robinhood · 24h activity, resets 12:01 AM ET"
          : "Robinhood · trading days only · weekends & holidays removed"));

    const articles = this.newsCache.get(symbol)?.items ?? null;
    const newsSection = v_flex().flex_none().w_full().pb(8).border_t(1).border_color(t.border)
      .child(h_flex().px(12).pt(10).pb(6).items_center().gap(6)
        .child(div().flex_none().text_size(12).font_semibold().child("News"))
        .when(Boolean(articles) && this.newsLoading, (el) => el.child(this.spinner(t, 11)))
        .child(div().flex_1())
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child("Yahoo Finance")))
      .when(!articles && this.newsLoading, (el) => el
        .child(div().px(12).pb(4).child(
          h_flex().id("stocks-news-loading").px(10).py(7).gap(8).items_center()
            .rounded(6).bg(t.raised).border_1().border_color(t.border)
            .child(this.spinner(t, 12))
            .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.muted).truncate()
              .child("Fetching latest news…"))))
        .children(NEWS_SKELETON_ROWS.map(([pubW, ageW, line1W, line2W], idx) =>
          v_flex().px(12).py(9).gap(5)
            .when(idx < NEWS_SKELETON_ROWS.length - 1, (row) => row.border_b(1).border_color(t.border))
            .child(h_flex().items_center().gap(6)
              .child(this.skeletonPill(t, pubW, 7, 3))
              .child(this.skeletonPill(t, ageW, 7, 3)))
            .child(this.skeletonPill(t, line1W, 9, 3))
            .child(this.skeletonPill(t, line2W, 9, 3)))))
      .when(!articles && !this.newsLoading && Boolean(this.newsError), (el) =>
        el.child(h_flex().px(12).py(8).gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(11.5).text_color(down(t)).child(this.newsError))
          .child(this.button(t, "stocks-news-retry", "Retry", (cx) => this.ensureNews(cx, symbol, { force: true })))))
      .when(Boolean(articles) && articles.length === 0, (el) =>
        el.child(div().px(12).py(8).text_size(11.5).text_color(t.dim)
          .child(`No recent news for ${symbol}.`)))
      .when(Boolean(articles) && articles.length > 0, (el) =>
        el.children(articles.map((article, index) => {
          const age = RH.formatNewsAge(article.publishedAt, now);
          return v_flex().id(`stocks-news-${symbol}-${index}`).w_full().px(12).py(9).gap(3)
            .when(index < articles.length - 1, (row) => row.border_b(1).border_color(t.border))
            .when(Boolean(article.url), (row) => row.cursor_pointer().hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => cx.open_url(article.url)))
            .child(h_flex().w_full().items_center().gap(4)
              .child(div().min_w(0).truncate().text_size(10.5).font_semibold().text_color(t.muted)
                .child(article.publisher || "Yahoo Finance"))
              .when(Boolean(age), (meta) => meta.child(div().flex_none().text_size(10.5).text_color(t.dim)
                .child(`· ${age}`)))
              .child(div().flex_1())
              .when(Boolean(article.url), (meta) => meta.child(div().flex_none().text_size(10.5).text_color(t.dim)
                .child("↗"))))
            .child(div().w_full().text_size(12).line_height("16.5px").font_semibold().text_color(t.foreground)
              .child(article.title))
            .when(Boolean(article.summary), (row) =>
              row.child(div().w_full().text_size(11).line_height("15.5px").text_color(t.dim)
                .child(article.summary)));
        })));

    const body = v_flex().id(`stocks-detail-${symbol}`).flex_1().min_h(0).overflow_y_scrollbar()
      .child(priceBlock)
      .child(chartArea)
      .child(pills)
      .child(note)
      .child(newsSection);

    return root.child(header).child(body);
  }
}
