import { shiftDate, rankCandidates, scheduleFor, stepDays, FIRST_BAR, TARGET_WEIGHT } from './logic.js';

const poolUrl='https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000922cons.xls';
const quoteUrl='https://qt.gtimg.cn/q=';
const financeUrl='https://datacenter.eastmoney.com/securities/api/data/get';
const dividendUrl='https://datacenter-web.eastmoney.com/api/data/v1/get';
const CACHE='dividend-wednesday-v1';
let startingSignal=null;
const POOL_CACHE='dividend-index-pool-v1';

const compactDate = (text) => /^\d{8}/.test(text??'') ? text.slice(0,4)+'-'+text.slice(4,6)+'-'+text.slice(6,8) : null;
const numeric = (v) => v === '' || v == null || v === '-' || !Number.isFinite(Number(v)) ? null : Number(v);
const makeUrl = (base, params) => base+'?'+new URLSearchParams(params);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve,ms));
function currentCutoff(now) {
  const sh=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'});
  const parts=Object.fromEntries(sh.formatToParts(now).map(({type,value})=>[type,value]));
  const today=[parts.year,parts.month,parts.day].join('-');
  return {today,cutoff:Number(parts.hour)>=17?today:stepDays(today,-1)};
}
async function request(url, format='json', source='数据源') {
  let problem;
  for (let attempt=0;attempt<2;attempt++) {
    try {
      const response=await fetch(url,{signal:AbortSignal.timeout(8000),credentials:'omit'});
      if (!response.ok) throw new Error(String(response.status));
      if (format==='gbk') return new TextDecoder('gbk').decode(await response.arrayBuffer());
      return await response[format]();
    } catch(error) {
      problem=error;
      if (!attempt) await wait(350);
    }
  }
  throw new Error(source+'暂时不可用',{cause:problem});
}
function readXls(data) {
  const lib=globalThis.XLSX;
  if (!lib) throw new Error('成分股文件解析器尚未加载');
  if (data.byteLength<1024 || data.byteLength>1_000_000) throw new Error('成分文件大小异常');
  const work=lib.read(data,{type:'array'});
  const rows=lib.utils.sheet_to_json(work.Sheets[work.SheetNames[0]],{header:1,raw:false});
  const date=compactDate(rows[1]?.[0]);
  const stocks=rows.slice(1).filter((r)=>r[1]==='000922').map((r)=>({
    code:String(r[4]).padStart(6,'0'),
    name:r[5],
    market:r[7]?.includes('上海')?'sh':r[7]?.includes('深圳')?'sz':r[7]?.includes('北京')?'bj':null,
  }));
  if (!date || stocks.length!==100 || new Set(stocks.map((r)=>r.code)).size!==100 || stocks.some((r)=>!/^\d{6}$/.test(r.code)||!r.name||!r.market)) {
    throw new Error('成分文件校验未通过');
  }
  return {date,stocks};
}
function dailyBars(symbol,through) {
  return new Promise((resolve,reject)=>{
    const frame=document.createElement('iframe');
    frame.hidden=true;
    frame.title='行情数据';
    frame.setAttribute('sandbox','allow-scripts');
    frame.src='./quote-bridge.html?symbol='+encodeURIComponent(symbol);
    const finish=(rows)=>{
      clearTimeout(timeout);
      removeEventListener('message',onMessage);
      frame.remove();
      if (!Array.isArray(rows) || !rows.length || rows.length>70 || !rows.every((r)=>r && /^\d{4}-\d{2}-\d{2}$/.test(r.day))) {
        reject(new Error(symbol+' 日线暂时不可用'));
        return;
      }
      resolve(rows.filter((r)=>r.day<=through && Number(r.close)>0 && Number(r.volume)>0).sort((a,b)=>a.day.localeCompare(b.day)));
    };
    const onMessage=(event)=>{
      if (event.source===frame.contentWindow && event.origin==='null' && event.data?.symbol===symbol) finish(event.data.rows);
    };
    const timeout=setTimeout(()=>finish(null),8000);
    addEventListener('message',onMessage);
    document.body.append(frame);
  });
}
async function getQuotes(pool) {
  const responses=await limited(batches(pool,25),4,async (group)=>{
    return request(quoteUrl+group.map((r)=>r.market+r.code).join(','),'gbk','腾讯快照');
  });
  if (responses.some((r)=>r.error)) throw new Error('股票名称和交易状态暂不可用');
  const quotes=new Map();
  for (const response of responses) {
    for (const match of response.matchAll(/v_(?:sh|sz|bj)(\d{6})="([^"]*)"/g)) {
      quotes.set(match[1],match[2].split('~'));
    }
  }
  return quotes;
}
async function getShares(pool,date) {
  const yearStart=shiftDate(date,-12);
  const responses=await limited(batches(pool,15),4,async (group)=>{
    const body=await request(makeUrl(financeUrl,{
      type:'RPT_F10_EH_EQUITY',sty:'SECURITY_CODE,END_DATE,TOTAL_SHARES',
      filter:`(SECUCODE in (${quotedCodes(group,(r)=>r.code+'.'+r.market.toUpperCase())}))(END_DATE>='${yearStart}')(END_DATE<='${date}')`,
      p:1,ps:220,sr:-1,st:'END_DATE',source:'HSF10',client:'PC',
    }),'json','东方财富股本');
    if (!Array.isArray(body.result?.data) || body.result.pages>1) throw new Error('股本数据未完整返回');
    return body.result.data;
  });
  if (responses.some((r)=>r.error)) return new Map();
  const result=new Map();
  for (const r of responses.flat()) {
    if (!result.has(r.SECURITY_CODE)) result.set(r.SECURITY_CODE,numeric(r.TOTAL_SHARES));
  }
  return result;
}
function changes20(bars,events) {
  const distributions=new Map();
  for (const event of events?.values()??[]) {
    const list=distributions.get(event.ex)??[];
    list.push(event);
    distributions.set(event.ex,list);
  }
  const adjusted=[];
  for (const [i,bar] of bars.entries()) {
    const close=Number(bar.close);
    if (i===0) {adjusted.push(close);continue;}
    const prev=Number(bars[i-1].close);
    let reference=prev;
    for (const event of distributions.get(bar.day)??[]) reference=(reference-event.amount)/(1+event.bonus);
    adjusted.push(adjusted[i-1]*close/(reference>0?reference:prev));
  }
  return bars.map((bar,i)=>i>=20?adjusted[i]/adjusted[i-20]-1:null);
}
async function limited(items,count,work,onTick) {
  const out=new Array(items.length);
  let next=0,done=0;
  const run=async () => {
    while (next<items.length) {
      const i=next++;
      try {out[i]=await work(items[i]);} catch (err) {out[i]={error:err};}
      onTick?.(++done);
    }
  };
  await Promise.all(Array.from({length:Math.min(count,items.length)},run));
  return out;
}
async function getMarketDates(cutoff,today) {
  const bars=await dailyBars('sh000001',cutoff);
  const start=[FIRST_BAR,stepDays(cutoff,-25)].sort().at(-1);
  const schedule=scheduleFor(bars.map((r)=>r.day).filter((day)=>day>=start),cutoff,today);
  if (!schedule || schedule.asOf<stepDays(cutoff,-12)) throw new Error('无法确认最近的交易日及调仓日');
  return schedule;
}
function poolCache(readonlyPool) {
  let past=[];
  try {
    past=JSON.parse(localStorage.getItem(POOL_CACHE))??[];
    if (!Array.isArray(past)) past=[];
    past=[readonlyPool,...past.filter((x)=>x?.date!==readonlyPool.date)].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,12);
    localStorage.setItem(POOL_CACHE,JSON.stringify(past));
  } catch { /* a browser can disallow storage */ }
  return [readonlyPool,...past.filter((x)=>x?.date!==readonlyPool.date)].filter((x)=>x?.stocks?.length===100);
}
function batches(items,size=16) {
  return Array.from({length:Math.ceil(items.length/size)},(_,i)=>items.slice(i*size,(i+1)*size));
}
function quotedCodes(rows,toCode=(row)=>row.code) {return rows.map((row)=>'"'+toCode(row)+'"').join(',');}
async function getDividends(pool,date) {
  const yearStart=(Number(date.slice(0,4))-2)+'-01-01';
  const groups=batches(pool,20);
  const responses=await limited(groups,4,async (group) => {
    const params={
      reportName:'RPT_SHAREBONUS_DET',
      columns:'SECURITY_CODE,REPORT_DATE,PRETAX_BONUS_RMB,BONUS_IT_RATIO,BONUS_RATIO,IT_RATIO,EX_DIVIDEND_DATE,ASSIGN_PROGRESS',
      filter:`(SECURITY_CODE in (${quotedCodes(group)}))(REPORT_DATE>='${yearStart}')(EX_DIVIDEND_DATE<='${date}')`,
      pageSize:150,
    };
    const body=await request(makeUrl(dividendUrl,params),'json','东方财富分红');
    if (body.code===9201 || String(body.code)==='9201') return [];
    if (!Array.isArray(body.result?.data) || body.result.pages>1) throw new Error('分红数据未完整返回');
    return body.result.data;
  });
  if (responses.some((x)=>x.error)) throw new Error('分红批次未完整返回');
  const result=new Map();
  for (const row of responses.flat()) {
    const ex=row.EX_DIVIDEND_DATE?.slice(0,10);
    if (row.ASSIGN_PROGRESS!=='实施分配' || !row.REPORT_DATE || !(ex>=yearStart && ex<=date)) continue;
    const year=row.REPORT_DATE.slice(0,4);
    const entries=result.get(row.SECURITY_CODE)??new Map();
    const amount=Number(row.PRETAX_BONUS_RMB??0)/10;
    const bonus=Number(row.BONUS_IT_RATIO??(Number(row.BONUS_RATIO??0)+Number(row.IT_RATIO??0)))/10;
    entries.set([ex,year,amount,bonus].join(','),{ex,year,amount,bonus});
    result.set(row.SECURITY_CODE,entries);
  }
  return result;
}
async function getFinances(pool,date) {
  const responses=await limited(batches(pool,15),4,async (group) => {
    const yearStart=shiftDate(date,-24);
    const data=await request(makeUrl(financeUrl,{
      type:'RPT_F10_FINANCE_MAINFINADATA',
      sty:'SECURITY_CODE,REPORT_DATE,NOTICE_DATE,PARENTNETPROFIT,KCFJCXSYJLR,DJD_DEDUCTDPNP_YOY',
      filter:`(SECUCODE in (${quotedCodes(group,(r)=>r.code+'.'+r.market.toUpperCase())}))(REPORT_DATE>='${yearStart}')`,
      p:1,ps:180,sr:-1,st:'REPORT_DATE',source:'HSF10',client:'PC',v:'1',
    }),'json','东方财富财报');
    if (!Array.isArray(data.result?.data) || data.result.pages>1) throw new Error('财报数据未完整返回');
    return data.result.data;
  });
  if (responses.some((x)=>x.error)) throw new Error('财报批次未完整返回');
  const result=new Map();
  for (const row of responses.flat()) {
    if (!row.NOTICE_DATE || row.NOTICE_DATE.slice(0,10)>date) continue;
    const rows=result.get(row.SECURITY_CODE)??new Map();
    rows.set(row.REPORT_DATE.slice(0,10),row);
    result.set(row.SECURITY_CODE,rows);
  }
  return result;
}
function reportedFinancials(fin) {
  if (!fin?.size) return {growth:null,earnings:null};
  const recent=[...fin.keys()].sort().at(-1),row=fin.get(recent);
  const year=Number(recent.slice(0,4)),part=recent.slice(4);
  const old=fin.get((year-1)+part), oldAnnual=fin.get((year-1)+'-12-31');
  const net=numeric(row.PARENTNETPROFIT),ytd=numeric(old?.PARENTNETPROFIT),annual=numeric(oldAnnual?.PARENTNETPROFIT);
  const earnings=part==='-12-31'?net:[net,ytd,annual].every(Number.isFinite)?net+annual-ytd:null;
  const before={'-03-31':null,'-06-30':'-03-31','-09-30':'-06-30','-12-31':'-09-30'}[part];
  const oldBefore=before?numeric(fin.get((year-1)+before)?.KCFJCXSYJLR):0;
  const newBefore=before?numeric(fin.get(year+before)?.KCFJCXSYJLR):0;
  const oldYtd=numeric(old?.KCFJCXSYJLR),newYtd=numeric(row.KCFJCXSYJLR);
  const base=[oldYtd,oldBefore].every(Number.isFinite)?oldYtd-oldBefore:null;
  const actual=[newYtd,newBefore].every(Number.isFinite)?newYtd-newBefore:null;
  return {base,earnings,growth:base>0 && actual!=null?actual/base-1:null};
}
function getYield(events,close,year) {
  let amount=0,split=1;
  for (const e of [...(events?.values()??[])].sort((a,b)=>b.ex.localeCompare(a.ex))) {
    if (e.year===year) amount+=e.amount/split;
    split*=1+e.bonus;
  }
  return 100*amount/close;
}
async function getTradeMetrics(member,date,quotes,events,shares) {
  const tick=quotes.get(member.code)??[];
  const name=tick[1]??member.name;
  if (member.code.startsWith('688') || member.code.startsWith('689')) return {...member,reason:'科创板',passed:false};
  if (/ST/i.test(name)) return {...member,name,reason:'ST',passed:false};
  const bars=await dailyBars(member.market+member.code,date);
  const last=bars.at(-1);
  if (last?.day!==date) return {...member,name,reason:'信号日无成交',passed:false};
  const volume=bars.length>=5?bars.slice(-5).reduce((sum,row)=>sum+Number(row.volume),0)/5:null;
  const price=Number(last.close);
  const latestShares=numeric(tick[73]);
  const shareCount=shares.get(member.code)??latestShares;
  const cap=shareCount?shareCount*price/1e8:null;
  const change=changes20(bars,events).at(-1);
  const reasons=[];
  if (volume!=null && volume<=3_000_000) reasons.push('近5日均量');
  if (change!=null && !(change>-.17 && change<.20)) reasons.push('20 日涨跌');
  const ready=change!=null && cap>0 && volume>0;
  if (!ready) reasons.push('行情指标不全');
  return {...member,name,price,volume,cap,change,reasons,ready,reason:reasons.join(' · '),passed:false};
}
function addFinance(stock,finance,events) {
  if (!stock.ready) return stock;
  const {base,earnings,growth}=reportedFinancials(finance);
  const fiscalYear=[...(finance?.keys()??[])].filter((day)=>day.endsWith('-12-31')).sort().at(-1)?.slice(0,4);
  const divYield=fiscalYear ? getYield(events,stock.price,fiscalYear) : null;
  const pe=earnings ? stock.cap*1e8/earnings : null;
  const reasons=[...stock.reasons];
  if (growth==null) reasons.push(base!=null&&base<=0?'扣非同比基数':'扣非同比数据缺失');
  else if (growth<=.10) reasons.push('单季扣非同比');
  if (pe==null) reasons.push('市盈率数据缺失');
  else if (!(pe>0 && pe<21)) reasons.push('市盈率');
  if (divYield==null) reasons.push('财年股息率数据缺失');
  else if (divYield<=4.9) reasons.push('股息率');
  return {...stock,pe,growth,yield:divYield,fiscalYear,reason:reasons.join(' · '),passed:reasons.length===0};
}
function readCache() {
  try {
    const data=JSON.parse(localStorage.getItem(CACHE));
    return data?.stocks?.length===100 && /^\d{4}-\d{2}-\d{2}$/.test(data.date)?data:null;
  } catch {return null;}
}
function storeCache(data) {
  try {localStorage.setItem(CACHE,JSON.stringify(data));} catch { /* a browser can disallow storage */ }
}
async function withRisk(signal,schedule) {
  if (schedule.provisional) return {...signal,schedule,exits:[]};
  const {winners}=rankCandidates(signal.stocks,'fit');
  try {
    const dividends=await getDividends(winners,schedule.asOf);
    const results=await limited(winners,5,async (stock)=>{
      const symbol=(stock.market??(stock.code.startsWith('6')?'sh':stock.code.startsWith('9')?'bj':'sz'))+stock.code;
      const bars=await dailyBars(symbol,schedule.asOf);
      const changes=changes20(bars,dividends.get(stock.code));
      for (let i=20;i<bars.length;i++) {
        if (bars[i].day<schedule.tradeDate) continue;
        const change=changes[i];
        if (change>.20 || change<-.17) return {code:stock.code,date:bars[i].day,change,reason:change>.20?'止盈':'止损'};
      }
      return null;
    });
    return {...signal,schedule,exits:results.filter((x)=>x && !x.error),riskIncomplete:results.some((x)=>x?.error)};
  } catch {
    return {...signal,schedule,exits:[],riskIncomplete:true};
  }
}
export async function latestSignal(progress=()=>{},force=false,now=new Date()) {
  const {cutoff,today}=currentCutoff(now);
  const schedule=await getMarketDates(cutoff,today);
  const date=schedule.signalDate;
  const cached=readCache()??startingSignal;
  if (cached?.date===date && cached.tradeDate===schedule.tradeDate && !force) return withRisk(cached,schedule);
  const latest=await request(poolUrl,'arrayBuffer','中证指数成分').then(readXls);
  const archived=poolCache(latest).filter((p)=>p.date<=date && p.date>=stepDays(date,-12)).sort((a,b)=>b.date.localeCompare(a.date))[0];
  const pool=archived??latest;
  if (pool.date<stepDays(date,-12) || pool.date>stepDays(date,12)) throw new Error('成分文件日期与信号日相隔过长');
  progress('核对 '+date+' 信号日的成分股与年度现金分红…');
  const [dividends,quotes,finances,shares]=await Promise.all([
    getDividends(pool.stocks,date),getQuotes(pool.stocks),getFinances(pool.stocks,date),getShares(pool.stocks,date),
  ]);
  const market=await limited(pool.stocks,10,(r)=>getTradeMetrics(r,date,quotes,dividends.get(r.code),shares),(n)=>{
    if (n%10===0 || n===pool.stocks.length) progress('检查信号日收盘行情 '+n+' / '+pool.stocks.length);
  });
  const errors=market.flatMap((r,i)=>r.error?[pool.stocks[i].code+' '+r.error.message]:[]);
  if (errors.length) throw new Error(errors.length+' 只股票行情无法核验（'+errors[0]+'）');
  const stocks=market.map((r)=>addFinance(r,finances.get(r.code),dividends.get(r.code)));
  const result={date,tradeDate:schedule.tradeDate,poolDate:pool.date,poolProxy:pool.date!==date,stocks,updated:now.getTime()};
  storeCache(result);
  return withRisk(result,schedule);
}
export function wireLive(handle) {
  const strip=document.querySelector('#live-status');
  const status=strip.querySelector('[role=status]');
  const button=strip.querySelector('button');
  let running=false;
  const refresh=async (force=false) => {
    if (running) return;
    running=true;
    button.disabled=true;
    status.textContent='正在检查周三调仓日历…';
    strip.dataset.state='working';
    try {
      const signal=await latestSignal((s)=>{status.textContent=s;},force);
      const {winners}=rankCandidates(signal.stocks,'fit');
      handle(signal);
      strip.dataset.state='ready';
      const count=winners.length-signal.exits.length;
      const cash=Math.round(100*(1-count*TARGET_WEIGHT));
      status.textContent=signal.tradeDate+' 周三调仓'+(signal.schedule.provisional?'（待开市确认）':'')+' · '+signal.date+' 收盘信号 · '+count+' 只目标股 · 目标留现 '+cash+'%'+(signal.exits.length?' · '+signal.exits.length+' 只触发退出':'')+(signal.riskIncomplete?' · 部分退出监测暂不可用':'')+(signal.poolProxy?' · 成分代理 '+signal.poolDate:'');
    } catch (error) {
      const cache=readCache()??startingSignal;
      if (cache) handle({...cache,cached:true});
      strip.dataset.state='error';
      status.textContent='本次未生成新信号。'+error.message+(cache?'。当前显示 '+cache.date+' 缓存。':'。仍可查看截图和历史数据。');
    } finally {
      running=false;
      button.disabled=false;
    }
  };
  button.addEventListener('click',()=>refresh(true));
  fetch('./initial-signal.json').then((response)=>response.ok?response.json():null).then((seed)=>{
    if (seed?.tradeDate && seed?.stocks?.length===100) startingSignal=seed;
  }).catch(()=>{}).finally(()=>refresh());
}

