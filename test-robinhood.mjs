// Node smoke test for the data layer (the mod itself is validated by
// `herdr-app check`). Run: node test-robinhood.mjs
import * as RH from "./robinhood.js";

let failures = 0;
function ok(cond, label, extra = "") {
  if (cond) console.log(`ok    ${label}`);
  else { failures++; console.log(`FAIL  ${label} ${extra}`); }
}

// --- symbol validation
ok(RH.normalizeSymbol(" voo ") === "VOO", "normalize trims/uppercases");
try { RH.normalizeSymbol("not a ticker!"); ok(false, "rejects junk"); }
catch { ok(true, "rejects junk"); }

// --- ET clock (no Intl in QuickJS, so these are hand-rolled and must be exact)
const { etParts, sessionBucket } = RH;
ok(etParts(Date.UTC(2026, 0, 15, 12)).minutes === 7 * 60, "EST is UTC-5"); // Jan -> 07:00 ET
ok(etParts(Date.UTC(2026, 6, 1, 12)).minutes === 8 * 60, "EDT is UTC-4"); // Jul -> 08:00 ET
// 2026 DST edges: Mar 8 07:00 UTC .. Nov 1 06:00 UTC
ok(etParts(Date.UTC(2026, 2, 8, 6, 59)).minutes === 1 * 60 + 59, "Mar 8 06:59 UTC still EST");
ok(etParts(Date.UTC(2026, 2, 8, 7, 0)).minutes === 3 * 60, "Mar 8 07:00 UTC jumps to 3:00 EDT");
ok(etParts(Date.UTC(2026, 10, 1, 5, 59)).minutes === 1 * 60 + 59, "Nov 1 05:59 UTC still EDT");
ok(etParts(Date.UTC(2026, 10, 1, 6, 0)).minutes === 1 * 60, "Nov 1 06:00 UTC falls back to 1:00 EST");
// Mon Dec 7 2026: 14:30 UTC = 9:30 ET open; 21:00 UTC = 16:00 ET close
ok(sessionBucket(Date.UTC(2026, 11, 7, 14, 30)) === "reg", "9:30 ET is regular");
ok(sessionBucket(Date.UTC(2026, 11, 7, 14, 29)) === "pre", "9:29 ET is pre-market");
ok(sessionBucket(Date.UTC(2026, 11, 7, 20, 59)) === "reg", "15:59 ET still regular");
ok(sessionBucket(Date.UTC(2026, 11, 7, 21, 0)) === "post", "16:00 ET is after hours");
ok(sessionBucket(Date.UTC(2026, 11, 8, 0, 30)) === "post", "19:30 ET is after hours");
ok(sessionBucket(Date.UTC(2026, 11, 8, 1, 0)) === "overnight", "20:00 ET is overnight");
ok(sessionBucket(Date.UTC(2026, 11, 8, 8, 30)) === "overnight", "3:30 AM ET is overnight");
ok(sessionBucket(Date.UTC(2026, 11, 8, 9, 0)) === "pre", "4:00 AM ET is pre-market");
ok(sessionBucket(Date.UTC(2026, 11, 6, 15, 0)) === "closed", "Sunday is closed");

// --- 24 Hour Market week: Sun 8 PM ET -> Fri 8 PM ET, closed Fri 8 PM -> Sun 8 PM
ok(sessionBucket(Date.UTC(2026, 11, 11, 21, 0)) === "post", "Friday 16:00 ET is after hours");
ok(sessionBucket(Date.UTC(2026, 11, 12, 0, 59)) === "post", "Friday 19:59 ET still after hours");
ok(sessionBucket(Date.UTC(2026, 11, 12, 1, 0)) === "closed", "Friday 20:00 ET is closed");
ok(sessionBucket(Date.UTC(2026, 11, 12, 12, 0)) === "closed", "Saturday is closed");
ok(sessionBucket(Date.UTC(2026, 11, 7, 0, 59)) === "closed", "Sunday 19:59 ET still closed");
ok(sessionBucket(Date.UTC(2026, 11, 7, 1, 0)) === "overnight", "Sunday 20:00 ET opens overnight");

