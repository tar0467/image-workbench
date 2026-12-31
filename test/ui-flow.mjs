// 可选的浏览器端到端测试（Playwright 驱动真实 Chrome）：
//   npm i -D playwright-core
//   npm run test:ui            （Windows 默认使用本机已安装的 Chrome / Edge；其他路径用 CHROME_PATH 指定）
// 它会启动一个独立的临时服务（默认端口 17860、数据目录 .devdata-a）并把截图写到 test/shots/。
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.WB_PORT || 17860);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = path.join(ROOT, '.devdata-' + (process.env.WB_TAG || 'a'));
const OUT = path.join(ROOT, 'test', 'shots');
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) { console.error('未找到 Chrome/Edge，请设置环境变量 CHROME_PATH 后重试'); process.exit(1); }

fs.mkdirSync(OUT, { recursive: true });
if (!process.env.WB_KEEP) fs.rmSync(DATA, { recursive: true, force: true });

const srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--data', DATA], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stdout.on('data', (d) => process.env.WB_VERBOSE && console.log('[srv]', String(d).trim()));
srv.stderr.on('data', (d) => console.log('[srv:err]', String(d).trim()));
for (let i = 0; i < 60; i++) { try { const r = await fetch(BASE + '/api/health'); if (r.ok) break; } catch (e) { /* */ } await new Promise((r) => setTimeout(r, 100)); }

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--lang=zh-CN', '--force-device-scale-factor=1'] });
const ctx = await browser.newContext({ viewport: { width: 1680, height: 960 }, locale: 'zh-CN' });
const page = await ctx.newPage();
const logs = [];
page.on('console', (m) => { if (['error'].includes(m.type())) logs.push(`[console.${m.type()}] ${m.text()}`); });
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}\n${(e.stack || '').split('\n').slice(0, 5).join('\n')}`));
page.on('requestfailed', (r) => logs.push(`[requestfailed] ${r.url()} ${r.failure() && r.failure().errorText}`));

const wait = (ms) => page.waitForTimeout(ms);
async function shot(name) { await page.screenshot({ path: path.join(OUT, name) }); console.log('shot', name); }
async function apiGet(p) { return page.evaluate(async (u) => (await fetch(u)).json(), p); }
async function waitFor(fn, label = '', timeout = 25000) {
  const t0 = Date.now();
  for (;;) {
    let v = false;
    try { v = await fn(); } catch (e) { /* */ }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timeout: ' + label);
    await wait(120);
  }
}
function assert(cond, msg) { if (cond) console.log('  ok -', msg); else { console.log('  FAIL -', msg); logs.push('ASSERT FAIL: ' + msg); } }

try {
  /* ---------------- Stage A: first load ---------------- */
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body.ready', { timeout: 10000 });
  await wait(400);
  await shot('A1-first-load.png');
  const cats = await page.$$eval('#projectTree .cat .cname', (els) => els.map((e) => e.textContent));
  assert(cats.includes('角色设定') && cats.includes('提示词历史') && cats.includes('视频素材'), '分类树包含 9 类: ' + cats.join(','));

  /* ---------------- Stage B: demo provider ---------------- */
  await page.click('#btnOnboardDemo');
  await waitFor(async () => !(await page.$eval('#genForm', (el) => el.classList.contains('hidden'))), 'genForm visible');
  await wait(500);
  await shot('B1-gen-form.png');
  const provText = await page.$eval('#genProvider', (el) => el.options[el.selectedIndex]?.textContent || '');
  const chips = await page.$$eval('#genModels .model-chip', (els) => els.map((e) => ({ t: e.textContent.replace(/\s+/g, ' ').trim(), on: e.classList.contains('on') })));
  console.log('provider:', provText, '| chips:', JSON.stringify(chips));
  assert(chips.length === 3, '演示服务商展示 3 个模型');

  /* ---------------- Stage C: generate (2 models, t2i) ---------------- */
  await page.fill('#genPrompt', '兔族少年，月光下的草原，银白色短发与兔耳，电影感逆光');
  // ensure pro + lite selected (pro is auto-selected first); click lite to add
  const liteOn = await page.$eval('#genModels [data-model="mock-image-lite"]', (el) => el.classList.contains('on'));
  if (!liteOn) await page.click('#genModels [data-model="mock-image-lite"]');
  // deselect flaky to keep the first run fast/clean
  const flakyOn = await page.$eval('#genModels [data-model="mock-image-flaky"]', (el) => el.classList.contains('on'));
  if (flakyOn) await page.click('#genModels [data-model="mock-image-flaky"]');
  await wait(200);
  await shot('C0-before-generate.png');
  const btnLabel = await page.$eval('#genBtnLabel', (el) => el.textContent);
  console.log('generate button:', btnLabel);
  assert(/2 模型 × 1 张 = 2 张/.test(btnLabel), '生成按钮显示多模型汇总: ' + btnLabel);
  await page.click('#btnGenerate');
  await waitFor(async () => {
    const st = await page.evaluate(() => ({ tab: document.querySelector('.rp-tab.active')?.dataset.tab, tasks: [...document.querySelectorAll('#taskList .task')].map((e) => e.className) }));
    return st.tab === 'tasks' && st.tasks.length === 2 && st.tasks.every((c) => c.includes('succeeded') || c.includes('failed'));
  }, 'tasks done', 30000);
  await wait(900);
  await shot('C1-tasks.png');
  // back to canvas
  await page.click('.rp-tab[data-tab="gen"]');
  await wait(300);
  // fit view
  await page.click('.cv-tools [data-tool="fit"]');
  await wait(500);
  await shot('C2-canvas-results.png');
  const nodes = await page.$$eval('#cvNodes .node', (els) => els.map((e) => ({ id: e.dataset.id, type: e.dataset.type, asset: e.dataset.asset, left: e.style.left, top: e.style.top })));
  console.log('nodes:', JSON.stringify(nodes));
  assert(nodes.length === 2 && nodes.every((n) => n.type === 'image'), '画布自动出现 2 个生成结果节点');
  const imgOk = await page.$$eval('#cvNodes .node-img', (els) => els.map((e) => e.complete && e.naturalWidth > 0));
  assert(imgOk.length === 2 && imgOk.every(Boolean), '结果图片可正常加载显示');
  const boot = await apiGet('/api/bootstrap');
  console.log('assets:', boot.assets.map((a) => `${a.model}|${a.origin}|${a.width}x${a.height}|cost=${a.cost}|placed=${a.placedCanvasId}`).join('  ;  '));
  assert(boot.assets.length === 2 && boot.assets.every((a) => a.validation.verified === 'full' && a.placedCanvasId), '2 张资产已校验落盘并标记已上画布');

  /* ---------------- Stage D: zoom / pan ---------------- */
  const before = await page.evaluate(() => ({ t: document.querySelector('#cvWorld').style.transform }));
  const cbox = await page.$eval('#canvasView', (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await page.mouse.move(cbox.x, cbox.y);
  await page.mouse.wheel(0, -400);
  await wait(300);
  const afterZoom = await page.evaluate(() => document.querySelector('#cvWorld').style.transform);
  console.log('transform:', before.t, '→', afterZoom);
  assert(before.t !== afterZoom, '滚轮缩放改变了画布 transform');
  await page.click('#cvZoom');
  await wait(200);
  await page.click('.cv-tools [data-tool="fit"]');
  await wait(400);
  await shot('D1-canvas-fit.png');


  /* ---------------- Stage E: text node + edge link + i2i generate ---------------- */
  const cvBox = await page.$eval('#canvasView', (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
  await page.click('.cv-tools [data-tool="text"]');
  await wait(300);
  await page.keyboard.type('银色短发兔耳少年 三视图，正面 侧面 背面，统一服装与比例');
  await wait(300);
  // click empty area to deselect
  await page.mouse.click(cvBox.x + 40, cvBox.y + cvBox.h - 60);
  await wait(200);
  let cv = (await apiGet(`/api/canvases/${boot.canvases[0].id}`)).canvas;
  assert(cv.nodes.length === 3 && cv.nodes.filter((n) => n.type === 'text').length === 1, '添加文本节点成功（共 3 个节点）');
  const textId = cv.nodes.find((n) => n.type === 'text').id;
  const imgNode1 = cv.nodes.find((n) => n.type === 'image');
  // link: drag from text node port to the first image node
  const portBox = await page.locator(`.node[data-id="${textId}"] .port`).boundingBox();
  const targetBox = await page.locator(`.node[data-id="${imgNode1.id}"]`).boundingBox();
  console.log('port', JSON.stringify(portBox), 'target', JSON.stringify(targetBox));
  await page.mouse.move(portBox.x + portBox.width / 2, portBox.y + portBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + Math.min(80, targetBox.height / 2), { steps: 12 });
  await wait(150);
  await shot('E0-linking.png');
  await page.mouse.up();
  await wait(400);
  cv = (await apiGet(`/api/canvases/${boot.canvases[0].id}`)).canvas;
  assert(cv.edges.length === 1 && cv.edges[0].from === textId && cv.edges[0].to === imgNode1.id, '从节点端口拖拽成功建立图片关联: ' + JSON.stringify(cv.edges));
  // select text node & generate from it (i2i using linked image as reference)
  await page.locator(`.node[data-id="${textId}"] .node-head`).click();
  await wait(300);
  const inspHtml = await page.$eval('#cvInspector', (el) => el.innerText.replace(/\s+/g, ' '));
  console.log('inspector(text):', inspHtml);
  await shot('E1-text-selected.png');
  await page.click('#cvInspector [data-act="gen"]');
  await waitFor(async () => {
    const b = await apiGet('/api/bootstrap');
    const t = b.tasks.slice(-2);
    return b.tasks.length === 4 && t.every((x) => x.status === 'succeeded') && t.every((x) => x.mode === 'i2i');
  }, 'text-node i2i tasks done', 30000);
  let b2 = await apiGet('/api/bootstrap');
  const i2iTasks = b2.tasks.slice(-2);
  assert(i2iTasks.every((t) => t.mode === 'i2i' && t.references.length === 1 && t.references[0] === imgNode1.assetId), '文本节点生成：沿关联边把图片作为参考图（2 个模型均图生图）');
  await wait(500);
  await page.click('.cv-tools [data-tool="fit"]');
  await wait(500);
  await shot('E2-after-text-generate.png');

  /* ---------------- Stage F: marquee batch generation ---------------- */
  await page.click('.cv-tools [data-tool="text"]');
  await wait(250);
  await page.keyboard.type('兔族少年 表情参考：开心大笑，半身特写，柔和光线');
  await wait(200);
  await page.keyboard.press('Escape');
  await page.mouse.click(cvBox.x + 40, cvBox.y + 140);
  await wait(200);
  await page.click('.cv-tools [data-tool="fit"]');
  await wait(500);
  const tboxes = await page.$$eval('.node[data-type="text"]', (els) => els.map((e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, r: r.right, b: r.bottom }; }));
  console.log('text boxes', JSON.stringify(tboxes));
  const sx = cvBox.x + 30, sy = cvBox.y + 110;
  const ex = Math.max(...tboxes.map((b) => b.r)) + 14, ey = Math.max(...tboxes.map((b) => b.b)) + 14;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move((sx + ex) / 2, (sy + ey) / 2, { steps: 6 });
  await page.mouse.move(ex, ey, { steps: 8 });
  await wait(200);
  await shot('F0-marquee.png');
  await page.mouse.up();
  await wait(400);
  const inspMulti = await page.$eval('#cvInspector', (el) => el.innerText.replace(/\s+/g, ' '));
  console.log('inspector(multi):', inspMulti);
  assert(/框选批量生成 · 2 条提示词/.test(inspMulti), '框选多个文本节点 → 出现「框选批量生成 · 2 条提示词」');
  await shot('F1-marquee-selected.png');
  const tasksBefore = (await apiGet('/api/bootstrap')).tasks.length;
  await page.click('#cvInspector [data-act="batch-text"]');
  await waitFor(async () => {
    const b = await apiGet('/api/bootstrap');
    const fresh = b.tasks.slice(tasksBefore);
    return fresh.length === 4 && fresh.every((x) => ['succeeded', 'failed', 'partial'].includes(x.status));
  }, 'batch tasks done', 45000);
  b2 = await apiGet('/api/bootstrap');
  const batchTasks = b2.tasks.slice(tasksBefore);
  console.log('batch tasks:', batchTasks.map((t) => `${t.mode}|n=${t.n}|refs=${t.references.length}|${t.status}|${t.error || ''}`).join('  ;  '));
  assert(batchTasks.length === 4 && batchTasks.every((t) => t.status === 'succeeded'), '框选批量生成：2 条提示词 × 2 个模型 = 4 个任务全部成功');
  await wait(500);
  await page.click('.cv-tools [data-tool="fit"]');
  await wait(600);
  await shot('F2-after-batch.png');

  /* ---------------- Stage G: compare (multi-select image nodes) ---------------- */
  cv = (await apiGet(`/api/canvases/${boot.canvases[0].id}`)).canvas;
  // pick two image nodes that are actually clickable (not covered by another node)
  const clickable = await page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll('#cvNodes .node[data-type="image"]')) {
      const r = el.getBoundingClientRect();
      for (const [fx, fy] of [[0.5, 0.3], [0.25, 0.25], [0.75, 0.25], [0.5, 0.6]]) {
        const x = r.left + r.width * fx, y = r.top + r.height * fy;
        const top = document.elementFromPoint(x, y);
        if (top && top.closest('.node') === el) { out.push({ id: el.dataset.id, x, y }); break; }
      }
    }
    return out;
  });
  console.log('clickable image nodes:', JSON.stringify(clickable.map((c) => c.id)));
  if (clickable.length < 2) throw new Error('not enough clickable image nodes: ' + clickable.length);
  const imgNodes = clickable.slice(0, 2);
  await page.mouse.click(imgNodes[0].x, imgNodes[0].y);
  await page.keyboard.down('Shift');
  await page.mouse.click(imgNodes[1].x, imgNodes[1].y);
  await page.keyboard.up('Shift');
  await wait(350);
  const inspCmp = await page.$eval('#cvInspector', (el) => el.innerText.replace(/\s+/g, ' '));
  console.log('inspector(2 images):', inspCmp);
  await shot('G0-two-images-selected.png');
  await page.click('#cvInspector [data-act="compare"]');
  await page.waitForSelector('.compare-modal .cmp-stage img', { timeout: 5000 });
  await wait(600);
  await shot('G1-compare.png');
  const cmpBox = await page.locator('.compare-modal .cmp-stage').first().boundingBox();
  await page.mouse.move(cmpBox.x + cmpBox.width / 2, cmpBox.y + cmpBox.height / 2);
  await page.mouse.wheel(0, -300);
  await wait(300);
  const ztxt = await page.$eval('.compare-modal .cmp-zoom', (el) => el.textContent);
  assert(ztxt !== '100%', '并排对比同步缩放生效: ' + ztxt);
  await shot('G2-compare-zoomed.png');
  await page.keyboard.press('Escape');
  await wait(350);

  /* ---------------- Stage H: lightbox / loupe / reuse ---------------- */
  await page.mouse.dblclick(imgNodes[0].x, imgNodes[0].y);
  await page.waitForSelector('.lightbox-modal .lb-img', { timeout: 5000 });
  await wait(700);
  await shot('H1-lightbox.png');
  await page.click('.lightbox-modal [data-lb="loupe"]');
  const lbImg = await page.locator('.lightbox-modal .lb-img').boundingBox();
  await page.mouse.move(lbImg.x + lbImg.width * 0.55, lbImg.y + lbImg.height * 0.45);
  await wait(350);
  await shot('H2-lightbox-loupe.png');
  const loupeVisible = await page.$eval('.lightbox-modal .loupe', (el) => getComputedStyle(el).display !== 'none');
  assert(loupeVisible, '局部放大镜在鼠标悬停时显示');
  const promptBefore = await page.$eval('.lightbox-modal .lb-prompt', (el) => el.textContent.trim());
  await page.click('.lightbox-modal [data-lb="reuse"]');
  await wait(500);
  const promptAfter = await page.$eval('#genPrompt', (el) => el.value);
  const tabNow = await page.$eval('.rp-tab.active', (el) => el.dataset.tab);
  assert(tabNow === 'gen' && promptAfter === promptBefore, '原图预览里「复用参数」把提示词填回生成面板');
  await shot('H3-after-reuse.png');

  /* ---------------- Stage I: library, compare tray, lightbox category move ---------------- */
  await page.click('#projectTree .cat[data-cat="char"]');
  await page.waitForSelector('#libraryView .card', { timeout: 5000 });
  await wait(600);
  await shot('I1-library-char.png');
  const cardCount = await page.locator('#libraryView .card').count();
  console.log('cards in 角色设定:', cardCount);
  await page.locator('#libraryView .card').nth(0).hover();
  await page.locator('#libraryView .card').nth(0).locator('.card-acts [data-act="cmp"]').click();
  await page.locator('#libraryView .card').nth(1).hover();
  await page.locator('#libraryView .card').nth(1).locator('.card-acts [data-act="cmp"]').click();
  await wait(300);
  await shot('I2-compare-tray.png');
  await page.click('#compareTray [data-act="start"]');
  await page.waitForSelector('.compare-modal .cmp-stage img', { timeout: 5000 });
  await wait(500);
  await shot('I3-compare-from-library.png');
  await page.keyboard.press('Escape');
  await wait(300);
  // open first card, move to 三视图
  await page.locator('#libraryView .card .card-thumb').first().click();
  await page.waitForSelector('.lightbox-modal .lb-meta', { timeout: 5000 });
  await page.selectOption('.lightbox-modal [data-lb-cat]', 'turnaround');
  await wait(500);
  await shot('I4-lightbox-category.png');
  await page.keyboard.press('Escape');
  await wait(400);
  await page.click('#projectTree .cat[data-cat="turnaround"]');
  await wait(600);
  const turCards = await page.locator('#libraryView .card').count();
  assert(turCards === 1, '原图里修改归档分类后，素材出现在「三视图」(' + turCards + ')');
  await shot('I5-library-turnaround.png');

  /* ---------------- Stage J: prompt history view + reuse ---------------- */
  await page.click('#projectTree .cat[data-cat="prompt"]');
  await page.waitForSelector('#historyView .hist-card', { timeout: 5000 });
  await wait(500);
  await shot('J1-prompt-history-view.png');
  const histCards = await page.locator('#historyView .hist-card').count();
  console.log('history entries in main view:', histCards);
  await page.locator('#historyView .hist-card').first().locator('[data-act="reuse"]').click();
  await wait(500);
  const tabAfterHist = await page.$eval('.rp-tab.active', (el) => el.dataset.tab);
  const promptAfterHist = await page.$eval('#genPrompt', (el) => el.value);
  assert(tabAfterHist === 'gen' && promptAfterHist.length > 0, '提示词历史「复用参数」填回生成面板');
  await shot('J2-history-reuse.png');

  /* ---------------- Stage K: settings modal ---------------- */
  await page.click('#btnOpenSettings');
  await page.waitForSelector('.settings-modal .set-prov', { timeout: 5000 });
  await wait(500);
  await shot('K1-settings-providers.png');
  await page.click('.settings-modal [data-act="new-provider"]');
  await wait(400);
  await shot('K2-settings-new-provider.png');
  await page.fill('#edBase', 'https://api.openai.com');
  await wait(200);
  const ep = await page.$eval('.settings-modal .endpoint', (el) => el.textContent);
  assert(ep === 'https://api.openai.com/v1/images/generations' || ep.includes('/v1'), 'Base URL 自动补 /v1 并预览请求地址: ' + ep);
  await page.click('.settings-modal [data-set-tab="general"]');
  await wait(400);
  await shot('K3-settings-general.png');
  await page.keyboard.press('Escape');
  await wait(300);

  /* ---------------- Stage L: reload persistence ---------------- */
  const beforeReload = await apiGet('/api/bootstrap');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body.ready', { timeout: 10000 });
  await wait(1100);
  await shot('L1-after-reload.png');
  const nodesAfter = await page.$$eval('#cvNodes .node', (els) => els.length);
  const imgsLoaded = await page.$$eval('#cvNodes .node-img', (els) => els.every((e) => e.complete && e.naturalWidth > 0));
  assert(nodesAfter >= 8, '刷新页面后画布节点仍在 (' + nodesAfter + ')');
  assert(imgsLoaded, '刷新后所有生成图片仍可加载（不依赖浏览器临时地址）');
  assert(beforeReload.assets.length >= 8, '资产库累计 ' + beforeReload.assets.length + ' 个已校验落盘素材');

  /* ---------------- Stage M: upload image in library ---------------- */
  await page.click('#projectTree .cat[data-cat="outfit"]');
  await wait(500);
  await page.screenshot({ path: path.join(OUT, 'M0-library-outfit-empty.png') });
  await page.setInputFiles('#filePickImage', path.join(ROOT, 'test-assets', 'upload-sample.png'));
  await waitFor(async () => (await page.locator('#libraryView .card').count()) === 1, 'upload card appears', 8000);
  await wait(700);
  const outfitCards = await page.locator('#libraryView .card').count();
  await shot('M1-after-upload.png');
  assert(outfitCards === 1, '上传图片后出现在「服装参考」，卡片数=' + outfitCards);
  const upInfo = await page.evaluate(async () => (await (await fetch('/api/bootstrap')).json()).assets.filter((a) => a.source === 'upload').map((a) => `${a.originalName}|${a.width}x${a.height}|${a.validation.format}|${a.category}`));
  console.log('uploaded:', upInfo.join(' ; '));
  assert(upInfo.length === 1 && upInfo[0].includes('upload-sample.png'), '上传文件已校验落盘: ' + upInfo.join(';'));


  /* ---------------- Stage N: task failure in UI + retry + logs ---------------- */
  // go back to canvas via sidebar "画布" link
  await page.click('#projectTree .cat.canvas-link');
  await wait(500);
  await page.locator('#genModels [data-model="mock-image-pro"]').click(); // toggle off
  await page.locator('#genModels [data-model="mock-image-flaky"]').click(); // toggle on
  await page.click('#genAdv summary');
  await page.fill('#genRetries', '0');
  await page.dispatchEvent('#genRetries', 'change');
  await page.fill('#genPrompt', '界面重试测试 flaky-ui');
  await wait(200);
  const btnLabel2 = await page.$eval('#genBtnLabel', (el) => el.textContent);
  console.log('gen button (flaky only):', btnLabel2);
  await page.click('#btnGenerate');
  await waitFor(async () => {
    const b = await apiGet('/api/bootstrap');
    const t = b.tasks[b.tasks.length - 1];
    return t && t.prompt === '界面重试测试 flaky-ui' && t.status === 'failed';
  }, 'flaky UI task failed', 15000);
  await wait(500);
  const failCard = page.locator('#taskList .task').first();
  const failTxt = (await failCard.innerText()).replace(/\s+/g, ' ');
  console.log('failed task card:', failTxt.slice(0, 160));
  assert(/失败/.test(failTxt) && /503/.test(failTxt), '界面任务卡显示失败与 503 原因');
  await failCard.locator('[data-act="logs"]').click();
  await wait(200);
  const logTxt = await failCard.locator('.t-logs').innerText();
  assert(/503/.test(logTxt), '展开任务日志能看到接口错误详情');
  await shot('N1-task-failed-logs.png');
  // retry via UI
  const beforeRetryCount = (await apiGet('/api/bootstrap')).tasks.length;
  await failCard.locator('[data-act="retry"]').click();
  await waitFor(async () => {
    const b = await apiGet('/api/bootstrap');
    const t = b.tasks[b.tasks.length - 1];
    return b.tasks.length === beforeRetryCount + 1 && t.status === 'succeeded' && t.retriedFrom;
  }, 'UI retry succeeded', 15000);
  await wait(600);
  await shot('N2-task-retried.png');
  assert(true, '界面「重试」按钮：新任务成功且 retriedFrom 指向失败任务');
  // restore panel state: reselect pro, retries 1
  await page.locator('#taskList .task').first().locator('[data-act="reuse"]').click();
  await wait(300);
  const reusedPrompt = await page.$eval('#genPrompt', (el) => el.value);
  assert(reusedPrompt === '界面重试测试 flaky-ui', '任务卡「复用参数」把提示词填回面板');

  /* ---------------- Stage O: project modal, new canvas, undo/redo ---------------- */
  await page.click('#topProjectBtn');
  await page.waitForSelector('.modal .pm-canvas-row', { timeout: 5000 });
  await wait(300);
  await shot('O1-project-modal.png');
  await page.fill('#pmCanvasName', '表情设定');
  await page.click('.modal [data-pm="newcanvas"]');
  await wait(700);
  const rows = await page.locator('.modal .pm-canvas-row').count();
  assert(rows === 2, '项目设置里新建画布后列表有 2 个画布');
  await page.locator('.modal .pm-canvas-row', { hasText: '表情设定' }).locator('[data-pm="open"]').click();
  await wait(900);
  const cvName = await page.$eval('#cvName', (el) => el.textContent);
  const nodesOnNew = await page.locator('#cvNodes .node').count();
  assert(cvName === '表情设定' && nodesOnNew === 0, '切换到新画布「表情设定」为空白');
  // add text node, delete with keyboard, undo with Ctrl+Z, redo with Ctrl+Shift+Z
  await page.click('.cv-tools [data-tool="text"]');
  await wait(300);
  await page.keyboard.type('撤销重做测试');
  await wait(250);
  const n1 = await page.locator('#cvNodes .node').count();
  // click node head to focus selection (not typing) then Delete
  await page.locator('#cvNodes .node-text .node-head').click();
  await page.keyboard.press('Delete');
  await wait(300);
  const n2 = await page.locator('#cvNodes .node').count();
  await page.keyboard.press('Control+z');
  await wait(400);
  const n3 = await page.locator('#cvNodes .node').count();
  await page.keyboard.press('Control+Shift+z');
  await wait(400);
  const n4 = await page.locator('#cvNodes .node').count();
  console.log('undo/redo counts:', n1, n2, n3, n4);
  assert(n1 === 1 && n2 === 0 && n3 === 1 && n4 === 0, '删除节点 → Ctrl+Z 恢复 → Ctrl+Shift+Z 重做');
  await shot('O2-new-canvas.png');
  // cleanup: delete the test canvas via project modal and return to 主画布
  await page.click('#topProjectBtn');
  await page.waitForSelector('.modal .pm-canvas-row', { timeout: 5000 });
  await page.locator('.modal .pm-canvas-row', { hasText: '表情设定' }).locator('[data-pm="delcanvas"]').click();
  await page.waitForSelector('.modal .modal-foot .btn.danger', { timeout: 5000 });
  await page.click('.modal .modal-foot .btn.danger');
  await wait(800);
  const rowsAfter = await page.locator('.modal .pm-canvas-row').count();
  assert(rowsAfter === 1, '确认删除测试画布后剩 1 个画布');
  await page.keyboard.press('Escape');
  await wait(700);
  const backNodes = await page.locator('#cvNodes .node').count();
  assert(backNodes >= 10, '切回主画布后节点仍在 (' + backNodes + ')');
  await shot('O3-back-to-main.png');

  console.log('\nERRORS:', logs.length ? '\n' + logs.join('\n') : 'none');
} catch (e) {
  console.log('\n[FLOW ERROR]', e.message);
  await shot('zz-error.png').catch(() => {});
  console.log('ERRORS:', logs.join('\n') || 'none');
} finally {
  await browser.close();
  srv.kill();
}
