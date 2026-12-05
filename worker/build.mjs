import {copyFileSync,cpSync,mkdirSync,readdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';

const destination=process.argv[2];
if (!destination) throw new Error('Supply a deployment output directory.');
const output=resolve(destination);
const server=resolve(output,'server');
const client=resolve(output,'client');
mkdirSync(server,{recursive:true});
mkdirSync(resolve(server,'worker'),{recursive:true});
mkdirSync(resolve(server,'dist'),{recursive:true});
mkdirSync(client,{recursive:true});
mkdirSync(resolve(output,'.openai'),{recursive:true});
copyFileSync('.openai/hosting.json',resolve(output,'.openai/hosting.json'));
copyFileSync('worker/index.js',resolve(server,'worker/index.js'));
copyFileSync('dist/logic.js',resolve(server,'dist/logic.js'));
cpSync('drizzle',resolve(output,'drizzle'),{recursive:true});
for (const asset of readdirSync('dist')) {
  cpSync(resolve('dist',asset),resolve(client,asset),{recursive:true});
}
writeFileSync(resolve(server,'wrangler.json'),JSON.stringify({
  name:'dividend-research',
  main:'worker/index.js',
  compatibility_date:'2026-12-01',
  assets:{directory:'../client',binding:'ASSETS',run_worker_first:true},
},null,2)+'\n');
