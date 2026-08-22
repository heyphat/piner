import { describe, expect, it } from 'bun:test';

import { OutputCollector, SeriesStore } from '../src/index.js';

describe('SeriesStore.rewindTo', () => {
  it('clears numeric, object, and provisional writes in the discarded suffix', () => {
    const series = new SeriesStore();
    series.ensureNumericSlots(2);
    series.beginBar();
    series.set(0, 10);
    series.set(1, 'first');
    series.commitBar();

    series.beginBar();
    series.set(0, 20);
    series.set(1, 'stale');
    series.commitBar();
    series.beginBar();
    series.set(0, 30); // provisional slot must also be cleared

    series.rewindTo(1);
    series.beginBar();
    series.set(0, 25); // intentionally do not rewrite slot 1
    series.commitBar();

    expect(series.get(0, 1)).toBe(25);
    expect(Number.isNaN(series.get(1, 1))).toBe(true);
    expect(Number.isNaN(series.getHist(1, 1) as number)).toBe(true);
    expect(Number.isNaN(series.get(0, 0))).toBe(true);
  });
});

describe('OutputCollector.truncateFrom', () => {
  it('truncates existing channels and removes declarations introduced in the tail', () => {
    const out = new OutputCollector();
    out.beginBar(0);
    out.declarePlot(1, 'base');
    out.plot(1, 0, 10, '#00ff00');
    out.declareMarker(1, 'marker', 'shape', 'abovebar', 'circle');
    out.marker(1, 0, true, { text: 'a' });
    out.declareCandle(1, 'candle');
    out.candle(1, 0, { open: 1, high: 2, low: 0, close: 1.5 }, '#fff');
    out.declareFill(1, 1, 1, 'fill', '#fff');
    out.fillColor(1, 0, '#111');
    out.barcolor(1, 0, '#111');
    out.alert(0, 'keep');

    out.beginBar(1);
    out.plot(1, 1, 20, '#ff0000');
    out.marker(1, 1, true, { text: 'b' });
    out.candle(1, 1, { open: 2, high: 3, low: 1, close: 2.5 }, '#000');
    out.fillColor(1, 1, '#222');
    out.fillGradientPoint(1, 1, 3, 1, '#aaa', '#bbb');
    out.barcolor(1, 1, '#222');
    out.bgcolor(2, 1, '#333');
    out.declarePlot(2, 'tail-only');
    out.plot(2, 1, 99);
    out.hline(2, 50, 'tail hline');
    out.recordSecurityRequest('OTHER', '5', false);
    out.alert(1, 'drop');

    out.truncateFrom(1);

    expect([...out.plots.keys()]).toEqual([1]);
    expect(out.plots.get(1)?.data).toEqual([10]);
    expect(out.plots.get(1)?.colors).toEqual(['#00ff00']);
    expect(out.markers.get(1)?.data).toEqual([{ text: 'a' }]);
    expect(out.candles.get(1)?.data).toEqual([{ open: 1, high: 2, low: 0, close: 1.5 }]);
    expect(out.fills.get(1)?.colors).toEqual(['#111']);
    expect(out.fills.get(1)?.gradient).toBeUndefined();
    expect(out.barColors.get(1)).toEqual(['#111']);
    expect(out.bgColors.size).toBe(0);
    expect(out.hlines.size).toBe(0);
    expect(out.alerts).toEqual([{ bar: 0, message: 'keep' }]);
    expect(out.securityRequests).toEqual([]);
  });
});
