import json
import shutil
from pathlib import Path
from zipfile import ZipFile

import pandas as pd
from openpyxl import Workbook, load_workbook
from openpyxl.chart import LineChart, Reference
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from run import *

SITE = Path('dist')
OUT = Path('reports/A股高股息_5交易日10%等权_2016至2026回测.xlsx')
OUT.parent.mkdir(exist_ok=True)
existing = json.loads((SITE / 'data.json').read_text())
snapshot = existing['snapshot']
for row in snapshot:
    if row['code'] == '603565':
        row['pe'] = 10.74
    row.pop('raw', None)

seed, replay = latest_seeds()
pool, raw, r, records, columns = compare()
main = r[MAIN]
nav = {k: pd.Series({x[0]: x[1] / INITIAL for x in book.records}) for k, book in r.items()}
for code, label in [('H00922', BENCH), ('H00300', WIDE)]:
    x = json.loads((DATA_ROOT / (code + '-2016-2026')).read_text())['data']
    nav[label] = pd.Series({d: row['close'] / x[0]['close'] for d, row in zip(DAYS, x)})
annual = pd.DataFrame(nav).loc[YEAR_ENDS].pct_change().iloc[1:]
metrics = {k: [float(v) for v in stats(b)] for k, b in r.items()}
for k in [BENCH, WIDE]:
    p = nav[k]
    v = p.iloc[-1]
    metrics[k] = [float(x) for x in [INITIAL * v, v - 1, v ** 0.1 - 1, (p / p.cummax() - 1).min(), int(annual[k].gt(0).sum())]]


def period_summary(series, start_day):
    sub = series[series.index >= start_day]
    norm = sub / sub.iloc[0]
    dd = norm / norm.cummax() - 1
    trough_date = dd.idxmin()
    peak_date = norm.loc[:trough_date].idxmax()
    years = (pd.Timestamp(sub.index[-1]) - pd.Timestamp(sub.index[0])).days / 365.2425
    total_ret = float(norm.iloc[-1] - 1)
    cagr = float(norm.iloc[-1] ** (1 / years) - 1) if years > 0 else 0.0
    return {
        'start': sub.index[0],
        'end': sub.index[-1],
        'totalReturn': total_ret,
        'cagr': cagr,
        'maxDrawdown': float(dd.min()),
        'peakDate': peak_date,
        'troughDate': trough_date,
    }


compare2021 = {
    'main': period_summary(nav[MAIN], '2021-01-01'),
    'noTax': period_summary(nav[NO_TAX], '2021-01-01'),
    'bench': period_summary(nav[BENCH], '2021-01-01'),
}
full10y = {
    'main': period_summary(nav[MAIN], DAYS[0]),
    'noTax': period_summary(nav[NO_TAX], DAYS[0]),
    'bench': period_summary(nav[BENCH], DAYS[0]),
}

assert all(len(records[d]) <= N for d in signals)
assert main.total_tax > 0 and abs(sum(t[8] for t in main.trades) - main.total_tax) < 1e-7
assert max(x[-1] for x in main.records) <= N
assert all(t[0] > t[1] for t in main.trades)
assert all(0 <= x[2] for x in main.records)
assert [x[0] for x in main.records] == DAYS
assert ((1 + annual).prod() - pd.DataFrame(nav).iloc[-1]).abs().max() < 1e-10

cash_rounds = sum(len(records[d]) < N for d in signals)
empty_rounds = sum(not records[d] for d in signals)
same_count = sum([x['code'] for x in records[a]] == [x['code'] for x in records[b]] for a, b in zip(signals, signals[1:]))
js_ready = website_record
details = defaultdict(dict)
for d in signals:
    details[d[:4]][d] = [js_ready(x) for x in columns[d]]

