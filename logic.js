export const formatNum = (value,digits=2) => Number.isFinite(value) ? Number(value).toLocaleString('zh-CN',{minimumFractionDigits:digits,maximumFractionDigits:digits}) : '—';
export const formatPct = (value,plus=false) => Number.isFinite(value) ? (plus&&value>0?'+':'')+formatNum(value*100)+'%' : '—';

export const HOLDING_COUNT = 5;
export const TARGET_WEIGHT = 1/HOLDING_COUNT;
export const FIRST_BAR = '2026-11-24';

export function stepDays(day,n) {
  return new Date(Date.parse(day+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
}
const REBALANCE_WEEKDAY = 4;
const weekday=(date)=>new Date(date+'T00:00:00Z').getUTCDay();

export function scheduleFor(days, cutoff, today) {
  const dates=[...new Set(days)].filter((d)=>d<=cutoff).sort();
  const asOf=dates.at(-1);
  if (!asOf) return null;
  const tomorrow=stepDays(cutoff,1);
  if (weekday(tomorrow)===REBALANCE_WEEKDAY && days.includes(tomorrow) && today>=cutoff && today<=tomorrow && asOf>=stepDays(cutoff,-5)) {
    return {tradeDate:tomorrow,signalDate:asOf,asOf,provisional:true};
  }
  const index=dates.findLastIndex((date)=>weekday(date)===REBALANCE_WEEKDAY);
  if (index<1) return null;
  return {tradeDate:dates[index],signalDate:dates[index-1],asOf,provisional:false};
}

export function rankCandidates(rows,model) {
  const raw = (r) => model === 'yield' ? r.yield : Number.isFinite(r.raw) ? r.raw : [r.yield,r.pe,r.cap].every(Number.isFinite) ? r.yield-.005*r.pe-.0001*r.cap : null;
  const ranked = rows.map((item) => ({...item,ranking:raw(item),score:null})).sort((a,b) => {
    return Number(Boolean(b.passed))-Number(Boolean(a.passed)) || (b.ranking??-Infinity)-(a.ranking??-Infinity) || a.code.localeCompare(b.code);
  });
  const winners=ranked.filter((r)=>r.passed && Number.isFinite(r.ranking)).slice(0,HOLDING_COUNT);
  for (const [index,stock] of winners.entries()) stock.score=100*(winners.length-index)/winners.length;
  return {winners,ranked};
}

export function parseHoldings(text,directory) {
  const byCode=new Map(directory.map((row)=>[row.code,row]));
  const byName=new Map(directory.map((row)=>[row.name,row]));
  const found=new Map();
  for (const token of text.split(/[\s,，、;；]+/u).filter(Boolean)) {
    const code=token.match(/^(?:sh|sz|bj)?(\d{6})(?:\.(?:sh|sz|bj))?$/i)?.[1];
    const stock=(code&&byCode.get(code))??byName.get(token)??{code,name:token};
    const key=stock.code??stock.name;
    if (!found.has(key)) found.set(key,stock);
  }
  return [...found.values()];
}

export function shiftDate(value,months) {
  const [year,month,day]=value.split('-').map(Number);
  const last=new Date(Date.UTC(year,month+months,0)).getUTCDate();
  return new Date(Date.UTC(year,month-1+months,Math.min(last,day))).toISOString().slice(0,10);
}
export function taxFor(buy,sell,cash) {
  if (!buy || !sell || sell<=buy || !Number.isFinite(cash) || cash<0) return null;
  const rate=sell>shiftDate(buy,12)?0:sell>shiftDate(buy,1)?.1:.2;
  const tax=Math.round(cash*rate*100)/100;
  return {rate,tax,net:Math.round((cash-tax)*100)/100};
}
