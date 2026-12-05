import csv
import json
import sys
from bisect import bisect_right
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP
from math import floor
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'full'))
from backtest import Order, Portfolio, Market, stats, INITIAL, YEAR_ENDS
from screen import DATA_ROOT, DAYS, END, START, CACHE, data_for, get_em_data, load_data, ttm_and_growth

ROOT = DATA_ROOT / 'original'
SOURCE = DATA_ROOT / 'five'

N = 10
# Every 5 trading days rotation: signal on DAYS[i-1], execute on DAYS[i]
REBALANCE_DAYS = {DAYS[i]: DAYS[i - 1] for i in range(1, len(DAYS), 5)}
THURSDAYS = REBALANCE_DAYS  # Legacy name retained for callers; dates follow the trading-session cycle.
signals = list(REBALANCE_DAYS)
annual_signals = YEAR_ENDS[:-1]

MAIN = '5交易日轮动（计股息税）'
NO_TAX = '5交易日轮动（免税情景）'
ANNUAL = '1年轮动（同一筛选）'
BENCH = '中证红利全收益'
WIDE = '沪深300全收益'
LABELS = [MAIN, NO_TAX, ANNUAL, BENCH, WIDE]


def market_factors(prices, distributions):
    events = defaultdict(list)
    for event in distributions:
        events[event.ex].append(event)
    dates = sorted(day for day, row in prices.items() if row['close'] > 0 and row['volume'] > 0)
    volume = []
    previous = None
    adjusted = []
    factors = {}
    for i, day in enumerate(dates):
        row = prices[day]
        close = row['close']
        if previous is not None:
            reference = previous
            for event in events[day]:
                reference = (reference - event.cash) / (1 + event.bonus)
            eff_ref = reference if reference > 0 else previous
            adjusted.append(adjusted[-1] * close / eff_ref)
            day_chg = close / eff_ref - 1
        else:
            adjusted.append(close)
            day_chg = None
        previous = close
        volume.append(row['volume'])
        vol20 = sum(volume[-20:]) / 20 if i >= 19 else None
        chg20 = adjusted[-1] / adjusted[-21] - 1 if i >= 20 else None
        factors[day] = (vol20, chg20, day_chg)
    return factors


def prepare(raw):
    extra = defaultdict(list)
    for row in json.loads((ROOT / 'early-dividends.json').read_text()):
        extra[row['SECURITY_CODE']].append(row)
    prepared = {}
    for code, (prices, shares, fin, distributions) in raw.items():
        bonuses = []
        for row in [*get_em_data(code, 'div'), *extra[code]]:
            if row.get('ASSIGN_PROGRESS') != '实施分配' or not row.get('EX_DIVIDEND_DATE') or not row.get('REPORT_DATE'):
                continue
            bonus = (row.get('BONUS_IT_RATIO') or ((row.get('BONUS_RATIO') or 0) + (row.get('IT_RATIO') or 0))) / 10
            bonuses.append((row['EX_DIVIDEND_DATE'][:10], row['REPORT_DATE'][:4], (row.get('PRETAX_BONUS_RMB') or 0) / 10, bonus))
        annual = sorted(
            (r['NOTICE_DATE'][:10], r['REPORT_DATE'][:4], r.get('PARENTNETPROFIT'))
            for r in fin
            if r['NOTICE_DATE'] and r['REPORT_DATE'][5:10] == '12-31'
        )
        prepared[code] = (market_factors(prices, distributions), sorted(set(bonuses), reverse=True), annual, (CACHE / (code + '-div')).exists())
    return prepared


def percentile_ranks(items, key_fn, asc=True):
    n = len(items)
    if n == 0:
        return []
    indexed = [(idx, key_fn(item)) for idx, item in enumerate(items)]
    indexed.sort(key=lambda x: x[1] if asc else -x[1])
    out = [0.0] * n
    i = 0
    while i < n:
        j = i
        while j + 1 < n and abs(indexed[j + 1][1] - indexed[i][1]) < 1e-10:
            j += 1
        avg_rank = (i + 1 + j + 1) / 2.0
        pct = (avg_rank / n) * 100.0
        for k in range(i, j + 1):
            out[indexed[k][0]] = pct
        i = j + 1
    return out


