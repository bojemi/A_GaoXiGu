export const formatNum = (value,digits=2) => Number.isFinite(value) ? Number(value).toLocaleString('zh-CN',{minimumFractionDigits:digits,maximumFractionDigits:digits}) : '—';
export const formatPct = (value,plus=false) => Number.isFinite(value) ? (plus&&value>0?'+':'')+formatNum(value*100)+'%' : '—';

export const HOLDING_COUNT = 5;
export const ROTATION_DAYS = 5;
export const FIRST_SIGNAL = '2026-12-03';

export function scheduleFor(days, anchor=FIRST_SIGNAL) {
  const dates=[...new Set(days)].filter((date)=>date>=anchor).sort();
  if (dates[0]!==anchor) return null;
  const elapsed=dates.length-1;
  const since=elapsed%ROTATION_DAYS;
  return {signalDate:dates[elapsed-since],asOf:dates[elapsed],since,remaining:ROTATION_DAYS-since};
}

export function rankCandidates(rows,model) {
  const raw = (r) => model === 'yield' ? r.yield : Number.isFinite(r.raw) ? r.raw : [r.yield,r.pe,r.cap].every(Number.isFinite) ? r.yield-.005*r.pe-.0001*r.cap : null;
  const ranked = rows.map((item) => ({...item,ranking:raw(item),score:null})).sort((a,b) => {
    const shortfall=(a.failedCount??(a.passed?0:Infinity))-(b.failedCount??(b.passed?0:Infinity));
    return shortfall || (b.ranking??-Infinity)-(a.ranking??-Infinity) || a.code.localeCompare(b.code);
  });
  const winners=ranked.filter((r)=>(r.passed||r.candidate) && Number.isFinite(r.ranking)).slice(0,HOLDING_COUNT);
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
