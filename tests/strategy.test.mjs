import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  HOLDING_COUNT, INITIAL_REBALANCE_DATE, TARGET_WEIGHT, rankCandidates, rebalancePlan,
  returnWithinRange, scheduleFor, stopReason,
} from '../dist/logic.js';
import { intradaySignal, latestSignal } from '../dist/live.js';
import { calendar, validUpload } from '../worker/index.js';

const repoFixture = JSON.parse(readFileSync(new URL('../dist/market-baseline.json', import.meta.url)));
const december = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08',
  '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17'];

test('known anchor survives repeated refreshes and advances only after the fifth completed session', () => {
  const friday = scheduleFor(december, '2026-12-04');
  assert.equal(friday.lastRebalanceDate, INITIAL_REBALANCE_DATE);
  assert.equal(friday.nextRebalanceDate, '2026-12-10');
  assert.equal(friday.isRebalanceDay, false);
  assert.deepEqual(scheduleFor(december, '2026-12-06', friday.lastRebalanceDate), friday);

  const intraday = scheduleFor(december, '2026-12-09', friday.lastRebalanceDate, '2026-12-10');
  assert.equal(intraday.lastRebalanceDate, INITIAL_REBALANCE_DATE);
  assert.equal(intraday.nextRebalanceDate, '2026-12-10');
  assert.equal(intraday.isRebalanceDay, true);

  const close = scheduleFor(december, '2026-12-10', intraday.lastRebalanceDate);
  assert.equal(close.lastRebalanceDate, '2026-12-10');
  assert.equal(close.nextRebalanceDate, '2026-12-17');
  assert.equal(close.isRebalanceDay, false, 'a completed close must not be treated as an actionable intraday rebalance');
  assert.deepEqual(scheduleFor(december, '2026-12-10', close.lastRebalanceDate), close);
  assert.deepEqual(scheduleFor(december, '2026-12-17').lastRebalanceDate, '2026-12-17');
  assert.equal(scheduleFor(december.slice(0, 7), '2026-12-09').nextRebalanceDate, null);
  assert.equal(scheduleFor(december.slice(3), '2026-12-09'), null);
});

test('exchange calendar skips National Day closures and makeup days, and upload accepts Monday', async () => {
  const anchor = '2026-09-28';
  const { days } = await calendar('2026-10-12', anchor);
  assert.equal(days.includes('2026-10-01'), false);
  assert.equal(days.includes('2026-10-07'), false);
  assert.equal(days.includes('2026-10-10'), false);
  const cutoff = '2026-10-09';
  const date = '2026-10-12';
  const schedule = scheduleFor(days, cutoff, anchor, date);
  assert.equal(schedule.lastRebalanceDate, anchor);
  assert.equal(schedule.nextRebalanceDate, date);
  assert.equal(schedule.isRebalanceDay, true);
  assert.equal(scheduleFor(days, date, anchor).nextRebalanceDate, '2026-10-19');
  const stocks = repoFixture.inputs.stocks.map(({ code, name }) => ({ code, name, passed: false }));
  const inputs = {
    schema: 2, asOf: cutoff, lastRebalanceDate: anchor, marketDays: days.filter((day) => day <= cutoff),
    stocks: stocks.map(({ code }) => ({ code, daily: [[cutoff, 10, 10, 10, 10, 100]], dividends: [], financials: [], shares: null })),
  };
  const signal = { date, tradeDate: date, poolDate: date, schedule, stocks, exits: [], poolProxy: false, mode: 'manual-quote' };
  const now = new Date('2026-10-12T14:30:00+08:00');
  assert.equal(validUpload({ signal, inputs }, now, days, anchor), true);
  assert.equal(validUpload({ signal: { ...signal, tradeDate: '2026-10-15' }, inputs }, now, days, anchor), false);
  assert.equal(validUpload({ signal: { ...signal, mode: 'unrecognized' }, inputs }, now, days, anchor), false);
  assert.equal(validUpload({ signal, inputs: { ...inputs, lastRebalanceDate: date } }, now, days, anchor), false);
});

test('completed close on a rebalance date advances the anchor but is not an actionable intraday rebalance', async () => {
  const anchor = '2026-09-28';
  const { days } = await calendar('2026-10-12', anchor);
  const date = '2026-10-12';
  const schedule = scheduleFor(days, date, anchor);
  assert.equal(schedule.lastRebalanceDate, date);
  assert.equal(schedule.nextRebalanceDate, '2026-10-19');
  assert.equal(schedule.isRebalanceDay, false);
  const stocks = repoFixture.signal.stocks.map((row) => ({ ...row }));
  const inputs = {
    schema: 2,
    asOf: date,
    lastRebalanceDate: date,
    marketDays: days.filter((day) => day <= date),
    stocks: repoFixture.inputs.stocks.map(({ code }) => ({ code, daily: [[date, 10, 10, 10, 10, 100]], dividends: [], financials: [], shares: null })),
  };
  const signal = {
    ...repoFixture.signal,
    date,
    tradeDate: '2026-10-19',
    poolDate: date,
    schedule,
    stocks,
    exits: [],
    mode: 'close-daily',
  };
  const now = new Date('2026-10-12T18:45:00+08:00');
  assert.equal(validUpload({ signal, inputs }, now, days, anchor), true);
  assert.equal(validUpload({ signal: { ...signal, date: '2026-10-09' }, inputs }, now, days, anchor), false);
  assert.equal(validUpload({ signal, inputs: { ...inputs, stocks: inputs.stocks.map((row) => ({ ...row, daily: [] })) } }, now, days, anchor), false);
});