def stop_reason(change):
    if change is None:
        return None
    value = round(change, 12)
    if value > 0.20:
        return '止盈'
    if value < -0.17:
        return '止损'
    return None


def evaluate(member, day, values, prepared):
    code = member['code']
    prices, shares, fin, _ = values
    metrics, distributions, annual, complete = prepared
    bar = prices[day] if day in metrics else None
    close = bar['close'] if bar else None
    vol, change, day_chg = metrics.get(day, (None, None, None))
    effective = max((d for d in shares if d <= day), default=None)
    cap = shares[effective] * close / 1e8 if effective and close else None
    earnings, growth, period, announce, prior, _ = ttm_and_growth(fin, day)
    pe = cap * 1e8 / earnings if cap is not None and earnings else None
    annual_avail = [(year, net) for announced, year, net in annual if announced <= day]
    fy, annual_net = max(annual_avail, key=lambda x: x[0]) if annual_avail else (None, None)
    static_pe = cap * 1e8 / annual_net if cap is not None and annual_net else None
    cash = 0.0
    divisor = 1.0
    for ex, year, amount, bonus in distributions:
        if ex > day:
            continue
        if year == fy:
            cash += amount / divisor
        divisor *= 1 + bonus
    # Project assumption: latest available fiscal-year distributions, consistent with live selection.
    dye = 100 * cash / close if close and fy and complete else None
    checks = [
        ('科创板', code.startswith(('688', '689'))),
        ('北交所', code.startswith(('43', '8', '92'))),
        ('ST', 'ST' in member['name'].upper()),
        ('无当日行情', bar is None),
        ('近20日均量', vol is not None and vol <= 3_000_000),
        ('股息率', dye is not None and round(dye, 12) <= 4.9),
        ('PE', (pe is not None and (pe <= 0 or round(pe, 12) >= 21)) or (earnings is not None and earnings <= 0)),
        ('同比基数', prior is not None and prior <= 0),
        ('扣非增长', growth is not None and round(growth, 12) <= 0.10),
        ('20日涨跌', change is not None and not -0.17 < round(change, 12) < 0.20),
    ]
    flags = [label for label, blocked in checks if blocked]
    missing = [
        label
        for label, metric in [('PE', pe), ('股息率', dye), ('扣非同比', growth), ('20日涨跌', change), ('近20日均量', vol)]
        if metric is None
    ]
    return dict(
        signal=day,
        **member,
        price=close,
        dayChange=day_chg,
        volume=vol,
        mkt_cap_yi=cap,
        pe=pe,
        staticPE=static_pe,
        yield_pct=dye,
        dividend_year=fy,
        growth=growth,
        change20=change,
        announce_date=announce,
        rejected='、'.join(flags),
        missing='、'.join(missing),
        eligible=not (flags or missing),
        raw_score=None,
        score=None,
    )


def candidates(day, members, raw, factors):
    rows = [evaluate(member, day, raw[member['code']], factors[member['code']]) for member in members]
    eligible = [r for r in rows if r['eligible']]
    if eligible:
        # Project research proxy. The original ranking formula and weights are unpublished.
        r_yield = percentile_ranks(eligible, lambda r: r['yield_pct'], asc=True)
        r_pe = percentile_ranks(eligible, lambda r: r['pe'], asc=True)
        r_cap = percentile_ranks(eligible, lambda r: r['mkt_cap_yi'], asc=True)
        r_price = percentile_ranks(eligible, lambda r: r['price'], asc=False)
        for i, r in enumerate(eligible):
            r['raw_score'] = 0.35 * r_yield[i] + 0.30 * r_pe[i] + 0.25 * r_cap[i] + 0.10 * r_price[i]
        final_scores = percentile_ranks(eligible, lambda r: r['raw_score'], asc=True)
        for i, r in enumerate(eligible):
            r['score'] = round(final_scores[i], 2)
    selected = sorted(eligible, key=lambda r: (-r['score'], -r['raw_score'], r['code']))[:N]
    return rows, selected


