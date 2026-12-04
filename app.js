import { formatPct, formatNum, rankCandidates, taxFor, shiftDate, parseHoldings, TARGET_WEIGHT } from './logic.js';

const q = (selector) => document.querySelector(selector);
const all = (selector) => [...document.querySelectorAll(selector)];
const names = {overview:'研究概览',screen:'选股名单',rebalance:'调仓工具',method:'策略说明'};
const snapshotKey = '2026-12-03';
let db;
let live;
let scope = 'selected';
let sortKey = 'score';
let sortDirection = -1;
let range = 10;
const historicalDetails = new Map();
let screenRender = 0;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function cells(body, values) {
  const row = el('tr');
  for (const value of values) {
    const cell = el('td');
    if (value instanceof Node) cell.append(value);
    else cell.textContent = value ?? '—';
    row.append(cell);
  }
  body.append(row);
}
function stockName(stock) {
  const node = el('div');
  node.append(el('span',stock.name,'stock-label'),el('span',stock.code,'stock-code'));
  return node;
}
const badge = (score) => score == null ? '—' : el('span',formatNum(score,1).replace(/\.0$/,''),'score');
const move = (value) => el('span',formatPct(value,true), value > 0 ? 'positive' : value < 0 ? 'negative' : '');
const selectedPage = () => {
  const hash = location.hash.slice(1);
  return Object.hasOwn(names,hash) ? hash : 'overview';
};
function route() {
  const id = selectedPage();
  for (const node of all('[data-page]')) node.hidden = node.id !== id;
  for (const link of all('[data-route]')) {
    if (link.dataset.route === id) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  q('#crumb').textContent = names[id];
  if (id === 'overview') requestAnimationFrame(drawChart);
}
window.addEventListener('hashchange', () => {
  if (location.hash !== '#main') {
    route();
    window.scrollTo(0,0);
  }
});
route();

function sourceRows(key) {
  if (key === 'live') return live?.stocks ?? [];
  if (key === snapshotKey) return db.snapshotReplay.stocks;
  return historicalDetails.get(key.slice(0,4))?.[key] ?? db.history[key] ?? [];
}
function leadRows(key, model = 'fit') {
  return rankCandidates(sourceRows(key),model);
}
function activeTargets(key) {
  const {winners}=leadRows(key);
  const exited=new Set(key==='live'?(live.exits??[]).map((row)=>row.code):[]);
  return winners.filter((stock)=>!exited.has(stock.code));
}
function weightsText(count) {
  return count+' 只 · 每只目标 '+Math.round(100*TARGET_WEIGHT)+'% · 目标现金 '+Math.round(100*(1-count*TARGET_WEIGHT))+'%';
}
function fills(select, wantLive = false) {
  const prev = select.value;
  select.replaceChildren(
    ...(wantLive && live ? [new Option((live.tradeDate??live.date) + (live.mode==='manual-quote'?' 当日报价':' 公开快照'),'live')] : []),
    new Option(snapshotKey + ' 截图复核', snapshotKey),
    ...Object.keys(db.history).sort().reverse().map((date) => new Option(date + ' 周四调仓',date))
  );
  if (prev && [...select.options].some((option) => option.value === prev)) select.value = prev;
}
function renderOverview() {
  const main=db.stats['周四轮动（计股息税）'];
  q('#main-return').textContent=formatPct(main[1],true);
  q('#main-cagr').textContent=formatPct(main[2]);
  q('#main-drawdown').textContent=formatPct(main[3]);
  q('#main-nav').replaceChildren(document.createTextNode(formatNum(main[0]/10000)),el('em','万'));
  renderShortlist();
  const yearBody=q('#year-results');
  yearBody.replaceChildren();
  for (const [start,end,...returns] of db.years) {
    cells(yearBody,[start+' 至 '+end,...returns.map(move)]);
  }
}
function renderShortlist() {
  const tbody = q('#shortlist');
  tbody.replaceChildren();
  const key=live?'live':db.finalSignal;
  q('#shortlist-title').textContent=live ? (live.mode==='manual-quote'?'当日报价筛选结果':'公开快照目标股') : '最近回测信号';
  const targets=activeTargets(key);
  const tradeDate=live?.tradeDate??live?.date??key;
  q('#shortlist-date').textContent=tradeDate+(live?.mode==='manual-quote'?' 盘中试算 · ':' 调仓 · ')+weightsText(targets.length);
  if (!targets.length) cells(tbody,['本轮目标为空仓']);
  for (const a of targets) {
    cells(tbody,[stockName(a),badge(a.score),formatNum(a.price),a.yield==null?'—':formatNum(a.yield)+'%',formatNum(a.pe),move(a.growth),move(a.change)]);
  }
}
async function renderScreen() {
  if (!db) return;
  const version=++screenRender;
  const key = q('#screen-date').value;
  const body = q('#screen-rows');
  if (key!=='live' && key!==snapshotKey && (scope==='all' || q('#screen-model').value==='yield') && !historicalDetails.has(key.slice(0,4))) {
    q('#screen-count').textContent='正在加载历史候选…';
    try {
      const year=key.slice(0,4);
      const response=await fetch('./candidates/'+year+'.json');
      if (!response.ok) throw new Error(String(response.status));
      const rows=await response.json();
      historicalDetails.set(year,rows);
    } catch {
      if (version!==screenRender) return;
      body.replaceChildren();
      const row=el('tr');
      const td=el('td','候选详情暂时不可用，可切换到入选名单。','no-rows');
      td.colSpan=10;
      row.append(td);body.append(row);
      q('#screen-count').textContent='加载失败';
      return;
    }
    if (version!==screenRender) return;
  }
  const query = q('#stock-search').value.trim().toLowerCase();
  const {winners, ranked} = leadRows(key,q('#screen-model').value);
  const winnerCodes = new Set(winners.map((r) => r.code));
  const rows = (scope === 'selected' ? winners : ranked).filter((r) => (r.name + r.code).toLowerCase().includes(query));
  rows.sort((a,b) => {
    const left = a[sortKey], right = b[sortKey];
    if (left == null) return right == null ? 0 : 1;
    if (right == null) return -1;
    return (typeof left === 'string' ? left.localeCompare(right,'zh-CN') : left-right) * sortDirection;
  });
  body.replaceChildren();
  if (!rows.length) {
    const td = el('td','没有符合条件的股票','no-rows');
    td.colSpan = 10;
    const row = el('tr');
    row.append(td);
    body.append(row);
  }
  for (const a of rows) {
    const exit=key==='live'?live.exits?.find((row)=>row.code===a.code):null;
    const status = exit ? exit.date+' '+exit.reason : winnerCodes.has(a.code) ? '入选 · 20%' : a.passed ? '过筛，排名靠后' : [a.reason,a.missing ? '缺少指标' : ''].filter(Boolean).join(' · ') || '未通过';
    cells(body,[stockName(a),badge(a.score),formatNum(a.price),a.yield == null ? '—' : formatNum(a.yield)+'%',formatNum(a.pe),move(a.growth),move(a.change),a.cap == null ? '—' : formatNum(a.cap)+' 亿',formatNum(a.volume,0),status]);
  }
  for (const btn of all('[data-sort]')) {
    if (btn.dataset.sort === sortKey) btn.parentElement.setAttribute('aria-sort',sortDirection > 0 ? 'ascending' : 'descending');
    else btn.parentElement.removeAttribute('aria-sort');
  }
  q('#screen-source').textContent = key === 'live'
    ? (live.mode==='manual-quote'?'当日报价试算 · '+live.date+' · 均量含当日累计成交量':'公开快照 · '+live.tradeDate+' 调仓 · '+live.date+' 收盘信号')
    : key === snapshotKey
      ? '用当日公开数据重算。与截图核对 5 只股票及 100、80、60、40、20 分。'
      : db.signalDates[key]+' 收盘信号 · 历史股池代理 '+db.poolSizes[key]+' 只 · '+winners.length+' 只目标股';
  q('#screen-count').textContent = '显示 '+rows.length+' 只';
}
for (const control of ['#screen-date','#screen-model']) q(control).addEventListener('change',renderScreen);
q('#stock-search').addEventListener('input',renderScreen);
for (const btn of all('[data-scope]')) btn.addEventListener('click',() => {
  scope = btn.dataset.scope;
  for (const other of all('[data-scope]')) other.setAttribute('aria-pressed',String(other === btn));
  renderScreen();
});
for (const btn of all('[data-sort]')) btn.addEventListener('click',() => {
  if (sortKey === btn.dataset.sort) sortDirection *= -1;
  else {sortKey = btn.dataset.sort;sortDirection = sortKey === 'code' ? 1 : -1;}
  renderScreen();
});

function proposal(title,list,type) {
  const box = el('div',null,'proposal '+type);
  const labels = el('div',null,'names');
  for (const stock of list) labels.append(el('span',stock.name + (stock.code ? ' '+stock.code : '')));
  if (!list.length) labels.append(el('span','无'));
  box.append(el('h3',title+' · '+list.length),labels);
  return box;
}
function renderTrade(event) {
  event?.preventDefault();
  if (!db) return;
  const key = q('#trade-date').value;
  const history = q('#holdings').value;
  const equity = q('#portfolio-value').valueAsNumber;
  try {
    localStorage.setItem('dividend-holdings',history);
    localStorage.setItem('dividend-portfolio-value',q('#portfolio-value').value);
  } catch { /* local storage may be disabled */ }
  const winners=activeTargets(key);
  const directory=[...sourceRows(key),...db.snapshot,...Object.values(db.history).flat()];
  const values=new Map();
  const namesOnly=history.split(/[\n,，、;；]+/u).map((line)=>{
    const entry=line.trim().match(/^(.+?)\s+(\d+(?:\.\d{1,2})?)$/u);
    if (!entry) return line;
    const match=parseHoldings(entry[1],directory)[0];
    if (match?.code) values.set(match.code,Number(entry[2]));
    return entry[1];
  }).join('、');
  const held=parseHoldings(namesOnly,directory);
  const heldCodes=new Set(held.map((r)=>r.code).filter(Boolean));
  const targetCodes=new Set(winners.map((r)=>r.code));
  const swapIn=winners.filter((r)=>!heldCodes.has(r.code));
  const kept=winners.filter((r)=>heldCodes.has(r.code));
  const swapOut=held.filter((r)=>r.code && !targetCodes.has(r.code));
  const unresolved=held.filter((r)=>!r.code);
  const output=q('#trade-results');
  const note=q('#trade-note');
  output.replaceChildren(proposal('拟调入',swapIn,'in'),proposal('保留并核对仓位',kept,'keep'),proposal('拟清仓',swapOut,'out'));
  if (unresolved.length) output.append(proposal('未识别，请核对代码',unresolved,'out'));
  output.hidden=false;
  const tradeDate=key==='live'?(live.tradeDate??live.date)+(live.mode==='manual-quote'?' 当日报价试算':live.cached?' 缓存':''):key===snapshotKey?key+' 截图复核':key+' 周四调仓';
  note.textContent=tradeDate+' · '+weightsText(winners.length);
  const box=el('div',null,'table-wrap allocation');
  const table=el('table');
  const head=table.createTHead();
  const header=head.insertRow();
  for (const label of ['股票','目标权重','目标市值','调仓差额']) {
    const th=el('th',label);
    th.scope='col';
    header.append(th);
  }
  const body=table.createTBody();
  const value=Number.isFinite(equity) && equity>0;
  for (const stock of [...winners,...swapOut]) {
    const target=targetCodes.has(stock.code)?TARGET_WEIGHT:0;
    const amount=value?Math.round(equity*target*100)/100:null;
    const current=heldCodes.has(stock.code)?values.get(stock.code):0;
    const delta=amount==null || current==null?null:Math.round((amount-current)*100)/100;
    const direction=delta==null?'—':delta===0?'已平衡':(delta>0?'买入 ¥':'卖出 ¥')+formatNum(Math.abs(delta));
    cells(body,[stockName(stock),Math.round(target*100)+'%',amount!=null?'¥'+formatNum(amount):'—',direction]);
  }
  if (body.rows.length) {
    box.append(table);
    output.append(box);
    if (!value || held.some((stock)=>stock.code && !values.has(stock.code))) {
      output.append(el('p','填写账户总资产和持仓市值，可计算增减金额。','muted'));
    }
  }
}
q('#rebalance-form').addEventListener('submit',renderTrade);
q('#trade-date').addEventListener('change',() => {if (!q('#trade-results').hidden) renderTrade();});
try {
  q('#holdings').value=localStorage.getItem('dividend-holdings')??'';
  q('#portfolio-value').value=localStorage.getItem('dividend-portfolio-value')??'';
} catch { /* local storage may be disabled */ }

function renderTax(event) {
  event?.preventDefault();
  const buy = q('#tax-buy').value, sell = q('#tax-sell').value;
  const result = taxFor(buy,sell,Number(q('#tax-cash').value));
  q('#tax-result').textContent = result ? '税率 '+Math.round(result.rate*100)+'% · 预计扣税 ¥'+formatNum(result.tax)+' · 税后股息 ¥'+formatNum(result.net) : '请检查日期，卖出日应晚于买入日，股息金额须为非负数。';
}
q('#tax-form').addEventListener('submit',renderTax);
renderTax();

const chart = q('#chart');
const graph = {0:{name:'周四轮动',color:'#238058'},2:{name:'一年轮动（同一筛选）',color:'#cc8550'},3:{name:'中证红利全收益',color:'#778a9b'}};
const active = new Set([0,2,3]);
let plotted = null, hover = null;
function drawChart() {
  if (!db || chart.closest('[hidden]')) return;
  const size = chart.getBoundingClientRect();
  if (!size.width) return;
  const dpi = Math.min(window.devicePixelRatio || 1,2);
  chart.width = Math.round(size.width*dpi);
  chart.height = Math.round(size.height*dpi);
  const ctx = chart.getContext('2d');
  ctx.scale(dpi,dpi);
  const w=size.width,h=size.height;
  const lastDate=db.daily.at(-1)[0];
  const first=shiftDate(lastDate,-range*12);
  const data=db.daily.filter((r)=>r[0]>=first);
  const left=43,right=w-16,top=12,bottom=h-28;
  const series=[...active].sort((a,b)=>b-a);
  const values=(r,n)=>r[n+1]/data[0][n+1];
  const ext=data.flatMap((r)=>series.map((n)=>values(r,n)));
  const low=Math.min(1,...ext),hi=Math.max(1.1,...ext);
  const estimate=(hi-low)/4;
  const tick=[.05,.1,.2,.25,.5,1].find((n)=>n>=estimate) || 1;
  const ymin=Math.floor(low/tick)*tick,ymax=Math.ceil(hi/tick)*tick;
  const x=(i)=>left+(right-left)*i/(data.length-1);
  const y=(n)=>bottom-(bottom-top)*(n-ymin)/(ymax-ymin || 1);
  ctx.font='11px Inter, system-ui, sans-serif';
  ctx.fillStyle='#66796e';
  ctx.textAlign='right';
  ctx.lineWidth=1;
  for (let i=0;i<=Math.round((ymax-ymin)/tick);i++) {
    const value=ymin+tick*i;
    const row=y(value);
    ctx.strokeStyle=Math.abs(value-1)<.00001?'#bbd3c4':'#e7efe8';
    ctx.beginPath();ctx.moveTo(left,row);ctx.lineTo(right,row);ctx.stroke();
    ctx.fillText(value.toFixed(tick<.2 ? 2 : 1),left-7,row+4);
  }
  const ticks=w<460?4:6;
  for (let i=0;i<ticks;i++) {
    const j=Math.round((data.length-1)*i/(ticks-1));
    ctx.textAlign=i===0?'left':i===ticks-1?'right':'center';
    ctx.fillText(data[j][0].slice(0,7).replace('-','.'),x(j),h-6);
  }
  function line(n) {data.forEach((row,i)=>{if (i===0) ctx.moveTo(x(i),y(values(row,n))); else ctx.lineTo(x(i),y(values(row,n)));});}
  if (active.has(0)) {
    ctx.beginPath();line(0);ctx.lineTo(right,bottom);ctx.lineTo(left,bottom);ctx.closePath();
    const fill=ctx.createLinearGradient(0,top,0,bottom);
    fill.addColorStop(0,'#77ba9565');fill.addColorStop(1,'#c5e6ce12');ctx.fillStyle=fill;ctx.fill();
  }
  for (const n of series) {
    ctx.beginPath();line(n);ctx.strokeStyle=graph[n].color;ctx.lineWidth=n===0?2.3:1.6;ctx.lineJoin='round';ctx.stroke();
  }
  const tooltip=q('#chart-tooltip');
  if (hover != null && series.length) {
    const index=Math.max(0,Math.min(data.length-1,hover));
    const cx=x(index);
    ctx.strokeStyle='#779486';ctx.lineWidth=1;ctx.setLineDash([4,3]);
    ctx.beginPath();ctx.moveTo(cx,top);ctx.lineTo(cx,bottom);ctx.stroke();ctx.setLineDash([]);
    tooltip.replaceChildren(el('strong',data[index][0]));
    for (const n of [...series].reverse()) {
      const value=values(data[index],n);
      ctx.beginPath();ctx.arc(cx,y(value),3.3,0,2*Math.PI);ctx.fillStyle=graph[n].color;ctx.fill();
      tooltip.append(el('div',graph[n].name+' '+value.toFixed(3)));
    }
    tooltip.hidden=false;
    tooltip.style.left=Math.max(0,Math.min(w-tooltip.offsetWidth-5,cx+(cx>w*.62?-tooltip.offsetWidth-10:9)))+'px';
  } else tooltip.hidden=true;
  q('#chart-period').textContent=data[0][0]+' 至 '+lastDate+' · 区间起点 1.00';
  plotted={count:data.length,left,right};
}
new ResizeObserver(drawChart).observe(chart);
chart.addEventListener('pointermove',(event) => {
  if (!plotted) return;
  const px=event.clientX-chart.getBoundingClientRect().left;
  hover=Math.round((plotted.count-1)*(px-plotted.left)/(plotted.right-plotted.left));
  drawChart();
});
chart.addEventListener('pointerleave',()=>{hover=null;drawChart();});
chart.addEventListener('keydown',(event)=>{
  if (!plotted||!['ArrowLeft','ArrowRight','Escape'].includes(event.key)) return;
  event.preventDefault();
  hover=event.key==='Escape'?null:Math.max(0,Math.min(plotted.count-1,(hover??plotted.count-1)+(event.key==='ArrowLeft'?-1:1)));
  drawChart();
});
chart.addEventListener('blur',()=>{hover=null;drawChart();});
for (const btn of all('[data-range]')) btn.addEventListener('click',()=>{
  range=Number(btn.dataset.range);hover=null;
  for (const other of all('[data-range]')) other.setAttribute('aria-pressed',String(other===btn));
  drawChart();
});
for (const btn of all('[data-series]')) btn.addEventListener('click',()=>{
  const n=Number(btn.dataset.series);
  if (active.has(n) && active.size===1) return;
  if (active.has(n)) active.delete(n); else active.add(n);
  btn.setAttribute('aria-pressed',String(active.has(n)));
  drawChart();
});

function applyLive(payload,selected=false) {
  const hadLive=Boolean(live);
  live=payload;
  fills(q('#screen-date'),true);
  fills(q('#trade-date'),true);
  if (!hadLive || selected) {
    q('#screen-date').value='live';
    q('#trade-date').value='live';
  }
  renderScreen();
  renderShortlist();
  if (q('#holdings').value.trim() || !q('#trade-results').hidden) renderTrade();
}
async function start() {
  const response=await fetch('./data.json');
  if (!response.ok) throw new Error('无法加载历史数据');
  db=await response.json();
  fills(q('#screen-date'));
  fills(q('#trade-date'));
  q('#screen-date').value=db.finalSignal;
  q('#trade-date').value=db.finalSignal;
  renderOverview();
  renderScreen();
  drawChart();
  try {
    const snapshot=await fetch('./pages-snapshot.json');
    if (!snapshot.ok) throw new Error('快照读取失败');
    const signal=await snapshot.json();
    applyLive(signal);
    q('#pages-status').textContent=signal.mode==='manual-quote'
      ?'当日报价 '+signal.quoteTime.slice(0,19).replace('T',' ')+'（北京时间） · '+signal.quoteCount+'/'+signal.stocks.length+' 只有效 · 均量含当日累计成交量'
      :'行情截至 '+signal.schedule.asOf+' · '+signal.tradeDate+' 调仓 · '+signal.date+' 收盘信号';
  } catch {
    q('#pages-status').textContent='快照读取失败，仍可查看历史回测。';
  }
}
start().catch((error) => {
  console.error(error);
  q('#load-error').textContent='数据加载失败，请刷新页面重试。';
  q('#load-error').hidden=false;
});
