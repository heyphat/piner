import { describe, it, expect } from 'bun:test';
import {
  compile,
  Engine,
  ArrayFeed,
  computeStrategyMetrics,
  type StrategyReport,
  type Bar,
} from '../src/index.js';

// R-multiple / initial-risk semantics: each entry lot's risk denominator is
// frozen at the FIRST executable protective stop covering it (stop= / loss=),
// measured from the lot's fill price to the planned stop level — later stop
// moves, trailing ratchets, and the eventual fill price never rewrite it.

// 10 bars; open == close == 100 + i, range ±2. Predictable next-bar-open fills.
const bars: Bar[] = Array.from({ length: 10 }, (_, i) => {
  const px = 100 + i;
  return { time: i * 60000, open: px, high: px + 2, low: px - 2, close: px, volume: 1 };
});

const mkBars = (pxs: number[]): Bar[] =>
  pxs.map((px, i) => ({
    time: i * 60000,
    open: px,
    high: px + 2,
    low: px - 2,
    close: px,
    volume: 1,
  }));

/** Run both backends, assert the trade ledgers (incl. R fields) agree, return the JS engine. */
async function bothBackends(src: string, mintick?: number, data: Bar[] = bars) {
  const c = compile(src);
  const js = new Engine(c, new ArrayFeed(data), { backend: 'js' });
  const ip = new Engine(c, new ArrayFeed(data), { backend: 'interp' });
  await js.run({ symbol: 'BTCUSD', timeframe: '1', mintick });
  await ip.run({ symbol: 'BTCUSD', timeframe: '1', mintick });
  expect(ip.strategy.closedTrades).toEqual(js.strategy.closedTrades);
  expect(ip.strategyMetrics().rMultipleExpectancy).toEqual(
    js.strategyMetrics().rMultipleExpectancy,
  );
  return js;
}