def limit_status(market, code, day):
    bar = market.price[code].get(day)
    if not bar or not bar['volume']:
        return 'halted'
    try:
        reference = bar.get('prevclose') or market.last(code, day, True)
    except ValueError:
        return 'halted'
    rate = 0.10
    if code.startswith(('3', '688', '689')) and day >= '2020-08-24':
        rate = 0.20
    if code.startswith(('4', '8', '9')):
        rate = 0.30
    rnd = lambda k: float(Decimal(str(k)).quantize(Decimal('.01'), rounding=ROUND_HALF_UP))
    up_px = rnd(reference * (1 + rate))
    down_px = rnd(reference * (1 - rate))
    if bar['close'] >= up_px - 1e-6:
        return 'limit_up'
    if bar['close'] <= down_px + 1e-6:
        return 'limit_down'
    return 'ok'


class RotationPortfolio(Portfolio):
    def execute(self, day):
        sales = []
        buys = []
        abandoned = []
        for code, order in list(self.orders.items()):
            status = limit_status(self.market, code, day)
            if status == 'halted':
                continue
            px = self.market.price[code][day]['close']
            current = self.qty(code)
            target = 100 * floor(order.target / px / 100)
            if order.target and abs(order.target - current * px) < 100 * px:
                if status == 'ok':
                    sales.append((code, order, px, 0))
            elif current > target:
                # 当日涨停不卖（开板再卖）；跌停亦无法成交延后
                if status != 'ok':
                    continue
                request = current if target == 0 else 100 * floor((current - target) / 100)
                if request:
                    sales.append((code, order, px, request))
            elif current < target:
                # 当日跌停不买（放弃本次买入）；涨停无法买入
                if status == 'limit_down':
                    abandoned.append(code)
                    continue
                if status == 'limit_up':
                    continue
                buys.append((code, order, px, 100 * floor((target - current) / 100)))
            else:
                sales.append((code, order, px, 0))
        for code in abandoned:
            self.orders.pop(code, None)
        for code, order, px, need in sales:
            if not need or self.sell(day, code, px, need, order.signal) == need:
                self.orders.pop(code, None)
        for code, order, px, need in buys:
            if not self.positions[code] and sum(bool(lots) for lots in self.positions.values()) >= self.max_positions:
                continue
            if not need:
                self.orders.pop(code, None)
                continue
            amount = self.allot(day, code, px, need * px + 1e-7)
            if amount:
                self.buy(day, code, px, amount, order.signal)
            if amount == need:
                self.orders.pop(code, None)

    def run(self, rankings, metrics):
        self.stop_exits = []
        for day in DAYS:
            self.payments(day)
            if day in rankings:
                source, selected = rankings[day]
                unfilled_sales = {
                    code: order for code, order in self.orders.items()
                    if order.target == 0 and self.qty(code)
                }
                self.build_order(day, selected, self.cash + self.equity(day))
                for order in self.orders.values():
                    order.signal = source
                self.orders.update(unfilled_sales)
            if self.orders:
                self.execute(day)
            self.capture(day)
            equity = self.equity(day)
            nav = self.cash + equity
            holding_count = sum(bool(lots) for lots in self.positions.values())
            assert self.cash >= -0.0001 and holding_count <= self.max_positions
            self.records.append([day, nav, self.cash, equity, self.total_div, self.total_tax, self.total_fees, holding_count])
            for code in {c for c, lots in self.positions.items() if lots} | set(self.orders):
                change = metrics[code][0].get(day, (None, None, None))[1]
                pending = self.orders.get(code)
                reason = stop_reason(change)
                if reason and (not pending or pending.target > 0):
                    self.orders[code] = Order(day, 0.0)
                    self.stop_exits.append((day, code, change, reason))
        self.liq_fee, self.liq_tax = self.terminal(END)
        return self


