import { appendFile, copyFile, cp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { intradaySignal, latestSignal } from '../dist/live.js';
import worker from '../worker/index.js';

const [statePath, outputPath, mode] = process.argv.slice(2);
if (!statePath || !outputPath) {
  throw new Error('Usage: node scripts/update-pages.mjs INPUT_STATE OUTPUT_DIRECTORY [probe|manual|scheduled|close]');
}
const state = await readFile(statePath, 'utf8').catch((error) => {
  if (error.code !== 'ENOENT') throw error;
  return readFile(new URL('../dist/market-baseline.json', import.meta.url), 'utf8');
});
const prior = JSON.parse(state);
const industriesJson = await readFile(new URL('../dist/industries.json', import.meta.url), 'utf8').catch(() => '{}');
const industriesFallback = JSON.parse(industriesJson);

globalThis.XLSX = createRequire(import.meta.url)('../dist/vendor/xlsx.full.min.js');
const networkFetch = globalThis.fetch;
const origin = 'https://market-update.invalid';
const market = (path) => worker.fetch(new Request(origin + path), {});
globalThis.fetch = (url, options) => {
  if (typeof url === 'string' && url.startsWith('./api/market/')) return market(url.slice(1));
  if (url === './api/live-data/base' || url === './market-baseline.json') return Promise.resolve(Response.json(prior));
  if (url === './industries.json') return Promise.resolve(Response.json(industriesFallback));
  return networkFetch(url, options);
};

const now = new Date();
const shanghai = { timeZone: 'Asia/Shanghai' };
const today = new Intl.DateTimeFormat('sv-SE', { ...shanghai, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const time = new Intl.DateTimeFormat('en-GB', { ...shanghai, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);

if (mode === 'scheduled') {
  const inSession = (time >= '09:30' && time <= '11:30') || (time >= '13:00' && time <= '15:00');
  const postClose = (time >= '15:05' && time <= '15:45') || (time >= '18:30' && time <= '19:30');
  let tradingDay = false;
  if (inSession || postClose) {
    const response = await market('/api/market/calendar/' + today);
    const calendar = await response.json();
    if (!response.ok || !Array.isArray(calendar.days)) throw new Error('无法核实交易日历');
    tradingDay = calendar.days.includes(today);
  }
  if (!tradingDay) {
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'skipped=true\n');
    console.log('休市或工作流延迟至交易/收盘窗口外，跳过本次更新');
    process.exit(0);
  }
}

if (mode === 'probe') {
  const checks = [
    ['SSE calendar', () => market('/api/market/calendar/' + today), async (r) => (await r.json()).days?.length > 0],
    ['Sina daily', () => market('/api/market/daily/sh601919/' + today + '/5'), async (r) => (await r.json()).bars?.length > 0],
    [
      'CSI composition',
      () =>
        fetch('https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000922cons.xls', {
          signal: AbortSignal.timeout(15000),
        }),
      async (r) => (await r.arrayBuffer()).byteLength > 1000,
    ],
    [
      'Tencent quote',
      () => fetch('https://qt.gtimg.cn/q=sh601919', { signal: AbortSignal.timeout(15000) }),
      async (r) => (await r.text()).includes('v_sh601919'),
    ],
    [
      'Eastmoney finance',
      () =>
        fetch(
          'https://datacenter.eastmoney.com/securities/api/data/get?type=RPT_F10_FINANCE_MAINFINADATA&sty=SECURITY_CODE&filter=%28SECUCODE%3D%22601919.SH%22%29&p=1&ps=1&source=HSF10&client=PC',
          { signal: AbortSignal.timeout(15000) }
        ),
      async (r) => Boolean((await r.json()).result?.data?.length),
    ],
  ];
  const results = await Promise.allSettled(
    checks.map(async ([name, request, valid]) => {
      const response = await request();
      if (!response.ok || !(await valid(response))) throw new Error(name + ' response invalid: HTTP ' + response.status);
      return name + ' OK';
    })
  );
  for (const item of results) console.log(item.status === 'fulfilled' ? item.value : item.reason.message);
  if (results.some((item) => item.status === 'rejected')) process.exitCode = 1;
} else {
  const next = await latestSignal(console.log, now);
  if (next.inputs.asOf < prior.inputs.asOf || !Array.isArray(next.signal.stocks) || next.signal.stocks.length !== 100) {
    throw new Error('Refusing to publish an older or incomplete snapshot');
  }
  const snapshotPath = resolve(outputPath, 'pages-snapshot.json');
  let published;
  if (mode === 'close' || (time >= '17:30' && next.inputs.asOf === today)) {
    published = next.signal;
  } else if (mode === 'manual' || mode === 'scheduled') {
    published = await intradaySignal(next, now);
  } else {
    published = next.signal;
  }
  if (!Array.isArray(published.stocks) || published.stocks.length !== 100) {
    throw new Error('Refusing to publish an incomplete signal snapshot');
  }
  // Keep the UI, signal schema and reviewed backtest artifacts together on the next successful update.
  for (const asset of ['index.html', 'app.js', 'logic.js', 'data.json', 'backtest.xlsx']) {
    await copyFile(new URL('../dist/' + asset, import.meta.url), resolve(outputPath, asset));
  }
  await cp(new URL('../dist/candidates/', import.meta.url), resolve(outputPath, 'candidates'), { recursive: true });
  await writeFile(snapshotPath, JSON.stringify(published));
  await writeFile(statePath, JSON.stringify(next));
  console.log(
    'Snapshot checked through ' +
      next.inputs.asOf +
      ' | mode=' +
      published.mode +
      ' | last=' +
      published.schedule.lastRebalanceDate +
      ' | next=' +
      (published.schedule.nextRebalanceDate ?? 'unconfirmed') +
      ' | passed=' +
      published.stocks.filter((s) => s.passed).length
  );
}