describe('strategy — initial risk & R multiple (trade rows)', () => {
  it('freezes risk at the protective stop and survives a market close (lot-wide fallback)', async () => {
    // entry fills bar1 @101; stop 91 (risk 10) never hit; market close fills bar6 @106.
    const eng = await bothBackends(
      '//@version=6\nstrategy("s")\nif bar_index == 0\n    strategy.entry("L", strategy.long)\n    strategy.exit("X", "L", stop = 91)\nif bar_index == 5\n    strategy.close("L")\nplot(strategy.position_size)\n',
    );
    expect(eng.strategy.closedTrades.length).toBe(1);
    const t = eng.strategy.closedTrades[0];
    expect(t.profit).toBeCloseTo(5, 9);
    expect(t.initialRisk).toBeCloseTo(10, 9); // 101 - 91, though the stop never filled
    expect(t.rMultiple).toBeCloseTo(0.5, 9);
  });

  it("a filled stop's row carries the planned distance, not the fill outcome", async () => {
    // short fills bar1 @101; stop 104 (risk 3) hit intrabar on bar2 (high 104).
    const eng = await bothBackends(
      '//@version=6\nstrategy("s")\nif bar_index == 0\n    strategy.entry("S", strategy.short)\n    strategy.exit("X", "S", stop = 104)\nplot(strategy.position_size)\n',
    );
    const t = eng.strategy.closedTrades[0];
    expect(t.exitPrice).toBe(104);
    expect(t.profit).toBeCloseTo(-3, 9);
    expect(t.initialRisk).toBeCloseTo(3, 9);
    expect(t.rMultiple).toBeCloseTo(-1, 9);
  });

  it("loss= ticks anchor risk to the lot's own fill price", async () => {
    // loss = 500 ticks @ mintick 0.01 → stop 96, risk 5; market close bar6 @106 → +5 = 1R.
    const eng = await bothBackends(
      '//@version=6\nstrategy("s")\nif bar_index == 0\n    strategy.entry("L", strategy.long)\n    strategy.exit("X", "L", loss = 500)\nif bar_index == 5\n    strategy.close("L")\nplot(strategy.position_size)\n',
      0.01,
    );
    const t = eng.strategy.closedTrades[0];
    expect(t.initialRisk).toBeCloseTo(5, 9);
    expect(t.rMultiple).toBeCloseTo(1, 9);
  });

  it('moving the stop after arming never rewrites the frozen risk', async () => {
    // fill bar1 @101; stop 95 arms bar2 (risk 6); moved to 100 on bar3; bar4 gaps
    // to 96 → fills at the open. Risk must stay 6 (first stop), not 1 (moved stop).
    const eng = await bothBackends(
      '//@version=6\nstrategy("s")\nif bar_index == 0\n    strategy.entry("L", strategy.long)\nif bar_index == 1\n    strategy.exit("X", "L", stop = 95)\nif bar_index == 3\n    strategy.exit("X", "L", stop = 100)\nplot(strategy.position_size)\n',
      undefined,
      mkBars([100, 101, 105, 103, 96, 97]),
    );
    const t = eng.strategy.closedTrades[0];
    expect(t.exitPrice).toBe(96); // gap-through fills at the open
    expect(t.profit).toBeCloseTo(-5, 9);
    expect(t.initialRisk).toBeCloseTo(6, 9);
    expect(t.rMultiple).toBeCloseTo(-5 / 6, 9);
  });

  it("prorates a lot-wide risk to the row's quantity", async () => {
    // qty 2 @101, stop 96 covers the whole lot (risk 5/unit); close bar6 @106.
    const eng = await bothBackends(
      '//@version=6\nstrategy("s")\nif bar_index == 0\n    strategy.entry("L", strategy.long, qty = 2)\n    strategy.exit("X", "L", stop = 96)\nif bar_index == 5\n    strategy.close("L")\nplot(strategy.position_size)\n',
    );
    const t = eng.strategy.closedTrades[0];
    expect(t.qty).toBe(2);
    expect(t.profit).toBeCloseTo(10, 9);
    expect(t.initialRisk).toBeCloseTo(10, 9); // 5/unit × 2
    expect(t.rMultiple).toBeCloseTo(1, 9);
  });

  it('a partial stop risks only the rows it closes; the uncovered remainder is null', async () => {
    // qty 2 @101; stop qty=1 @97 (risk 4) gap-fills bar3 @96; the other unit is
    // market-closed bar5 @99 and never had stop coverage → null risk.
    const eng = await bothBackends(
      '//@version=6\nstrategy("s")\nif bar_index == 0\n    strategy.entry("L", strategy.long, qty = 2)\nif bar_index == 1\n    strategy.exit("X", "L", qty = 1, stop = 97)\nif bar_index == 4\n    strategy.close("L")\nplot(strategy.position_size)\n',
      undefined,
      mkBars([100, 101, 102, 96, 98, 99]),
    );
    expect(eng.strategy.closedTrades.length).toBe(2);
    const [stopped, closed] = eng.strategy.closedTrades;
    expect(stopped.profit).toBeCloseTo(-5, 9);
    expect(stopped.initialRisk).toBeCloseTo(4, 9);
    expect(stopped.rMultiple).toBeCloseTo(-1.25, 9);
    expect(closed.profit).toBeCloseTo(-2, 9);
    expect(closed.initialRisk).toBeNull();
    expect(closed.rMultiple).toBeNull();
  });

  it('trailing-only exits define no initial risk', async () => {
    const eng = await bothBackends(
      '//@version=6\nstrategy("s")\nif bar_index == 0\n    strategy.entry("L", strategy.long)\n    strategy.exit("X", "L", trail_price = 200, trail_offset = 100)\nif bar_index == 5\n    strategy.close("L")\nplot(strategy.position_size)\n',
      0.01,
    );
    const t = eng.strategy.closedTrades[0];
    expect(t.initialRisk).toBeNull();
    expect(t.rMultiple).toBeNull();
  });

  it('a stop at/beyond breakeven freezes nothing (risk must be positive)', async () => {
    // stop 101.5 sits above the 101 fill → planned "risk" −0.5 is not a risk.
    // (Already pierced at the open, it gap-fills at 101 for a 0-profit round trip.)
    const eng = await bothBackends(
      '//@version=6\nstrategy("s")\nif bar_index == 0\n    strategy.entry("L", strategy.long)\n    strategy.exit("X", "L", stop = 101.5)\nplot(strategy.position_size)\n',
    );
    const t = eng.strategy.closedTrades[0];
    expect(t.exitPrice).toBe(101);
    expect(t.profit).toBe(0);
    expect(t.initialRisk).toBeNull();
    expect(t.rMultiple).toBeNull();
  });
});

