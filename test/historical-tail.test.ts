import { describe, expect, it } from 'bun:test';

import {
  HistoricalReplayCancelledError,
  HistoricalTailRunner,
  compile,
  type Bar,
  type BarMagnifierData,
  type CompiledScript,
  type HistoricalTailRunnerOptions,
  type UnixMillisecond,
} from '../src/index.js';

const bars = (count: number): Bar[] =>
  Array.from({ length: count }, (_, index) => ({
    time: 1_700_000_000_000 + index * 60_000,
    open: 100 + index,
    high: 105 + index,
    low: 95 + index,
    close: 101 + Math.sin(index / 2) * 4,
    volume: 1_000 + index,
  }));

const ms = (value: number) => value as UnixMillisecond;

function magnifierData(chartBars: readonly Bar[]): BarMagnifierData {
  const closeTimes = chartBars.map((bar) => ms(bar.time + 60_000));
  const from = ms(chartBars[0].time);
  const to = closeTimes[closeTimes.length - 1];
  return {
    targetTimeframe: '10',
    bars: chartBars.flatMap((bar) =>
      Array.from({ length: 6 }, (_, index) => ({
        time: ms(bar.time + index * 10_000),
        open: bar.open,
        high: bar.open,
        low: bar.open,
        close: bar.open,
        volume: 0,
      })),
    ),
    chartIntervals: { closeTimes, source: 'host-explicit' },
    coverage: {
      requested: { from, to },
      covered: [{ from, to }],
      gaps: [],
      complete: true,
    },
  };
}

const SOURCE = `//@version=6
indicator("historical tail")
var float total = 0
varip float ticks = 0
total += close
ticks += 1
plot(total, "total", color = close >= open ? color.green : color.red)
plot(ticks, "ticks")
plot(barstate.islast ? 1 : 0, "last")
plot(barstate.isrealtime ? 1 : 0, "realtime")
bgcolor(close >= open ? color.new(color.green, 80) : color.new(color.red, 80))
barcolor(close >= open ? color.green : color.red)
alert("bar " + str.tostring(bar_index))`;

function outputSnapshot(runner: HistoricalTailRunner) {
  const out = runner.outputs;
  return {
    plots: structuredClone([...out.plots]),
    markers: structuredClone([...out.markers]),
    candles: structuredClone([...out.candles]),
    hlines: structuredClone([...out.hlines]),
    fills: structuredClone([...out.fills]),
    barColors: structuredClone([...out.barColors]),
    bgColors: structuredClone([...out.bgColors]),
    alerts: structuredClone(out.alerts),
    securityRequests: structuredClone(out.securityRequests),
    drawings: structuredClone(runner.drawings),
    execTick: runner.context.execTick,
  };
}

function fresh(script: CompiledScript, input: Bar[], options: HistoricalTailRunnerOptions) {
  const runner = new HistoricalTailRunner(script, options);
  runner.seed(input, { symbol: 'TEST', timeframe: '1' });
  return runner;
}