test('latestSignal migrates the real December 4 inputs without changing the six-stock sample', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === './api/live-data/base') return Response.json(repoFixture);
    if (url.includes('RPT_F10_EH_EQUITY')) return Response.json({ result: { data: [], pages: 1 } });
    if (url === './industries.json') return Response.json({});
    if (url.startsWith('./api/market/calendar/2026-12-04?from=2026-12-03')) {
      return Response.json(await calendar('2026-12-04'));
    }
    assert.fail('Unexpected request ' + url);
  });
  const now = new Date('2026-12-04T18:45:00+08:00');
  const payload = await latestSignal(undefined, now);
  assert.equal(payload.inputs.lastRebalanceDate, INITIAL_REBALANCE_DATE);
  assert.equal(payload.signal.tradeDate, '2026-12-10');
  assert.deepEqual(rankCandidates(payload.signal.stocks).winners.map((stock) => stock.code).sort(),
    ['600295', '600757', '601919', '601928', '603565', '603967']);
  assert.equal(validUpload(payload, now, (await calendar('2026-12-04')).days), true);
});

test('intradaySignal reports the due session without persisting it as completed', async (t) => {
  const now = new Date('2026-12-10T14:30:00+08:00');
  t.mock.method(Date, 'now', () => now.getTime());
  const row = { ...repoFixture.inputs.stocks.find(({ code }) => code === '601919'), industry: 'Shipping' };
  const tick = [];
  tick[1] = row.name;
  tick[3] = 13;
  tick[6] = 10000;
  tick[30] = '20261210143000';
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.startsWith('./api/market/calendar/')) return Response.json({ days: december });
    if (url.startsWith('https://qt.gtimg.cn/q=')) return new Response('v_sh601919="' + tick.join('~') + '"');
    if (url === './industries.json') return Response.json({});
    assert.fail('Unexpected request ' + url);
  });
  const closed = {
    signal: {},
    inputs: {
      asOf: '2026-12-09', lastRebalanceDate: INITIAL_REBALANCE_DATE, stocks: [row],
      dividendsThrough: '2026-12-10', financialsThrough: '2026-12-10', sharesThrough: '2026-12-10',
    },
  };
  const quote = await intradaySignal(closed, now);
  assert.equal(quote.date, '2026-12-10');
  assert.equal(quote.tradeDate, '2026-12-10');
  assert.equal(quote.schedule.isRebalanceDay, true);
  assert.equal(closed.inputs.lastRebalanceDate, INITIAL_REBALANCE_DATE);
  assert.equal(quote.schedule.lastRebalanceDate, INITIAL_REBALANCE_DATE);
  assert.equal(quote.stocks[0].intradayVolume, 1_000_000);
  assert.equal(quote.stocks[0].volume,
    (row.daily.slice(-19).reduce((sum, bar) => sum + bar[5], 0) + 1_000_000) / 20);
});

const stock = (id, fields = {}) => ({
  code: String(600000 + id), name: String(id), price: 10, yield: 5, cap: 100, pe: 10, passed: true, ...fields,
});

test('caps nominal allocation at 10 slots and assigns 10% with cash left for empty slots', () => {
  const full = rankCandidates(Array.from({ length: 12 }, (_, i) => stock(i))).winners;
  const half = rankCandidates(full.slice(0, 5)).winners;
  assert.equal(full.length, HOLDING_COUNT);
  assert.equal(TARGET_WEIGHT, 0.10);
  assert.equal(1 - full.length * TARGET_WEIGHT, 0);
  assert.equal(1 - half.length * TARGET_WEIGHT, 0.5);
});

test('keeps holdings mid-cycle, applies strict stop limits and retries a blocked sale when the stock opens', () => {
  assert.equal(returnWithinRange(1.2 - 1), false);
  assert.equal(returnWithinRange(0.83 - 1), false);
  assert.equal(stopReason(1.2 - 1), null);
  assert.equal(stopReason(0.83 - 1), null);
  assert.equal(stopReason(0.201), '止盈');
  assert.equal(stopReason(-0.171), '止损');

  const capped = stock(1, { limitUp: true, change: 0.21 });
  const dropped = stock(2, { change: -0.18 });
  const retained = stock(3);
  const blockedBuy = stock(4, { limitDown: true });
  const buy = stock(5);
  const out = stock(6);
  const cappedBuy = stock(7, { limitUp: true });
  const held = [capped, dropped, retained, out];
  const winners = [retained, blockedBuy, buy, cappedBuy];
  const stocks = [...held, blockedBuy, buy, cappedBuy];
  const offCycle = rebalancePlan(held, winners, stocks, false);
  assert.deepEqual(offCycle.sales, [dropped]);
  assert.deepEqual(offCycle.buys, []);
  const rotation = rebalancePlan(held, winners, stocks, true);
  assert.deepEqual(rotation.sales, [dropped, out]);
  assert.deepEqual(rotation.buys, [buy]);
  assert.deepEqual(rotation.deferredBuys, [cappedBuy.code]);
  assert.deepEqual(rotation.kept, [capped, retained]);
  assert(rotation.alerts.some(({ reason }) => reason === '跌停不买'));

  const open = { ...capped, limitUp: false, change: 0.15 };
  const openBuy = { ...cappedBuy, limitUp: false };
  const later = rebalancePlan([capped, retained], winners, [open, retained, openBuy], false,
    rotation.deferredSales, rotation.deferredBuys);
  assert.deepEqual(later.sales, [open]);
  assert.deepEqual(later.buys, [openBuy]);
});
