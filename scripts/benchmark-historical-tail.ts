import { HistoricalTailRunner, compile, type Bar } from '../src/index.js';

const barCount = positiveInteger(process.env.BENCH_BARS, 10_000);
const iterations = positiveInteger(process.env.BENCH_ITERATIONS, 30);
const rounds = positiveInteger(process.env.BENCH_ROUNDS, 5);
const plotCount = positiveInteger(process.env.BENCH_PLOTS, 12);
const context = { symbol: 'BENCH', timeframe: '1' };

const plots = Array.from({ length: plotCount }, (_, index) => {
  const length = 20 + index * 15;
  return `plot(ta.highest(high, ${length}) - ta.lowest(low, ${length}), "range${index}")`;
}).join('\n');
const script = compile(`//@version=6
indicator("historical tail benchmark")
${plots}`);

function makeBars(): Bar[] {
  return Array.from({ length: barCount }, (_, index) => {
    const center = 100 + Math.sin(index / 17) * 8 + index * 0.002;
    return {
      time: 1_700_000_000_000 + index * 60_000,
      open: center - 0.3,
      high: center + 1.2,
      low: center - 1.1,
      close: center + Math.sin(index / 5) * 0.5,
      volume: 1_000 + (index % 100),
    };
  });
}

function applyTick(bars: Bar[], tick: number): void {
  const index = bars.length - 1;
  const previous = bars[index];
  bars[index] = {
    ...previous,
    high: Math.max(previous.high, previous.close + tick * 0.01),
    close: previous.close + (tick % 2 === 0 ? -0.02 : 0.03),
    volume: (previous.volume ?? 0) + 1,
  };
}

// Warm compilation/JIT and both execution paths before measuring.
for (let index = 0; index < 2; index += 1) {
  new HistoricalTailRunner(script).seed(makeBars(), context);
}
const warmBars = makeBars();
const warmRunner = new HistoricalTailRunner(script);
warmRunner.seed(warmBars, context);
for (let tick = 1; tick <= 5; tick += 1) {
  applyTick(warmBars, tick);
  warmRunner.reconcile(warmBars, context);
}

const fullSamples: number[] = [];
const suffixSamples: number[] = [];
for (let round = 0; round < rounds; round += 1) {
  if (round % 2 === 0) {
    fullSamples.push(measureFullReplay());
    suffixSamples.push(measureHistoricalTail());
  } else {
    suffixSamples.push(measureHistoricalTail());
    fullSamples.push(measureFullReplay());
  }
}
const fullMedianMs = median(fullSamples);
const suffixMedianMs = median(suffixSamples);

console.log(
  JSON.stringify(
    {
      barCount,
      plotCount,
      iterations,
      rounds,
      fullReplay: summary(fullSamples),
      historicalTail: summary(suffixSamples),
      speedup: Number((fullMedianMs / suffixMedianMs).toFixed(1)),
    },
    null,
    2,
  ),
);

function measureFullReplay(): number {
  const bars = makeBars();
  const startedAt = performance.now();
  for (let tick = 1; tick <= iterations; tick += 1) {
    applyTick(bars, tick);
    new HistoricalTailRunner(script).seed(bars, context);
  }
  return performance.now() - startedAt;
}

function measureHistoricalTail(): number {
  const bars = makeBars();
  const persistent = new HistoricalTailRunner(script);
  persistent.seed(bars, context);
  const startedAt = performance.now();
  for (let tick = 1; tick <= iterations; tick += 1) {
    applyTick(bars, tick);
    const result = persistent.reconcile(bars, context);
    if (result.kind !== 'suffix') {
      throw new Error(`Expected a certified suffix replay, received ${result.kind}`);
    }
  }
  return performance.now() - startedAt;
}

function summary(samples: number[]) {
  const medianTotalMs = median(samples);
  return {
    medianTotalMs: Number(medianTotalMs.toFixed(2)),
    medianMeanMs: Number((medianTotalMs / iterations).toFixed(3)),
    samplesMs: samples.map((sample) => Number(sample.toFixed(2))),
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = value == null ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, received ${value}`);
  }
  return parsed;
}
