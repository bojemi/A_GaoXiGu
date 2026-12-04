from bisect import bisect_right
from collections import defaultdict
from dataclasses import dataclass
from datetime import date
from decimal import Decimal, ROUND_HALF_UP
from math import floor
from pathlib import Path
import json

import pandas as pd

from screen import DAYS, SIGNALS, ROOT, START, END, MODELS, verify_screenshot, analyze, load_data, read_pool

INITIAL=1_000_000
YEAR_ENDS=[max(d for d in DAYS if d<=f'{y}-12-02') for y in range(2016,2027)]
def annual_after(date_str):
    return (pd.Timestamp(date_str)+pd.DateOffset(years=1)).strftime('%Y-%m-%d')
def month_after(date_str):
    return (pd.Timestamp(date_str)+pd.DateOffset(months=1)).strftime('%Y-%m-%d')
def tax_rate(bought,sold):
    return 0 if sold>annual_after(bought) else .1 if sold>month_after(bought) else .2
def fee(day,side,value,code):
    commission=max(value*.0003,5)
    slippage=value*.0005
    pre2022=.000025 if code.startswith(('8','9','4')) else .00002
    transfer=value*(.00001 if day>='2022-04-29' else pre2022)
    stamp=value*(.0005 if day>='2023-08-28' else .001) if side=='卖出' else 0
    return commission+slippage+transfer+stamp
@dataclass
class Lot:
    buy: str
    quantity: int
    tax_base: float=0.0
    @property
    def anniversary(self):
        return annual_after(self.buy)
@dataclass
class Order:
    signal: str
    target: float

class Market:
    def __init__(self,raw):
        self.data=raw
        self.price={c:v[0] for c,v in raw.items()}
        self.dates={c:sorted(p) for c,p in self.price.items()}
        self.events_record=defaultdict(list)
        self.events_pay=defaultdict(list)
        for code,(_,_,_,events) in raw.items():
            for e in events:
                if START<=e.record<=END:
                    self.events_record[e.record].append((code,e))
                if START<=e.ex<=END:
                    self.events_pay[e.ex].append((code,e))
    def last(self,code,day,skip_day=False):
        dates=self.dates[code]
        i=bisect_right(dates,day)-1
        if i>=0 and skip_day and dates[i]==day: i-=1
        if i<0: raise ValueError((code,day,'no price to mark'))
        return self.price[code][dates[i]]['close']
    def executable(self,code,day):
        bar=self.price[code].get(day)
        if not bar or not bar['volume']: return False
        try:
            reference=bar.get('prevclose') or self.last(code,day,True)
        except ValueError:
            return False
        rate=.10
        if code.startswith(('3','688','689')) and day>='2020-08-24':
            rate=.20
        if code.startswith(('4','8','9')):
            rate=.30
        d=lambda k: float(Decimal(str(k)).quantize(Decimal('.01'),rounding=ROUND_HALF_UP))
        return d(reference*(1-rate)) < bar['close'] < d(reference*(1+rate))