for (const backend of ['js', 'interp'] as const) {
  describe(`HistoricalTailRunner (${backend})`, () => {
    const options = { backend } as const;

    it('replays repeated final-bar updates with full historical semantics', () => {
      const script = compile(SOURCE);
      const initial = bars(20);
      const runner = fresh(script, initial, options);

      for (const [closeDelta, volumeDelta] of [
        [8, 10],
        [-4, 20],
        [2, 30],
      ]) {
        const next = initial.map((bar) => ({ ...bar }));
        next[next.length - 1] = {
          ...next[next.length - 1],
          close: next[next.length - 1].close + closeDelta,
          volume: next[next.length - 1].volume + volumeDelta,
        };
        const result = runner.reconcile(next, { symbol: 'TEST', timeframe: '1' });
        expect(result).toEqual({
          kind: 'suffix',
          reason: 'tail-replay',
          dirtyFromIndex: 19,
          structural: false,
        });
        expect(outputSnapshot(runner)).toEqual(outputSnapshot(fresh(script, next, options)));
        initial[initial.length - 1] = next[next.length - 1];
      }
    });

    it('applies compiled drawing caps during seeds and tail replays', () => {
      const script = compile(`//@version=6
indicator("drawing caps", overlay = true, max_lines_count = 3)
line.new(bar_index, low, bar_index, high)
plot(array.size(line.all), "live lines")`);
      const initial = bars(8);
      const runner = fresh(script, initial, options);
      const liveLineCounts = () =>
        [...runner.outputs.plots.values()].find((plot) => plot.title === 'live lines')?.data;

      expect(runner.drawings).toHaveLength(3);
      expect(liveLineCounts()?.at(-1)).toBe(3);

      const changed = initial.map((bar) => ({ ...bar }));
      changed[changed.length - 1].close += 5;
      expect(runner.reconcile(changed, { symbol: 'TEST', timeframe: '1' }).reason).toBe(
        'tail-replay',
      );
      expect(runner.drawings).toHaveLength(3);
      expect(liveLineCounts()?.at(-1)).toBe(3);
    });

    it('keeps appends and middle corrections on the full fallback', () => {
      const script = compile(SOURCE);
      const runner = fresh(script, bars(12), options);
      const appended = bars(13);
      expect(runner.reconcile(appended, { symbol: 'TEST', timeframe: '1' })).toEqual({
        kind: 'full',
        reason: 'append',
        dirtyFromIndex: 0,
        structural: true,
      });
      expect(outputSnapshot(runner)).toEqual(outputSnapshot(fresh(script, appended, options)));

      const corrected = appended.map((bar) => ({ ...bar }));
      corrected[4].close += 50;
      expect(runner.reconcile(corrected, { symbol: 'TEST', timeframe: '1' }).reason).toBe(
        'historical-change',
      );
      expect(outputSnapshot(runner)).toEqual(outputSnapshot(fresh(script, corrected, options)));
    });

    it('reports exact structural and capability fallback reasons', () => {
      const script = compile(SOURCE);
      const initial = bars(12);

      const unavailable = new HistoricalTailRunner(script, options);
      expect(unavailable.reconcile(initial, { symbol: 'TEST', timeframe: '1' }).reason).toBe(
        'incremental-state-unavailable',
      );

      const prependedRunner = fresh(script, initial, options);
      const prepended = [{ ...initial[0], time: initial[0].time - 60_000 }, ...initial];
      expect(prependedRunner.reconcile(prepended, { symbol: 'TEST', timeframe: '1' }).reason).toBe(
        'prepend',
      );

      const retimedRunner = fresh(script, initial, options);
      const retimed = initial.map((bar) => ({ ...bar }));
      retimed[retimed.length - 1].time += 30_000;
      expect(retimedRunner.reconcile(retimed, { symbol: 'TEST', timeframe: '1' }).reason).toBe(
        'retime',
      );

      const correctedRunner = fresh(script, initial, options);
      const corrected = initial.map((bar) => ({ ...bar }));
      corrected[4].close += 20;
      expect(correctedRunner.reconcile(corrected, { symbol: 'TEST', timeframe: '1' }).reason).toBe(
        'historical-change',
      );

      const strategy = compile(`//@version=6\nstrategy("reason")\nplot(close)`);
      const strategyRunner = fresh(strategy, initial, options);
      const strategyTail = initial.map((bar) => ({ ...bar }));
      strategyTail[strategyTail.length - 1].volume += 1;
      expect(
        strategyRunner.reconcile(strategyTail, { symbol: 'TEST', timeframe: '1' }).reason,
      ).toBe('strategy');
    });

    it('returns unchanged without executing and fully rebuilds on input identity changes', () => {
      const script = compile(
        `//@version=6\nindicator("inputs")\nlen = input.int(2, "Length")\nplot(ta.sma(close, len))`,
      );
      const inputBars = bars(10);
      const runner = new HistoricalTailRunner(script, options);
      runner.seed(inputBars, { inputs: { Length: 2 } });
      const before = runner.context.execTick;
      expect(
        runner.reconcile(
          inputBars.map((bar) => ({ ...bar })),
          { inputs: { Length: 2 } },
        ),
      ).toEqual({
        kind: 'unchanged',
        reason: 'unchanged',
        dirtyFromIndex: 10,
        structural: false,
      });
      expect(runner.context.execTick).toBe(before);
      expect(runner.reconcile(inputBars, { inputs: { Length: 3 } }).reason).toBe('inputs-change');
    });

    it('uses full fallback for request.security scripts', () => {
      const script = compile(
        `//@version=6\nindicator("security")\nplot(request.security("OTHER", "5", close))`,
      );
      const inputBars = bars(10);
      const security = { OTHER: bars(10) };
      const runner = new HistoricalTailRunner(script, options);
      runner.seed(inputBars, { securityBars: security });
      const changed = inputBars.map((bar) => ({ ...bar }));
      changed[9].close += 10;
      expect(runner.reconcile(changed, { securityBars: security }).reason).toBe('request-security');
    });

    it('restores object-valued series history coherently across repeated final-bar revisions', () => {
      const script = compile(`//@version=6
indicator("object history")
var values = array.new_float()
array.push(values, close)
prior = bar_index > 0 ? array.last(values[1]) : close
plot(prior, "prior")`);
      const initial = bars(6);
      const runner = fresh(script, initial, options);

      for (const delta of [20, -10]) {
        const revised = initial.map((bar) => ({ ...bar }));
        revised[revised.length - 1].close += delta;
        expect(runner.reconcile(revised, { symbol: 'TEST', timeframe: '1' }).reason).toBe(
          'tail-replay',
        );
        expect(outputSnapshot(runner)).toEqual(outputSnapshot(fresh(script, revised, options)));
        initial[initial.length - 1] = revised[revised.length - 1];
      }
    });

    it('preserves aliases shared by var and varip through historical restore', () => {
      const script = compile(`//@version=6
indicator("aliased stores")
var values = array.new_float()
varip alias = values
array.push(values, close)
plot(array.last(alias), "alias")`);
      const initial = bars(6);
      const revised = initial.map((bar) => ({ ...bar }));
      revised[revised.length - 1].close += 50;
      const runner = fresh(script, initial, options);

      expect(runner.reconcile(revised, { symbol: 'TEST', timeframe: '1' }).reason).toBe(
        'tail-replay',
      );
      expect(outputSnapshot(runner)).toEqual(outputSnapshot(fresh(script, revised, options)));
    });

    it('distinguishes signed-zero inputs while treating repeated NaN inputs as unchanged', () => {
      const script = compile(`//@version=6
indicator("semantic inputs")
x = input.float(1, "X")
plot(1 / x, "reciprocal")`);
      const inputBars = bars(4);
      const runner = new HistoricalTailRunner(script, options);
      runner.seed(inputBars, { inputs: { X: -0 } });
      expect([...runner.outputs.plots.values()][0]?.data.at(-1)).toBe(-Infinity);

      expect(runner.reconcile(inputBars, { inputs: { X: 0 } }).reason).toBe('inputs-change');
      expect([...runner.outputs.plots.values()][0]?.data.at(-1)).toBe(Infinity);

      const nanRunner = new HistoricalTailRunner(script, options);
      nanRunner.seed(inputBars, { inputs: { X: NaN } });
      const before = nanRunner.context.execTick;
      expect(nanRunner.reconcile(inputBars, { inputs: { X: NaN } }).reason).toBe('unchanged');
      expect(nanRunner.context.execTick).toBe(before);
    });

    it('distinguishes signed-zero OHLCV fields during final-bar reconciliation', () => {
      const script = compile(`//@version=6
indicator("signed zero bars")
plot(1 / close, "reciprocal")`);
      const initial = bars(4);
      initial[initial.length - 1].close = -0;
      const runner = fresh(script, initial, options);
      expect([...runner.outputs.plots.values()][0]?.data.at(-1)).toBe(-Infinity);

      const revised = initial.map((bar) => ({ ...bar }));
      revised[revised.length - 1].close = 0;
      expect(runner.reconcile(revised, { symbol: 'TEST', timeframe: '1' }).reason).toBe(
        'tail-replay',
      );
      expect([...runner.outputs.plots.values()][0]?.data.at(-1)).toBe(Infinity);
    });

    it('binds mintick and Bar Magnifier context with Engine-equivalent validation', () => {
      const mintickScript = compile(`//@version=6
indicator("mintick")
plot(syminfo.mintick, "mintick")`);
      const inputBars = bars(4);
      const mintickRunner = new HistoricalTailRunner(mintickScript, options);
      mintickRunner.seed(inputBars, { timeframe: '1', mintick: 0.25 });
      expect([...mintickRunner.outputs.plots.values()][0]?.data.at(-1)).toBe(0.25);
      expect(mintickRunner.reconcile(inputBars, { timeframe: '1', mintick: 0.5 }).reason).toBe(
        'mintick-change',
      );
      expect([...mintickRunner.outputs.plots.values()][0]?.data.at(-1)).toBe(0.5);

      const fallbackRunner = new HistoricalTailRunner(mintickScript, options);
      fallbackRunner.seed(inputBars, { timeframe: '1', mintick: Infinity });
      expect([...fallbackRunner.outputs.plots.values()][0]?.data.at(-1)).toBe(0.01);

      const strategy = compile(`//@version=6
strategy("magnifier", use_bar_magnifier = true)
plot(close)`);
      const data = magnifierData(inputBars);
      const strategyRunner = new HistoricalTailRunner(strategy, options);
      strategyRunner.seed(inputBars, { timeframe: '60', magnifierData: data });
      expect(strategyRunner.context.barMagnifierTargetTimeframe).toBe('10');
      expect(strategyRunner.context.magnifierData).not.toBe(data);
      expect(strategyRunner.context.strategyBroker.report().barMagnifier).toMatchObject({
        active: true,
        targetTimeframe: '10',
        magnifiedBars: inputBars.length,
        fallbackBars: 0,
      });

      const invalid = new HistoricalTailRunner(strategy, options);
      expect(() => invalid.seed(inputBars, { timeframe: '1h' })).toThrow(/bar magnifier/);
    });

    it('restores the last committed state when synchronous suffix replay throws', () => {
      const script = compile(`//@version=6
indicator("transactional tail")
plot(close, "before")
if close == 999
    runtime.error("tail boom")
plot(close * 2, "after")`);
      const initial = bars(6);
      const runner = fresh(script, initial, options);
      const committed = outputSnapshot(runner);
      const failing = initial.map((bar) => ({ ...bar }));
      failing[failing.length - 1] = { ...failing[failing.length - 1], high: 1_000, close: 999 };

      expect(() => runner.reconcile(failing, { symbol: 'TEST', timeframe: '1' })).toThrow(
        /tail boom/,
      );
      expect(outputSnapshot(runner)).toEqual(committed);

      const valid = initial.map((bar) => ({ ...bar }));
      valid[valid.length - 1].close += 1;
      expect(runner.reconcile(valid, { symbol: 'TEST', timeframe: '1' }).reason).toBe(
        'tail-replay',
      );
      expect(outputSnapshot(runner)).toEqual(outputSnapshot(fresh(script, valid, options)));
    });

    it('restores the last committed state when asynchronous suffix replay throws', async () => {
      const script = compile(`//@version=6
indicator("transactional async tail")
plot(close, "before")
if close == 999
    runtime.error("async tail boom")
plot(close * 2, "after")`);
      const initial = bars(6);
      const runner = fresh(script, initial, options);
      const committed = outputSnapshot(runner);
      const failing = initial.map((bar) => ({ ...bar }));
      failing[failing.length - 1] = { ...failing[failing.length - 1], high: 1_000, close: 999 };

      await expect(
        runner.reconcileAsync(failing, { symbol: 'TEST', timeframe: '1' }),
      ).rejects.toThrow(/async tail boom/);
      expect(outputSnapshot(runner)).toEqual(committed);

      const valid = initial.map((bar) => ({ ...bar }));
      valid[valid.length - 1].close += 1;
      expect((await runner.reconcileAsync(valid, { symbol: 'TEST', timeframe: '1' })).reason).toBe(
        'tail-replay',
      );
      expect(outputSnapshot(runner)).toEqual(outputSnapshot(fresh(script, valid, options)));
    });

    it('time-slices a full seed with output identical to synchronous historical execution', async () => {
      const script = compile(SOURCE);
      const inputBars = bars(40);
      const runner = new HistoricalTailRunner(script, options);
      let yields = 0;

      const result = await runner.seedAsync(
        inputBars,
        { symbol: 'TEST', timeframe: '1' },
        {
          budgetMs: 0,
          yieldControl: async () => {
            yields += 1;
          },
        },
      );

      expect(result).toEqual({
        kind: 'full',
        reason: 'explicit-seed',
        dirtyFromIndex: 0,
        structural: true,
      });
      expect(yields).toBe(inputBars.length - 1);
      expect(outputSnapshot(runner)).toEqual(outputSnapshot(fresh(script, inputBars, options)));
    });

    it('cancels a time-sliced full replay without replacing the last committed state', async () => {
      const script = compile(SOURCE);
      const initial = bars(12);
      const runner = fresh(script, initial, options);
      const before = outputSnapshot(runner);
      const controller = new AbortController();
      const prepended = [{ ...initial[0], time: initial[0].time - 60_000 }, ...bars(40)];

      await expect(
        runner.reconcileAsync(
          prepended,
          { symbol: 'TEST', timeframe: '1' },
          {
            signal: controller.signal,
            budgetMs: 0,
            yieldControl: async () => controller.abort(),
          },
        ),
      ).rejects.toBeInstanceOf(HistoricalReplayCancelledError);

      expect(outputSnapshot(runner)).toEqual(before);
    });

    it('prevents an older generation from committing after a newer replay wins', async () => {
      const script = compile(SOURCE);
      const initial = bars(12);
      const runner = fresh(script, initial, options);
      const olderTarget = [{ ...initial[0], time: initial[0].time - 60_000 }, ...bars(30)];
      const latestTarget = [
        { ...initial[0], time: initial[0].time - 120_000 },
        { ...initial[0], time: initial[0].time - 60_000 },
        ...bars(32),
      ];
      let releaseOlder: (() => void) | undefined;
      let markOlderYielded: (() => void) | undefined;
      const olderYielded = new Promise<void>((resolve) => {
        markOlderYielded = resolve;
      });
      const older = runner.reconcileAsync(
        olderTarget,
        { symbol: 'TEST', timeframe: '1' },
        {
          budgetMs: 0,
          yieldControl: () =>
            new Promise<void>((resolve) => {
              releaseOlder = resolve;
              markOlderYielded?.();
            }),
        },
      );

      await olderYielded;
      await runner.reconcileAsync(
        latestTarget,
        { symbol: 'TEST', timeframe: '1' },
        { budgetMs: 0, yieldControl: async () => undefined },
      );
      releaseOlder?.();

      await expect(older).rejects.toBeInstanceOf(HistoricalReplayCancelledError);
      expect(outputSnapshot(runner)).toEqual(outputSnapshot(fresh(script, latestTarget, options)));
    });
  });
}
