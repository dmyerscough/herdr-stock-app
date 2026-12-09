# herdr-stocks

A [Herdr](https://herdr.dev) app mod (`herdr-app` ≥ 0.1.x) that docks a stock
watchlist side panel into your window, with Robinhood-style charts powered by
the same unauthenticated market-data endpoints the robinhood.com stock pages
use. No API key, no account.

## Features

- **Watchlist side panel** (docks right, 340 px): every ticker shows its name,
  latest price (extended-hours print when there is one), day change vs previous
  close, and an intraday sparkline. Quotes refresh every 60 s; pause with the
  Pause button or the `Stocks: pause auto-refresh` palette command.
- **Click a ticker** to open its chart in place, with the Robinhood range tabs:
  `1D 1W 1M 3M YTD 1Y 5Y ALL`.
- **1D spans 24 hours, resetting at 12:01 AM ET** (`bounds=24_5`, `00:01 AM` →
  next `00:01 AM ET`) — overnight 24 Hour Market 5-minute trade candles,
  pre-market (from 4 AM ET), the regular session (9:30 AM – 4 PM ET), and after
  hours (to 8 PM ET) all plot across a fixed 24-hour axis so real price movement
  starts right at `12:01 AM ET` and resets cleanly each night. Dashed vertical
  separators mark the 9:30 AM open and 4:00 PM close; the dashed horizontal
  rule is the previous close.
- **Multi-day ranges (`1W`, `1M`, `3M`, `YTD`, `1Y`, `5Y`, `ALL`) strip
  weekends and NYSE holidays**: non-trading days are filtered out and trading
  bars are spaced evenly by index, eliminating horizontal flatlines across
  nights, weekends and market holidays.
- **Live prices use the freshest print**: outside regular hours the trade
  fields go stale differently per symbol — `last_trade_price` updates with
  overnight trades only for some symbols, `last_extended_hours_trade_price`
  freezes at the 8 PM print, and for the rest the live signal is the bid/ask
  midpoint (verified live: VOO's last trade sat at a 3:59 PM print while its
  overnight bid/ask quoted 665.31/665.41). The panel shows whichever print
  has the newest venue timestamp.
- **The chart line tracks live quotes after hours**: Robinhood's candle feeds
  freeze outside the regular session (candles go volume-0 at 8 PM ET;
  `quotes/historicals` returns `interpolated: true` flats; Yahoo stops at the
  8 PM close), so during the overnight session the panel samples the live
  quote every 15 s (every 60 s otherwise), splices those points onto the
  chart, and persists them (`stocks.livetrail.v1`) so reloads and restarts
  don't lose the night. Overnight history from before the panel last started
  sampling is not published anywhere over REST and can't be backfilled.
- **Hover the chart** for a crosshair: the big price, change and time caption
  follow the candle under the pointer — at the line's tip, the live quote.
- **Scrollable ticker news below the chart**: clicking a ticker fetches recent
  headlines, publisher labels, relative timestamps, and article snippets in
  parallel (5-minute cache; click any article to open it in your browser).
  Robinhood's `/midlands/news/` returns empty results unauthenticated, so news
  merges Yahoo Finance's unauthenticated RSS 2.0 feed (for article snippets) and
  Search JSON feed (for exact publisher names and wire headlines), converting
  dot symbols (`BRK.B` → `BRK-B`) automatically.
- **Robinhood look**: green/red line colored by the range's direction, a faint
  area fill under the line, the big-price header with the range's change.
- **Editable watchlist**: add a ticker in the field, remove one with its ×.
  Stored in Herdr's shared state, so every copy of the panel sees one list.

## Install

Copy this folder into the app home's `mods/` directory (a symlink loads, but
Herdr's file watcher doesn't fire through one, so live-reload on save won't
work — copy it, or rsync after each edit during development):

```sh
rsync -a --exclude .git "$PWD/" ~/.config/herdr-app/mods/stocks/
herdr-app check ~/.config/herdr-app/mods/stocks   # must print "check passed"
```

The first time Herdr sees the folder it docks one copy into the shown layout
(`"place": "right"` in `mod.json`). If it was installed while the app was
already running and didn't dock, open it once by hand:

```
herdr-app do pane.split '{"direction":"right","mod":"stocks"}'
```

## Ranges → API mapping

| Tab | span   | interval | bounds   | notes |
|-----|--------|----------|----------|-------|
| 1D  | day    | 5minute  | `24_5`   | real 24h market candles, resets `00:01 AM ET` |
| 1W  | week   | 10minute | regular  | weekends & NYSE holidays stripped; indexed x-axis |
| 1M  | month  | hour     | regular  | weekends & NYSE holidays stripped; indexed x-axis |
| 3M  | 3month | day      | regular  | weekends & NYSE holidays stripped; indexed x-axis |
| YTD | year   | day      | regular  | trimmed to Jan 1 ET; weekends & holidays stripped |
| 1Y  | year   | day      | regular  | weekends & NYSE holidays stripped; indexed x-axis |
| 5Y  | 5year  | week     | regular  | indexed x-axis |
| ALL | all    | month    | regular  | anchored at `list_date`; indexed x-axis |

Endpoints used (all verified working unauthenticated, Dec 2026):

```
GET https://api.robinhood.com/instruments/?symbol=VOO
GET https://api.robinhood.com/quotes/?symbols=VOO,NVDA
GET https://api.robinhood.com/marketdata/historicals/<instrument_id>/?span=…&interval=…&bounds=…
GET https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA&region=US&lang=en-US
GET https://query2.finance.yahoo.com/v1/finance/search?q=NVDA&quotesCount=0&newsCount=12
```

## Development

- `robinhood.js` — the data layer: endpoints, the US Eastern clock (Herdr's
  QuickJS runtime has no `Intl`, so EST/EDT is applied by hand), session
  buckets, chart geometry, formatting. No Herdr imports.
- `main.js` — the view (gpui-kit), modeled on the shipped `pulse` mod.
- `node test-robinhood.mjs` — data-layer tests against the live API plus
  EST/EDT boundary checks.
- After every change: sync into the app home (a symlink's contents don't
  trigger Herdr's file watcher), then validate:
  `rsync -a main.js robinhood.js mod.json icon.svg ~/.config/herdr-app/mods/stocks/`
  `herdr-app check ~/.config/herdr-app/mods/stocks`, then confirm visually:
  `herdr-app status` and `herdr-app shot /tmp/stocks.png`.