// --- trading day boundary: 00:01 AM ET (before 00:01 stays on yesterday's 24h day)
const { tradingDayStart, trimForSession, sessionWindow1D, isTradingDay, stripNonTradingDays } = RH;
ok(tradingDayStart(Date.UTC(2026, 11, 8, 3, 0)) === Date.UTC(2026, 11, 7, 5, 1), "Mon 22:00 ET's day started Mon 00:01 ET");
ok(tradingDayStart(Date.UTC(2026, 11, 8, 5, 0, 30)) === Date.UTC(2026, 11, 7, 5, 1), "Tue 00:00:30 ET still belongs to Mon's 24h day");
ok(tradingDayStart(Date.UTC(2026, 11, 8, 5, 1, 0)) === Date.UTC(2026, 11, 8, 5, 1), "Tue 00:01:00 ET resets to Tue 00:01 ET");
ok(tradingDayStart(Date.UTC(2026, 11, 8, 6, 0)) === Date.UTC(2026, 11, 8, 5, 1), "Tue 1:00 AM ET's day started Tue 00:01 ET");

// --- 1D trim: active 24h window from 00:01 AM ET, carrying straddling 00:00 bar to 00:01
const dayCandles = [
  { t: Date.UTC(2026, 11, 7, 14, 30), close: 100, bucket: "reg" },       // Mon 9:30 AM
  { t: Date.UTC(2026, 11, 8, 0, 0), close: 101, bucket: "post" },        // Mon 7:00 PM
  { t: Date.UTC(2026, 11, 8, 2, 0), close: 102, bucket: "overnight" },   // Mon 9:00 PM
  { t: Date.UTC(2026, 11, 8, 5, 0), close: 103, bucket: "overnight" },   // Tue 00:00 AM (straddles 00:01)
  { t: Date.UTC(2026, 11, 8, 5, 5), close: 104, bucket: "overnight" },   // Tue 00:05 AM
];
ok(trimForSession(dayCandles.slice(0, 4), "1D", Date.UTC(2026, 11, 8, 5, 0, 30)).length === 4, "Tue 00:00:30 ET still shows Monday's 24h day");
const resetAt0001 = trimForSession(dayCandles.slice(0, 4), "1D", Date.UTC(2026, 11, 8, 5, 2)); // Tue 00:02 AM ET
ok(resetAt0001.length === 1 && resetAt0001[0].t === Date.UTC(2026, 11, 8, 5, 1) && resetAt0001[0].close === 103,
  "Tue 00:02 ET resets and anchors 00:00 bar at 00:01 ET", JSON.stringify(resetAt0001));
const trimmed = trimForSession(dayCandles, "1D", Date.UTC(2026, 11, 8, 6, 0)); // Tue 1:00 AM ET
ok(trimmed.length === 2 && trimmed[0].t === Date.UTC(2026, 11, 8, 5, 1) && trimmed[1].close === 104,
  "Tue 1 AM keeps 00:01 anchor + bars since 00:01 ET", JSON.stringify(trimmed));
ok(trimForSession(dayCandles.slice(0, 3), "1D", Date.UTC(2026, 11, 7, 16, 0)).length === 3, "Mon 11 AM keeps all of Monday so far");
// Closed Saturday falls back to Friday's 24h day instead of empty chart
const friCandles = [
  { t: Date.UTC(2026, 11, 10, 20, 0), close: 99, bucket: "reg" },        // Thu 3:00 PM
  { t: Date.UTC(2026, 11, 11, 14, 30), close: 105, bucket: "reg" },      // Fri 9:30 AM
  { t: Date.UTC(2026, 11, 12, 0, 55), close: 106, bucket: "post" },      // Fri 7:55 PM
];
const satTrim = trimForSession(friCandles, "1D", Date.UTC(2026, 11, 12, 18, 0)); // Sat 1:00 PM ET
ok(satTrim.length === 2 && satTrim[0].close === 105, "Saturday keeps Friday's 24h session", JSON.stringify(satTrim));
ok(trimForSession(dayCandles, "1W", Date.UTC(2026, 11, 8, 6, 0)) === dayCandles, "no 1D trim on other ranges");

// --- 1D x-axis window: full 24h (00:01 AM -> next 00:01 AM ET) all day long
const winMorning = sessionWindow1D(Date.UTC(2026, 11, 8, 6, 0));   // Tue 1:00 AM ET
const winReg = sessionWindow1D(Date.UTC(2026, 11, 8, 16, 0));      // Tue 11:00 AM ET
const winEve = sessionWindow1D(Date.UTC(2026, 11, 8, 3, 0));       // Mon 10:00 PM ET
ok(winMorning.t0 === Date.UTC(2026, 11, 8, 5, 1) && winMorning.t1 === Date.UTC(2026, 11, 9, 5, 1),
  "1D window is 24h: Tue 12:01 AM -> Wed 12:01 AM ET");
