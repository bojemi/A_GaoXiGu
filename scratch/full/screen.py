"""Research experiment for screenshot fitting, with daily volume and trailing-12-month dividends.

The main backtest imports the data-loading and financial helpers only.
"""

from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import date
from pathlib import Path
import csv
import json
import os
import re
import subprocess

import pandas as pd
from lxml import html

DATA_ROOT=Path(os.environ.get('DIVIDEND_RESEARCH_DATA_DIR','scratch')).expanduser()
ROOT=DATA_ROOT/'full'
CACHE=ROOT/'stock_cache'
DECODE=Path(__file__).with_name('decode_sina.cjs')
START='2016-12-02'
END='2026-12-02'
INDEX=json.loads((DATA_ROOT/'H00922-2016-2026').read_bytes())['data']
DAYS=[pd.Timestamp(row['tradeDate']).strftime('%Y-%m-%d') for row in INDEX]
DAY_INDEX={d:i for i,d in enumerate(DAYS)}
POINTS={row['tradeDate']:row['close'] for row in INDEX}
SIGNALS={max(d for d in DAYS if d<=f'{year}-12-02'): year for year in range(2016,2026)}
CODE_ALIAS={'834599':'920599'}
def read_pool():
    with (ROOT/'pools.tsv').open() as f:
        return list(csv.DictReader(f,delimiter='\t'))

def get_sina_prices(code):
    source=CACHE/(code+'-price')
    norm=CACHE/(code+'-price.json')
    if not norm.exists() and source.exists():
        raw=subprocess.check_output(['node',str(DECODE),str(source)],timeout=10)
        norm.write_bytes(raw)
    if not norm.exists(): return {}
    return {x['date'][:10]:x for x in json.loads(norm.read_text()) if '2016-08-01'<=x['date'][:10]<=END}

def get_shares(code):
    source=CACHE/(code+'-share')
    if not source.exists(): return {}
    doc=html.fromstring(source.read_bytes().decode('gb18030',errors='replace'))
    points={}
    for tab in doc.xpath('//table'):
        if not tab.xpath('./tr|./tbody/tr'): continue
        effective=None
        for tr in tab.xpath('./tr|./tbody/tr'):
            cells=[' '.join(td.text_content().split()) for td in tr.xpath('./td')]
            if not cells: continue
            if cells[0]=='·变动日期': effective=cells[1:]
            if cells[0].startswith('·总股本') and effective:
                for d, txt in zip(effective,cells[1:]):
                    m=re.fullmatch(r'([\d.,]+) 万股',txt)
                    if m and re.fullmatch(r'\d{8}',d):
                        points[f'{d[:4]}-{d[4:6]}-{d[6:]}']=float(m.group(1).replace(',',''))*10000
    return points

def get_em_data(code,kind):
    source=CACHE/(code+'-'+kind)
    return json.loads(source.read_text())['result']['data'] if source.exists() else []

@dataclass(frozen=True)
class Distribution:
    record: str
    ex: str
    cash: float
    bonus: float
    taxable_bonus: float

def div_schedule(code):
    rows=[]
    for x in get_em_data(code,'div'):
        record,ex=x['EQUITY_RECORD_DATE'],x['EX_DIVIDEND_DATE']
        if x['ASSIGN_PROGRESS']!='实施分配' or not record or not ex:
            continue
        stock=(x['BONUS_RATIO'] or 0)/10
        cert=((x['BONUS_IT_RATIO'] or 0)/10 or stock+(x['IT_RATIO'] or 0)/10)
        rows.append(Distribution(record[:10],ex[:10],(x['PRETAX_BONUS_RMB'] or 0)/10,cert,stock))
    return sorted(set(rows),key=lambda x:(x.ex,x.cash))

def data_for(code):
    return code, (get_sina_prices(code),get_shares(code),get_em_data(code,'fin'),div_schedule(code))
def load_data(codes):
    with ThreadPoolExecutor(max_workers=10) as p:
        return dict(p.map(data_for,sorted(codes)))

def ttm_and_growth(fin,d):
    reports={}
    for r in fin:
        if r['NOTICE_DATE'] and r['NOTICE_DATE'][:10]<=d:
            p=r['REPORT_DATE'][:10]
            if p not in reports: reports[p]=r
    if not reports: return (None,)*6
    period=max(reports)
    current=reports[period]
    y,md=int(period[:4]),period[4:]
    prevy=f'{y-1}{md}'
    def field(p,k): return reports.get(p,{}).get(k)
    parent='PARENTNETPROFIT'
    deduct='KCFJCXSYJLR'
    prior_cum={'-03-31':None,'-06-30':'-03-31','-09-30':'-06-30','-12-31':'-09-30'}[md]
    def quarter(year):
        total=field(f'{year}{md}',deduct)
        prior=field(f'{year}{prior_cum}',deduct) if prior_cum else 0
        return total-prior if total is not None and prior is not None else None
    earnings=current.get(parent)
    if md!='-12-31':
        old_annual=field(f'{y-1}-12-31',parent)
        old_ytd=field(prevy,parent)
        earnings=earnings+old_annual-old_ytd if all(x is not None for x in (earnings,old_annual,old_ytd)) else None
    old,now=quarter(y-1),quarter(y)
    growth=now/old-1 if old and old>0 and now is not None else None
    direct=current.get('DJD_DEDUCTDPNP_YOY')
    direct=direct*.01 if direct is not None else None
    return earnings,growth,period,current['NOTICE_DATE'][:10],old,direct