dataset = {
    'daily': [[d, *[round(float(nav[k].loc[d]), 8) for k in LABELS], round(x[2] / x[1], 8)] for d, x in zip(DAYS, main.records)],
    'years': [[a, b, *[float(annual[k].loc[b]) for k in LABELS]] for a, b in zip(YEAR_ENDS, YEAR_ENDS[1:])],
    'stats': metrics,
    'mainLabel': MAIN,
    'labels': LABELS,
    'compare2021': compare2021,
    'full10y': full10y,
    'history': {d: [js_ready(x) for x in records[d]] for d in signals},
    'poolSizes': {d: len(columns[d]) for d in signals},
    'poolAsOf': {d: columns[d][0]['asof'] for d in signals},
    'snapshot': snapshot,
    'snapshotReplay': replay,
    'signals': len(signals),
    'cashRounds': cash_rounds,
    'emptyRounds': empty_rounds,
    'signalDates': REBALANCE_DAYS,
    'firstSignal': signals[0],
    'finalSignal': signals[-1],
}

(SITE / 'initial-signal.json').write_text(json.dumps(seed, ensure_ascii=False, separators=(',', ':'), allow_nan=False))
(SITE / 'data.json').write_text(json.dumps(dataset, ensure_ascii=False, separators=(',', ':'), allow_nan=False))
hd = SITE / 'candidates'
hd.mkdir(exist_ok=True)
for year, data in details.items():
    (hd / (year + '.json')).write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False))

wb = Workbook()
summary = wb.active
summary.title = '十年结果'
ys = wb.create_sheet('逐年表现')
daily = wb.create_sheet('每日净值')
rounds = wb.create_sheet('5日轮动信号')
exits = wb.create_sheet('止盈止损触发')
fills = wb.create_sheet('模拟成交')
divs = wb.create_sheet('分红核算')
skipped = wb.create_sheet('未成交旧指令')
guide = wb.create_sheet('方法与数据来源')
pct = '0.00%;[Red]-0.00%;0.00%'
money = '#,##0.00'


def table(ws, titles, width):
    ws.append(titles)
    for c in ws[1]:
        c.fill = PatternFill('solid', fgColor='1D5B9B')
        c.font = Font(bold=True, color='FFFFFF')
    ws.row_dimensions[1].height = 22
    ws.freeze_panes = 'B2'
    for i, v in enumerate(width, 1):
        ws.column_dimensions[get_column_letter(i)].width = v


def frm(ws, cols, fmt):
    for k in cols:
        ws.cell(ws.max_row, k).number_format = fmt


def filt(ws):
    ws.auto_filter.ref = ws.dimensions


table(
    summary,
    ['策略', '期末市值（元）', '累计收益', '年化收益', '最大回撤', '正收益跨度数', '累计股息', '已扣股息税', '交易成本', '期末模拟补税', '期末模拟卖出成本', '日均现金比例'],
    [32, 20, 16, 16, 16, 16, 18, 18, 17, 19, 21, 16],
)
for k, v in metrics.items():
    summary.append([k, *v[:11]])
    frm(summary, [2, 7, 8, 9, 10, 11], money)
    frm(summary, [3, 4, 5, 12], pct)
summary.append(['主策略假设期末卖出净额', metrics[MAIN][0] - main.liq_fee - main.liq_tax, (metrics[MAIN][0] - main.liq_fee - main.liq_tax) / INITIAL - 1])
frm(summary, [2], money)
frm(summary, [3], pct)
summary.append(['区间', '2016-12-02 至 2026-12-02'])
summary.append(['2021-2026对标区间年化', compare2021['main']['cagr']])
frm(summary, [2], pct)
summary.append(['2021-2026对标区间最大回撤', compare2021['main']['maxDrawdown'], compare2021['main']['troughDate']])
frm(summary, [2], pct)
summary.append(['主策略信号次数', len(signals)])
summary.append(['目标有现金的轮数', cash_rounds])
summary.append(['信号全部空仓的轮数', empty_rounds])
summary.append(['入选顺序与前一轮相同的轮数', same_count])
summary.append(['每日止盈止损触发次数', len(main.stop_exits)])
summary.append(['实际收盘持有10只的天数', sum(x[-1] == N for x in main.records)])
summary.append(['初始资金（元）', INITIAL])