ok(winReg.t0 === winMorning.t0 && winReg.t1 === winMorning.t1, "regular session keeps same 24h 1D window");
ok(winEve.t0 === Date.UTC(2026, 11, 7, 5, 1) && winEve.t1 === Date.UTC(2026, 11, 8, 5, 1),
  "Mon 10 PM ET spans Mon 12:01 AM -> Tue 12:01 AM ET");
const winSat = sessionWindow1D(Date.UTC(2026, 11, 12, 18, 0), satTrim);
ok(winSat.t0 === Date.UTC(2026, 11, 11, 5, 1) && winSat.t1 === Date.UTC(2026, 11, 12, 5, 1),
  "Saturday window frames Friday's 24h session");

// --- NYSE weekends & holidays calendar
ok(!isTradingDay(2026, 12, 5) && !isTradingDay(2026, 12, 6), "Sat/Sun are not trading days");
ok(isTradingDay(2026, 12, 7), "normal Monday is a trading day");
ok(!isTradingDay(2026, 1, 1), "New Year's Day 2026");
ok(!isTradingDay(2026, 1, 19), "MLK Day 2026");
ok(!isTradingDay(2026, 2, 16), "Presidents' Day 2026");
ok(!isTradingDay(2026, 4, 3), "Good Friday 2026");
ok(!isTradingDay(2026, 5, 25), "Memorial Day 2026");
ok(!isTradingDay(2026, 6, 19), "Juneteenth 2026");
ok(!isTradingDay(2026, 7, 3) && !isTradingDay(2026, 7, 4), "Jul 4 2026 (Sat) observed Fri Jul 3");
ok(!isTradingDay(2026, 9, 7), "Labor Day 2026");
ok(!isTradingDay(2026, 11, 26), "Thanksgiving 2026");
ok(!isTradingDay(2026, 12, 25), "Christmas 2026");
ok(isTradingDay(2021, 12, 31), "NYSE Rule 7.2: Sat Jan 1 2022 does NOT close Fri Dec 31 2021");
const withWeekendAndHoliday = [
  { t: Date.UTC(2026, 10, 25, 17, 0), close: 100 }, // Wed Nov 25
  { t: Date.UTC(2026, 10, 26, 17, 0), close: 100 }, // Thu Nov 26 (Thanksgiving)
  { t: Date.UTC(2026, 10, 27, 17, 0), close: 101 }, // Fri Nov 27
  { t: Date.UTC(2026, 10, 28, 17, 0), close: 101 }, // Sat Nov 28
  { t: Date.UTC(2026, 10, 30, 17, 0), close: 102 }, // Mon Nov 30
];
const stripped = stripNonTradingDays(withWeekendAndHoliday, "1W");
ok(stripped.length === 3 && stripped.map((c) => c.close).join(",") === "100,101,102",
  "stripNonTradingDays removes Thanksgiving and Saturday", JSON.stringify(stripped));

// --- geometry: 1D is proportional to 24h time; multi-day collapses weekend/holiday gaps by index
const twoCandles = [
  { t: winMorning.t0, close: 100, bucket: "overnight" },
  { t: winMorning.t0 + 6 * 3_600_000, close: 110, bucket: "pre" }, // 6h into 24h day = 25%
];
const fixed = RH.chartGeometry(twoCandles, null, { xDomain: winMorning, separators: true });
ok(fixed.points[0][0] === 0, "domain start is x=0");
ok(fixed.points[1][0] === 25, "6h into a 24h day is x=25", String(fixed.points[1][0]));
ok(fixed.separators.length === 2 && fixed.separators[0] < fixed.separators[1], "24h window draws 9:30/16:00 separators");
// 3 trading bars spanning a 4-day Thanksgiving gap space evenly at x = 0, 50, 100
const collapsed = RH.chartGeometry(stripped, null);
ok(collapsed.points.map((p) => p[0]).join(",") === "0,50,100",
  "multi-day geometry spaces trading bars evenly across weekends/holidays", JSON.stringify(collapsed.points));