class Portfolio:
    def __init__(self,market,hold_to_maturity=True,with_tax=True,max_positions=10):
        self.market=market
        self.require_maturity=hold_to_maturity
        self.with_tax=with_tax
        self.max_positions=max_positions
        self.positions=defaultdict(list)
        self.orders={}
        self.entitlements={}
        self.trades=[]
        self.dividends=[]
        self.records=[]
        self.rounds=[]
        self.cash=INITIAL
        self.total_tax=0.
        self.total_fees=0.
        self.total_div=0.
        self.pending_rebalances=[]
    def qty(self,code):
        return sum(l.quantity for l in self.positions[code])
    def equity(self,day):
        return sum(self.market.last(code,day)*self.qty(code) for code,lots in self.positions.items() if lots)
    def build_order(self,day,selected,nav,same_weight=True):
        self.pending_rebalances.extend((day,code,x.signal) for code,x in self.orders.items())
        names=list(dict.fromkeys([*selected,*[c for c,lots in self.positions.items() if lots]]))
        self.orders={code:Order(day,nav/self.max_positions if code in selected else 0.) for code in names}
        self.rounds.append([day,len(selected),','.join(selected),nav])
    def allot(self,day,code,px,target):
        lots=100*floor(target/px/100)
        while lots>0 and lots*px+fee(day,'买入',lots*px,code)>self.cash:
            lots-=100
        return lots
    def buy(self,day,code,px,num,signal):
        amount=num*px
        costs=fee(day,'买入',amount,code)
        self.cash-=amount+costs
        self.positions[code].append(Lot(day,num))
        self.total_fees+=costs
        self.trades.append([day,signal,code,'买入',num,px,amount,costs,0,None,None])
    def sell(self,day,code,px,demand,signal):
        filled=0
        for lot in list(self.positions[code]):
            if self.require_maturity and day<=lot.anniversary:
                break
            quantity=min(lot.quantity,demand-filled)
            if not quantity: break
            portion=quantity/lot.quantity
            tax_base=lot.tax_base*portion
            tax=tax_base*tax_rate(lot.buy,day) if self.with_tax else 0.
            lot.tax_base-=tax_base
            lot.quantity-=quantity
            filled+=quantity
            self.trades.append([day,signal,code,'卖出',quantity,px,quantity*px,0,tax,lot.buy,tax_base])
            self.total_tax+=tax
            self.cash+=quantity*px-tax
            if lot.quantity==0:
                self.positions[code].remove(lot)
        if filled:
            costs=fee(day,'卖出',px*filled,code)
            self.trades[-1][7]=costs
            self.total_fees+=costs
            self.cash-=costs
        return filled
    def execute(self,day):
        sales=[]
        buys=[]
        for code,order in self.orders.items():
            if not self.market.executable(code,day):
                continue
            px=self.market.price[code][day]['close']
            current=self.qty(code)
            target=100*floor(order.target/px/100)
            if order.target and abs(order.target-current*px)<100*px:
                sales.append((code,order,px,0))
            elif current>target:
                request=current if target==0 else 100*floor((current-target)/100)
                if request:
                    sales.append((code,order,px,request))
            elif current<target:
                buys.append((code,order,px,100*floor((target-current)/100)))
            else:
                sales.append((code,order,px,0))
        for code,order,px,need in sales:
            if not need or self.sell(day,code,px,need,order.signal)==need:
                del self.orders[code]
        for code,order,px,need in buys:
            if not self.positions[code] and sum(bool(lots) for lots in self.positions.values()) >= self.max_positions:
                continue
            if not need:
                del self.orders[code]
                continue
            amount=self.allot(day,code,px,need*px+1e-7)
            if amount:
                self.buy(day,code,px,amount,order.signal)
            if amount==need:
                del self.orders[code]
    def payments(self,day):
        for code,event in self.market.events_pay[day]:
            for lot,shares in self.entitlements.pop((code,event),[]):
                # A shares normally become ex the next session after record date.
                # Pay before orders so the existing lots receive their entitlements.
                amount=event.cash*shares
                new_shares=floor(shares*event.bonus+.5)
                tax_basis=amount+shares*event.taxable_bonus
                self.cash+=amount
                self.total_div+=amount
                lot.tax_base+=tax_basis
                lot.quantity+=new_shares
                self.dividends.append([day,event.record,code,lot.buy,shares,event.cash,amount,new_shares,tax_basis])
    def capture(self,day):
        for code,event in self.market.events_record[day]:
            self.entitlements[code,event]=[(lot,lot.quantity) for lot in self.positions.get(code,[])]
    def terminal(self,day):
        liquidation_fee=sum(fee(day,'卖出',self.market.last(code,day)*self.qty(code),code) for code,v in self.positions.items() if v)
        liquidation_tax=sum(lot.tax_base*tax_rate(lot.buy,day) for v in self.positions.values() for lot in v) if self.with_tax else 0
        return liquidation_fee,liquidation_tax
    def run(self,rankings,buy_hold=False):
        for d in DAYS:
            self.payments(d)
            if self.orders: self.execute(d)
            self.capture(d)
            equity=self.equity(d)
            nav=equity+self.cash
            assert self.cash>=-.0001 and nav>=0
            assert sum(bool(lots) for lots in self.positions.values()) <= self.max_positions
            self.records.append([d,nav,self.cash,equity,self.total_div,self.total_tax,self.total_fees,len([x for x in self.positions.values() if x])])
            if d in rankings and (not buy_hold or d==START):
                self.build_order(d,rankings[d],nav)
        self.liq_fee,self.liq_tax=self.terminal(END)
        return self

def results(raw,pool):
    factors,picks=analyze(raw,pool)
    market=Market(raw)
    main='截图拟合主公式'
    runs={k:Portfolio(market).run(rank) for k,rank in picks.items()}
    runs['允许周年前卖出']=Portfolio(market,hold_to_maturity=False).run(picks[main])
    runs['同一初始篮子持有']=Portfolio(market).run(picks[main],buy_hold=True)
    return runs,factors,picks

def annual_series(book):
    nav=pd.Series({r[0]:r[1]/INITIAL for r in book.records})
    nav.index=pd.to_datetime(nav.index)
    return nav.loc[YEAR_ENDS].pct_change().iloc[1:]

def stats(book):
    n=pd.Series({r[0]:r[1]/INITIAL for r in book.records})
    d=n/n.cummax()-1
    last=n.iloc[-1]
    return [last*INITIAL,last-1,last**.1-1,d.min(),int(annual_series(book).gt(0).sum()),
            book.total_div,book.total_tax,book.total_fees,book.liq_tax,book.liq_fee,
            float(pd.DataFrame(book.records)[2].div(pd.DataFrame(book.records)[1]).mean()),
            sum(r[6] for r in book.trades if r[3]=='卖出')/INITIAL]

if __name__=='__main__':
    p=read_pool()
    raw=load_data({r['code'] for r in p})
    runs,factors,picks=results(raw,p)
    for k,book in runs.items():
        print(k,stats(book),annual_series(book).round(6).tolist())
        print('rounds',book.rounds)
        print('active massive abs moves',[(a,b) for a,b in zip(book.records[:-1],book.records[1:]) if abs(b[1]/a[1]-1)>.10])
        print('delayed orders',len(book.pending_rebalances),'unexecuted remaining',[(c,v.signal) for c,v in book.orders.items()])
        for code in {r[2] for r in book.trades}:
            if market_end:=max(raw[code][0],default=''):
                if market_end<END:
                    print('price expires',code,market_end,'end positions',book.qty(code))
    assert all(r[8]==0 for r in runs['截图拟合主公式'].trades)
    assert all(r[8]==0 or r[9] is not None for b in runs.values() for r in b.trades)
