import {readFile, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {intradaySignal, latestSignal} from '../dist/live.js';
import worker from '../worker/index.js';

const [statePath, outputPath, mode] = process.argv.slice(2);
if (!statePath || !outputPath) throw new Error('Usage: node scripts/update-pages.mjs INPUT_STATE OUTPUT_DIRECTORY [probe|manual]');
const state = await readFile(statePath, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return readFile(new URL('../dist/market-baseline.json', import.meta.url), 'utf8');
});
const prior = JSON.parse(state);
globalThis.XLSX = createRequire(import.meta.url)('../dist/vendor/xlsx.full.min.js');
const networkFetch = globalThis.fetch;
const origin = 'https://market-update.invalid';
const market = path => worker.fetch(new Request(origin + path), {});
globalThis.fetch = (url, options) => {
  if (typeof url === 'string' && url.startsWith('./api/market/')) return market(url.slice(1));
  if (url === './api/live-data/base' || url === './market-baseline.json') return Promise.resolve(Response.json(prior));
  return networkFetch(url, options);
};

if (mode === 'probe') {
  const today = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai', year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const checks = [
    ['SSE calendar', () => market('/api/market/calendar/'+today), async r => (await r.json()).days?.length>0],
    ['Sina daily', () => market('/api/market/daily/sh601919/'+today+'/5'), async r => (await r.json()).bars?.length>0],
    ['CSI composition', () => fetch('https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000922cons.xls',{signal:AbortSignal.timeout(15000)}), async r => (await r.arrayBuffer()).byteLength>1000],
    ['Tencent quote', () => fetch('https://qt.gtimg.cn/q=sh601919',{signal:AbortSignal.timeout(15000)}), async r => (await r.text()).includes('v_sh601919')],
    ['Eastmoney finance', () => fetch('https://datacenter.eastmoney.com/securities/api/data/get?type=RPT_F10_FINANCE_MAINFINADATA&sty=SECURITY_CODE&filter=%28SECUCODE%3D%22601919.SH%22%29&p=1&ps=1&source=HSF10&client=PC',{signal:AbortSignal.timeout(15000)}), async r => Boolean((await r.json()).result?.data?.length)],
  ];
  const results = await Promise.allSettled(checks.map(async ([name, request, valid]) => {
    const response = await request();
    if (!response.ok || !await valid(response)) throw new Error(name + ' response invalid: HTTP ' + response.status);
    return name + ' OK';
  }));
  for (const item of results) console.log(item.status==='fulfilled' ? item.value : item.reason.message);
  if (results.some(item => item.status==='rejected')) process.exitCode=1;
} else {
  const next = await latestSignal(console.log);
  if (next.inputs.asOf < prior.inputs.asOf || !Array.isArray(next.signal.stocks) || next.signal.stocks.length!==100) {
    throw new Error('Refusing to publish an older or incomplete snapshot');
  }
  const snapshotPath = resolve(outputPath,'pages-snapshot.json');
  const published = mode === 'manual' ? await intradaySignal(next) : next.signal;
  const current = await readFile(snapshotPath,'utf8').then(JSON.parse).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (mode !== 'manual' && current?.mode === 'manual-quote' && current.date > next.inputs.asOf) {
    console.log('Keeping manual quote snapshot until its trading day has closed');
  } else {
    await writeFile(snapshotPath, JSON.stringify(published));
  }
  await writeFile(statePath, JSON.stringify(next));
  console.log('Snapshot checked through ' + next.inputs.asOf);
}