// --- the live price is the freshest print: overnight trades land in
//     last_trade_price for some symbols, the bid/ask mid is the live signal
//     for the rest, and last_extended_hours_trade_price freezes at 8 PM
const q = { lastTrade: 100, extended: 99, previousClose: 98 };
ok(RH.currentPrice(q, Date.UTC(2026, 11, 8, 6, 0)) === 100, "overnight uses the last trade");
ok(RH.currentPrice(q, Date.UTC(2026, 11, 7, 20, 30)) === 100, "regular session uses the last trade");
ok(RH.currentPrice(q, Date.UTC(2026, 11, 8, 13, 0)) === 99, "pre-market uses the extended print");
ok(RH.currentPrice(q, Date.UTC(2026, 11, 8, 0, 30)) === 99, "after hours uses the extended print");
ok(RH.currentPrice({ lastTrade: 100 }, Date.UTC(2026, 11, 8, 13, 0)) === 100, "falls back without an extended print");
// VOO, live at 1:07 AM ET on 2026-12-08: 3:59 PM last trade, 7:58 PM extended
// print, live 665.31/665.41 bid/ask -> the mid is the current price.
const voo = {
  lastTrade: 662.795, lastTradeAt: Date.UTC(2026, 11, 7, 20, 59, 59),
  extended: 661.8063, extendedAt: Date.UTC(2026, 11, 8, 0, 58, 21),
  bid: 665.31, ask: 665.41, quotedAt: Date.UTC(2026, 11, 8, 6, 7, 15),
};
ok(Math.abs(RH.currentPrice(voo, Date.UTC(2026, 11, 8, 6, 22)) - 665.36) < 1e-9, "overnight uses the bid/ask mid when freshest", String(RH.currentPrice(voo, Date.UTC(2026, 11, 8, 6, 22))));
// NVDA the same night: a real overnight trade at 12:55 AM beats an older mid.
const nvda = {
  lastTrade: 130.82, lastTradeAt: Date.UTC(2026, 11, 8, 5, 55, 44),
  extended: 130.32, extendedAt: Date.UTC(2026, 11, 8, 0, 58),
  bid: 130.70, ask: 130.90, quotedAt: Date.UTC(2026, 11, 8, 4, 0),
};
ok(RH.currentPrice(nvda, Date.UTC(2026, 11, 8, 6, 22)) === 130.82, "overnight uses a fresh last trade over an older mid");
ok(RH.currentPrice(voo, Date.UTC(2026, 11, 7, 20, 30)) === 662.795, "regular session ignores the mid");

// --- live samples overlay the frozen overnight candles (the frozen feed runs
//     all the way to "now", so appending after the last candle would hide
//     everything captured earlier)
const frozen = [
  { t: 1000, close: 661.81, bucket: "overnight" },
  { t: 2000, close: 661.81, bucket: "overnight" },
  { t: 3000, close: 661.81, bucket: "overnight" },
  { t: 4000, close: 661.81, bucket: "overnight" },
];
const trail = [
  { t: 2500, close: 664.2 },
  { t: 3500, close: 665.35 },
  { t: 4500, close: 0 }, // bogus: dropped
];
// Stale trail (sampling stopped >10 min ago): later candles are real, keep them.
const merged = RH.appendLive(frozen, trail, 10 * 60 * 1000 + 4000);
ok(merged.length === 5 && merged[1].t === 2000 && merged[2].close === 664.2 && merged[3].close === 665.35 && merged[4].t === 4000, "live samples replace the frozen candles they overlap", JSON.stringify(merged));
// Fresh trail (still sampling): frozen placeholders past the tip would cliff
// the line back down, so they go away.
const live = RH.appendLive(frozen, trail, 3600);
ok(live.length === 4 && live[3].close === 665.35 && live[3].t === 3500, "fresh trail drops the frozen tail", JSON.stringify(live));
ok(RH.appendLive(frozen, []) === frozen && RH.appendLive(frozen, null) === frozen, "no trail, no change");
// Real bounds=24_5 candles (`interpolated: false`) keep their 12:01 AM curve intact;
// only samples newer than the last real candle extend the tip.
const real24_5 = [
  { t: 1000, close: 133.19, interpolated: false, bucket: "overnight" },
  { t: 2000, close: 133.26, interpolated: false, bucket: "overnight" },
  { t: 3000, close: 134.04, interpolated: false, bucket: "overnight" },
  { t: 4000, close: 134.04, interpolated: true, bucket: "overnight" }, // trailing placeholder
];
const realMerged = RH.appendLive(real24_5, [{ t: 2500, close: 999 }, { t: 3500, close: 134.12 }], 3600);
ok(realMerged.length === 4 && realMerged[0].close === 133.19 && realMerged[1].close === 133.26
  && realMerged[2].close === 134.04 && realMerged[3].close === 134.12,
  "real 24_5 candles stay intact from 12:01 AM; only newer live tip appends", JSON.stringify(realMerged));