table(ys, ['区间起点', '区间终点', *LABELS], [17, 17, *([25] * 5)])
for a, b in zip(YEAR_ENDS, YEAR_ENDS[1:]):
    ys.append([a, b, *[float(annual[k].loc[b]) for k in LABELS]])
    frm(ys, range(3, 8), pct)

table(daily, ['交易日', *LABELS, '主策略现金', '主策略累计股息', '主策略累计股息税', '主策略累计交易成本', '主策略持股数'], [15, *([24] * 5), 18, 18, 18, 18, 15])
for x in main.records:
    d, total, cash, stocks, div, tax, fee, n = x
    daily.append([d, *[float(nav[k].loc[d]) for k in LABELS], cash, div, tax, fee, n])
    frm(daily, range(2, 7), '0.00000')
    frm(daily, range(7, 11), money)

chart = LineChart()
chart.title = '累计净值（起点为1）'
chart.add_data(Reference(daily, min_col=2, max_col=6, min_row=1, max_row=daily.max_row), titles_from_data=True)
chart.set_categories(Reference(daily, min_col=1, min_row=2, max_row=daily.max_row))
chart.width = 24
chart.height = 10
chart.legend.position = 'b'
ys.add_chart(chart, 'A15')

table(
    rounds,
    ['调仓日', '信号日', '排名', '股票代码', '股票名称', '目标权重', '综合评分', '收盘价', '股息率（%）', 'PE TTM', '单季扣非同比', '20 日涨跌', '总市值（亿）', '近20日均量（股）', '财报公告日', '成分代理日', '代理公布日'],
    [15, 15, 9, 14, 17, 16, 13, 14, 16, 15, 18, 16, 16, 21, 17, 18, 18],
)
for day in signals:
    if not records[day]:
        rounds.append([day, REBALANCE_DAYS[day], None, None, '空仓', 0])
        frm(rounds, [6], pct)
    for rank, a in enumerate(records[day], 1):
        rounds.append([day, REBALANCE_DAYS[day], rank, a['code'], a['name'], 1 / N, a['score'], a['price'], a['yield_pct'], a['pe'], a['growth'], a['change20'], a['mkt_cap_yi'], int(a['volume']), a['announce_date'], a['asof'], a['published']])
        frm(rounds, [8, 9, 10, 13], money)
        frm(rounds, [6, 11, 12], pct)
        frm(rounds, [7], '0.00')

table(fills, ['策略', '成交日', '信号日', '代码', '方向', '股数', '价格', '成交额', '交易费', '股息税', '原批次买入日', '分红税基'], [27, 15, 15, 13, 10, 12, 12, 17, 16, 16, 16, 16])
for k in [MAIN, NO_TAX, ANNUAL]:
    for x in r[k].trades:
        fills.append([k, *x])
        frm(fills, [7, 8, 9, 10, 12], money)

table(divs, ['策略', '分红入账日', '股权登记日', '股票代码', '原批次买入', '股数', '每股股息', '现金股息', '送转股数', '股息税基'], [26, 17, 17, 14, 17, 13, 14, 17, 15, 16])
for k in [MAIN, ANNUAL]:
    for x in r[k].dividends:
        divs.append([k, *x])
        frm(divs, [8, 10], money)

table(skipped, ['策略', '新信号日', '代码', '失效的原信号日'], [26, 18, 14, 21])
for k in [MAIN, ANNUAL]:
    for x in r[k].pending_rebalances:
        skipped.append([k, *x])

table(exits, ['触发日', '股票代码', '20日涨跌', '规则'], [17, 16, 17, 18])
for item in main.stop_exits:
    exits.append(item)
    frm(exits, [3], pct)