def factor_row(member, signal, values):
    code=member['code']
    price,share,fin,distrib=values
    price_today=price.get(signal)
    close=price_today['close'] if price_today else None
    volume=price_today['volume'] if price_today else None
    effective=max((d for d in share if d<=signal),default=None)
    cap=share[effective]*close if effective and close else None
    earnings,growth,period,announce,prior_deduct,supplied=ttm_and_growth(fin,signal)
    pe=cap/earnings if cap is not None and earnings else None
    trailing=(pd.Timestamp(signal)-pd.DateOffset(years=1)).strftime('%Y-%m-%d')
    past_div=[x for x in distrib if trailing < x.ex <= signal]
    divisor=1.0
    per_share=0.0
    for x in past_div[::-1]:
        per_share+=x.cash/divisor
        divisor*=(1+x.bonus)
    dividend_complete=(CACHE/(code+'-div')).exists()
    dy=per_share/close if close and dividend_complete else None
    available_dates=[d for d in price if d<=signal]
    change=None
    if price_today and len(available_dates)>=21:
        start=available_dates[-21]
        count=1.0
        cash=0.0
        for dist in distrib:
            if start < dist.ex <= signal:
                cash+=count*dist.cash
                count*=1+dist.bonus
        change=(count*close+cash)/price[start]['close']-1
    flags=[]
    if code.startswith(('688','689')): flags.append('科创板')
    if 'ST' in member['name'].upper(): flags.append('ST')
    if not price_today: flags.append('无当日行情')
    if volume is not None and volume<=3_000_000: flags.append('成交量')
    if pe is not None and not (0<pe<21): flags.append('PE')
    if earnings is not None and earnings<=0 and 'PE' not in flags: flags.append('PE')
    if dy is not None and dy<=.049: flags.append('股息率')
    if prior_deduct is not None and prior_deduct<=0: flags.append('同比基数')
    if growth is not None and growth<=.10: flags.append('扣非增长')
    if change is not None and not (-.17<change<.20): flags.append('20日涨跌')
    missing=[]
    for n,x in [('pe',pe),('dy',dy),('growth',growth),('ret20',change),('volume',volume)]:
        if x is None: missing.append(n)
    return dict(signal=signal, **member, price=close, volume=volume, mkt_cap_yi=cap/1e8 if cap is not None else None, share_date=effective, earnings=earnings, pe=pe, yield_pct=dy*100 if dy is not None else None, growth=growth, vendor_growth=supplied, base_deduct=prior_deduct, change20=change, report_period=period, announce_date=announce, rejected='、'.join(flags), missing='、'.join(missing), eligible=not (flags or missing))

MODELS={
    '截图拟合主公式':(.005,.00010),
    '截图拟合备选一':(.002,.00013),
    '截图拟合备选二':(.008,.00010),
    '纯股息排序':(0,0),
}
SNAPSHOT=[
    ('601928','凤凰传媒',5.54,16.88,229.804,100),
    ('601919','中远海控',5.61,7.88,2713.427,80),
    ('603565','中谷物流',5.20,17.40,270.488,60),
    ('603967','中创物流',5.14,13.90,43.819,40),
    ('600757','长江传媒',4.98,10.47,100.005,20),
]
def score_value(d,p,m,b,c):
    return d-b*p-c*m
def verify_screenshot():
    rows=[]
    for model,(b,c) in MODELS.items():
        ranking=sorted(SNAPSHOT,key=lambda x:-score_value(x[2],x[3],x[4],b,c))
        if model.startswith('截图'): assert [x[-1] for x in ranking]==[100,80,60,40,20]
        for i,(code,name,dy,pe,cap,shown) in enumerate(ranking,1):
            rows.append([model,b,c,code,name,dy,pe,cap,score_value(dy,pe,cap,b,c),i,20*(6-i),shown])
    return rows
def analyze(data,pool):
    by_year=defaultdict(list)
    for row in pool: by_year[int(row['year'])].append(row)
    members=[factor_row(r,s,data[r['code']]) for s,y in SIGNALS.items() for r in by_year[y]]
    panel=pd.DataFrame(members)
    rankings={}
    for model,(b,c) in MODELS.items():
        panel[model]=panel['yield_pct']-b*panel.pe-c*panel.mkt_cap_yi
        dates={}
        for d,sub in panel[panel.eligible].groupby('signal'):
            dates[d]=sub.sort_values([model,'code'],ascending=[False,True]).code.iloc[:10].tolist()
        rankings[model]={d:dates.get(d,[]) for d in SIGNALS}
    return panel,rankings

if __name__=='__main__':
    print(verify_screenshot()[:5])
    pool=read_pool()
    data=load_data({r['code'] for r in pool})
    panel,rankings=analyze(data,pool)
    panel.to_csv(ROOT/'factors.csv',index=False)
    (ROOT/'rankings.json').write_text(json.dumps(rankings,ensure_ascii=False,indent=2))
    names=dict(zip(panel.code,panel.name))
    for d,g in panel.groupby('signal'):
        top=rankings['截图拟合主公式'][d]
        a=g[(g.missing!='')&(g.rejected=='')]
        print(d,len(g),'pass',int(g.eligible.sum()),'unknown with no other rejection',a[['code','missing']].to_records(index=False).tolist())
        print('   ',[(code,names[code]) for code in top])
