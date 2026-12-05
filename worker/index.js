import { INITIAL_REBALANCE_DATE, scheduleFor, stopReason } from '../dist/logic.js';

const MAX_UPLOAD=1_500_000;
const dateFormat=/^\d{4}-\d{2}-\d{2}$/;
const dateKey=(value)=>typeof value==='string' && dateFormat.test(value) &&
  Number.isFinite(Date.parse(value+'T00:00:00Z')) && new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const codeKey=(value)=>typeof value==='string' && /^\d{6}$/.test(value);
const reportDay=(value)=>typeof value==='string' && dateKey(value.slice(0,10));
const weekday=(date)=>new Date(date+'T00:00:00Z').getUTCDay();
const shanghaiDate=(now)=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
function json(data,status=200,headers={}) {
  return Response.json(data,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',...headers}});
}
export function validUpload(value,now,days,anchor=INITIAL_REBALANCE_DATE) {
  const {signal,inputs}=value??{};
  const stocks=signal?.stocks;
  const clock=signal?.schedule;
  const today=shanghaiDate(now);
  if (!clock || ![signal.date,signal.poolDate,inputs?.asOf].every(dateKey)
      || signal.date>today || inputs.asOf>signal.date
      || (inputs.asOf===today && Number(new Intl.DateTimeFormat('en-GB',{
        timeZone:'Asia/Shanghai',hour:'2-digit',hourCycle:'h23',
      }).format(now))<17)
      || typeof signal.poolProxy!=='boolean') return false;
  const closing=signal.mode==='close-daily';
  if (closing ? signal.date!==inputs.asOf
    : !['manual-quote','close-quote'].includes(signal.mode) || signal.date!==today || inputs.asOf>=signal.date) return false;
  const observedDate=closing?undefined:signal.date;
  const expected=scheduleFor(days,inputs.asOf,anchor,observedDate);
  if (!expected || expected.asOf!==signal.date || expected.asOf!==clock.asOf || expected.lastRebalanceDate!==clock.lastRebalanceDate
      || expected.lastRebalanceDate!==inputs.lastRebalanceDate || expected.nextRebalanceDate!==clock.nextRebalanceDate
      || expected.nextRebalanceDate!==signal.tradeDate || expected.isRebalanceDay!==clock.isRebalanceDay) return false;
  if (!Array.isArray(stocks) || stocks.length!==100
      || !stocks.every((r)=>r && codeKey(r.code) && typeof r.name==='string' && r.name.length<=80
        && typeof r.passed==='boolean' && (!r.passed || [r.yield,r.pe,r.cap,r.change,r.growth,r.volume].every(Number.isFinite)))) return false;
  const codes=new Set(stocks.map((r)=>r.code));
  if (codes.size!==100 || !Array.isArray(signal.exits) || signal.exits.length>10
      || !signal.exits.every((r)=>r && codes.has(r.code) && dateKey(r.date) && r.date>=clock.lastRebalanceDate
        && r.date<=clock.asOf && Number.isFinite(r.change) && stopReason(r.change) && stopReason(r.change)===r.reason)) return false;
  if (!inputs || ![1,2].includes(inputs.schema) || !Array.isArray(inputs.stocks) || inputs.stocks.length!==100
      || !Array.isArray(inputs.marketDays) || inputs.marketDays.length<2 || inputs.marketDays.length>70
      || inputs.marketDays.at(-1)!==inputs.asOf
      || !inputs.marketDays.every((day,i)=>days.includes(day) && (!i || day>inputs.marketDays[i-1]))
      || new Set(inputs.stocks.map((r)=>r?.code)).size!==100) return false;
  return inputs.stocks.every((r)=>r && codes.has(r.code) && Array.isArray(r.daily) && r.daily.length<=70
    && r.daily.every((row,i)=>Array.isArray(row) && row.length===6 && dateKey(row[0]) && row[0]<=inputs.asOf
      && (!i || row[0]>r.daily[i-1][0])
      && row.slice(1).every(Number.isFinite))
    && Array.isArray(r.dividends) && r.dividends.length<=60
    && r.dividends.every((row)=>row && dateKey(row.ex) && row.ex<=inputs.asOf
      && typeof row.year==='string' && /^\d{4}$/.test(row.year)
      && Number.isFinite(row.amount) && Number.isFinite(row.bonus) && row.bonus>=0)
    && Array.isArray(r.financials) && r.financials.length<=16
    && r.financials.every((row)=>row && reportDay(row.REPORT_DATE) && reportDay(row.NOTICE_DATE)
      && row.NOTICE_DATE.slice(0,10)<=inputs.asOf)
    && (r.shares===null || (Number.isFinite(r.shares?.total) && r.shares.total>0
      && (r.shares.effective==null || (dateKey(r.shares.effective) && r.shares.effective<=inputs.asOf)))))
    && inputs.stocks.some((r)=>{
      const last=r.daily.at(-1);
      return last?.[0]===inputs.asOf && last[4]>0 && last[5]>0;
    });
}
function storedSignal(row) {
  if (!row) return null;
  return {...JSON.parse(row.signal_json),cloudSavedAt:row.saved_at,archiveDate:row.observed_date};
}
async function loadLatest(db,user) {
  return db.prepare(`SELECT observed_date,saved_at,signal_json,inputs_json FROM signal_snapshots
    WHERE user_id=? ORDER BY observed_date DESC LIMIT 1`).bind(user).first();
}
async function readSmallJson(request) {
  const length=Number(request.headers.get('content-length')??0);
  if (length>MAX_UPLOAD) throw new RangeError('上传数据超出大小限制');
  const reader=request.body?.getReader();
  if (!reader) throw new SyntaxError('缺少数据');
  const decoder=new TextDecoder();
  const chunks=[];
  let received=0;
  while (true) {
    const {done,value}=await reader.read();
    if (done) break;
    received+=value.byteLength;
    if (received>MAX_UPLOAD) {
      await reader.cancel();
      throw new RangeError('上传数据超出大小限制');
    }
    chunks.push(decoder.decode(value,{stream:true}));
  }
  return JSON.parse(chunks.join('')+decoder.decode());
}

async function api(request,env,url) {
  const user=request.headers.get('oai-authenticated-user-id');
  if (!user) return json({error:'请登录后打开红利研究台'},401);
  if (!env.DB) return json({error:'网站云数据库暂不可用'},503);
  if (request.method==='GET') {
    if (url.pathname.startsWith('/api/market/')) return marketApi(request,url);
    if (url.pathname==='/api/live-data/latest') return json({signal:storedSignal(await loadLatest(env.DB,user))});
    if (url.pathname==='/api/live-data/base') {
      const row=await env.DB.prepare(`SELECT observed_date,saved_at,signal_json,inputs_json FROM signal_snapshots
        WHERE user_id=? ORDER BY observed_date DESC LIMIT 1`).bind(user).first();
      return json(row?{signal:storedSignal(row),inputs:JSON.parse(row.inputs_json)}:null);
    }
    const day=url.searchParams.get('date');
    if (!dateKey(day)) return json({error:'请指定有效的交易日'},400);
    const row=await env.DB.prepare(`SELECT observed_date,saved_at,signal_json,inputs_json FROM signal_snapshots
      WHERE user_id=? AND observed_date=?`).bind(user,day).first();
    if (!row) return json({error:'该日期暂无云端数据'},404);
    return json({signal:storedSignal(row),inputs:JSON.parse(row.inputs_json)},200,{
      'Content-Disposition':`attachment; filename="dividend-data-${day}.json"`,
    });
  }
  if (request.method!=='POST' || url.pathname!=='/api/live-data/latest') {
    return json({error:'请求方法不受支持'},405,{Allow:url.pathname.endsWith('/latest')?'GET, POST':'GET'});
  }
  if (request.headers.get('sec-fetch-site')==='cross-site' ||
      (request.headers.has('origin') && request.headers.get('origin')!==url.origin)) {
    return json({error:'请从红利研究台发起刷新'},403);
  }
  if (request.headers.get('content-type')?.split(';')[0].trim()!=='application/json') {
    return json({error:'需要 JSON 数据'},415);
  }
  const started=new Date();
  let payload;
  try {
    payload=await readSmallJson(request);
  } catch (error) {
    return error instanceof RangeError?json({error:error.message},413):json({error:'上传数据无法读取'},400);
  }
  const previous=await loadLatest(env.DB,user);
  const anchor=storedSignal(previous)?.schedule?.lastRebalanceDate??INITIAL_REBALANCE_DATE;
  const lastClose=previous && JSON.parse(previous.inputs_json).asOf;
  if (!dateKey(payload?.inputs?.asOf) || payload.signal?.date<previous?.observed_date || payload.inputs.asOf<lastClose) {
    return json({error:'数据不完整或交易日校验未通过'},422);
  }
  const {days}=await calendar(shanghaiDate(started),anchor);
  if (!validUpload(payload,started,days,anchor)) return json({error:'数据不完整或交易日校验未通过'},422);
  const {signal,inputs}=payload;
  const saved=new Date().toISOString();
  await env.DB.prepare(`INSERT INTO signal_snapshots
    (user_id,observed_date,requested_at,saved_at,signal_json,inputs_json)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(user_id,observed_date) DO UPDATE SET requested_at=excluded.requested_at,
    saved_at=excluded.saved_at,signal_json=excluded.signal_json,inputs_json=excluded.inputs_json
    WHERE excluded.requested_at >= signal_snapshots.requested_at
      AND json_extract(excluded.inputs_json,'$.asOf') >= json_extract(signal_snapshots.inputs_json,'$.asOf')`)
    .bind(user,signal.schedule.asOf,started.toISOString(),saved,JSON.stringify(signal),JSON.stringify(inputs)).run();
  return json({signal:storedSignal(await loadLatest(env.DB,user))});
}
const SSE_CALENDAR='https://www.sse.com.cn/disclosure/dealinstruc/closed/';
const SINA_CALENDAR='https://finance.sina.com.cn/realstock/company/klc_td_sh.txt';
// SSE 2026 annual closures, inclusive. Weekend makeup workdays are non-trading days.
const SSE_2026=[
  ['01-01','01-03'],['02-15','02-23'],['04-04','04-06'],['05-01','05-05'],
  ['06-19','06-21'],['09-25','09-27'],['10-01','10-07'],
];
const dayKey=(ms)=>new Date(ms).toISOString().slice(0,10);
function offset(day,days) {return dayKey(Date.parse(day+'T00:00:00Z')+86400000*days);}
const seriesProviders=[
  'https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData',
  'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData',
];
async function upstream(url,format) {
  const res=await fetch(url,{signal:AbortSignal.timeout(4500),redirect:'error',headers:{
    Accept:format==='json'?'application/json':'text/plain,text/html',
    'User-Agent':'Mozilla/5.0',
  }});
  if (!res.ok) throw new Error('行情服务 '+res.status);
  const size=Number(res.headers.get('content-length')??0);
  if (size>300_000) throw new Error('上游响应过长');
  return res[format]();
}

function findExchangeClosures(html,year) {
  for (const block of html.matchAll(/<strong>\s*(\d{4})年休市安排\s*<\/strong>([\s\S]*?)<\/table>/gu)) {
    if (block[1]!==year) continue;
    const text=block[2].replace(/<[^>]*>/g,'').replace(/\s|&nbsp;/g,'').replace(/（[^）]*）/g,'');
    const pairs=[...text.matchAll(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日(?:至(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日)?休市/g)];
    if (pairs.length<6) continue;
    const stamp=(y,m,d)=>y+'-'+m.padStart(2,'0')+'-'+d.padStart(2,'0');
    return pairs.map(([,y,m,d,endY,endM,endD])=>[
      stamp(y??year,m,d),stamp(endY??y??year,endM??m,endD??d),
    ]).filter((r)=>r.every(dateKey));
  }
  return [];
}
function sinaTradingDays(text) {
  const encoded=text.match(/\bvar\s+datelist\s*=\s*"([A-Za-z0-9+/]{40,15000})"/)?.[1];
  if (!encoded) return [];
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const values=[...encoded].map((letter)=>alphabet.indexOf(letter));
  let bit=0;
  const read=(length)=>{
    if (length<0 || length>24 || bit+length>values.length*6) throw new Error('交易日历编码无效');
    let n=0;
    for (let i=0;i<length;i++,bit++) n|=((values[Math.floor(bit/6)]>>(bit%6))&1)<<i;
    return n;
  };
  if (read(12)!==139 || (63^read(6))>1) return [];
  let cursor=read(18)-1;
  const end=read(18);
  if (end<=cursor || end-cursor>25000) return [];
  let width=0,skip=0;
  const days=[];
  while (cursor<end) {
    cursor++;
    if (cursor%7===3 || cursor%7===4) cursor+=5-cursor%7;
    if (skip<=0) {
      if (read(1)) {
        const direction=read(1)?1:-1;
        let magnitude=1;
        while (read(1)) magnitude++;
        width+=direction*magnitude;
      }
      skip=read(width*3)+1;
      if (!days.length) {
        days.push(dayKey((7657+cursor)*86400000));
        skip--;
      }
    } else days.push(dayKey((7657+cursor)*86400000));
    skip--;
  }
  return days;
}
function fromClosures(start,end,closures) {
  const days=[];
  for (let day=start;day<=end;day=offset(day,1)) {
    const dayOfWeek=weekday(day);
    if (dayOfWeek!==0 && dayOfWeek!==6 && !closures.some(([a,b])=>a<=day && day<=b)) days.push(day);
  }
  return days;
}
export async function calendar(through,anchor) {
  const recent=offset(through,-32);
  const start=anchor && anchor<recent ? anchor : recent;
  const end=offset(through,21);
  const firstYear=Number(start.slice(0,4));
  const years=Array.from({length:Number(end.slice(0,4))-firstYear+1},(_,i)=>String(firstYear+i));
  const known=SSE_2026.map(([a,b])=>['2026-'+a,'2026-'+b]);
  if (years.every((y)=>y==='2026')) return {days:fromClosures(start,end,known),source:'上交所年度休市安排'};
  const sources=await Promise.allSettled([upstream(SSE_CALENDAR,'text'),upstream(SINA_CALENDAR,'text')]);
  const exchange=sources[0].status==='fulfilled'?sources[0].value:'';
  const exchangeYears=years.map((y)=>y==='2026'?known:findExchangeClosures(exchange,y));
  if (exchangeYears.every((rows)=>rows.length>=6)) {
    return {days:fromClosures(start,end,exchangeYears.flat()),source:'上交所年度休市安排'};
  }
  const firstMissing=exchangeYears.findIndex((rows)=>rows.length<6);
  const lastKnown=firstMissing>0 ? years[firstMissing-1]+'-12-31' : '';
  if (sources[1].status==='fulfilled') {
    let days=[];
    try { days=sinaTradingDays(sources[1].value); }
    catch { /* Incomplete secondary calendar. */ }
    if (days[0]<=start && days.at(-1)>=through && days.at(-1)>lastKnown) {
      return {days:days.filter((d)=>start<=d&&d<=end),source:'新浪证券交易日历'};
    }
  }
  if (through<=lastKnown) {
    return {days:fromClosures(start,lastKnown,exchangeYears.slice(0,firstMissing).flat()),source:'上交所年度休市安排'};
  }
  throw new Error('交易日历暂时不可用');
}

async function stockDaily(symbol,through,count=70) {
  let latest=null;
  for (const provider of seriesProviders) {
    try {
      const url=new URL(provider);
      url.search=new URLSearchParams({symbol,scale:'240',ma:'no',datalen:String(count)});
      const payload=await upstream(url,'json');
      if (!Array.isArray(payload) || !payload.length || payload.length>70) continue;
      const bars=[];
      for (const r of payload) {
        if (!dateKey(r?.day) || r.day>through) continue;
        const [open,high,low,close,volume]=['open','high','low','close','volume'].map((k)=>Number(r[k]));
        if ([open,high,low,close,volume].every(Number.isFinite) && close>0 && volume>0) bars.push({day:r.day,open,high,low,close,volume});
      }
      bars.sort((a,b)=>a.day.localeCompare(b.day));
      if (bars.at(-1)?.day===through) return bars;
      if (bars.length && (!latest || bars.at(-1).day>latest.at(-1).day)) latest=bars;
    } catch { /* Try the next endpoint. */ }
  }
  if (latest) return latest;
  throw new Error(symbol+' 个股日线暂时不可用');
}
async function marketApi(request,url) {
  if (request.method!=='GET') return json({error:'请求方法不受支持'},405,{Allow:'GET'});
  const match=url.pathname.match(/^\/api\/market\/(?:calendar\/(\d{4}-\d{2}-\d{2})|daily\/((?:sh|sz|bj)\d{6})\/(\d{4}-\d{2}-\d{2})(?:\/(\d{1,2}))?)$/);
  const through=match?.[1]??match?.[3];
  const today=shanghaiDate(new Date());
  if (!dateKey(through) || through>today || through<offset(today,-60) || (match[4] && (+match[4]<1 || +match[4]>70))) return json({error:'日期或股票代码无效'},400);
  try {
    if (match[1]) {
      const anchor=url.searchParams.get('from');
      if (anchor!==null && (!dateKey(anchor) || anchor<INITIAL_REBALANCE_DATE || anchor>through)) {
        return json({error:'调仓锚点无效'},400);
      }
      return json(await calendar(through,anchor));
    }
    return json({bars:await stockDaily(match[2],through,match[4]?Number(match[4]):70)});
  } catch (error) {
    console.warn('market data unavailable',match[2]??'calendar');
    return json({error:error.message},503);
  }
}

export default {
  async fetch(request,env) {
    const url=new URL(request.url);
    if (url.pathname.startsWith('/api/market/')) return marketApi(request,url);
    if (['/api/live-data/latest','/api/live-data/base','/api/live-data'].includes(url.pathname)) {
      try {return await api(request,env,url);}
      catch (error) {
        console.error('signal snapshot storage failed',error?.message);
        return json({error:'网站云端存储暂不可用，请重试'},503);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
