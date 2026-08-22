# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.13.0]

### Added

- **Persistent historical-tail execution** — `HistoricalTailRunner` preserves
  Pine historical semantics while replaying safe final-bar revisions through
  `Driver.replayHistoricalTail()`. Structural changes, strategies,
  `request.security`, input/context changes, and unsupported cases remain
  conservative full-history fallbacks. Both synchronous and time-sliced APIs
  support cancellation and generation-safe publication.
- **Historical replay observability and benchmarking** — exported replay result
  reasons, reusable historical checkpoints, and a focused tail benchmark make
  host scheduling decisions measurable without substituting realtime
  `onTick()` semantics.

### Fixed

- Historical checkpoints now clone `var`, `varip`, miscellaneous runtime state,
  and retained object-valued series history as one graph, preserving aliases
  and making repeated restore/replay safe.
- Failed suffix execution transactionally restores the previously committed
  outputs, drawings, and runtime state before rethrowing the original error.
- Historical run binding now matches `Engine` for validated `mintick`, Bar
  Magnifier timeframe mapping, and cloned injected magnifier datasets.
- Bar and input comparisons preserve JavaScript numeric semantics: signed zero
  remains distinct, repeated `NaN` compares equal, and infinities are retained.
- Tail truncation clears stale numeric/object series writes and output channels,
  including declarations introduced only by a discarded suffix.

## [0.12.0]

### Added

- **R-multiple trade analytics** — planned-risk-normalized performance for
  hosts (a piner report extension, not a Pine builtin: TradingView's Strategy
  Tester has no equivalent).
  - The broker freezes each entry lot's **initial risk** at the first
    executable protective stop covering it (`strategy.exit` `stop=` or
    `loss=`), measured from the lot's fill price to the planned stop level —
    before gap/slippage fill adjustments. Initial risk is intent, not outcome:
    later stop moves, bracket re-submissions, and trailing ratchets never
    rewrite it, and the eventual fill price doesn't either.
  - Each `ClosedTrade` row gains `initialRisk` (the planned loss at that stop,
    prorated to the row's quantity; `null` when the entry lot never had a valid
    protective stop) and `rMultiple` (net row profit / `initialRisk`; `null`
    without risk data). Rows closed by market or forced closes inherit a
    lot-wide denominator only when a stop covered the whole remaining lot —
    partial stops risk only the rows they actually close. Trailing-only exits
    and stops at/beyond breakeven define no initial risk.
  - `StrategyMetrics` gains `rMultipleExpectancy` (mean `rMultiple` over rows
    with valid risk data; `null` when no row has any — never derived from
    hindsight values like max drawdown) and `rMultipleTradeCount` (rows
    included — surface it as `n/N` coverage so the selection is visible).
    Both new fields are required on the interface: additive for everyone who
    reads engine output, a type-level addition for code that constructs
    `StrategyMetrics` objects by hand.
  - Frozen risk participates in the realtime rollback contract: a speculative
    tick's stop fill (and its R row) is fully discarded when the open bar's
    final shape doesn't confirm it.
- **Annualized return decomposition** — `StrategyMetrics` also gains
  `arithmeticReturnPercent` and `geometricReturnPercent` (both computed over
  the exact same finite per-bar return sample as Sharpe and both **linearly**
  annualized, not compounded) plus `volatilityDragPercent`, their exact AM-GM
  gap (clamped ≥ 0). Geometric return and the drag are `NaN` when any per-bar
  return falls below −100% (equity crossing zero between bars); a single
  −100% bar yields a defined geometric mean of −1. No TradingView
  counterparts. Like the R fields, these are required interface fields —
  additive for readers, a type-level addition for hand-built
  `StrategyMetrics` objects.

## [0.11.1]

### Changed

- **Byte-reproducible releases.** The release and CI workflows now pin the
  exact Bun version instead of `latest`, so a published tarball can be
  binary-verified against a local build of the tagged tree (bun's bundler
  changes its CJS interop scaffolding between versions, which previously made
  `dist/*.cjs` differ across toolchains with identical sources). No functional
  changes to the engine — `0.11.1` is content-equivalent to `0.11.0`, rebuilt
  under the pinned toolchain with the tag on `main`.

## [0.11.0]

### Added