describe('strategy — R-multiple expectancy (metrics)', () => {
  it('averages only rows with a valid risk; coverage count exposes the rest', async () => {
    // trade 1 has a stop (risk 10, +2 profit → 0.2R); trade 2 never had one.
    const eng = await bothBackends(
      '//@version=6\nstrategy("s")\nif bar_index == 0\n    strategy.entry("L", strategy.long)\n    strategy.exit("X", "L", stop = 91)\nif bar_index == 2\n    strategy.close("L")\nif bar_index == 5\n    strategy.entry("L", strategy.long)\nif bar_index == 7\n    strategy.close("L")\nplot(strategy.position_size)\n',
    );
    expect(eng.strategy.closedTrades.length).toBe(2);
    const m = eng.strategyMetrics();
    expect(m.expectancy).toBeCloseTo(2, 9); // both rows: mean profit
    expect(m.rMultipleExpectancy).toBeCloseTo(0.2, 9); // stop-covered row only
    expect(m.rMultipleTradeCount).toBe(1);
  });

  it('is null (not 0) with zero coverage', async () => {
    const eng = await bothBackends(
      '//@version=6\nstrategy("s")\nif bar_index == 0\n    strategy.entry("L", strategy.long)\nif bar_index == 5\n    strategy.close("L")\nplot(strategy.position_size)\n',
    );
    const m = eng.strategyMetrics();
    expect(m.rMultipleExpectancy).toBeNull();
    expect(m.rMultipleTradeCount).toBe(0);
  });

  it('computeStrategyMetrics excludes non-positive, non-finite, and missing risks', () => {
    const row = (profit: number, initialRisk: number | null | undefined) => ({
      entryId: 'L',
      dir: 1,
      qty: 1,
      entryPrice: 100,
      exitPrice: 100 + profit,
      entryBar: 0,
      exitBar: 1,
      entryTime: 0,
      exitTime: 60000,
      profit,
      cumProfit: 0,
      commission: 0,
      maxRunup: Math.max(profit, 0),
      maxDrawdown: Math.max(-profit, 0),
      initialRisk,
      rMultiple: typeof initialRisk === 'number' && initialRisk > 0 ? profit / initialRisk : null,
    });
    const report: StrategyReport = {
      initialCapital: 100,
      netProfit: 10,
      grossProfit: 50,
      grossLoss: 40,
      wins: 1,
      losses: 4,
      evens: 0,
      maxDrawdown: 0,
      maxDrawdownPercent: 0,
      maxRunup: 0,
      maxRunupPercent: 0,
      totalCommission: 0,
      closedTrades: [
        row(10, 20), // the only valid denominator → 0.5R
        row(10, null),
        row(10, undefined),
        row(10, 0),
        row(10, NaN),
        row(10, -5),
      ],
      equityCurve: [],
      barsProcessed: 0,
      barsInMarket: 0,
      marginCalls: 0,
    };
    const m = computeStrategyMetrics(report, {});
    expect(m.rMultipleExpectancy).toBeCloseTo(0.5, 12);
    expect(m.rMultipleTradeCount).toBe(1);

    const empty = computeStrategyMetrics({ ...report, closedTrades: [] }, {});
    expect(empty.rMultipleExpectancy).toBeNull();
    expect(empty.rMultipleTradeCount).toBe(0);
  });
});

describe('strategy — R fields under realtime rollback', () => {
  it('a speculative stop fill (and its R row) is fully rolled back by the closing tick', async () => {
    const src =
      '//@version=6\nstrategy("s")\nif bar_index == 0\n    strategy.entry("L", strategy.long)\n    strategy.exit("X", "L", stop = 96)\nplot(strategy.position_size)\n';
    const straight = new Engine(compile(src), new ArrayFeed(bars.slice(0, 8)), { backend: 'js' });
    await straight.run({ symbol: 'T', timeframe: '1' });

    const ticked = new Engine(compile(src), new ArrayFeed(bars.slice(0, 7)), { backend: 'js' });
    await ticked.run({ symbol: 'T', timeframe: '1' });
    // Speculative tick spikes through the stop: the open bar shows a fill whose
    // row froze risk 5 (101 → 96) — visible now, but not yet committed.
    ticked.tick({ time: 7 * 60000, open: 107, high: 109, low: 90, close: 107, volume: 1 }, false);
    expect(ticked.strategy.closedTrades.length).toBe(1);
    expect(ticked.strategy.closedTrades[0].initialRisk).toBeCloseTo(5, 9);
    expect(ticked.strategy.closedTrades[0].rMultiple).toBeCloseTo(-1, 9);
    // The bar's final shape never pierced the stop: rollback + replay must erase
    // the speculative row and match a straight historical run exactly.
    ticked.tick(bars[7], true);
    expect(ticked.strategy.closedTrades).toEqual(straight.strategy.closedTrades);
    expect(ticked.strategy.closedTrades.length).toBe(0);
    expect(ticked.strategy.netProfit).toBe(straight.strategy.netProfit);
    expect(ticked.strategyMetrics().rMultipleExpectancy).toBeNull();
    expect(ticked.strategyMetrics().rMultipleTradeCount).toBe(0);
  });
});
