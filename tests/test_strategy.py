import importlib.util
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[1]
with TemporaryDirectory() as path, patch.dict(os.environ, {'DIVIDEND_RESEARCH_DATA_DIR': path}):
    # The backtest imports an index calendar at startup. No market download is needed for these tests.
    Path(path, 'H00922-2016-2026').write_text(json.dumps({'data': [
        {'tradeDate': f'{year}-12-02', 'close': 1} for year in range(2016, 2027)
    ]}))
    spec = importlib.util.spec_from_file_location('main_rotation', REPO / 'scratch/original/run.py')
    rotation = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rotation)


class StrategyTest(unittest.TestCase):
    def test_live_and_backtest_use_the_same_screening_assumptions_and_boundaries(self):
        day = '2026-11-21'
        variants = [
            ('eligible', {}),
            ('yield at 4.9%', {'dividend': 0.49}),
            ('PE at 21', {'earnings': 10_000_000}),
            ('PE below zero', {'earnings': -21_000_000}),
            ('growth at 10%', {'deducted': 110}),
            ('nonpositive growth base', {'base': -100}),
            ('volume at 3 million', {'volume': 3_000_000}),
            ('20-day return at +20%', {'first': 10 / 1.20}),
            ('20-day return at -17%', {'first': 10 / 0.83}),
            ('ST', {'name': '*ST sample'}),
            ('no effective trades', {'halted': True}),
        ]
        fixtures = []
        expected = []
        for i, (label, v) in enumerate(variants):
            member = {'code': str(600000 + i), 'name': v.get('name', 'sample'), 'market': 'sh'}
            prices = {f'2026-11-{j:02}': {
                'close': v.get('first', 10) if j == 1 else 10,
                'volume': 0 if j == 21 and v.get('halted') else v.get('volume', 4_000_000),
            } for j in range(1, 22)}
            shares = {'2024-01-01': 21_000_000}
            finance = [
                {'REPORT_DATE': date, 'NOTICE_DATE': notice, 'PARENTNETPROFIT': annual, 'KCFJCXSYJLR': deducted}
                for date, notice, annual, deducted in [
                    ('2025-12-31', '2026-04-01', v.get('earnings', 21_000_000), 1000),
                    ('2025-09-30', '2025-11-01', 20_000_000, 900),
                    ('2026-09-30', '2026-11-01', 20_000_000, 900),
                ]
            ]
            # Test single-quarter growth independently from TTM earnings for exact threshold construction.
            finance += [
                {'REPORT_DATE': f'{year}-{period}', 'NOTICE_DATE': f'{year}-11-02',
                 'PARENTNETPROFIT': net, 'KCFJCXSYJLR': deducted}
                for year, period, net, deducted in [
                    (2025, '06-30', 15_000_000, 900 - v.get('base', 100)),
                    (2026, '06-30', 15_000_000, 900 - v.get('deducted', 120)),
                ]
            ]
            dividends = [
                ('2026-10-01', '2026', 0.90, 0.0),
                ('2026-06-01', '2025', v.get('dividend', 0.50), 0.0),
            ]
            prepared = (rotation.market_factors(prices, []), dividends,
                        [('2026-04-01', '2025', v.get('earnings', 21_000_000))], True)
            backtest = rotation.evaluate(member, day, (prices, shares, finance, []), prepared)
            self.assertEqual(backtest['eligible'], i == 0, label)
            expected.append(backtest)
            fixtures.append({'member': member, 'date': day,
                             'bars': [{'day': date, **bar} for date, bar in prices.items()],
                             'finance': finance, 'shares': {'total': 21_000_000}, 'events': [
                                 dict(ex=ex, year=year, amount=amount, bonus=bonus)
                                 for ex, year, amount, bonus in dividends
                             ]})
        live = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', '''
            import { readFileSync } from 'node:fs';
            import { addFinance, getTradeMetrics } from './dist/live.js';
            const fixtures = JSON.parse(readFileSync(0, 'utf8'));
            console.log(JSON.stringify(fixtures.map(({ member, date, bars, finance, shares, events }) => {
              const dividends = new Map(events.entries());
              const reports = new Map(finance.map((row) => [row.REPORT_DATE, row]));
              return addFinance(getTradeMetrics(member, date, [], dividends, shares, bars), reports, dividends, date);
            })));
        '''], cwd=REPO, input=json.dumps(fixtures).encode()))
        for (label, _), actual, backtest in zip(variants, live, expected):
            with self.subTest(label=label):
                self.assertEqual(actual['passed'], backtest['eligible'])
        for live_key, backtest_key in [('pe', 'pe'), ('yield', 'yield_pct'), ('growth', 'growth'),
                                       ('volume', 'volume'), ('change', 'change20'), ('fiscalYear', 'dividend_year')]:
            self.assertEqual(live[0][live_key], expected[0][backtest_key])
        self.assertEqual(live[0]['yield'], 5.0)

    def test_portfolio_targets_reserve_cash_and_limit_orders_follow_the_market(self):
        code, other = '600001', '600002'
        day, next_day = '2026-10-12', '2026-10-13'
        market = type('Market', (), {'price': {
            code: {day: {'volume': 100, 'close': 11, 'prevclose': 10},
                   next_day: {'volume': 100, 'close': 10.8, 'prevclose': 11}},
            other: {day: {'volume': 100, 'close': 9, 'prevclose': 10}},
        }})()
        book = rotation.RotationPortfolio(market, hold_to_maturity=False, max_positions=rotation.N)
        selected = ['60000' + str(n) for n in range(1, 6)]
        book.build_order(day, selected, 1_000_000)
        self.assertEqual([order.target for order in book.orders.values()], [100_000] * 5)
        self.assertEqual(1_000_000 - sum(o.target for o in book.orders.values()), 500_000)
        book.buy(day, code, 10, 100, day)
        book.build_order(day, [other], 1_000_000)
        book.execute(day)
        self.assertEqual(book.qty(code), 100)
        self.assertIn(code, book.orders)
        self.assertNotIn(other, book.orders)
        book.execute(next_day)
        self.assertEqual(book.qty(code), 0)
        self.assertNotIn(code, book.orders)

    def test_stop_boundaries(self):
        self.assertIsNone(rotation.stop_reason(1.20 - 1))
        self.assertIsNone(rotation.stop_reason(0.83 - 1))
        self.assertEqual(rotation.stop_reason(0.201), '止盈')
        self.assertEqual(rotation.stop_reason(-0.171), '止损')

    def test_stop_sale_survives_the_next_rotation_while_the_stock_is_limit_up(self):
        code = '600001'
        first, limit_day, open_day = '2026-10-09', '2026-10-12', '2026-10-13'
        market = rotation.Market({code: ({
            first: {'volume': 100, 'close': 10, 'prevclose': 10},
            limit_day: {'volume': 100, 'close': 11, 'prevclose': 10},
            open_day: {'volume': 100, 'close': 11.1, 'prevclose': 11},
        }, {}, [], [])})
        book = rotation.RotationPortfolio(market, hold_to_maturity=False)
        book.buy('2026-09-25', code, 9, 100, '2026-09-24')
        metrics = {code: ({first: (None, 0.21, None)},)}
        with patch.object(rotation, 'DAYS', [first, limit_day, open_day]):
            book.run({limit_day: (first, [code])}, metrics)
        self.assertEqual(book.stop_exits, [(first, code, 0.21, '止盈')])
        self.assertEqual([(trade[0], trade[1]) for trade in book.trades if trade[3] == '卖出'], [(open_day, first)])
