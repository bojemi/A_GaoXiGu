const MAX_UPLOAD=1_500_000;
const dateFormat=/^\d{4}-\d{2}-\d{2}$/;
const dateKey=(value)=>typeof value==='string' && dateFormat.test(value) &&
  Number.isFinite(Date.parse(value+'T00:00:00Z')) && new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const codeKey=(value)=>typeof value==='string' && /^\d{6}$/.test(value);
const weekday=(date)=>new Date(date+'T00:00:00Z').getUTCDay();
const shanghaiDate=(now)=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
function json(data,status=200,headers={}) {
  return Response.json(data,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',...headers}});
}
function validUpload(value,now) {
  const {signal,inputs}=value??{};
  const stocks=signal?.stocks;
  const clock=signal?.schedule;
  const today=shanghaiDate(now);
  const tomorrow=shanghaiDate(new Date(now.getTime()+86400000));
  if (!clock || ![signal.date,signal.tradeDate,signal.poolDate,clock.asOf].every(dateKey)
      || signal.date>=signal.tradeDate || signal.date>clock.asOf || clock.asOf>today
      || signal.tradeDate>tomorrow || weekday(signal.tradeDate)!==4
      || clock.signalDate!==signal.date || clock.tradeDate!==signal.tradeDate
      || typeof clock.provisional!=='boolean'
      || (clock.provisional ? clock.asOf>=signal.tradeDate : clock.asOf<signal.tradeDate)
      || typeof signal.poolProxy!=='boolean') return false;
  if (!Array.isArray(stocks) || stocks.length!==100
      || !stocks.every((r)=>r && codeKey(r.code) && typeof r.name==='string' && r.name.length<=80
        && typeof r.passed==='boolean' && (!r.passed || [r.yield,r.pe,r.cap,r.change,r.growth,r.volume].every(Number.isFinite)))) return false;
  const codes=new Set(stocks.map((r)=>r.code));
  if (codes.size!==100 || !Array.isArray(signal.exits) || signal.exits.length>5
      || !signal.exits.every((r)=>r && codes.has(r.code) && dateKey(r.date) && r.date>=signal.tradeDate
        && r.date<=clock.asOf && Number.isFinite(r.change) && ['止盈','止损'].includes(r.reason))) return false;
  if (!inputs || inputs.schema!==1 || !Array.isArray(inputs.stocks) || inputs.stocks.length!==100
      || !Array.isArray(inputs.marketDays) || inputs.marketDays.length<2 || inputs.marketDays.length>70
      || inputs.marketDays.at(-1)!==clock.asOf || !inputs.marketDays.includes(signal.date)
      || !inputs.marketDays.every(dateKey) || new Set(inputs.stocks.map((r)=>r?.code)).size!==100) return false;
  return inputs.stocks.every((r)=>r && codes.has(r.code) && Array.isArray(r.daily) && r.daily.length<=70
    && r.daily.every((row)=>Array.isArray(row) && row.length===6 && dateKey(row[0]) && row[0]<=clock.asOf
      && row.slice(1).every(Number.isFinite))
    && Array.isArray(r.dividends) && r.dividends.length<=60
    && Array.isArray(r.financials) && r.financials.length<=16
    && (r.shares===null || typeof r.shares==='object'));
}
function storedSignal(row) {
  if (!row) return null;
  return {...JSON.parse(row.signal_json),cloudSavedAt:row.saved_at,archiveDate:row.observed_date};
}
async function loadLatest(db,user) {
  return db.prepare(`SELECT observed_date,saved_at,signal_json FROM signal_snapshots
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
    if (url.pathname==='/api/live-data/latest') return json({signal:storedSignal(await loadLatest(env.DB,user))});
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
  if (!validUpload(payload,started)) return json({error:'数据不完整或交易日校验未通过'},422);
  const {signal,inputs}=payload;
  const saved=new Date().toISOString();
  await env.DB.prepare(`INSERT INTO signal_snapshots
    (user_id,observed_date,requested_at,saved_at,signal_json,inputs_json)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(user_id,observed_date) DO UPDATE SET requested_at=excluded.requested_at,
    saved_at=excluded.saved_at,signal_json=excluded.signal_json,inputs_json=excluded.inputs_json
    WHERE excluded.requested_at >= signal_snapshots.requested_at`)
    .bind(user,signal.schedule.asOf,started.toISOString(),saved,JSON.stringify(signal),JSON.stringify(inputs)).run();
  return json({signal:storedSignal(await loadLatest(env.DB,user))});
}
export default {
  async fetch(request,env) {
    const url=new URL(request.url);
    if (url.pathname==='/api/live-data/latest' || url.pathname==='/api/live-data') {
      try {return await api(request,env,url);}
      catch (error) {
        console.error('signal snapshot storage failed',error?.message);
        return json({error:'网站云端存储暂不可用，请重试'},503);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
