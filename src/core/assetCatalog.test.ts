import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASSET_METADATA_BY_SYMBOL,
  buildSimulatedAssetCatalog,
  classifyAssetCategory,
  computeAssetCompositeScore,
  selectTop10VolatileBestRated,
} from './assetCatalog.ts';
import { isSimulatedMarketOpen } from './simulator.ts';

test('ASSET_METADATA_BY_SYMBOL provides complete multi-category catalog including 55+ stocks', () => {
  assert.ok(ASSET_METADATA_BY_SYMBOL.size >= 120, `Expected >= 120 unique assets, got ${ASSET_METADATA_BY_SYMBOL.size}`);

  let stockCount = 0;
  let otcCount = 0;
  let forexCount = 0;
  let cryptoCount = 0;
  let commodityCount = 0;
  let indexCount = 0;

  for (const item of ASSET_METADATA_BY_SYMBOL.values()) {
    if (item.category === 'stocks') stockCount += 1;
    else if (item.category === 'otc') otcCount += 1;
    else if (item.category === 'forex') forexCount += 1;
    else if (item.category === 'crypto') cryptoCount += 1;
    else if (item.category === 'commodities') commodityCount += 1;
    else if (item.category === 'indices') indexCount += 1;
  }

  assert.ok(stockCount >= 55, `Expected >= 55 stocks, got ${stockCount}`);
  assert.ok(otcCount >= 20, `Expected >= 20 OTC assets, got ${otcCount}`);
  assert.ok(forexCount >= 25, `Expected >= 25 Forex pairs, got ${forexCount}`);
  assert.ok(cryptoCount >= 12, `Expected >= 12 Crypto assets, got ${cryptoCount}`);
  assert.ok(commodityCount >= 4, `Expected >= 4 Commodities, got ${commodityCount}`);
  assert.ok(indexCount >= 6, `Expected >= 6 Indices, got ${indexCount}`);
});

test('classifyAssetCategory classifies stocks, OTC, forex, crypto, commodities, and indices', () => {
  assert.equal(classifyAssetCategory('NVDA', ['cfd']), 'stocks');
  assert.equal(classifyAssetCategory('PETR4', ['cfd']), 'stocks');
  assert.equal(classifyAssetCategory('CUSTOMSTK', ['cfd']), 'stocks');
  assert.equal(classifyAssetCategory('EURUSD-OTC', ['binary']), 'otc');
  assert.equal(classifyAssetCategory('GBPUSD', ['forex']), 'forex');
  assert.equal(classifyAssetCategory('SOLUSD', ['crypto']), 'crypto');
  assert.equal(classifyAssetCategory('XAUUSD', ['commodity']), 'commodities');
  assert.equal(classifyAssetCategory('US100', ['index']), 'indices');
});

test('selectTop10VolatileBestRated picks strictly OPEN top 10 ordered by volatility and rating', () => {
  const highVolOpen = computeAssetCompositeScore({ volatility: 96, payout: 90, popularity: 95 });
  const lowVolOpen = computeAssetCompositeScore({ volatility: 40, payout: 78, popularity: 60 });
  assert.ok(highVolOpen.score > lowVolOpen.score);

  // Saturday noon UTC: only OTC and Crypto are open; stocks and spot Forex are closed
  const saturdayMs = Date.UTC(2026, 11, 26, 12, 0, 0);
  const satCatalog = buildSimulatedAssetCatalog(isSimulatedMarketOpen, saturdayMs);
  const satTop10 = selectTop10VolatileBestRated(satCatalog);

  assert.equal(satTop10.length, 10);
  for (let i = 0; i < satTop10.length; i++) {
    assert.equal(satTop10[i].is_open, true, `Top 10 asset ${satTop10[i].symbol} must be OPEN`);
    assert.notEqual(satTop10[i].category, 'stocks', 'Closed stocks must NOT appear in Saturday Top 10');
    assert.notEqual(satTop10[i].category, 'forex', 'Closed Forex must NOT appear in Saturday Top 10');
    if (i > 0) {
      assert.ok(satTop10[i - 1].score >= satTop10[i].score, 'Top 10 must be sorted descending by score');
    }
  }

  // Tuesday 15:00 UTC (NYSE open): high-volatility stocks like NVDA / TSLA MUST enter the Top 10!
  const tuesdayNyseOpenMs = Date.UTC(2026, 11, 22, 15, 0, 0);
  const tueCatalog = buildSimulatedAssetCatalog(isSimulatedMarketOpen, tuesdayNyseOpenMs);
  const tueTop10 = selectTop10VolatileBestRated(tueCatalog);
  const tueSymbols = new Set(tueTop10.map((a) => a.symbol));

  assert.equal(tueTop10.length, 10);
  assert.ok(tueTop10.every((a) => a.is_open));
  assert.ok(
    tueSymbols.has('NVDA') || tueSymbols.has('TSLA'),
    'High-volatility open US stocks should enter Top 10 during NYSE trading hours',
  );
});