// --- axis captions carry the zone: EST in winter, EDT in summer
ok(RH.etZone(Date.UTC(2026, 11, 8, 5, 0)) === "EST", "December is EST");
ok(RH.etZone(Date.UTC(2026, 6, 8, 5, 0)) === "EDT", "July is EDT");
ok(RH.formatAxisET(Date.UTC(2026, 11, 8, 5, 0), "1D") === "Dec 8 · 12:00 AM EST", "1D caption is zoned", RH.formatAxisET(Date.UTC(2026, 11, 8, 5, 0), "1D"));
ok(RH.formatAxisET(Date.UTC(2026, 11, 7, 14, 30), "1D") === "Dec 7 · 9:30 AM EST", "market-open caption is zoned");
ok(RH.formatAxisET(Date.UTC(2026, 11, 8, 5, 0), "1M") === "Dec 8", "date-only captions stay date-only");

// --- news RSS parsing & relative age formatting (hand-rolled; no Intl or DOMParser)
const sampleRss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Yahoo! Finance: NVDA News</title>
    <description>Latest Financial News for NVDA</description>
    <link>http://finance.yahoo.com/q/h?s=NVDA</link>
    <item>
      <title><![CDATA[Nvidia&#39;s AI Margins &amp; Outlook &mdash; Why Churn Is &lt;10% &#x1F4C8;]]></title>
      <description>&lt;p&gt;Analysts see churn &amp;lt;10% and capex &amp;lt; $5B&amp;nbsp;even as &lt;a href="https://example.com"&gt;cloud demand&lt;/a&gt; surges.&lt;/p&gt;</description>
      <link>https://www.fool.com/investing/2026/12/09/nvda/?a=1&amp;b=2</link>
      <pubDate>Wed, 09 Dec 2026 06:50:28 +0000</pubDate>
      <guid isPermaLink="false">uuid-1</guid>
    </item>
    <item>
      <title>Same Title Snippet</title>
      <description>  same   title snippet </description>
      <link>https://finance.yahoo.com/news/same-title.html</link>
      <pubDate>Tue, 08 Dec 2026 09:30:00 -0500</pubDate>
      <guid>uuid-2</guid>
    </item>
    <item>
      <title>Long Summary Truncation Check</title>
      <description>${"word ".repeat(55)}</description>
      <link>javascript:alert(1)</link>
      <pubDate>Tue, 08 Dec 2026 14:00 GMT</pubDate>
      <guid>uuid-3</guid>
    </item>
  </channel>
</rss>`;

const parsedRss = RH.parseNewsRss(sampleRss);
ok(parsedRss.length === 3, "parseNewsRss reads <item> blocks and ignores channel metadata", String(parsedRss.length));
ok(
  parsedRss[0].title === "Nvidia's AI Margins & Outlook — Why Churn Is <10% 📈",
  "parseNewsRss unwraps CDATA and decodes named/decimal/hex entities",
  parsedRss[0].title,
);
ok(
  parsedRss[0].summary === "Analysts see churn <10% and capex < $5B even as cloud demand surges.",
  "parseNewsRss strips escaped HTML tags while preserving <10% and < $5B",
  parsedRss[0].summary,
);
ok(
  parsedRss[0].url === "https://www.fool.com/investing/2026/12/09/nvda/?a=1&b=2"
    && parsedRss[0].publisher === "Motley Fool",
  "parseNewsRss decodes query entities and maps publisher host",
  JSON.stringify([parsedRss[0].url, parsedRss[0].publisher]),
);
ok(
  parsedRss[0].publishedAt === Date.UTC(2026, 11, 9, 6, 50, 28),
  "parseNewsRss parses RFC-2822 +0000 timestamp",
  String(parsedRss[0].publishedAt),
);
ok(
  parsedRss[1].summary === "" && parsedRss[1].publisher === "Yahoo Finance"
    && parsedRss[1].publishedAt === Date.UTC(2026, 11, 8, 14, 30, 0),
  "parseNewsRss drops duplicate-title summary and applies -0500 offset",
  JSON.stringify(parsedRss[1]),
);
ok(
  parsedRss[2].url === ""
    && parsedRss[2].summary.endsWith("…")
    && parsedRss[2].summary.length <= 181
    && parsedRss[2].publishedAt === Date.UTC(2026, 11, 8, 14, 0, 0),
  "parseNewsRss rejects non-http URLs and truncates long summaries on word boundary",
  JSON.stringify(parsedRss[2]),
);

const ageNow = Date.UTC(2026, 11, 9, 15, 0, 0); // Dec 9, 2026 10:00 AM EST
ok(RH.formatNewsAge(null, ageNow) === "" && RH.formatNewsAge(0, ageNow) === "", "formatNewsAge handles invalid timestamps");
ok(RH.formatNewsAge(ageNow - 25_000, ageNow) === "Just now", "formatNewsAge < 60s");
ok(RH.formatNewsAge(ageNow - 18 * 60_000, ageNow) === "18m ago", "formatNewsAge minutes");
ok(RH.formatNewsAge(ageNow - 5 * 3_600_000, ageNow) === "5h ago", "formatNewsAge hours");
ok(RH.formatNewsAge(ageNow - 3 * 86_400_000, ageNow) === "3d ago", "formatNewsAge days");
ok(RH.formatNewsAge(Date.UTC(2026, 10, 20, 15, 0, 0), ageNow) === "Nov 20", "formatNewsAge same-year ET date", RH.formatNewsAge(Date.UTC(2026, 10, 20, 15, 0, 0), ageNow));
ok(RH.formatNewsAge(Date.UTC(2025, 11, 20, 15, 0, 0), ageNow) === "Dec 20, 2025", "formatNewsAge older-year ET date", RH.formatNewsAge(Date.UTC(2025, 11, 20, 15, 0, 0), ageNow));

// --- live API
const [p1, p2] = await Promise.all([RH.getInstrument("voo"), RH.getInstrument("VOO")]);
const inst = p1;
ok(p1 === p2 && inst.id.length === 36 && inst.name.includes("Vanguard"), "instrument lookup + inflight dedup", JSON.stringify(inst));
ok(inst.listDate === "2010-09-09", "VOO list_date", inst.listDate);

const batchInst = await RH.getInstruments(["voo", "NVDA", "BRK.B"]);
ok(
  Boolean(batchInst.VOO?.name && batchInst.VOO?.listDate)
    && Boolean(batchInst.NVDA?.name && batchInst.NVDA?.listDate)
    && Boolean(batchInst["BRK.B"]?.name && batchInst["BRK.B"]?.listDate),
  "batch instruments (VOO, NVDA, BRK.B) with names and listDate",
  JSON.stringify(batchInst),
);

const starter = ["VOO", "NVDA", "AAPL", "MSFT", "AMZN", "TSLA"];
const batchHist = await RH.getHistoricalsBatch(starter, "1D");
ok(
  starter.every((s) => Array.isArray(batchHist[s]) && batchHist[s].length > 10),
  "batch 1D historicals returns candles for all 6 starter symbols",
  JSON.stringify(Object.fromEntries(starter.map((s) => [s, batchHist[s]?.length ?? 0]))),
);
ok(
  starter.every((s) => RH.previousCloseFor(s, null) > 0),
  "batch 1D historicals populates previousCloseFor",
  JSON.stringify(Object.fromEntries(starter.map((s) => [s, RH.previousCloseFor(s, null)]))),
);

const mixedHist = await RH.getHistoricalsBatch(["VOO", "NOPEXYZ", "NVDA"], "1D");
ok(
  mixedHist.VOO?.length > 10 && mixedHist.NVDA?.length > 10 && !("NOPEXYZ" in mixedHist),
  "batch historicals succeeds for valid symbols and omits invalid NOPEXYZ",
  JSON.stringify(Object.keys(mixedHist)),
);

const [parQuotes, parInst, parHist] = await Promise.all([
  RH.getQuotes(starter),
  RH.getInstruments(starter),
  RH.getHistoricalsBatch(starter, "1D"),
]);
ok(
  starter.every((s) => parQuotes[s]?.price > 0 && parInst[s]?.name && parHist[s]?.length > 10),
  "parallel Promise.all quotes + instruments + 1D historicals",
);

const quotes = await RH.getQuotes(["VOO", "NVDA"]);
ok(quotes.VOO?.price > 0 && quotes.NVDA?.price > 0, "batch quotes");
ok(quotes.VOO?.previousClose > 0, "previous close present");

for (const range of RH.RANGES) {
  const candles = await RH.getHistoricals("VOO", range);
  const buckets = {};
  for (const c of candles) {
    const b = RH.sessionBucket(c.t);
    buckets[b] = (buckets[b] ?? 0) + 1;
  }
  ok(candles.length > 10, `${range}: ${candles.length} candles`, JSON.stringify(buckets));
  if (range === "1D") {
    ok(buckets.reg > 0 && buckets.pre > 0, "1D has pre + regular", JSON.stringify(buckets));
  }
  if (range === "1W" || range === "1M" || range === "3M" || range === "YTD" || range === "1Y") {
    const bad = candles.filter((c) => {
      const p = RH.etParts(c.t);
      return !RH.isTradingDay(p.year, p.month, p.day);
    });
    ok(bad.length === 0, `${range} has zero weekend/holiday candles`, String(bad.length));
  }
  if (range === "YTD") {
    const first = RH.etParts(candles[0].t);
    ok(first.year === RH.etParts(Date.now()).year, "YTD starts this year", JSON.stringify(first));
  }
}

// --- chart geometry
const candles = await RH.getHistoricals("VOO", "1D");
const quote = quotes.VOO;
const baseline = RH.baselineFor("1D", candles, quote);
ok(baseline === quote.previousClose, "1D baseline is previous close");
const geom = RH.chartGeometry(candles, baseline, {
  separators: true,
  xDomain: RH.sessionWindow1D(Date.now(), candles),
});
ok(geom.points.length === candles.length, "geometry has one point per candle");
ok(geom.reference >= 0 && geom.reference <= 100, "baseline inside the box", String(geom.reference));
ok(geom.separators.length === 2 && geom.separators[0] < geom.separators[1], "1D session separators", geom.separators.join(","));
ok(geom.points.every(([x, y]) => x >= 0 && x <= 100 && y >= 0 && y <= 100), "points inside the box");

try {
  await RH.getHistoricals("NOPEXYZ", "1D");
  ok(false, "unknown ticker throws");
} catch (e) {
  ok(e instanceof RH.RobinhoodError, "unknown ticker throws", e.message);
}

// --- live ticker news (Yahoo Finance RSS + Search JSON)
const [nvdaNewsA, nvdaNewsB, brkbNews, nopeNews] = await Promise.all([
  RH.getNews("nvda"),
  RH.getNews("NVDA"),
  RH.getNews("BRK.B"),
  RH.getNews("NOPEXYZ"),
]);
ok(
  Array.isArray(nvdaNewsA) && nvdaNewsA.length > 0 && nvdaNewsA.length <= 12
    && nvdaNewsA.length === nvdaNewsB.length
    && nvdaNewsA.every((n) => Boolean(n.id && n.title && n.publisher) && /^https?:\/\/[^/?#\s]+/i.test(n.url))
    && nvdaNewsA.every((n, i) => i === 0 || (nvdaNewsA[i - 1].publishedAt ?? 0) >= (n.publishedAt ?? 0)),
  "getNews(NVDA) returns sorted, deduplicated articles with publishers and valid URLs",
  JSON.stringify(nvdaNewsA[0]),
);
ok(
  Array.isArray(brkbNews) && brkbNews.length > 0
    && brkbNews.every((n) => Boolean(n.title && n.publisher) && /^https?:\/\/[^/?#\s]+/i.test(n.url)),
  "getNews(BRK.B) converts dot symbol to BRK-B and returns valid http(s) URLs",
  JSON.stringify(brkbNews[0]),
);
ok(
  Array.isArray(nopeNews) && nopeNews.length === 0,
  "getNews(NOPEXYZ) returns [] without throwing",
  JSON.stringify(nopeNews),
);

console.log(failures ? `\n${failures} FAILURES` : "\nALL PASS");
process.exit(failures ? 1 : 0);
