import { shiftDate, rankCandidates } from './logic.js';

const poolUrl='https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000922cons.xls';
const quotesUrl='https://web.ifzq.gtimg.cn/appstock/app/fqkline/get';
const financeUrl='https://datacenter.eastmoney.com/securities/api/data/get';
const dividendUrl='https://datacenter-web.eastmoney.com/api/data/v1/get';
const CACHE='dividend-close-v1';

const iso = (day) => day.toISOString().slice(0,10);
const compactDate = (text) => /^\d{8}/.test(text??'') ? text.slice(0,4)+'-'+text.slice(4,6)+'-'+text.slice(6,8) : null;
const numeric = (v) => v === '' || v == null || v === '-' || !Number.isFinite(Number(v)) ? null : Number(v);
const makeUrl = (base, params) => base+'?'+new URLSearchParams(params);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve,ms));
const stepDays = (day,n) => iso(new Date(Date.parse(day+'T00:00:00Z')+n*86400000));
function currentCutoff(now) {
  const sh=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'});
  const parts=Object.fromEntries(sh.formatToParts(now).map(({type,value})=>[type,value]));
  const today=[parts.year,parts.month,parts.day].join('-');
  return Number(parts.hour)>=17?today:stepDays(today,-1);
}
async function request(url, format='json', source='数据源') {
  let problem;
  for (let attempt=0;attempt<2;attempt++) {
    try {
      const response=await fetch(url,{signal:AbortSignal.timeout(8000),credentials:'omit'});
      if (!response.ok) throw new Error(String(response.status));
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
async function quote(symbol,cutoff,adjusted=true,days=75) {
  const data=await request(makeUrl(quotesUrl,{param:[symbol,'day',stepDays(cutoff,-days),cutoff,60,adjusted?'qfq':''].join(',')}),'json','腾讯行情');
  const block=data?.data?.[symbol];
  const bars=(adjusted?block?.qfqday??block?.day:block?.day)?.filter((row)=>row[0]<=cutoff);
  return {bars:bars??[],tick:block?.qt?.[symbol]??[]};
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
function batches(items,size=16) {
  return Array.from({length:Math.ceil(items.length/size)},(_,i)=>items.slice(i*size,(i+1)*size));
}
function quotedCodes(rows,toCode=(row)=>row.code) {return rows.map((row)=>'"'+toCode(row)+'"').join(',');}
async function getDividends(pool,date) {
  const yearStart=shiftDate(date,-12);
  const groups=batches(pool,20);
  const responses=await limited(groups,4,async (group) => {
    const params={
      reportName:'RPT_SHAREBONUS_DET',
      columns:'SECURITY_CODE,PRETAX_BONUS_RMB,BONUS_IT_RATIO,BONUS_RATIO,IT_RATIO,EX_DIVIDEND_DATE,ASSIGN_PROGRESS',
      filter:`(SECURITY_CODE in (${quotedCodes(group)}))(EX_DIVIDEND_DATE>='${yearStart}')(EX_DIVIDEND_DATE<='${date}')`,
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
    if (row.ASSIGN_PROGRESS!=='实施分配' || !(ex>yearStart && ex<=date)) continue;
    const entries=result.get(row.SECURITY_CODE)??new Map();
    const amount=Number(row.PRETAX_BONUS_RMB??0)/10;
    const bonus=Number(row.BONUS_IT_RATIO??(Number(row.BONUS_RATIO??0)+Number(row.IT_RATIO??0)))/10;
    entries.set([ex,amount,bonus].join(','),{ex,amount,bonus});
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
function getYield(events,close) {
  let amount=0,split=1;
  for (const e of [...(events?.values()??[])].sort((a,b)=>b.ex.localeCompare(a.ex))) {
    amount+=e.amount/split;
    split*=1+e.bonus;
  }
  return 100*amount/close;
}
async function getTradeMetrics(member,date,events) {
  if (member.code.startsWith('688') || member.code.startsWith('689')) return {...member,reason:'科创板',passed:false};
  const symbol=member.market+member.code;
  const {bars,tick}=await quote(symbol,date);
  const last=bars.at(-1);
  if (last?.[0]!==date) {
    if (last || tick[40]==='S') return {...member,reason:'信号日无成交',passed:false};
    throw new Error(member.code+' 无法核验交易状态');
  }
  const name=tick[1]??member.name;
  if (/ST/i.test(name)) return {...member,name,reason:'ST',passed:false};
  const volume=Number(last[5])*100;
  const isMatching=compactDate(tick[30])===date;
  const raw=isMatching?numeric(tick[3]):numeric((await quote(symbol,date,false,20)).bars.at(-1)?.[2]);
  const price=raw??(isMatching?numeric(last[2]):null);
  if (!price || !Number.isFinite(volume)) throw new Error(member.code+' 缺少收盘价或成交量');
  const shares=numeric(tick[73]), cap=isMatching?numeric(tick[45])??(shares?shares*price/1e8:null):shares?shares*price/1e8:null;
  const change=bars.length>=21?Number(last[2])/Number(bars.at(-21)[2])-1:null;
  const divYield=getYield(events,price);
  const reasons=[];
  if (volume<=3_000_000) reasons.push('成交量');
  if (divYield<=4.9) reasons.push('股息率');
  if (change!=null && !(change>-.17 && change<.20)) reasons.push('20 日涨跌');
  if (!reasons.length && (change==null || cap==null)) throw new Error(member.code+' 缺少复权行情或股本');
  return {...member,name,price,volume,cap,change,yield:divYield,reason:reasons.join(' · '),passed:false};
}
function addFinance(stock,finance) {
  if (stock.reason) return stock;
  const {base,earnings,growth}=reportedFinancials(finance);
  if (growth==null && !(base!=null && base<=0)) throw new Error(stock.code+' 缺少可核对的单季财报');
  if (earnings==null) throw new Error(stock.code+' 缺少滚动利润');
  const pe=earnings>0?stock.cap*1e8/earnings:null;
  const reasons=[];
  if (!(earnings>0 && pe<21)) reasons.push('市盈率');
  if (!(growth>.10)) reasons.push(base!=null&&base<=0?'扣非同比基数':'单季扣非同比');
  return {...stock,pe,growth,reason:reasons.join(' · '),passed:reasons.length===0};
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
export async function latestSignal(progress=()=>{},force=false,now=new Date()) {
  const limit=currentCutoff(now);
  const [index,pool]=await Promise.all([
    quote('sh000001',limit,false,35),request(poolUrl,'arrayBuffer','中证指数成分').then(readXls)
  ]);
  const date=index.bars.at(-1)?.[0];
  if (!date || date<stepDays(limit,-12)) throw new Error('无法确认最近的交易日');
  if (pool.date<stepDays(date,-12) || pool.date>stepDays(date,10)) throw new Error('成分文件日期与信号日相隔过长');
  const cached=readCache();
  if (!force && cached?.date===date && cached.poolDate===pool.date && now.getTime()-cached.updated<6*3600000) return cached;
  progress('核对 '+date+' 日的成分股与现金分红…');
  const dividends=await getDividends(pool.stocks,date);
  const market=await limited(pool.stocks,7,(r)=>getTradeMetrics(r,date,dividends.get(r.code)),(n)=>{
    if (n%10===0 || n===pool.stocks.length) progress('检查收盘行情 '+n+' / '+pool.stocks.length);
  });
  const errors=market.flatMap((r,i)=>r.error?[pool.stocks[i].code+' '+r.error.message]:[]);
  if (errors.length) throw new Error(errors.length+' 只股票行情无法核验（'+errors[0]+'）');
  progress('核对通过行情初筛股票的财报…');
  const finances=await getFinances(market.filter((r)=>!r.reason),date);
  const stocks=market.map((r)=>addFinance(r,finances.get(r.code)));
  const result={date,poolDate:pool.date,stocks,updated:now.getTime()};
  storeCache(result);
  return result;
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
    status.textContent='正在检查最近收盘行情…';
    strip.dataset.state='working';
    try {
      const signal=await latestSignal((s)=>{status.textContent=s;},force);
      const {winners}=rankCandidates(signal.stocks,'fit');
      handle(signal);
      strip.dataset.state='ready';
      status.textContent=signal.date+' 收盘已更新 · 成分文件 '+signal.poolDate+' · '+winners.length+' 只入选';
    } catch (error) {
      const cache=readCache();
      if (cache) handle({...cache,cached:true});
      strip.dataset.state='error';
      status.textContent='本次未生成新信号。'+error.message+(cache?'。当前显示 '+cache.date+' 缓存。':'。仍可查看截图和历史数据。');
    } finally {
      running=false;
      button.disabled=false;
    }
  };
  button.addEventListener('click',()=>refresh(true));
  refresh();
}
