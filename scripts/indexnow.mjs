// IndexNow：production 部署後，將新增或有改動嘅網址通知 Bing 等搜尋器。
//   prepare  部署前：計每頁指紋，同線上版比對，記低要提交嘅網址
//   submit   部署成功後：提交
//   --all    提交 sitemap 全部網址（手動用，本機要加 --force）
// 任何失敗都只記 log，一定以 exit 0 結束，唔會影響部署。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';

const SITE = process.env.INDEXNOW_SITE || 'https://www.funeralphoto.com.hk';
const ENDPOINT = process.env.INDEXNOW_ENDPOINT || 'https://api.indexnow.org/indexnow';
const HOST = 'www.funeralphoto.com.hk';
const MANIFEST = 'dist/indexnow-manifest.json';
const PENDING = '.indexnow-pending.json';

const args = process.argv.slice(2);
const log = (msg) => console.log(`[indexnow] ${msg}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url) => fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'cache-control': 'no-cache' } });

function key() {
  const file = readdirSync('public').find((f) => /^[0-9a-f]{32}\.txt$/.test(f));
  if (!file) throw new Error('public/ 搵唔到 key 檔');
  const value = readFileSync(`public/${file}`, 'utf8').trim();
  if (`${value}.txt` !== file) throw new Error('key 檔名同內容唔一致');
  return value;
}

function sitemapUrls() {
  return readdirSync('dist')
    .filter((f) => /^sitemap-\d+\.xml$/.test(f))
    .flatMap((f) => [...readFileSync(`dist/${f}`, 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]));
}

// 只計標題、description、<main> 內容；頁首、頁尾、CSS 改動唔會令全站重交
function fingerprint(url) {
  const html = readFileSync(`dist${new URL(url).pathname}index.html`, 'utf8');
  const title = html.match(/<title>[\s\S]*?<\/title>/)?.[0];
  const desc = html.match(/<meta name="description"[^>]*>/)?.[0];
  const main = html.match(/<main[\s\S]*<\/main>/)?.[0];
  if (!title || !desc || !main) throw new Error(`${url} 讀唔到標題、description 或 <main>`);
  const body = main
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '')
    .replace(/ data-astro-[\w-]+(="[^"]*")?/g, '')
    .replace(/\/_astro\/[^"' )]+/g, '');
  return createHash('sha256').update(title + desc + body).digest('hex').slice(0, 16);
}

async function prepare() {
  rmSync(PENDING, { force: true });
  const now = Object.fromEntries(sitemapUrls().map((u) => [u, fingerprint(u)]));
  const res = await get(`${SITE}/indexnow-manifest.json`);
  let live = {};
  if (res.ok) live = await res.json();
  else if (res.status !== 404) throw new Error(`讀唔到線上紀錄（HTTP ${res.status}），今次唔提交`);
  // 讀到線上版先寫新紀錄；讀唔到就唔寫，下次會全部重交，唔會漏
  writeFileSync(MANIFEST, JSON.stringify(now, null, 1));
  const urls = Object.keys(now).filter((u) => live[u] !== now[u]);
  writeFileSync(PENDING, JSON.stringify(urls));
  log(`${res.ok ? '' : '第一次執行；'}共 ${Object.keys(now).length} 頁，要提交 ${urls.length} 頁`);
}

async function submit() {
  const all = args.includes('--all');
  if (!all && !existsSync(PENDING)) return log('冇待提交紀錄，略過');
  const urlList = all ? sitemapUrls() : JSON.parse(readFileSync(PENDING, 'utf8'));
  if (!urlList.length) return log('冇頁面改動，唔使提交');
  const k = key();
  const keyLocation = `${SITE}/${k}.txt`;

  // 等 key 檔喺線上生效先提交，最多約 1 分鐘
  let ready = false;
  for (let i = 0; i < 6 && !ready; i++) {
    if (i) await wait(Number(process.env.INDEXNOW_WAIT_MS ?? 10000));
    ready = await get(keyLocation).then(async (r) => r.ok && (await r.text()).trim() === k).catch(() => false);
  }
  if (!ready) throw new Error('線上未見到 key 檔，今次冇提交');

  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host: HOST, key: k, keyLocation, urlList }),
    signal: AbortSignal.timeout(20000),
  });
  log(`HTTP ${res.status}，${[200, 202].includes(res.status) ? '已提交' : '提交失敗'} ${urlList.length} 條：`);
  urlList.forEach((u) => log(`  ${u}`));
  if (![200, 202].includes(res.status)) log(`回應：${(await res.text()).slice(0, 300)}`);
}

try {
  const branch = process.env.WORKERS_CI_BRANCH;
  if (branch !== 'main' && !args.includes('--force')) log(`唔係 production（branch：${branch ?? '本機'}），略過`);
  else if (args[0] === 'prepare') await prepare();
  else if (args[0] === 'submit') await submit();
  else log('用法：node scripts/indexnow.mjs prepare|submit [--all] [--force]');
} catch (err) {
  log(`出錯，唔影響部署：${err.message}`);
}
process.exitCode = 0;
