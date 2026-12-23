import test from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../types.ts';
import { CONFLUENCIA_TOTAL_V3_CODE, EMA_RSI_CROSS_SCRIPT_CODE } from './defaultScripts.ts';
import { evaluateQuadCodeScript, extractLiveScriptSignal } from './quadcodeEngine.ts';

function buildTrendingCandles(count: number): Candle[] {
  const candles: Candle[] = [];
  let price = 1.08;
  const startSec = 1797900000;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i / 12) * 0.0012;
    const drift = i < 160 ? 0.00018 : -0.00016;
    const open = price;
    const close = Number((open + drift + wave * 0.25).toFixed(5));
    const high = Number((Math.max(open, close) + 0.00045).toFixed(5));
    const low = Number((Math.min(open, close) - 0.00045).toFixed(5));
    price = close;
    candles.push({
      open,
      close,
      high,
      low,
      volume: 120 + (i % 50),
      to: startSec + i * 60,
    });
  }
  return candles;
}

test('QuadCode engine parses and executes Confluencia Total V3 (Coesa) end-to-end with zero errors', () => {
  const candles = buildTrendingCandles(260);
  const res = evaluateQuadCodeScript(CONFLUENCIA_TOTAL_V3_CODE, candles);

  assert.equal(res.ok, true, res.error);
  assert.equal(res.instrumentName, 'Confluencia Total V3 (Coesa)');
  assert.equal(res.shortName, 'CONFLUENCIA V3');
  assert.ok(res.inputCount >= 20, `Expected >= 20 parsed inputs, got ${res.inputCount}`);
  assert.equal(res.summary.barsEvaluated, 260);
  assert.ok(res.plots.length >= 5, `Expected >= 5 overlay plots, got ${res.plots.length}`);

  const ema200 = res.plots.find((p) => p.name === 'EMA 200');
  assert.ok(ema200, 'Expected EMA 200 plot line');
  assert.equal(ema200!.values[100], null, 'EMA 200 should be null during warmup');
  assert.equal(typeof ema200!.values[259], 'number', 'EMA 200 should be numeric after warmup');
});

test('QuadCode engine triggers CALL and PUT signals automatically via plot_shape', () => {
  const candles: Candle[] = [];
  let price = 1.1;
  const startSec = 1797900000;
  // Downward drift then sharp upward crossover then downward crossover
  for (let i = 0; i < 80; i++) {
    const step = i < 30 ? -0.0006 : i < 55 ? 0.0009 : -0.0009;
    const open = price;
    const close = Number((open + step).toFixed(5));
    candles.push({
      open,
      close,
      high: Number((Math.max(open, close) + 0.0002).toFixed(5)),
      low: Number((Math.min(open, close) - 0.0002).toFixed(5)),
      volume: 150,
      to: startSec + i * 60,
    });
    price = close;
  }

  const res = evaluateQuadCodeScript(EMA_RSI_CROSS_SCRIPT_CODE, candles);
  assert.equal(res.ok, true, res.error);
  assert.ok(res.summary.totalCalls >= 1, 'Expected at least 1 CALL signal on bullish EMA cross');
  assert.ok(res.summary.totalPuts >= 1, 'Expected at least 1 PUT signal on bearish EMA cross');
  assert.ok(res.latestSignal === 'CALL' || res.latestSignal === 'PUT');
});