- **`use_bar_magnifier` — historical lower-timeframe fill traversal**
  (TradingView's Bar Magnifier Properties toggle). Declaring
  `strategy(use_bar_magnifier = true)` — or forcing it via
  `EngineOptions.strategy.useBarMagnifier` — makes the broker fill orders
  against **real lower-timeframe OHLC** on historical bars instead of the
  assumed one-bar intrabar path, so an entry and its bracket can resolve
  inside one chart bar in the order the market actually moved.
  - **Host-injected data, engine stays pure:** supply the LTF dataset via
    `engine.ctx.magnifierData` (per-sleeve:
    `PortfolioSleeveSpec.magnifierData`) as the new exported
    `BarMagnifierData` shape — target bars, explicit per-chart-bar close
    times, and a coverage contract. Validation fails closed: piner never
    sorts, repairs, or clamps injected data, and never fetches.
  - **TradingView's chart→intrabar mapping**, implemented once and exported
    (`barMagnifierTimeframe()`, `parsePineTimeframe()`,
    `BAR_MAGNIFIER_CONTRACT_VERSION = 1`, `BAR_MAGNIFIER_MAPPING_VERSION = 3`)
    with the published unbounded terminal rows: month, multi-week, and `>7D`
    charts map to `1D`; `>=1000T` maps to `100T`. TradingView's
    **200,000-target-bar limit** is enforced as broker semantics (envelope
    filter first, then the newest 200k), and uncovered chart bars keep the
    standard chart-OHLC assumption.
  - **Scope — proxy-validated partial support, not TV parity:** historical
    no-COOF bars only. `calc_on_order_fills` keeps its audited chart
    scheduler, realtime updates fall back per tick, and empty or
    cap-intersected buckets fall back per bar. Semantics validated against
    TradingView's public documentation and a deterministic 352-run
    differential matrix vs an independent C++ Pine engine
    (`test/fixtures/bar-magnifier/`); no continuous segment is ever invented
    across an LTF row boundary, and fill timestamps are the sub-bar's open
    time. See `docs/pine-semantics.md` §9 and `docs/architecture.md` §6.1.
  - **Optional `StrategyReport.barMagnifier` block** reports effective state
    (`active`, `magnifiedBars`, `intrabarsUsed`, `capFallbackBars`,
    `dataFallbackBars`, coverage). Present only when requested — flag-off
    serialized reports are byte-identical to 0.10.0. Portfolio reports carry
    per-sleeve blocks plus an aggregate.

### Fixed

- **Stop-limit entries whose limit is beyond the stop no longer fill at
  untraded prices.** A just-armed stop-limit filled at its limit level
  whenever the bar's extreme crossed it — with `stop = 100, limit = 101` on a
  bar with high 100.5 the fill was 101, above the bar's high; a gap-open past
  the stop also filled at prices the bar never traded. Per the documented
  emulator rules (fills confined to the bar's range; a marketable limit fills
  without waiting; gap fills use the market coordinate, not the level), a
  limit that is marketable the moment its stop trips now fills at the
  activation price — `max(open, stop)` for longs, mirrored for shorts. The
  retrace configuration (limit on the near side of the stop, as in
  TradingView's own stop-limit demo) is unchanged. **Backtests using
  far-side stop-limit entries produce different — correct — fills than
  0.10.0.**

## [0.10.0]

### Added

- **`calc_on_order_fills` — historical intrabar recalculation** (TradingView's
  "After order is filled" Properties checkbox). Declaring
  `strategy(calc_on_order_fills = true)` — or forcing it via
  `EngineOptions.strategy.calcOnOrderFills`, which overrides the header either
  way — re-executes a strategy after every broker fill on historical bars,
  so orders placed by a post-fill execution (brackets, pyramids, reversals)
  can fill on the **same bar**.
  - Implements the empirically pinned **path-point model**: four fill points
    per bar — the open twice (arrival + walk start), then the extremes
    nearer-first; the **close is not a fill point** (leftovers carry to the
    next bar's open); an order born mid-bar fills **discretely at the next
    point's price**, then **continuously at its own level**. Derived from and
    verified against a real TradingView List-of-Trades export
    (BINANCE:XAUUSDT.P 1h): **all 55 trades fill-for-fill and all 110
    per-trade favorable/adverse excursion values**, replayed network-free on
    both backends (`test/calc-on-order-fills-tv-parity.test.ts`).
  - Account state is marked **chronologically** (every traversed path point,
    fill price, and the close — never an end-of-bar full-range replay):
    per-trade MFE/MAE is TV-pinned; margin evaluates per pass over the
    current **exposure interval** (restarted by every fill, so a late entry
    or add can never be liquidated at a price it never traversed, and a
    deficiency is margin-called before a same-bar exit erases it);
    equity-risk rules halt at the pass where they breach, force-closing at
    the very next path point; a forced liquidation triggers its own
    recalculation. Rollback between same-bar executions matches the
    realtime model: series/`var`/ta/drawings restore, `varip` and the broker
    persist. Account-level margin/risk **timing** is an engineering default
    (chronologically sound, not yet TV-evidenced) — see
    `docs/strategy-broker.md` §12 and `docs/pine-semantics.md` §1.
  - `process_orders_on_close` composes: a close-pass fill triggers one more
    execution whose orders carry to the next bar.
- **`calc_on_every_tick` parsed** into `StrategySettings.calcOnEveryTick` as a
  deliberate no-op: on TradingView it changes realtime behavior only —
  historical backtests are identical either way, so this is TV-correct for
  every backtesting host.

### Changed

- Realtime: the `process_orders_on_close` pass now runs only on a bar's
  **closing** update instead of speculatively on every tick. Committed
  results are unchanged (speculative fills were always rolled back); mid-bar
  realtime read-backs no longer show transient close fills.

Flag-off behavior is byte-for-byte unchanged: strategies that do not declare
`calc_on_order_fills` produce identical results to 0.9.0.

## [0.9.0]

### Changed (breaking)

Backtest **results change** for any margin-enabled or derived-quantity strategy
(the API is additive — one new optional setting). All three changes move the
broker onto TradingView's empirically verified behavior, validated against a
42-event TV v6 margin-call ledger (BINANCE:XAUUSDT.P 15m; every event's bar,
fill price, and liquidated quantity reproduced exactly, and the full 85-row
trade list replayed within one 0.001 lot step).

- **Margin-call simulation matches TradingView's broker emulator.**
  - Evaluation and fill happen **once per bar at the bar's worst price** for
    the position (low for longs, high for shorts) — previously the broker
    walked the 4-point intrabar path and could liquidate several times per
    bar at intermediate points.
  - The liquidated quantity follows TV's 10-step algorithm: the cover
    quantity is **truncated to the symbol's minimum contract size** (new
    `StrategySettings.minQty`, default 0.001, host-configurable) _before_ the
    ×4 multiplier; when truncation yields zero the emulator liquidates
    **exactly one unit** (empirical TV behavior, undocumented by TV).
  - `strategy.margin_liquidation_price` rounds **down to tick for longs, up
    for shorts** (per the Help Center leverage article) instead of to the
    nearest tick.
- **Derived order quantities truncate to the lot step.** `strategy.cash` and
  `strategy.percent_of_equity` sizing now truncate the computed quantity to
  `minQty`, as TradingView does (equity 10067.60 @ 4740 → qty 2.123, not
  2.12396). Explicit and fixed quantities pass through untouched. Set
  `minQty: 0` to disable the truncation entirely.

### Added

- **`StrategySettings.minQty`** — the symbol's minimum contract size (lot
  step), the truncation unit for margin-call liquidations and derived order
  sizing. Exchange metadata, not a `strategy()` parameter: hosts configure it
  per symbol via `broker.configure({ minQty })` or the `EngineOptions.strategy`
  override. Default 0.001.
- **`PortfolioSleeveSpec.minQty`** — per-sleeve lot step for
  `PortfolioEngine`, merged into each sleeve's strategy override.

## [0.8.1]

### Fixed

- **String `+=` is concatenation.** Compound assignment on a string target
  (e.g. `barTxt += "█"`) lowered to numeric addition, producing `na` — and
  drawing `text` built that way serialized as `null`, which could crash a host
  renderer. `+=` now follows the same rule as binary `+` (string operand →
  concatenation) in both backends, per the v6 reference for `+=`.
- **`==` / `!=` round float operands to nine fractional digits** (v6 reference
  for `==`/`!=`), so `0.1 + 0.2 == 0.3` is `true` as on TradingView. `switch`
  subject matching inherits the rule (it compiles to `==`). Relational
  `< <= > >=` are unchanged, per the docs.
- **`[]` floors a float offset** (`close[2.9]` reads `close[2]`) instead of
  indexing the history column with a non-integer, which returned `undefined`;
  a non-finite (`na`) offset now reads `na`.
- **`±Infinity` is falsy in conditions**, matching the `?:` reference ("0 and
  also NaN, +Infinity, -Infinity" are false).

## [0.8.0]

### Added

- **`PortfolioEngine`** — run one compiled strategy across a basket of
  symbols/timeframes under a single capital model and get a portfolio-level
  report (`docs/portfolio-semantics.md`). Two capital modes: `isolated`
  (each sleeve funded `wᵢ·P` from a total pot `P`, with per-sleeve `weights`)
  and `shared` (all sleeves draw on one pot on a merged master clock). Exposes
  `PortfolioEngineOptions`, `PortfolioSleeveSpec`, `PortfolioSleeveResult`, and
  `PortfolioReport`; the portfolio report reuses the `StrategyReport` shape so
  `computeStrategyMetrics` consumes it unchanged.
- **`Engine.prepare()` / `Engine.step()`** — the external-clock half of `run()`:
  bind a run's identity and full bar array without executing, then drive bars
  one at a time. Stepped bars keep exact historical semantics
  (`barstate.ishistory` / `islast`, `last_bar_index`) bit-for-bit with `run()`,
  with none of the realtime rollback overhead. Lets a host interleave several
  engines on one shared clock (used by `PortfolioEngine`).
- **`EngineOptions.strategy`** — host override of `strategy()` header settings
  (`initial_capital`, commission, slippage, margin, …), applied after the header
  so overrides win. The funding primitive behind weighted/portfolio runs and
  commission/slippage sensitivity tests, without editing the source. Ignored for
  compiled non-strategy scripts.
- **`Account`** exported from the strategy runtime — the funding account a broker
  draws on, extracted so several brokers can share one pot in a portfolio run
  while a lone broker keeps today's per-broker behavior bit-for-bit.
- **Same-symbol `request.security` resolves from injected real bars on any
  timeframe.** When the host injects the requested timeframe's actual bars under
  `securityBars["<symbol>@<tf>"]`, a same-symbol `request.security` now resolves
  against that real series — aligned by bar **close time** — instead of resampling
  the chart's own bars. This is required for a timeframe **finer** than the chart
  (which resampling cannot produce, so it silently degraded to the chart series)
  and is accurate for a **higher** one (resampling surfaced a just-closed
  higher-timeframe bar one chart-bar late). `lookahead_off` still holds: a chart
  bar sees only bars that closed by its own close, so a higher-timeframe value
  lands on the **last** chart bar of its period. With no injected series the
  request falls back to resampling the chart bars (unchanged). Verified bar-for-bar
  against TradingView on real 1D/2H/1H data.

## [0.7.0]

### Added

- **Margin simulation** (`margin_long` / `margin_short`), modeled from
  TradingView's public margin documentation (design record:
  `dev-docs/margin-plan.md`; broker doc: `docs/strategy-broker.md` §9):
  - **Order gating** — an exposure-increasing fill whose resulting position
    would require more equity than is available at the fill price is rejected
    outright (never reduced), per the v6 migration guide. Closes, exit
    brackets, and the reducing leg of a netting order are never gated.
  - **Margin calls** — walking the bar's assumed intrabar path, the broker
    force-closes 4× the quantity needed to cover a margin deficit (TV's rule
    for "preventing constant Margin Call events"), capped at the whole
    position, booked through the normal FIFO close path. Not a halt: pending
    orders and exit brackets survive.
  - **`strategy.margin_liquidation_price`** now reports the live liquidation
    level (was a hardcoded `na`): na while flat, when the side's margin is 0,
    or for a fully-funded long.
  - `StrategyReport.marginCalls` — TradingView's "Margin Calls" Performance
    Summary count.

### Changed

- **BREAKING (behavior): margin defaults are now the Pine v6 `100/100`**
  (was: no margin model, i.e. the v5 `0/0`). Strategies that open positions
  larger than their equity — or shorts that lose enough — now get rejected
  entries and margin-call liquidations, exactly as on TradingView v6. To keep
  the old unlimited-buying-power behavior, declare
  `strategy(..., margin_long = 0, margin_short = 0)` (the migration guide's
  own escape hatch).

## [0.6.0]

### Added

- **`computeStrategyMetrics` gains the rest of TradingView's Strategy Report
  ratios**, closing most of the gap documented in
  `docs/tradingview-strategy-report-metrics.md`: `avgWinLossRatio`,
  `largestWinPercentOfGrossProfit`, `largestLossPercentOfGrossLoss`,
  `netProfitPercentOfLargestLoss`, `avgBarsInWinners`/`avgBarsInLosers`,
  `returnOnInitialCapitalPercent`, `buyHoldPnL`, and
  `maxRunupPercentOfInitialCapital`/`maxDrawdownPercentOfInitialCapital`.
- **Close-to-close run-up/drawdown family**: `maxRunupCloseToClose`,
  `maxDrawdownCloseToClose`, `avgRunupCloseToClose`, `avgDrawdownCloseToClose`,
  `avgRunupDurationDays`, `avgDrawdownDurationDays` — computed from the
  bar-close equity curve, distinct from the existing intrabar `max_runup`/
  `max_drawdown` Pine builtins.
- `StrategyReport` now also reports `maxRunup`/`maxRunupPercent` (the broker
  already tracked them; only `maxDrawdown` was previously exposed).

### Changed

- `buyHoldReturnPercent`/`buyHoldPnL`/`outperformance` now enter at the
  **first closed trade's entry fill**, matching TradingView's stated basis
  ("from when the strategy's first position was opened"), instead of always
  the second bar's open. Runs with no closed trades keep the old fallback.

## [0.5.1]

### Fixed

- `strategy.exit()` now scopes to entries that existed **when it was called** —
  previously a bracket also matched later same-id entries submitted after the
  `strategy.exit()` call, contradicting the reference's exit-persist rule ("does
  not affect any subsequent entries").
- `strategy.exit()` calls now **reserve quantity in call order** across brackets
  on the same position, instead of each bracket independently claiming up to its
  full `qty`. A bracket that triggers first can now close only what earlier
  brackets left unreserved of its eligible lots, matching the reference's
  reserved-exit behavior.
- The `pyramiding` cap now counts **open** `strategy.entry` trades instead of
  entries-since-flat: closing one open trade frees a pyramiding slot for a new
  entry, per the reference ("cannot add to them... until at least one of the
  existing trades closes"). Previously the cap never released once reached.

## [0.5.0]

### Added

- **`strategy.risk.*` — all six documented risk-management rules** (the last Functions
  gap in the v6 reference; Functions coverage is now 457/457):
  - `allow_entry_in(value)` — entries only in the allowed direction; a disallowed-direction
    `strategy.entry` closes an open opposite position (no reversal) and is a no-op while flat.
  - `max_position_size(contracts)` — entry quantities are reduced so the resulting position
    never exceeds the cap; an entry with no room left is not placed.
  - `max_drawdown(value, type)` / `max_cons_loss_days(count)` — on breach, cancel all pending
    orders and exit brackets, close the position with a market order, and halt trading
    **permanently**.
  - `max_intraday_loss(value, type)` / `max_intraday_filled_orders(count)` — same, but halted
    **until the trading day ends** (UTC calendar day; one bucket per bar above the daily
    timeframe, per the reference).
  - Repeated calls to the same rule keep the most restrictive value; `alert_message` args are
    accepted and ignored; risk state participates in realtime rollback (a halt tripped on a
    speculative tick rolls back cleanly).
- **Derived risk-adjusted metrics**: `computeStrategyMetrics(report, opts?)` (exported) and
  `Engine.strategyMetrics(opts?)` — a pure reduction of the strategy report computing Sharpe,
  Sortino, annualized volatility, CAGR, Calmar, exposure %, expectancy, max consecutive
  wins/losses, largest win/loss, average bars per trade, and a buy-&-hold benchmark
  (`buyHoldReturnPercent`, `outperformance`). Annualization resolves from a `periodsPerYear`
  override (for host market-calendar conventions) → empirical bars-per-year from real bar
  times → the timeframe as a 24/7 market; `riskFreeRate` (annual) is subtracted per period.
  These are deliberately **not** Pine builtins — the `strategy.*` language surface is
  unchanged, matching TradingView (which shows them in the Strategy Tester UI only).
- **Per-trade fills detail** — documented `strategy.closedtrades.*`/`strategy.opentrades.*`
  fields that previously returned `na` now return real values: `commission()` (both sides'
  fees on the row; open trades report the carried entry fee), `entry_time()`/`exit_time()`
  (fill-bar times), `profit_percent()`, and `max_runup()`/`max_drawdown()` (+`_percent`) —
  per-trade favorable/adverse intrabar excursions tracked over each entry's life. Only
  `entry_comment`/`exit_comment`/`exit_id` remain `na`.
- Exported `StrategyReport` type; the report gains `evens`, `maxDrawdownPercent`,
  `totalCommission` (TradingView's "Commission Paid"), and the exposure counters
  `barsProcessed`/`barsInMarket`.
- `docs/strategy-broker.md` — a full design doc for the broker (fill model, data model,
  exits/trailing, accounting, risk rules, rollback, facade, deviations).

### Changed

- `strategy.risk.*` calls previously compiled as silent `na` no-ops; they now enforce their
  rules, so strategies that call them can produce different (correct) backtest results.
- `ClosedTrade` rows now carry `commission`, `entryTime`, `exitTime`, `maxRunup`, and
  `maxDrawdown` as required fields — additive for consumers reading `report()` output
  (everyone in practice); a type-level break only for code that constructs `ClosedTrade`
  objects itself.

## [0.4.0]

### Added

- `ScriptMetadata.securityDependencies` and the exported `SecurityDependency` type:
  best-effort **static** extraction of each `request.security` / `request.security_lower_tf`
  call site's symbol and timeframe, so a host can plan cross-symbol and lower-timeframe data
  fetches from `compile()` alone (no run). `syminfo.tickerid`/`syminfo.ticker`/`""` resolve as
  symbol self-references (`self`), and `timeframe.period`/`""` as chart-timeframe self-references
  (`tfSelf`); a symbol or timeframe that cannot be resolved statically — including any variable
  reassigned via `:=` (a loop body included) or an identifier shadowed by a local or
  inlined-function parameter — is conservatively flagged `dynamic: true`.
- `strategy` broker convenience metrics `profitFactor` (gross profit ÷ |gross loss|) and
  `winRate` (winning ÷ decided trades), computed at the broker for a single source of truth.

## [0.3.0]

### Added

- Pine v6 library `import`/`export`: registry-based resolution, transitive graphs,
  UDTs/enums/methods, name mangling + inline-merge, and the Node filesystem/async loaders
  (`@heyphat/piner/node`, `compileAsync`).
- Same-named exported **methods** distinguished by receiver type or arity are now real
  overloads (each resolves to its own definition); exported methods on builtin receivers
  (`array`/`matrix`/`map`/…) dispatch through method syntax.
- `chart.point.copy()`, and `chart.point.now()`'s price defaults to `close`; `copy(na)` is `na`.
- Vendored the official `TradingView/ZigZag/7` library (MPL-2.0, verbatim v7) into the
  library test corpus; TradingView's **Auto Pitchfork** now runs end-to-end through
  `import TradingView/ZigZag/7` with byte-for-byte identical drawings on both backends.
- Per-trade introspection on the open position: `strategy.opentrades` counts one open
  trade per entry, and the `strategy.opentrades.*(i)` getters (`profit`, `entry_price`,
  `entry_bar_index`, `size`, `entry_id`) read each entry lot individually.

### Changed (breaking)

- `compile(source)` now **resolves `import` statements**. A script containing imports
  requires every imported library in `options.libraries` (or a `compileAsync` provider);
  an unresolved import is a `CompileError` instead of being silently ignored. Import-free
  scripts are unaffected and remain byte-identical.
- A script with more than one top-level `indicator`/`strategy`/`library` declaration is now
  a `CompileError` (matching TradingView); previously the extra declarations were ignored.
- Import version segments match the registry **exactly as a string** (`import a/b/01`
  requires key `a/b/01`, not `a/b/1`) — no numeric coercion.
- The strategy trade ledger now books **one closed-trade row per entry-exit pair** (FIFO),
  as TradingView does. Closing a pyramided position produces one row per entry — with that
  entry's own fill price/bar — instead of a single blended row, so `strategy.closedtrades`
  counts and the `engine.strategy` report change for pyramided strategies.

### Fixed

**Full-codebase correctness audit (both backends, verified against the v6 manual):**

- `na` was truthy in every condition context (`if`, `while`, ternaries, `and`/`or`,
  subject-less `switch`) — an na bool executed the branch it should have skipped.
  Conditions now coerce na → false per v6, and `not na` is `true`.
- `break`/`continue` inside a `switch` in a loop failed to compile on the JS backend and
  was silently swallowed by the interpreter.
- The realtime tick path was systematically broken: strategy hooks never ran on live ticks
  (orders queued forever), broker and alert state did not roll back between ticks of the
  developing bar (duplicate orders/alerts), `request.security` caches went stale once live
  ticks began, and `barstate.isfirst` was hardcoded false on realtime bars.
- `time_close` (the variable) returned the bar's **open** time.
- The function inliner captured same-named caller variables into parameter bindings
  (`f(1, a)` could bind a later argument to an earlier parameter's fresh value, in either
  direction for method receivers). Arguments now evaluate into fresh temps first.
- Type inference feeding `+` dispatch: `str.*` returns were all typed string
  (`str.tonumber("2") + 1` → `"21"`), string builtin members (`syminfo.ticker`,
  `timeframe.period`, …) were typed float (`prefix + ticker` → NaN), and a user method
  named after a builtin function hijacked calls like `str.tostring(...)`.
- Backend divergences: `continue` in an indexed `for [i, v] in` desynced codegen's index;
  compound assignment read the target after the RHS in the interpreter; drawing
  constructors evaluated opts before coordinates in one backend; member access on an na
  object threw in codegen but was na in the interpreter.

**ta/math numerics:**

- `math.round` rounds ties away from zero (`round(-4.5)` → `-5`, was `-4`; also
  `round_to_mintick`); `math.pow(na, 0)` is na, not 1.
- One na source value permanently poisoned `ta.bb`'s basis; `ta.kc` used RMA instead of
  **EMA** of true range (bands systematically wide/slow); `ta.change`/`mom`/`roc` counted
  non-na samples instead of bars; `ta.cmo`/`ta.mfi` emitted one bar early; bare `ta.tr`
  is na on bar 0 and `ta.tr(handle_na)` actually reaches the runtime;
  `ta.percentrank(na, …)` is na; Woodie pivot uses the current period's open.
- A shrinking series-int `length` shed only one buffer element per bar (`sma` over a
  window that dropped 5 → 2 averaged 5 values by 2); the 2-arg `ta.vwap(source, anchor)`
  overload silently ignored its anchor.

**Collections, strings, parser:**

- `array.sort`/`sort_indices` never sorted string arrays (numeric comparator); negative
  index / out-of-range JS **wraparound** eliminated (`array.insert(a, -1, …)`,
  `array.fill` past the end, `str.substring` negative start); `array.sum([])` is na;
  `matrix.mult(matrix, array)` returns an array per Pine's overload (was an n×1 matrix),
  with `reshape`/`pow`/`trace`/`add_col` edge cases fixed alongside.
- `str.format` applies MessageFormat digit grouping (`{0,number}` → `"1,340,000"`);
  `str.tonumber` uses a strict decimal/scientific grammar (no `"0x10"`/`"Infinity"`);
  `color.new(c)` with transp omitted no longer emits a malformed color string.
- Parser: a block-form `if`/`switch` in expression position consumed the **next**
  statement's leading `[`/`(` as a postfix operator; UDT fields with dotted builtin types
  (`chart.point point`) were rejected.
- `request.security` same-symbol detection used unanchored `endsWith` (`WETHUSDT` on an
  `ETHUSDT` chart was answered with the chart's own bars).

**Strategy broker — order handling (first audit pass):**

- `strategy.order` in the opposite direction **nets** against the position instead of
  fully reversing; limit/stop fills are bounded by the bar open on gaps (no impossible
  fill prices); re-submitting an order id replaces the resting order instead of stacking;
  an exit bracket is spent after it fills (no re-fire); `strategy.close(id)` is a no-op
  unless the id holds an open entry; trade profit includes pro-rated entry-side
  commission; zero-profit trades count as `eventrades` (not wins); slippage applies to
  stop fills as well as market; intrabar stop-vs-limit ordering follows the bar-shape
  heuristic (extreme nearer the open first).

**Strategy broker — TradingView-faithful rework (per-entry FIFO lots):**

- `strategy.exit` honors `from_entry` (was: always closed the whole position), and its
  `profit`/`loss` ticks are measured from each entry's own fill price, not the position
  average; `position_avg_price` re-prices to the remaining lots after a partial close.
- `strategy.cancel`/`cancel_all` cancel exit brackets too (market orders stay
  uncancelable, matching TV).
- `process_orders_on_close` treats the close pass as a **one-price tick**: new exit
  orders can no longer fill at pre-close prices that predate them (lookahead), and
  limit/stop orders can fill on the close tick as TV does.
- Trailing stops walk the assumed intrabar path (open → nearer extreme → farther extreme
  → close): a gap through the stop fills at the open instead of the unreachable stop
  level, an adverse extreme that occurs before arming can no longer trigger, and the
  ratchet can't use an extreme the path hasn't reached yet.
- `stop`+`loss` (or `limit`+`profit`) on one exit combine per TV's "whichever triggers
  first" rule (ticks no longer silently override the absolute price); max drawdown/run-up
  are computed from intrabar equity extremes, not close-only equity.

**Library import/export:**

- A library body calling one of its **own methods in function form** (`f(receiver, …)` —
  Pine methods "can be used as a function or method") bound to a mangled name no
  declaration carries, so the call silently evaluated to `na` (ZigZag's pivots never
  registered). It now dispatches through the method mangler, with a clean diagnostic when
  no overload matches.
- Library methods with **defaulted trailing parameters** were dispatched by exact arity,
  so calls omitting the defaulted tail were rejected. Dispatch now accepts the
  min-to-declared arity range in every call form (method, function, `alias.method`,
  builtin-receiver).
- A module-level `var`/tuple binding mutated or read by an exported function is now mangled
  consistently, so it can no longer clobber (or be clobbered by) a same-named consumer
  variable, and the two backends stay byte-for-byte identical.
- Duplicate exported names (functions/types/enums/constants, or a method with an identical
  receiver type + arity) are reported instead of silently collapsing to the last one.
- Library-scoped imports get the same duplicate-alias / builtin-namespace validation as the
  consumer's; a private (non-exported) or misspelled imported type used as an annotation is
  rejected; export-purity checks follow method-syntax private helpers.
- `RefRewriter` type tracking is scoped per function, so a UDT-typed name no longer leaks
  into a sibling function that reuses the name for a plain value.
- `compileAsync` validates its `libraries` seed like `compile()` (duplicate/malformed keys
  throw) instead of silently keeping the last duplicate.
- Node loaders no longer follow symlinks out of the library root, `fsLibrarySource` matches
  identities case-sensitively (consistent with `loadLibraryDir`), and `loadLibraryManifest`
  rejects source paths that escape the manifest directory.
- `@heyphat/piner/node` shares one copy of the core with the main entry, so
  `err instanceof CompileError` holds across both entry points.

## [0.2.1]

First public open-source release.

### Added

- Multiline string literals (`"""…"""` / `'''…'''`).
- Headless usage example (`examples/headless.ts`).

### Changed

- Open-sourced under the GNU AGPL-3.0 license.
- Published to the public npm registry as `@heyphat/piner`
  (previously a private package on GitHub Packages).

## [0.1.8]

### Added

- `ta.requestUpAndDownVolume` (TradingView/ta library).

### Fixed

- `color.new(na)` returns `na` instead of crashing.
- `ta.supertrend` matches TradingView's direction sign convention.
- `fill` detects the gradient overload from positional args.

## [0.1.7]

### Fixed

- Weekly timeframe buckets start on Monday, not Sunday.
- Inputs capture positional options / `minval` / `maxval` / `step`.

## [0.1.6]

### Fixed

- Drawings bind positional styling args and method named-args into opts.
- Parser recognizes qualified-type var declarations (`chart.point[] x`).

## [0.1.5]

### Fixed

- `plotshape` / `plotchar` / `plotarrow` bind positional args.

## [0.1.4]

### Fixed

- `ta.highest` / `ta.lowest` warmup gated by bars elapsed, not non-`na` count.
- Drawing constructors preserve named opts when a positional arg is omitted.

## [0.1.3]

### Fixed

- `max_*_count` caps enforced with most-recent-N (FIFO) retention.
- Parser allows a fundamental-type keyword as a variable name.
- Empty-timeframe `request.security_lower_tf` falls back to chart bars.
- Positional `xloc` / `extend` handled in the `line.new` / `box.new` point overload.
- `label.new` chart.point overload implemented.
- Inputs resolve named-constant defaults/options in metadata.

## [0.1.2]

### Fixed

- Parser supports comma-separated statement series on one line.

## [0.1.1]

### Added

- Per-bar loop-iteration budget and rejection of reserved-property access (sandboxing).
- Inline-expression and chained history `(expr)[n]`.
- Non-numeric series history, `request.security_lower_tf`, qualified-type & UDT-array parsing.
- Cross-symbol `request.security` via injected bars; security dependency declaration.
- `strategy` features: `process_orders_on_close`, stop-limit orders, real pyramiding entry counts.
- Configurable `mintick` (was hard-coded to 0.01).
- `input.source` honors a source-name string override.

### Fixed

- Descending `for` loops count down in both backends.
- Parser allows keywords as identifiers, param names, and statement values.
- `if` / `switch` as a function body returns its value.

## [0.1.0]

Initial release: clean-room Pine Script v6 engine. `compile(src)` lexes → parses
→ analyzes → emits JS and an interpreter oracle, cross-checked for identical
output. Real indicators (SMA/EMA cross, RSI, Bollinger, ATR, …) run end-to-end.

[0.13.0]: https://github.com/heyphat/piner/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/heyphat/piner/compare/v0.11.1...v0.12.0
[0.11.1]: https://github.com/heyphat/piner/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/heyphat/piner/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/heyphat/piner/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/heyphat/piner/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/heyphat/piner/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/heyphat/piner/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/heyphat/piner/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/heyphat/piner/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/heyphat/piner/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/heyphat/piner/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/heyphat/piner/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/heyphat/piner/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/heyphat/piner/compare/v0.1.8...v0.2.1
[0.1.8]: https://github.com/heyphat/piner/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/heyphat/piner/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/heyphat/piner/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/heyphat/piner/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/heyphat/piner/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/heyphat/piner/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/heyphat/piner/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/heyphat/piner/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/heyphat/piner/releases/tag/v0.1.0
