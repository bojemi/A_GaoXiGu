import csv
import json
import sys
from bisect import bisect_right
from collections import defaultdict
from datetime import date
from pathlib import Path

import pandas as pd

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'full'))
from backtest import Order, Portfolio, Market, stats, INITIAL, YEAR_ENDS
from screen import DATA_ROOT, DAYS, END, START, CACHE, data_for, get_em_data, load_data, ttm_and_growth

ROOT=DATA_ROOT/'original'
SOURCE=DATA_ROOT/'five'

N=5
THURSDAYS={day:DAYS[i-1] for i,day in enumerate(DAYS) if i and date.fromisoformat(day).weekday()==3}
signals=list(THURSDAYS)
annual_signals=YEAR_ENDS[:-1]
MAIN='周四轮动（计股息税）'
NO_TAX='周四轮动（股息税设为零）'
ANNUAL='1年轮动（同一筛选）'
BENCH='中证红利全收益'
WIDE='沪深300全收益'
LABELS=[MAIN,NO_TAX,ANNUAL,BENCH,WIDE]

def market_factors(prices, distributions):
    events=defaultdict(list)
    for event in distributions:
        events[event.ex].append(event)
    dates=sorted(day for day,row in prices.items() if row["close"]>0 and row["volume"]>0)
    volume=[]
    previous=None
    adjusted=[]
    factors={}
    for i,day in enumerate(dates):
        row=prices[day]
        close=row['close']
        if previous is not None:
            reference=previous
            for event in events[day]:
                reference=(reference-event.cash)/(1+event.bonus)
            adjusted.append(adjusted[-1]*close/(reference if reference>0 else previous))
        else:
            adjusted.append(close)
        previous=close
        volume.append(row['volume'])
        factors[day]=(sum(volume[-5:])/5 if i>=4 else None,
                      adjusted[-1]/adjusted[-21]-1 if i>=20 else None)
    return factors

def prepare(raw):
    extra=defaultdict(list)
    for row in json.loads((ROOT/'early-dividends.json').read_text()):
        extra[row['SECURITY_CODE']].append(row)
    prepared={}
    for code,(prices,shares,fin,distributions) in raw.items():
        bonuses=[]
        for row in [*get_em_data(code,'div'),*extra[code]]:
            if row.get('ASSIGN_PROGRESS')!='实施分配' or not row.get('EX_DIVIDEND_DATE') or not row.get('REPORT_DATE'):
                continue
            bonus=(row.get('BONUS_IT_RATIO') or ((row.get('BONUS_RATIO') or 0)+(row.get('IT_RATIO') or 0)))/10
            bonuses.append((row['EX_DIVIDEND_DATE'][:10],row['REPORT_DATE'][:4],(row.get('PRETAX_BONUS_RMB') or 0)/10,bonus))
        annual=sorted((r['NOTICE_DATE'][:10],r['REPORT_DATE'][:4]) for r in fin if r['NOTICE_DATE'] and r['REPORT_DATE'][5:10]=='12-31')
        prepared[code]=(market_factors(prices,distributions),sorted(set(bonuses),reverse=True),annual,(CACHE/(code+'-div')).exists())
    return prepared

def evaluate(member,day,values,prepared):
    code=member['code']
    prices,shares,fin,_=values
    metrics,distributions,annual,complete=prepared
    bar=prices[day] if day in metrics else None
    close=bar['close'] if bar else None
    vol,change=metrics.get(day,(None,None))
    effective=max((d for d in shares if d<=day),default=None)
    cap=shares[effective]*close/1e8 if effective and close else None
    earnings,growth,period,announce,prior,_=ttm_and_growth(fin,day)
    pe=cap*1e8/earnings if cap is not None and earnings else None
    fy=max((year for announced,year in annual if announced<=day),default=None)
    cash=0.
    divisor=1.
    for ex,year,amount,bonus in distributions:
        if ex>day:
            continue
        if year==fy:
            cash+=amount/divisor
        divisor*=1+bonus
    dye=100*cash/close if close and fy and complete else None
    checks=[('科创板',code.startswith(('688','689'))),('ST','ST' in member['name'].upper()),
            ('无当日行情',bar is None),('近5日均量',vol is not None and vol<=3_000_000),
            ('股息率',dye is not None and dye<=4.9),('PE',pe is not None and not 0<pe<21 or earnings is not None and earnings<=0),
            ('同比基数',prior is not None and prior<=0),('扣非增长',growth is not None and growth<=.10),
            ('20日涨跌',change is not None and not -.17<change<.20)]
    flags=[label for label,blocked in checks if blocked]
    missing=[label for label,metric in [('PE',pe),('股息率',dye),('扣非同比',growth),('20日涨跌',change),('近5日均量',vol)] if metric is None]
    score=dye-.005*pe-.00010*cap if None not in (dye,pe,cap) else None
    return dict(signal=day,**member,price=close,volume=vol,mkt_cap_yi=cap,pe=pe,yield_pct=dye,dividend_year=fy,growth=growth,
                change20=change,announce_date=announce,rejected='、'.join(flags),missing='、'.join(missing),eligible=not (flags or missing),
                raw_score=score)

