# The strategy broker — `src/runtime/builtins/strategy.ts`

How piner's `strategy.*` backtesting engine works: a **deterministic broker
simulator** that lives entirely in the shared runtime, so the codegen and
interpreter backends drive the exact same trading logic (the two-backend
byte-for-byte invariant holds for strategies by construction).

Everything here is implemented clean-room from the public TradingView v6
reference + [Strategies](https://www.tradingview.com/pine-script-docs/concepts/strategies/)
docs. The v6 semantics being targeted are summarized in
[pine-semantics.md](./pine-semantics.md) (§10.1 for the risk rules); the
per-feature status table is in
[pine-v6-feature-support.md](./pine-v6-feature-support.md).

---

## 1. Where it sits

```
Pine script            strategy.entry("L", strategy.long, qty = 2)
                                        │
codegen (emit.ts) ── strategyCall() ────┤   both backends bind args by name w/
interp (interpreter.ts) ─ strategyCall()┤   positional fallback + `when` gate
                                        ▼
makeStrategyNs($.strategy)   ← facade: coercion (na→undefined), constants,
                                        live read-back getters, risk namespace
                                        ▼
StrategyBroker ($.strategyBroker)  ← ALL trading state & logic (this file)
        ▲                    ▲
        │ onStrategyBar()    │ report(), snapshot()/restore()
   Driver (engine/driver.ts) — per-bar hooks + realtime rollback
```

- **One broker per `ExecutionContext`** (`context.ts` constructor wires
  `strategyBroker.host = this` and builds the facade). The broker reads market
  data only through the tiny `StrategyHost` interface — the current bar's
  `open/high/low/close/time/idx`, the instrument `mintick`, and `tradingDayKey`
  (the risk rules' trading-day bucket). No other engine coupling.
- **Activation.** The broker starts `active = false` (every entry point no-ops,
  so `strategy.*` calls in an `indicator()` script are inert). At run start the
  engine reads the compiled script's metadata — the `strategy(...)` declaration
  args resolved at compile time — and calls `configureStrategy(settings)`
  (`engine.ts`), which flips `active` and seeds the equity extremes.
- **Both backends, one broker.** `emit.ts` emits `$.strategy.entry(...)` calls;
  the interpreter calls the same facade functions. Two-level calls
  (`strategy.closedtrades.profit(i)`, `strategy.risk.max_drawdown(...)`) are
  routed by both backends through shared tables in `codegen/intrinsics.ts`
  (`STRATEGY_RISK_PARAMS` for risk-rule arg binding), so argument slotting can't
  diverge.

## 2. Execution model — when things fill

Pine's default model: the script body runs once per bar (conceptually at bar
close) and **queues** orders; the broker emulator fills them afterwards. piner
reproduces that with two driver hooks around the script body:

```
for each bar i:
    beginBar(i)
    $.onStrategyBar()        ← riskRollDay() + processTick(open, high, low, open)
    main($)                  ← script body queues/updates orders & brackets
    $.onStrategyBarClose()   ← only with process_orders_on_close:
                               processTick(close, close, close, close)
    commitBar()
```

- **`onBar()` — the main fill pass.** Runs BEFORE the script body, against the
  new bar's full range, with market orders filling at the bar's **open**. An
  order queued on bar _N_ therefore fills at bar _N+1_'s open — TradingView's
  "fills at next bar open" rule.
- **`onBarClose()` — `process_orders_on_close`.** An extra fill pass AFTER the
  script body, treating the bar's close as a one-price tick (`o=h=l=c`). Market
  orders created this bar fill at the same bar's close. Limit/stop orders and
  brackets are checked against the close price ONLY — the bar's earlier range
  predates those orders and must not fill them.
- **Realtime ticks** run the ordinary pre-body fill pass on every supplied
  update, so orders can fill intrabar; correctness across speculative ticks
  comes from rollback (§10). The `process_orders_on_close` pass runs only when
  `isClose=true`. If that close pass mutates the broker while COOF is enabled,
  the driver rolls ordinary script state back (preserving broker state and
  `varip`) and runs one post-fill execution before committing the bar.

Within one `processTick(o, h, l, marketPx)` pass, the steps are ordered:

1. **Pending orders** — fill or keep each queued order (§4).
2. **Exit brackets** — walk the tick's range against every armed bracket (§5).
3. **Risk: filled-orders cap** — `max_intraday_filled_orders` check (§8).
4. **Mark-to-market** — equity curve + drawdown/run-up extremes along the
   intrabar path, then the equity-based risk rules (§7, §8).

### The whole run in one picture

Everything above and below this section, stitched together — the life of one
bar (each later section details one box):

```
           Engine.run(opts)
                │   feed.history() → bars;   configureStrategy(metadata.strategy)
                ▼
┌────────────── Driver loop — one iteration per bar (or per realtime tick) ──────────────┐
│                                                                                        │
│  beginBar(i)                                                                           │
│      │                                                                                 │
│      ▼                                                                                 │
│  $.onStrategyBar() ─── THE FILL PASS (runs BEFORE the script body)              §2     │
│      │                                                                                 │
│      ├─ riskRollDay() ── new trading day? reset intraday counters/baselines;    §8     │
│      │                   score the day that closed (max_cons_loss_days → trip)         │
│      │                                                                                 │
│      └─ processTick(open, high, low, marketPx = open)                                  │
│           │                                                                            │
│           │ 1. pending orders vs the bar range [low, high]                      §4     │
│           │      market → fills at open ± slippage                                     │
│           │      limit / stop / stop-limit → gap-through at open, else at level        │
│           │      each fill → execute():                                                │
│           │        entry → allow_entry_in filter → reverse if opposite →               │
│           │                pyramiding cap → max_position_size clamp → openOrAdd(Lot)   │
│           │        order → nets the position (a crossing remainder flips)              │
│           │        close / closeAll → closePosition: FIFO lots → ClosedTrade rows §6   │
│           │                                                                            │
│           │ 2. exit brackets, per open lot: profit/loss ticks, stop/limit,      §5     │
│           │      trailing ratchet → closeLot → ClosedTrade rows                        │
│           │                                                                            │
│           │ 3. risk gate: dayFills ≥ max_intraday_filled_orders → riskTrip      §8     │
│           │                                                                            │
│           │ 4. markToMarket: equityCurve[i]; intrabar equity path →             §7     │
│           │      drawdown/run-up extremes, per-lot MFE/MAE                             │
│           │      └─ riskCheckEquity: max_drawdown / max_intraday_loss breach →  §8     │
│           │           riskTrip = cancel ALL orders + brackets, queue an emergency      │
│           │           closeAll (fills NEXT pass), halt (for the day, or for good)      │
│           │                                                                            │
│           └─ exposure counters (barsProcessed / barsInMarket)                   §7     │
│      │                                                                                 │
│      ▼                                                                                 │
│  main($) ─── SCRIPT BODY (both backends call the same facade)                   §11    │
│      strategy.entry/order/close/close_all/exit/cancel → queue / re-key / cancel        │
│        pending orders + brackets    (rejected while a risk halt is active)             │
│      strategy.risk.* → idempotent rule setters (most restrictive value wins)    §8     │
│      strategy.equity, strategy.closedtrades.*, … → live read-backs              §7     │
│      │                                                                                 │
│      ▼                                                                                 │
│  $.onStrategyBarClose() ─── only with process_orders_on_close:                  §2     │
│      processTick(close, close, close, close) — the same 4 steps on the close tick      │
│      │                                                                                 │
│      ▼                                                                                 │
│  commitBar()                                                                           │
└────────────────────────────────────────────────────────────────────────────────────────┘
       │                                            ▲
       │ realtime tick arrives                      │  rollback(): truncate series to the
       └────────────────────────────────────────────┘  committed length, restore the broker
          (a closing tick commits + re-snapshots)      snapshot (§10), replay the open bar

after (or during) the run:
  Engine.strategy           →  broker.report()             StrategyReport (broker-verbatim)
  Engine.strategyMetrics()  →  computeStrategyMetrics()    Sharpe/Sortino/CAGR/… (derived, §7.1)
```

The one timing rule this layout encodes — the fill pass runs **before** the
script body, so an order queued on bar _N_ meets its first fill pass on bar
_N+1_:

```
      bar N                                bar N+1
      ────────────────────────────         ─────────────────────────────────
      onStrategyBar: (nothing pending)     onStrategyBar: queued entry FILLS
                                       ┌──▶  at bar N+1's open (± slippage)
      main($): strategy.entry("L") ────┘
                 = queued, not filled      main($): position_size reads 1
```

## 3. Data model

| Type                    | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `StrategySettings`      | `strategy()` declaration args: `initialCapital`, sizing (`qtyType`: fixed / cash / percent_of_equity + `qtyValue`), commission (percent / cash_per_contract / cash_per_order), `pyramiding`, `slippage` (ticks), `processOrdersOnClose`.                                                                                                                                                                                                             |
| `Order` (private)       | One queued order: `id`, `dir` (+1/−1), optional `qty`, `kind` (`entry` \| `order` \| `close` \| `closeAll`), `otype` (`market` \| `limit` \| `stop` \| `stoplimit`), trigger `price`, stop-limit's resting `limit`, and the stop-limit `triggered` latch.                                                                                                                                                                                            |
| `ExitBracket` (private) | One `strategy.exit()` call: `id`, `fromEntry` (`''` = any id), `maxSeq` (call-time scope — only lots from orders submitted before the call are covered), qty cap, tick-denominated `profit`/`loss`, absolute `stop`/`limit`, trailing `trailPrice`/`trailPoints`/`trailOffset` + the ratcheting `trailStop`, `filled` progress, and `initialRiskByLot` (per-lot planned-stop risk, frozen at first observation and carried across same-id re-calls). |
| `Lot` (private)         | One open entry: `id`, remaining unsigned `qty`, its own fill `price`, fill `bar`, the carried entry-side commission `fee`, and `initialRiskPerUnit` (set only once a protective stop covered the whole remaining lot — the denominator a later market/forced close inherits). **The position is the list of lots**; `size` is the signed aggregate.                                                                                                  |
| `ClosedTrade`           | One ledger row per entry→exit pair: ids, direction, qty, both prices/bars, net `profit`, running `cumProfit`, and the planned-risk pair `initialRisk`/`rMultiple` (`null` when the entry lot never had a valid protective stop).                                                                                                                                                                                                                     |

**Why lots?** TradingView books one trade row per _entry_, closes FIFO, and
measures per-entry exit levels (`profit`/`loss` ticks) from each entry's own
fill price. Keeping the position as per-entry lots makes `strategy.close(id)`,
`strategy.exit(from_entry=…)`, partial closes, and per-trade introspection all
resolve against the right entry with one mechanism.

### Order construction

`orderTrigger(limit?, stop?)` maps `strategy.entry/order` args to the order
type: both → **stop-limit** (the stop arms a resting limit), stop only →
**stop**, limit only → **limit**, neither → **market**.

## 4. Order lifecycle

### Submission (script-side, via the facade)

- Every order function is **`when`-gated** (the deprecated-but-supported `when`
  arg: anything but `false` submits) and coerces `na` numeric args to "not set".
- `entry`/`order` are **keyed by id**: re-submitting an id replaces the unfilled
  pending order in place (Pine's order-modify semantics). `close`/`close_all`
  append (market orders, can't be modified).
- `close`/`close_all` are **gated at call time**: `close_all()` is a no-op while
  flat, and `close(id)` is a no-op unless an entry with that id is currently
  open — a same-bar queued entry does not count (per the TV docs' "Order
  execution demo": _"if there is no open position, the function call has no
  effect"_). Without the gate, `entry` + `close_all` on one flat bar would fill
  back-to-back in the next bar's pass as an instant zero-profit round trip.
- `exit` is keyed by id too — re-submitting updates the bracket in place while
  **preserving the trailing-stop ratchet** (`trailStop` carries over).
- `cancel(id)` removes pending orders _and_ brackets with that id — but never
  market orders (they execute on the next tick regardless, per Pine).
  `cancel_all()` likewise spares in-flight market orders.
- Submissions are rejected while a **risk halt** is active (§8).

### The fill pass (`processTick` step 1)

For each pending order, against the tick's range `[l, h]` starting at `o`:

| Type        | Fill rule                                                                                                                                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| market      | Fills at `marketPx` (the pass's open) ± adverse slippage.                                                                                                                                                             |
| limit (buy) | Gap through the price (`o <= p`) fills at the **better** open; else fills at `p` when `l <= p`. Sell mirrored. No slippage (limits fill at their price or better).                                                    |
| stop (buy)  | Gap through (`o >= p`) fills at the open **plus adverse slippage**; else at `p` + slippage when `h >= p`. Sell mirrored.                                                                                              |
| stop-limit  | The stop trigger arms a resting limit (`triggered = true`) — which may still fill on the SAME tick at the limit price. A limit resting since a _prior_ tick also gets the open-gap improvement, like any limit order. |

Slippage is `settings.slippage × mintick`, always applied in the adverse
direction of the _taker_ (for a close, the direction that exits the position).

### Execution semantics (`execute`, wrapped by `fill`)

Once an order fills at `price`:

- **`closeAll`** → close the whole position (optionally capped at `qty`).
- **`close`** → close only the quantity opened under that entry id (FIFO within
  the id); a no-op if the id holds nothing open — including pyramided adds whose
  id isn't the first entry's.
- **`entry`** —
  1. `strategy.risk.allow_entry_in` check: a disallowed-direction entry never
     opens; against an open opposite position it _closes_ it (no reversal),
     while flat it's a no-op (§8).
  2. Opposite direction → **reverse**: flatten first, then open the full
     quantity.
  3. Same direction → **pyramiding cap**: at most `settings.pyramiding` OPEN
     trades opened by `strategy.entry` (lots carry an `entryCmd` flag; closing a
     trade FREES capacity — per TV, a blocked entry waits "until at least one of
     the existing trades closes"). `strategy.order` is uncapped and its lots
     don't count toward the cap, matching TradingView.
  4. `strategy.risk.max_position_size` clamps the quantity to the remaining
     room; no room → the order is dropped (§8).
- **`order`** — **nets**: an opposite-direction fill reduces the position; a
  crossing remainder opens the flip. No pyramiding cap, no reverse shortcut.

Quantity defaults to the sizing settings when the order didn't specify one
(`defaultQty`): `fixed` → `qtyValue` contracts; `cash` → `qtyValue / price`;
`percent_of_equity` → `qtyValue% × equity / price`.

### Commission

`commission(qty, price)`: `percent` → `value% × qty × price`;
`cash_per_contract` → `value × qty`; `cash_per_order` → flat `value`.

- The **entry-side** fee is charged to `realized` at fill time and carried on
  the lot (`Lot.fee`), then pro-rated back into each trade row's profit as the
  lot closes — so per-trade `profit` nets both sides' commission without
  double-charging `realized`.
- The **exit-side** fee is one order-level fee per closing order, pro-rated
  across the trade rows it books (a `close_all` over three lots books three
  rows but pays one order's fee).

## 5. Exit brackets (`strategy.exit`)

Checked each pass against the tick's range (`processExits`), only while a
position is open.

- **Per-lot exits.** Each eligible lot (`fromEntry` filter, `''` = all) gets its
  own exit order: tick-denominated levels are measured from _that lot's_ fill
  price — `stop = lot.price − dir·loss·mintick`, `limit = lot.price +
dir·profit·mintick`. Absolute `stop`/`limit` prices are shared across lots.
- **Call-time scoping.** A bracket covers only lots whose originating order was
  submitted at-or-before the `strategy.exit` call (orders carry a submission
  `seq`; lots inherit it; the bracket records `maxSeq`). Per the TV docs'
  exit-persist demo, one call covers "entries created before or on the bar where
  the call occurs" and _"does not affect any subsequent entries"_ — later
  same-id entries need their own exit call (re-calling the same exit id
  re-scopes it).
- **Quantity reservation.** Brackets reserve their `qty` from their eligible
  lots in CALL order, recomputed each pass — a later bracket can fill only what
  earlier brackets left unreserved, _even when it triggers first_ (TV's
  reversed-exit demo: `exit(qty=19, limit)` then `exit(qty=20, stop)` on 20
  shares → the stop covers exactly 1). A bracket without `qty` reserves
  everything unreserved of its scope.
- **Relative + absolute on the same side** (`loss`+`stop`, `profit`+`limit`):
  the level expected to trigger FIRST wins — the one nearer the market (long
  stop: the higher of the two; long limit: the lower). This is `firstOf`.
- **Gap fills pre-empt the path.** If the tick _opens_ through a level, the fill
  happens at the open (stop: worse, plus slippage; limit: better) before any
  intrabar logic.
- **Intrabar ordering heuristic.** When both the stop and limit levels are
  inside the bar's range, the extreme **nearer the open is assumed hit first**
  (`highFirst = h − o < o − l`): for a long, the stop lives on the low side, so
  the stop fires first exactly when the low is nearer the open.
- **Quantity cap.** `qty` caps the bracket's total fills across lots
  (`filled` accumulates). A bracket is _spent_ once it has filled its cap or
  exhausted its eligible lots; one with no matching lots yet (its `from_entry`
  hasn't filled) stays armed and waits for the entry.
- **Initial risk freezes at the first protective stop.** On the first fill pass
  where a bracket's resolved `stop`/`loss` level is executable for a reserved
  lot, the planned per-unit loss `dir·(lot.price − stopPx)` is frozen into
  `initialRiskByLot[lot.orderSeq]` — **intent, not outcome**: measured before
  gap/slippage adjustments, kept across same-id re-calls (moving a stop never
  rewrites R), and only a positive distance qualifies (a stop at/beyond
  breakeven freezes nothing). When the stop covers the _whole remaining lot_,
  the value is also stamped onto `lot.initialRiskPerUnit` so a later market or
  forced close still reports the trade's planned risk; a **partial** stop
  passes its risk only to the rows it actually closes. Trailing exits never
  define initial risk (they pass along a previously frozen fixed-stop value).
  Rows book `initialRisk = perUnit × take` and `rMultiple = profit /
initialRisk` (`closeLot`); both roll back with the bracket/lot snapshots on
  speculative realtime ticks (§10).

### Trailing stops (`trail_price` / `trail_points` + `trail_offset`)

`trailFill` walks the tick's assumed intrabar path — **open → nearer extreme →
farther extreme → close** — with three interleaved steps at each path point:

1. **Hit check first**: if armed and the point crosses the ratcheted stop, fill
   at the stop level (or at the open on an opening gap-through).
2. **Arm**: un-armed brackets arm when the path reaches the activation level
   (`trail_price`, or entry avg ± `trail_points`·mintick).
3. **Ratchet**: once armed, the stop trails `trail_offset` ticks behind each
   favorable price, monotonically.

Because the walk is ordered, a low that occurs _before_ arming can't trigger,
and the ratchet can't use an extreme the path hasn't reached yet. The ratchet
(`trailStop`) persists across bars and across `strategy.exit` re-submissions.

> Deviation: the trailing stop is evaluated against the **position-aggregate**
> average price for activation, and its fill closes eligible lots as one group
> order (one order-level fee, pro-rated) — TradingView models trailing per
> entry.

## 6. Position accounting

`closePosition(price, qty?, entryId?)` consumes lots FIFO (optionally
restricted to one entry id), booking one `ClosedTrade` row per lot touched via
`closeLot`:

- `profit = dir·(price − lot.price)·take − exitFee − entryFeeShare` — both
  commission sides netted into the row.
- Win/loss/even counters, `grossProfit`/`grossLoss`, and `realized` update as
  rows book; `cumProfit` snapshots running realized PnL.
- A partially-closed lot keeps its remaining `qty` (and remaining carried fee);
  `avgPrice` is derived from the surviving lots, so a partial FIFO close
  re-prices the remainder exactly as TradingView does.
- When the position empties (float-tolerant, `≤ 1e-9`), everything resets:
  `size`, `entryId`, `entryCount`, lots — **and all exit brackets are dropped**
  (they belong to the closed position).

## 7. Mark-to-market, equity & statistics

Equity is always `initialCapital + realized + openProfit`, where `openProfit`
marks the open position against the current bar's close. (Since the `Account`
extraction this reads `account.equity`; for a single-symbol run the account is
private and the two are identical bit-for-bit. Under a shared portfolio account
the same getter sums the pot — see `docs/portfolio-semantics.md`.)

`markToMarket` runs at the end of every fill pass:

- Writes `equityCurve[barIndex]`.
- Computes the bar's **intrabar equity path** — the position marked at each of
  open → nearer extreme → farther extreme → close — because TradingView derives
  drawdown/run-up extremes from intrabar equity, not just closes.
- Updates `peakEquity`/`valleyEquity` and the four extremes (`maxDrawdown`,
  `maxDrawdownPercent` — % of the running peak, `maxRunup`,
  `maxRunupPercent` — % of the running valley) at every path point.
- Records peak exposure (`maxContracts*`), then hands the path to the risk
  rules (§8). (Under a shared portfolio account it also broadcasts the path to
  every other sleeve's trackers so risk rules read the whole pot on any clock —
  a no-op for a single-symbol run; see `docs/portfolio-semantics.md` S7.)

**Read-backs & stats** (facade getters → broker):

- Live: `position_size`, `position_avg_price` (na while flat), `equity`,
  `openprofit`, `netprofit`, `grossprofit`/`grossloss`,
  `wintrades`/`losstrades`/`eventrades`, `opentrades` (one per lot),
  `closedtrades`, `position_entry_name` (the entry that _initially_ opened the
  position; survives partial closes).
- Performance: the `*_percent` family (basis: initial capital),
  `max_drawdown(_percent)`, `max_runup(_percent)`, `avg_trade(_percent)`,
  `avg_winning_trade(_percent)`, `avg_losing_trade(_percent)` (per-trade %
  basis: `|entryPrice × qty|`), `max_contracts_held_all/long/short`.
- Per-trade introspection: `tradeField('closedtrades'|'opentrades', field, i)`
  serves `strategy.closedtrades.profit(i)` / `.profit_percent(i)`,
  `.entry_price(i)` / `.exit_price(i)`, `.entry_bar_index(i)` /
  `.exit_bar_index(i)`, `.entry_time(i)` / `.exit_time(i)` (fill-bar times
  stamped at fill), `.size(i)` (signed), `.entry_id(i)`, `.commission(i)` (both
  sides' fees on the row; open trades report the carried entry fee),
  `.max_runup(i)` / `.max_drawdown(i)` (+`_percent`) — per-lot intrabar
  favorable/adverse excursions tracked each mark-to-market as per-contract price
  moves (so partial closes scale correctly), the lot's life ending at its exit
  fill — and `.cumprofit(i)`. Open trades mark `profit` against the current
  close. Still na: `entry_comment`/`exit_comment`/`exit_id` (order comments not
  plumbed).
- Bare collection stats: `tradeStat` serves `closedtrades.first_index` (0 once
  any trade closed) and `opentrades.capital_held` (open cost basis).
- Convenience (not Pine builtins, used by the engine report/hosts):
  `profitFactor`, `winRate`, `defaultQty`, `report()` — the typed
  `StrategyReport`: initial capital, PnL aggregates, win/loss/even counts, max
  drawdown and max run-up (+%), `totalCommission` (both sides, TradingView's
  "Commission Paid"), the trade list (each row carries fill times, its
  commission, its trade-life run-up/drawdown, and its planned
  `initialRisk`/`rMultiple` when a protective stop covered the entry — §5), the
  equity curve, and the exposure counters
  (`barsProcessed` / `barsInMarket` — a bar is _in market_ when a position is
  open after its `onBar` fill pass).

### 7.1 Derived risk-adjusted metrics (`computeStrategyMetrics`)

`src/engine/strategy-metrics.ts` — a **pure reduction of the `StrategyReport`**
(plus bar times / timeframe for annualization) computing the tearsheet family:
**Sharpe, Sortino, annualized volatility, arithmetic/geometric annualized
return + volatility drag, CAGR, Calmar, exposure %, expectancy,
R-multiple expectancy (+ its coverage count), max consecutive wins/losses,
largest win/loss, avg bars per trade (plus
winner/loser splits), the TV report ratios** (`avgWinLossRatio`,
largest-win/loss as % of gross profit/loss, net profit as % of largest loss,
return on initial capital, max run-up/drawdown as % of initial capital), **the
close-to-close run-up/drawdown family** (max/average magnitudes + average
calendar-day durations, from the bar-close equity curve — see
`docs/tradingview-strategy-report-metrics.md` §6–7 for the phase rules), **and
the buy-&-hold benchmark** (`buyHoldReturnPercent` + `buyHoldPnL` +
`outperformance`, entering at the first closed trade's entry fill per TV's
stated basis, falling back to the second bar's open when there are no trades —
pass `bars`). Exposed as `Engine.strategyMetrics(opts?)` and exported
standalone for hosts that persist reports (pinestack's pinerun, fractal-chart's
adapter).

Deliberate boundaries:

- **Not Pine builtins.** TradingView shows these in the Strategy Tester UI, not
  in the Pine language — the `strategy.*` namespace stays TV-exact.
- **Report analytics, not broker state.** Only the exposure _counters_ live in
  the broker (they need per-bar observation); everything else derives from the
  report at call time. `report()` stays broker-verbatim.
- **No market-calendar policy.** Annualization resolves as: the host's
  `periodsPerYear` override (e.g. fractal-chart's 252×6.5h US-equity table) →
  empirical bars-per-year from real bar times (365.25-day years) → the
  timeframe treated as a 24/7 market → 252. `riskFreeRate` (annual, default 0)
  is subtracted per period.

Method (kept compatible with fractal-chart's `stats.ts` given the same
`periodsPerYear`): per-bar simple equity returns _including flat bars_ (dropping
idle bars inflates Sharpe); Sortino's downside deviation is the RMS of negative
returns over the downside count, `Infinity` when there's no downside and the
mean is positive; CAGR prefers the real bar-time span; Calmar = CAGR % / the
broker's intrabar-path `maxDrawdownPercent`; expectancy = mean closed-trade
profit; an even trade breaks both win and loss streaks. R-multiple expectancy =
mean `profit / initialRisk` over ledger rows whose frozen planned-stop risk
(§5) is a finite positive number — `null` with zero coverage (never 0, and
never derived from hindsight values like MAE), with `rMultipleTradeCount`
reporting how many rows qualified so hosts can display `n/N` coverage. The
arithmetic/geometric annualized returns share Sharpe's finite per-bar return
sample and are both **linearly** annualized, so volatility drag is their exact
AM-GM gap (geometric — and the drag — go NaN when a return breaks the
`r ≥ −1` domain; see `strategy-engine-math.md` §14). None of these have a
TradingView counterpart — piner report extensions.

## 8. `strategy.risk.*` — risk-management rules

All six documented rules are implemented as broker halt logic. Rules are
declared with `simple` args, so the script re-calls the setters every bar —
setters are **idempotent**, and repeated calls to the same rule keep the **most
restrictive** value (`riskMin`). `alert_message` args are accepted and ignored.
Per the v6 docs: rules apply to the whole strategy, run on every tick/order
event, and cannot be deactivated per-execution.

**The trading-day bucket** comes from `StrategyHost.tradingDayKey`: the UTC
calendar day of bar time on daily-or-faster timeframes, **one bucket per bar**
above daily ("per 1 bar, if chart resolution is higher than 1 day").
`riskRollDay()` runs at each `onBar` before the fill pass: on a day change it
resets the intraday counters/baselines (day-start equity, day-max equity, fill
count) and scores the day that just closed for `max_cons_loss_days`.

**Halts.** Two flavors, one gate (`riskHaltActive`):

- _Permanent_ (`riskHalted`) — `max_drawdown`, `max_cons_loss_days`.
- _Until day end_ (`riskHaltedDay` = the current day key; expires when the day
  rolls) — `max_intraday_loss`, `max_intraday_filled_orders`.

While a halt is active every submission (`entry`/`order`/`close`/`close_all`/
`exit`) is rejected at the facade→broker boundary.

**Tripping** (`riskTrip`): cancel _every_ pending order and exit bracket, and —
if a position is open — queue one emergency `closeAll` **market order**, which
fills on the next tick pass like any market order (next bar's open, or the
same-bar close pass under `process_orders_on_close`). The emergency close
itself bypasses the submission gate (it's created inside the broker).

Per rule:

| Rule                                | Trigger                                                                                                                                                                                                                                                                            | Halt      |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `allow_entry_in(value)`             | Not a halt — an execution-time filter on `entry` fills: disallowed direction closes an open opposite position (market, **no reversal**) and is a no-op while flat. `strategy.order` is unaffected.                                                                                 | —         |
| `max_position_size(contracts)`      | Not a halt — clamps each `entry` fill's qty to the remaining room (`cap −                                                                                                                                                                                                          | size      | `); no room → order dropped. Reversals flatten first, so the flip gets the full cap. | —   |
| `max_drawdown(value, type)`         | `maxDrawdown ≥ value` (cash) or `maxDrawdownPercent ≥ value` (% of maximum equity) — checked after every mark-to-market, i.e. against the intrabar equity path.                                                                                                                    | permanent |
| `max_intraday_loss(value, type)`    | Loss measured from the **day's opening equity** along the intrabar path; the percent form's threshold is `value%` of the **day's maximum equity** (both per the v6 reference).                                                                                                     | day       |
| `max_intraday_filled_orders(count)` | `riskDayFills ≥ count`, checked after each pass's fills. Fill counting: one per executed order (`fill` wraps `execute` and counts only when state actually changed — a blocked/no-op order is not a fill), plus one per exit-bracket lot close (each lot's exit is its own order). | day       |
| `max_cons_loss_days(count)`         | At day rollover: a day whose closing equity (`riskBarCloseEquity`) finished below its opening equity extends the streak; otherwise the streak resets. Streak reaching `count` trips.                                                                                               | permanent |

**Check ordering inside a pass** (§2): candidate triggers are first
preflighted against no-op, pyramiding, size-cap, and funds gates. Rejected
candidates are removed without fill-price marks or risk/account side effects.
For an accepted COOF mutation, the old exposure is marked and margin-checked at
the actual execution price before it changes; the resulting broker state is
then marked again after realized P&L and commission. The filled-order cap and
equity-risk rules are consumed at pass end, before the driver can run the
fill-triggered script. This preserves deliberate same-pass batching while
ensuring fee-only breaches block orders from the next execution.

Known approximations (documented deviations from TradingView's tick engine):

- Equity-risk and filled-order-cap decisions are pass-granular; several orders
  already eligible in one pass can fill before the pass-end halt.
- A breach queues its emergency close for the next path point/pass. Risk-forced
  closes trigger recalculation but do not increment `riskDayFills`.
- Trailing-group exits count one fill per lot closed.

## 9. Margin (`margin_long` / `margin_short`)

Modeled per TradingView's public margin documentation (Help Center "How do I
simulate trading with leverage?" / "Strategy properties", and the Pine v6
migration guide); design record in `dev-docs/margin-plan.md`. The margin-call
mechanics are **empirically verified** against a 42-event TradingView v6
margin-call ledger (BINANCE:XAUUSDT.P 15m — every event's bar, fill price, and
liquidated quantity reproduced exactly; `dev-docs/margin-parity-findings.md`).
`PointValue = 1` throughout (piner has no futures point-value model), and `m`
below is the position side's margin percent ÷ 100.

**Settings & defaults.** `margin_long`/`margin_short` are the percent of a
position's value the strategy's own equity must cover. **Defaults are the Pine
v6 `100/100`** (no leverage; funds-checked). An explicit `0` opts back into the
v5 behavior — no funds check, no margin calls (piner's pre-0.7 behavior).

**Order gating (blocked fills).** An exposure-increasing fill (`openOrAdd`) is
**rejected outright — never reduced** when, at the fill price,

```
equityAtFill − entryFee  <  fillPrice · (|size| + qty) · m
```

Closes, `closeAll`, exit brackets, and the reducing leg of a netting
`strategy.order` are never gated; a reversal is gated only on its opening leg
(post-flatten equity). `m = 0` short-circuits the gate entirely.

**Margin calls (forced liquidation).** The flag-off broker evaluates once
per bar at the position's worst price `p` (low for longs, high for shorts),
which is the TV-verified evaluation and fill point. COOF inspects every
chronological exposure interval. Immediately before an accepted close,
reduction, or reversal mutates the old exposure, that interval is extended to
the execution price and margin-finalized; afterwards, the surviving/new
exposure starts a fresh interval at the same price. This prevents both
pre-entry price inheritance and same-coordinate deficiency erasure.

A real deficit (`equity(p) < p·|size|·m`, strictly—equality is not a call)
liquidates per TV's 10-step algorithm: the cover quantity is truncated to the
symbol's minimum contract size (`StrategySettings.minQty`, default 0.001), then
quadrupled. When truncation yields zero, the emulator liquidates exactly one
unit (empirical, undocumented), capped at the whole position:

```
deficit    = required(p) − equity(p)
qToCover   = deficit / m / p
q9         = TRUNC(qToCover, minQty)
qLiquidate = min(q9 > 0 ? 4·q9 : 1, |size|)
```

A broker performs at most one forced liquidation per bar. Under COOF this is a
deliberate engineering default consistent with the verified flag-off ledger;
direct TV evidence for the COOF cadence is still absent. The liquidation uses
the normal FIFO/commission accounting path, increments `marginCalls`, and does
not halt or increment `riskDayFills`. It does advance a separate COOF forced
event sequence, so the script recalculates on the same bar and sees the reduced
position; orders born from that execution use the current path coordinate.
Pending orders and brackets otherwise survive and cover the reduced exposure.
The equity curve and a post-liquidation account mark include realized loss and
commission, while drawdown extremes retain the genuine pre-call deficient mark.

**`strategy.margin_liquidation_price`.** Live level where marked equity meets
required margin, from the Help Center formula (PV = 1, `D` = ±1 direction):

```
P = ((initialCapital + netProfit)/|size| − D·avgPrice) / (m − D)
```

na while flat, when `m = 0`, or for a fully-funded long (`m = 1 = D`, no finite
solution — which is why, at the v6 defaults, longs are only size-limited while
shorts can genuinely be liquidated). Rounded down to tick for longs, up for
shorts (per the Help Center leverage article).

`marginCallCount` and `lastMarginCallBar` are snapshot state
(`SNAP_SCALARS`), so both a margin call and its universal once-per-bar guard
roll back cleanly after a speculative realtime tick (§10).

## 10. Realtime rollback

The driver snapshots all mutable engine state after each committed bar and
**restores it before every realtime tick** (`Driver.onTick` → `rollback()`), so
replaying/replacing the open bar's ticks can never double-fill or leak state.
The broker participates via `snapshot()`/`restore()` with a three-way field
taxonomy chosen so rollback stays correct _without_ deep-cloning the
ever-growing history arrays on every tick:

| Class          | Fields                                                                     | Copy strategy                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `SNAP_DEEP`    | `pending`, `exits`, `entryLots`                                            | `structuredClone` — element objects mutate in place (orders latch `triggered`, brackets ratchet `trailStop`/`filled`, lots shed `qty`/`fee`). |
| `SNAP_APPEND`  | `closedTrades`, `equityCurve`                                              | shallow `slice` — append-only, rows never mutated after booking.                                                                              |
| `SNAP_SCALARS` | position/PnL/extremes scalars **and all `risk*` settings + runtime state** | direct assignment.                                                                                                                            |

The risk state being in the snapshot is what makes a halt tripped on a
_speculative_ tick roll back cleanly when the real closing tick arrives
(covered by `test/strategy-risk.test.ts`).

> Adding a mutable field to the broker? It MUST go into one of the three
> `SNAP_*` lists (deep if its objects mutate in place), or realtime replays will
> leak it.

## 11. The facade (`makeStrategyNs`)

The object exposed as `$.strategy` to both backends:

- **Constants**: `long`/`short` (±1), sizing tags (`fixed`, `cash`,
  `percent_of_equity`), `commission.*`, `oca.*` (accepted; OCA groups are not
  yet modeled), `direction.*` (feeds `allow_entry_in`).
- **Order functions** with `when`-gating and na-coercion (§4).
- **`risk.*`** — the six rule setters (§8).
- **Read-back getters** and stats (§7), plus `account_currency` (fixed `'USD'`;
  piner is single-currency — `strategy.convert_to_account/symbol` are identity
  passthroughs in the backends) and `margin_liquidation_price` (the open
  position's live liquidation level, §9 — na while flat, when the side's margin
  percent is 0, or for a fully-funded long).

Backend routing specifics (`emit.ts` / `interpreter.ts`, kept mirror-identical):

- `strategy.<fn>(...)` → `strategyCall`: binds each documented arg by name with
  a positional fallback at Pine's documented index.
- `strategy.closedtrades.X(i)` / `strategy.opentrades.X(i)` → `tradeField`;
  the bare `first_index`/`capital_held` members → `tradeStat`.
- `strategy.risk.X(...)` → `$.strategy.risk.X(...)` with args slotted through
  the shared `STRATEGY_RISK_PARAMS` table; unknown risk fns evaluate to na.
- Any other unmodeled `strategy.*` helper evaluates to na (never a JS error).

## 12. Known deviations & not-yet-modeled

| Area                                      | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OCA groups (`oca_name`/`oca_type`)        | constants accepted, grouping not enforced                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `calc_on_order_fills`                     | **modeled — 55/55 TV trade parity + 110 pinned excursions**: A/W/E1/E2 path points, discrete-next-point and later continuous-level fills, rollback between executions with persistent `varip`/broker state. Accepted fills are preflighted before marks; old exposure is margin-finalized before mutation; post-P&L/commission state is risk-marked before recalculation; forced liquidation recalculates without incrementing filled-order risk and is capped at once per bar. Equity risk and the filled-order cap are pass-granular. Account/margin/risk timing remains an explicitly unverified engineering default (`Driver.historicalBarOnFills`, `StrategyBroker.coof*`; TV ground truth: `dev-docs/calc-parity-findings.md`). |
| `calc_on_every_tick`                      | parsed and metadata-retained; no historical effect. Realtime `Driver.onTick()` currently executes strategies on every supplied update without consulting the flag, so `false` does not reproduce TV's close-only realtime cadence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Margin (`margin_long/short`, liquidation) | modeled (§9): v6 defaults 100/100, order gating, TV's truncate-then-4× margin-call liquidation at the bar's worst extreme — verified against a 42-event TV ledger (`dev-docs/margin-parity-findings.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Currency conversion                       | single-currency identity; `account_currency` = `'USD'`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `closedtrades.*` comments / `exit_id`     | na (order comments not plumbed; commissions, times, and per-trade run-up/drawdown ARE tracked)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Trailing stop                             | position-aggregate activation + group fill (TV: per entry)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Risk emergency close                      | fills next tick pass (TV: next tick of its 4-tick bar walk)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `alert_message` on risk rules & orders    | accepted, ignored (no alert routing in the engine core)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## 13. Where it's tested

| File                                          | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/strategy.test.ts`                       | fills & timing, reverse/netting, pyramiding, close-by-id, exits (brackets, trailing, qty caps), sizing/commission/slippage, `process_orders_on_close`, stats, introspection                                                                                                                                                                                                                                                                                                                                           |
| `test/strategy-risk.test.ts`                  | all six risk rules (behavioral, multi-day feeds), most-restrictive merging, speculative-tick halt rollback, indicator inertness                                                                                                                                                                                                                                                                                                                                                                                       |
| `test/strategy-margin.test.ts`                | margin header parsing, order gating (reject-not-reduce, pyramiding, percent_of_equity), full/partial 4× margin calls, short-at-default liquidation, liquidation price, bracket survival, speculative-tick rollback                                                                                                                                                                                                                                                                                                    |
| `test/strategy-metrics.test.ts`               | derived metrics: hand-computed Sharpe/Sortino/volatility/CAGR/Calmar, annualization resolution, exposure counters, streaks, report backward-compat, two-backend metric equality                                                                                                                                                                                                                                                                                                                                       |
| `test/strategy-r-multiple.test.ts`            | initial-risk freezing (first stop wins, moved stops ignored, `loss=` tick anchoring, breakeven excluded), lot-wide vs partial-stop denominators, quantity proration, trailing-only null, `rMultipleExpectancy`/`rMultipleTradeCount` aggregation + exclusion rules, speculative-tick rollback of R rows                                                                                                                                                                                                               |
| `test/calc-on-order-fills.test.ts`            | the path-point model: 4-executions-per-bar doc demo, same-bar bracket exits, `var` rollback vs `varip` persistence, barstate matrix, final-execution plots, pyramiding fill cascade, per-pass risk cap (+ pinned multi-fill-per-pass timing), directional stop-limits, POC re-execution, chronological account marks (late entry/reversal extremes, shared-account folding both backends, history→realtime), exposure-interval margin (late add, deficiency-before-exit, reversal isolation), in-bar equity-risk halt |
| `test/calc-on-order-fills-tv-parity.test.ts`  | TV ground truth, network-free: replays the time-anchored probe over a bar snapshot and asserts all 55 trades fill-for-fill AND all 110 per-trade favorable/adverse excursion values against the exported List of Trades, on both backends                                                                                                                                                                                                                                                                             |
| `test/cross-check.test.ts` / `parity.test.ts` | two-backend identical outputs incl. strategy scripts                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `test/ontick-equivalence.test.ts`             | incremental tick processing vs full recompute (broker rollback contract)                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Every fill/PnL expectation in those tests is hand-computed from the rules in
this document — if you change a rule here, a test should break.