def targets():
    pool = defaultdict(list)
    with (SOURCE / 'pools.tsv').open() as f:
        for row in csv.DictReader(f, delimiter='\t'):
            pool[row['published']].append(row)
    keys = sorted(pool)
    raw = load_data({r['code'] for members in pool.values() for r in members})
    metrics = prepare(raw)
    records = {}
    columns = {}
    for trade_day, day in REBALANCE_DAYS.items():
        columns[trade_day], records[trade_day] = candidates(day, pool[keys[bisect_right(keys, day) - 1]], raw, metrics)
    annual = {}
    for day in annual_signals:
        _, chosen = candidates(day, pool[keys[bisect_right(keys, day) - 1]], raw, metrics)
        annual[day] = [x['code'] for x in chosen]
    return pool, raw, metrics, records, columns, annual


def compare():
    pool, raw, metrics, records, columns, annual = targets()
    market = Market(raw)
    rebalance_orders = {trade_day: (REBALANCE_DAYS[trade_day], [x['code'] for x in chosen]) for trade_day, chosen in records.items()}
    results = {
        MAIN: RotationPortfolio(market, hold_to_maturity=False, max_positions=N).run(rebalance_orders, metrics),
        NO_TAX: RotationPortfolio(market, hold_to_maturity=False, with_tax=False, max_positions=N).run(rebalance_orders, metrics),
        ANNUAL: Portfolio(market, max_positions=N).run(annual),
    }
    return pool, raw, results, records, columns


def website_record(x):
    return dict(
        code=x['code'],
        name=x['name'],
        price=x['price'],
        dayChange=x['dayChange'],
        volume=x['volume'],
        pe=x['pe'],
        staticPE=x['staticPE'],
        **{'yield': x['yield_pct']},
        cap=x['mkt_cap_yi'],
        growth=x['growth'],
        change=x['change20'],
        reason=x['rejected'],
        missing=x['missing'],
        passed=x['eligible'],
        raw=x['raw_score'],
        score=x['score'],
        fiscalYear=x['dividend_year'],
    )


def latest_seeds():
    day = '2026-12-03'
    pool = list(csv.DictReader((SOURCE / 'live-pool.tsv').open(), delimiter='\t'))
    raw = {}
    for r in pool:
        r.update(
            asof=day,
            published=day,
            url='https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000922cons.xls',
            method='中证红利2026-12-03成分',
        )
        code = r['code']
        _, data = data_for(code)
        bars = json.loads((CACHE / (code + '-price.json')).read_bytes())
        prices = {x['date'][:10]: x for x in bars if '2026-08-01' <= x['date'][:10] <= day}
        raw[code] = (prices, *data[1:])
    metrics = prepare(raw)
    rows, selected = candidates(day, pool, raw, metrics)
    expected = ['601928', '601919', '603565', '603967', '600757']
    assert [x['code'] for x in selected] == expected, [(x['code'], x['score'], x['yield_pct']) for x in selected]
    assert [x['score'] for x in selected] == [100.0, 80.0, 60.0, 40.0, 20.0], [x['score'] for x in selected]
    signal_day = '2026-12-02'
    prev_rows, prev_selected = candidates(signal_day, pool, raw, metrics)
    print('snapshot check:', [(x['code'], round(x['yield_pct'], 2), x['score']) for x in selected], flush=True)
    print('latest 2026-12-02:', [(x['code'], round(x['yield_pct'], 2), x['score']) for x in prev_selected], flush=True)
    return (
        dict(date=signal_day, tradeDate=day, poolDate=day, poolProxy=True, stocks=list(map(website_record, prev_rows)), seeded=True),
        dict(date=day, stocks=list(map(website_record, rows))),
    )


if __name__ == '__main__':
    print(latest_seeds()[0]['tradeDate'])
    pool, raw, results, records, columns = compare()
    print(len(records), min(records), max(records))
    for k, result in results.items():
        print(k, stats(result), len(result.trades), getattr(result, 'stop_exits', [])[:2])