def candidates(day,members,raw,factors):
    rows=[evaluate(member,day,raw[member['code']],factors[member['code']]) for member in members]
    selected=sorted((r for r in rows if r['eligible']),key=lambda r:(-r['raw_score'],r['code']))[:N]
    return rows,selected

class ThursdayPortfolio(Portfolio):
    def run(self,rankings,metrics):
        self.stop_exits=[]
        for day in DAYS:
            self.payments(day)
            if day in rankings:
                source,selected=rankings[day]
                self.build_order(day,selected,self.cash+self.equity(day))
                for order in self.orders.values():
                    order.signal=source
            if self.orders:
                self.execute(day)
            self.capture(day)
            equity=self.equity(day)
            nav=self.cash+equity
            holding_count=sum(bool(lots) for lots in self.positions.values())
            assert self.cash>=-.0001 and holding_count<=self.max_positions
            self.records.append([day,nav,self.cash,equity,self.total_div,self.total_tax,self.total_fees,holding_count])
            for code in {c for c,lots in self.positions.items() if lots} | set(self.orders):
                change=metrics[code][0].get(day,(None,None))[1]
                pending=self.orders.get(code)
                if change is not None and (change>.20 or change<-.17) and (not pending or pending.target>0):
                    self.orders[code]=Order(day,0.)
                    self.stop_exits.append((day,code,change,'止盈' if change>.20 else '止损'))
        self.liq_fee,self.liq_tax=self.terminal(END)
        return self

def targets():
    pool=defaultdict(list)
    with (SOURCE/'pools.tsv').open() as f:
        for row in csv.DictReader(f,delimiter='\t'):
            pool[row['published']].append(row)
    keys=sorted(pool)
    raw=load_data({r['code'] for members in pool.values() for r in members})
    metrics=prepare(raw)
    records={}
    columns={}
    for trade_day,day in THURSDAYS.items():
        columns[trade_day],records[trade_day]=candidates(day,pool[keys[bisect_right(keys,day)-1]],raw,metrics)
    annual={}
    for day in annual_signals:
        _,chosen=candidates(day,pool[keys[bisect_right(keys,day)-1]],raw,metrics)
        annual[day]=[x['code'] for x in chosen]
    return pool,raw,metrics,records,columns,annual

def compare():
    pool,raw,metrics,records,columns,annual=targets()
    market=Market(raw)
    thursday_orders={trade_day:(THURSDAYS[trade_day],[x['code'] for x in chosen]) for trade_day,chosen in records.items()}
    results={
        MAIN:ThursdayPortfolio(market,hold_to_maturity=False,max_positions=N).run(thursday_orders,metrics),
        NO_TAX:ThursdayPortfolio(market,hold_to_maturity=False,with_tax=False,max_positions=N).run(thursday_orders,metrics),
        ANNUAL:Portfolio(market,max_positions=N).run(annual),
    }
    return pool,raw,results,records,columns

def website_record(x):
    return dict(code=x['code'],name=x['name'],price=x['price'],volume=x['volume'],pe=x['pe'],
                **{'yield':x['yield_pct']},cap=x['mkt_cap_yi'],growth=x['growth'],change=x['change20'],
                reason=x['rejected'],missing=x['missing'],passed=x['eligible'],raw=x['raw_score'],fiscalYear=x['dividend_year'])

def latest_seeds():
    day='2026-12-03'
    pool=list(csv.DictReader((SOURCE/'live-pool.tsv').open(),delimiter='\t'))
    raw={}
    for r in pool:
        r.update(asof=day,published=day,url='https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000922cons.xls',method='中证红利2026-12-03成分')
        code=r['code']
        _,data=data_for(code)
        bars=json.loads((CACHE/(code+'-price.json')).read_bytes())
        prices={x['date'][:10]:x for x in bars if '2026-08-01'<=x['date'][:10]<=day}
        raw[code]=(prices,*data[1:])
    metrics=prepare(raw)
    rows,selected=candidates(day,pool,raw,metrics)
    expected=['601928','601919','603565','603967','600757']
    assert [x['code'] for x in selected]==expected,[(x['code'],x['yield_pct']) for x in selected]
    signal_day='2026-12-02'
    thursday_rows,thursday_selected=candidates(signal_day,pool,raw,metrics)
    print('snapshot check:',[(x['code'],round(x['yield_pct'],2),100-20*i) for i,x in enumerate(selected)],flush=True)
    print('latest Thursday:',[(x['code'],round(x['yield_pct'],2)) for x in thursday_selected],flush=True)
    return dict(date=signal_day,tradeDate=day,poolDate=day,poolProxy=True,stocks=list(map(website_record,thursday_rows)),seeded=True),dict(date=day,stocks=list(map(website_record,rows)))

if __name__=='__main__':
    print(latest_seeds()[0]['tradeDate'])
    pool,raw,results,records,columns=compare()
    print(len(records),min(records),max(records))
    for k,result in results.items():
        print(k,stats(result),len(result.trades),getattr(result,'stop_exits',[])[:2])