test('extractLiveScriptSignal fires confirmed_close (offset=-1) immediately on rollover and pre_close (offset=0) only in pre-close window', () => {
  const candles = buildTrendingCandles(30);
  // Make bar 28 strongly bullish (close > open) and bar 29 a fresh candle
  candles[28] = {
    open: 1.09,
    close: 1.095,
    high: 1.096,
    low: 1.089,
    volume: 200,
    to: candles[28].to,
  };
  candles[29] = {
    open: 1.095,
    close: 1.0948,
    high: 1.0955,
    low: 1.0945,
    volume: 100,
    to: candles[29].to,
  };

  // Script simulating Confluencia V3 modo_sinal == 1 (offset = -1, confirmed on previous closed bar)
  const confirmedScript = `
instrument { name = "Confirmed Test", short_name = "CONF", overlay = true }
local bull_cond = (close - open) > 0.004
local bull_s = make_series()
bull_s:set(bull_cond)
plot_shape(bull_s[1] == true, "CALL CONF", shape_style.triangleup, shape_size.huge, "#00FF88", shape_location.belowbar, -1, "CALL", "#FFFFFF")
`;
  const evalConfirmed = evaluateQuadCodeScript(confirmedScript, candles);
  assert.equal(evalConfirmed.ok, true, evalConfirmed.error);
  assert.equal(evalConfirmed.shapes.length, 1);
  assert.equal(evalConfirmed.shapes[0].barIndex, 28);
  assert.equal(evalConfirmed.shapes[0].triggerBarIndex, 29);

  // Confirmed closed-bar signal MUST fire even when inPreCloseWindow is false (start of bar 29!)
  const matchEarly = extractLiveScriptSignal(evalConfirmed, candles, false);
  assert.ok(matchEarly, 'Confirmed closed-bar signal (offset=-1) must fire immediately on rollover');
  assert.equal(matchEarly!.direction, 'CALL');
  assert.equal(matchEarly!.mode, 'confirmed_close');
  assert.equal(matchEarly!.signalBarTo, candles[28].to);

  // Script simulating real-time forming-bar signal (offset = 0)
  const realtimeScript = `
instrument { name = "Realtime Test", short_name = "RT", overlay = true }
plot_shape {
  series = close < open,
  name = "PUT RT",
  style = shape_style.triangledown,
  size = shape_size.large,
  color = "#FF4444",
  location = shape_location.abovebar,
  offset = 0,
  text = "PUT"
}
`;
  const evalRealtime = evaluateQuadCodeScript(realtimeScript, candles);
  assert.equal(evalRealtime.ok, true, evalRealtime.error);
  assert.equal(
    extractLiveScriptSignal(evalRealtime, candles, false),
    null,
    'offset=0 real-time signal must NOT fire outside pre-close window',
  );
  const matchPreClose = extractLiveScriptSignal(evalRealtime, candles, true);
  assert.ok(matchPreClose, 'offset=0 real-time signal MUST fire inside pre-close window');
  assert.equal(matchPreClose!.direction, 'PUT');
  assert.equal(matchPreClose!.mode, 'pre_close');
  assert.equal(matchPreClose!.signalBarTo, candles[29].to);
});

test('QuadCode engine supports local series history, user functions, loops, crossover/nz/atr/wma, and table-style plot_shape', () => {
  const candles = buildTrendingCandles(60);
  const customScript = `
instrument { name = "Custom Full Lua", short_name = "CUSTOM", overlay = true }

local function calc_score(a, b)
  local acc = 0
  for i = 1, 3 do
    acc = acc + i
  end
  if a > b then
    return acc
  end
  return -acc
end

local ef = ema(close, 5)
local es = wma(close, 12)
local vol = atr(10)
local total_vol = sum(volume, 5)
local prev_ef = nz(ef[1], close)
local sc = calc_score(ef, prev_ef)
local cross_up = crossover(ef, es)
local cross_dn = crossunder(ef, es)

local k = 0
while k < 2 do
  k = k + 1
  if k == 2 then
    break
  end
end

plot(ef, "EMA5", "#38BDF8", 2)
plot(es, "WMA12", "#F59E0B", 2)
plot_shape {
  series = cross_up and vol > 0 and total_vol > 0 and sc > 0,
  name = "CALL",
  color = "#10B981",
  location = shape_location.belowbar,
  text = "CALL"
}
plot_shape {
  series = cross_dn and not na(vol),
  name = "PUT",
  color = "#EF4444",
  location = shape_location.abovebar,
  text = "PUT"
}
`;
  const res = evaluateQuadCodeScript(customScript, candles);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.plots.length, 2);
  assert.equal(typeof res.plots[0].values[59], 'number');
  assert.equal(typeof res.plots[1].values[59], 'number');
});

test('QuadCode engine catches syntax errors cleanly without throwing', () => {
  const res = evaluateQuadCodeScript('if close > open then plot(close', buildTrendingCandles(10));
  assert.equal(res.ok, false);
  assert.ok(res.error && res.error.length > 0);
});