for ws in [rounds, fills, divs, daily, skipped, exits]:
    filt(ws)

table(guide, ['名称', '口径', '来源'], [26, 111, 22])
notes = [
    ('信号与调仓', '每 5 个交易日轮动一次，用前一交易日收盘数据生成名单，按调仓日收盘价模拟成交。区间首末日按收盘估值。', ''),
    ('筛选', '沪深市场中证红利历史股池代理，排除 ST、科创板、北交所和信号日无成交。近 20 个有成交交易日日均成交量 > 300 万股，股息率 > 4.9%，0 < 市盈率TTM < 21，单季扣非净利润同比增长率 > 10%（上年同期基数 > 0），20 日前复权涨跌幅介于 -17% 与 +20% 之间。', ''),
    ('项目代理评分与仓位', '原站具体权重未公开。项目在通过筛选的股票内按 35% 股息率 + 30% 市盈率TTM + 25% 总市值 + 10% 低股价做分位排名加权并换算百分位综合评分（并列取平均名次）。最多持有 10 只，每只目标 10%，不足部分留现金。', 'https://www.qisisay.com/convert/stock-dividend'),
    ('涨跌停与止盈止损', '当日涨停不卖（开板再卖），当日跌停不买（放弃本次买入）。项目成交模型还保守地延后涨停买单和跌停卖单；原站未明确这两项额外成交假设。每日收盘监测 20 日涨跌幅，> +20% 止盈或 < -17% 止损，次日排队卖出或撤销未成交买单。', ''),
    ('股息税', '原始价格加登记日对应的现金股息和送转；除息日作为到账代理。按先进先出卖出；自然月以内 20%，超过 1 个月且不超过 1 年 10%，超过 1 年 0%。', 'https://szs.mof.gov.cn/zhengcefabu/201509/t20150907_1452683.htm'),
    ('交易成本', '双向佣金 3bp（每笔最低 5 元）与滑点 5bp，计入历史过户费。卖出印花税 2023-08-28 起减半。', 'https://www.mof.gov.cn/jrttts/202308/t20230828_3904235.htm'),
    ('对照', '一年轮动用相同股池和筛选，最多 10 只，每只 10%。每年 12 月 2 日或此前最近交易日形成信号，卖出需超过自然周年。', ''),
    ('数据边界', '使用公开报告的时点持仓代理，并按公告日启用；覆盖 88 至 100 只不等。盘中实时快照绝不混入历史日线回测。', ''),
    ('行情', '新浪历史日线、股本。东方财富股息及财报。基准使用中证指数公司全收益日线。', 'https://www.csindex.com.cn/csindex-home/perf/index-perf?indexCode=H00922&startDate=20161202&endDate=20261202'),
]
for date_key, members in sorted(pool.items()):
    one = members[0]
    notes.append((date_key + '启用', one['method'] + '，' + str(len(members)) + '只。', one['url']))
for label, note, url in notes:
    guide.append([label, note, '查看来源' if url else None])
    guide.cell(guide.max_row, 2).alignment = Alignment(wrap_text=True, vertical='center')
    guide.row_dimensions[guide.max_row].height = 40
    if url:
        c = guide.cell(guide.max_row, 3)
        c.hyperlink = url
        c.style = 'Hyperlink'

wb.save(OUT)
shutil.copyfile(OUT, SITE / 'backtest.xlsx')
with ZipFile(OUT) as z:
    assert z.testzip() is None
w = load_workbook(OUT, read_only=True)
assert w['5日轮动信号'].max_row == 1 + sum(max(1, len(records[d])) for d in signals) and w['每日净值'].max_row == len(DAYS) + 1
print(OUT)
print({k: v[:5] for k, v in metrics.items()})
print('2021-2026:', compare2021)
print('signals', len(signals), 'cash rounds', cash_rounds, 'empty rounds', empty_rounds, 'daily exits', len(main.stop_exits))
