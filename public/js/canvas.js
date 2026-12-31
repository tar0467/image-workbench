import { captureFrame } from './frame.js';
const assetMime = 'application/x-workbench-asset';
// Infinite canvas: pan/zoom, image/text/video nodes, typed edges, marquee selection,
// batch-generation actions (框选批量生成), undo/redo, minimap, placement of generated results.
import { $, $$, esc, icon, clamp, toast, confirmDlg, uid } from './util.js';
import {
  S, on, emit, api, assetById, categoryById, currentProvider, selectedPanelModels, computeSize,
  addRefs, applyAssetToPanel, importFiles, submitJobs, setTab, panelChanged, modelName, assetUrl,
  copyAssetImage, clearGenTarget, bindGenTarget, syncTargetRefs, nodeLinkedRefs, nodeLinkedText,
} from './state.js';
import { openLightbox, openCompare } from './viewer.js';
import { openCozyclayStudio } from './cozyclay.js';

const CELL_W = 340;
const GRID_STEP = 368; // node width + 28 gap
const GRID_GAP = 28;

const C = {
  el: null, world: null, svg: null, nodesEl: null, marquee: null, inspector: null, empty: null,
  toolbar: null, zoomLabel: null, countEl: null, nameEl: null, minimap: null, minimapWrap: null,
  V: { x: 0, y: 0, k: 1 },
  space: false, hand: false,
  pan: null, drag: null, link: null, box: null,
  undo: [], redo: [],
  editTarget: null, cascade: 0,
  saveTimer: null, dirty: false, draggingFlag: false, pendingReconcile: false,
  mm: null, mmDrag: false, mmRaf: 0, drawRaf: 0,
};

/* ============================== helpers ============================== */
const isTyping = (t) => {
  if (!t) return false;
  const tag = t.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable;
};
function findNode(id) { return S.canvas ? S.canvas.nodes.find((n) => n.id === id) : null; }
function cellForAsset(a) {
  const w = CELL_W;
  let h = 340;
  if (a && a.width && a.height) h = Math.round(w * a.height / a.width);
  return { w, h: clamp(h, 190, 470) };
}
function elRect() { return C.el.getBoundingClientRect(); }
function viewSize() { const r = elRect(); return { w: r.width || 900, h: r.height || 620 }; }

export function getViewportCenterWorld() {
  const { w, h } = viewSize();
  return { x: (w / 2 - C.V.x) / C.V.k, y: (h / 2 - C.V.y) / C.V.k };
}
function screenToWorld(clientX, clientY) {
  const r = elRect();
  return { x: (clientX - r.left - C.V.x) / C.V.k, y: (clientY - r.top - C.V.y) / C.V.k };
}

/**
 * Find a free rectangle (node grid) starting from (x, y) so new nodes / result grids don't pile up
 * on top of existing nodes or other rectangles reserved earlier in the same batch.
 */
export function visibleWorldRect() {
  const { w, h } = viewSize();
  return {
    x: (-C.V.x + 24) / C.V.k, y: (-C.V.y + 72) / C.V.k,
    w: (w - 48) / C.V.k, h: Math.max(120, h - 72 - 96) / C.V.k,
  };
}

function overlapsAt(X, Y, w, h, gap, extra) {
  for (const n of S.canvas.nodes) {
    if (X < n.x + n.w + gap && X + w + gap > n.x && Y < n.y + n.h + gap && Y + h + gap > n.y) return true;
  }
  for (const r of extra) {
    if (X < r.x + r.w + gap && X + w + gap > r.x && Y < r.y + r.h + gap && Y + h + gap > r.y) return true;
  }
  return false;
}

export function findFreeSpot(x, y, w, h, opts = {}) {
  const { extra = [], prefer = 'right', stayInView = false } = opts;
  const gap = 36;
  const view = stayInView ? visibleWorldRect() : null;
  const inView = (X, Y) => !view || (X >= view.x - 1 && Y >= view.y - 1 && X + w <= view.x + view.w + 1 && Y + h <= view.y + view.h + 1);
  const run = (requireView) => {
    const x0 = Math.round(x), y0 = Math.round(y);
    let px = x0, py = y0;
    for (let k = 0; k < 140; k++) {
      if ((!requireView || inView(px, py)) && !overlapsAt(px, py, w, h, gap, extra)) return { x: px, y: py };
      if (prefer === 'down') { py += h + gap; if (k % 4 === 3) { px += w + gap; py = y0; } }
      else { px += w + gap; if (k % 4 === 3) { py += h + gap; px = x0; } }
    }
    return null;
  };
  const free = run(!!view);
  if (free) return free;
  // crowded view / oversized grid: fall back to the requested anchor (keeps new nodes visible & focusable)
  return { x: Math.round(x), y: Math.round(y) };
}

/* ============================== init ============================== */
export function initCanvas() {
  document.addEventListener('contextmenu', e=>{
    const card=e.target.closest('.node-image');
    const a=card && findNode(card.dataset.id);
    if (!a?.assetId) return;
    e.preventDefault();
    if (addRefs([a.assetId])) {setTab('gen');toast('已加入下一次生成的参考图','ok');}
  });
  const root = $('#canvasView');
  C.el = root;
  root.innerHTML = `
    <div class="cv-world" id="cvWorld">
      <svg class="cv-edges" id="cvEdges" width="1" height="1"></svg>
      <div class="cv-nodes" id="cvNodes"></div>
    </div>
    <div class="cv-marquee hidden" id="cvMarquee"></div>

    <div class="cv-topbar" id="cvTopbar">
      <div class="cv-title">
        <span class="cv-name" id="cvName">画布</span>
        <span class="cv-pill" id="cvCount"></span>
      </div>
      <div class="asset-shelf" hidden></div>
      <div class="cv-tools">
        <button data-tool="assets" title="拖放已有图片和视频">${icon('layers', 15)} 资产</button>
        <button data-tool="hand" title="平移工具（或按住空格 / Alt 拖动）">${icon('move', 15)}</button>
        <span class="tb-sep"></span>
        <button data-tool="text" title="添加文本节点">${icon('text', 15)}<span>文本</span></button>
        <button data-tool="image" title="上传图片节点（也可直接把图片拖进画布）">${icon('image', 15)}<span>图片</span></button>
        <button data-tool="video" title="上传视频节点">${icon('video', 15)}<span>视频</span></button>
        <button data-tool="blank-image" title="添加空白图片节点：点击后在右侧生成，连线到它的图片自动作为参考图">${icon('image', 15)}<span>空白图片</span></button>
        <button data-tool="blank-video" title="添加空白视频节点：点击后在右侧上传/绑定视频">${icon('video', 15)}<span>空白视频</span></button>
        <button data-tool="cozyclay" title="打开 3D 预演（CozyClay）：在本机启动 3D 编辑器，新标签页打开">${icon('cube', 15)}<span>3D 预演</span></button>
        <span class="tb-sep"></span>
        <button data-tool="undo" title="撤销 (Ctrl+Z)">${icon('retry', 15)}</button>
        <button data-tool="redo" title="重做 (Ctrl+Shift+Z)"><span class="flip-x">${icon('retry', 15)}</span></button>
        <span class="tb-sep"></span>
        <button data-tool="zoomout" title="缩小">${icon('zoom-out', 15)}</button>
        <button class="cv-zoom" id="cvZoom" title="点击恢复 100%">100%</button>
        <button data-tool="zoomin" title="放大">${icon('zoom-in', 15)}</button>
        <button data-tool="fit" title="适应全部节点 (0)">${icon('fit', 15)}</button>
      </div>
    </div>

    <div class="cv-hint" id="cvHint">${icon('info', 12)} 空格 / Alt / 中键拖动平移 · 滚轮缩放 · 空白处拖动框选 · 节点右侧圆点拖到另一节点建立关联</div>

    <div class="cv-empty hidden" id="cvEmpty">
      <div class="cv-empty-card">
        <div class="cv-empty-ico">${icon('layers', 28)}</div>
        <h3>空白画布</h3>
        <p>在右侧「生成」里提交提示词，返回的图片会立即落盘校验并自动排列到这里。也可以先放几个节点试试手。</p>
        <div class="cv-empty-acts">
          <button class="btn primary sm" data-empty="gen">${icon('sparkles', 14)} 打开生成面板</button>
          <button class="btn sm" data-empty="text">${icon('text', 14)} 示例提示词</button>
          <button class="btn sm" data-empty="image">${icon('image', 14)} 上传图片</button>
          <button class="btn sm" data-empty="video">${icon('video', 14)} 上传视频</button>
        </div>
      </div>
    </div>

    <div class="cv-minimap-wrap hidden" id="cvMinimapWrap"><canvas id="cvMinimap" width="200" height="132"></canvas></div>
    <div class="cv-inspector hidden" id="cvInspector"></div>`;

  C.world = $('#cvWorld'); C.svg = $('#cvEdges'); C.nodesEl = $('#cvNodes'); C.marquee = $('#cvMarquee');
  C.inspector = $('#cvInspector'); C.empty = $('#cvEmpty'); C.toolbar = $('#cvTopbar');
  C.zoomLabel = $('#cvZoom'); C.countEl = $('#cvCount'); C.nameEl = $('#cvName');
  C.minimap = $('#cvMinimap'); C.minimapWrap = $('#cvMinimapWrap');

  bindEvents();
  bindBus();
}

/* ============================== events ============================== */
function bindEvents() {
  const el = C.el;

  el.addEventListener('wheel', (e) => {
    if (S.view.type !== 'canvas') return;
    if (e.target.closest('.cv-topbar, .cv-inspector, .cv-minimap-wrap')) return;
    // 文本框内滚动上下文：滚轮优先滚动文字，滑到顶/底后才缩放画布
    const ta = e.target.closest('.node-textarea');
    if (ta && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const canScroll = ta.scrollHeight > ta.clientHeight + 1;
      if (canScroll) {
        const atTop = ta.scrollTop <= 0;
        const atBottom = ta.scrollTop + ta.clientHeight >= ta.scrollHeight - 1;
        if ((e.deltaY > 0 && !atBottom) || (e.deltaY < 0 && !atTop)) return;
      }
    }
    e.preventDefault();
    const d = clamp(e.deltaY, -260, 260);
    zoomAt(e.clientX, e.clientY, Math.exp(-d * 0.0016));
  }, { passive: false });

  el.addEventListener('pointerdown', (e) => {
    if (S.view.type !== 'canvas' || !S.canvas) return;
    if (e.target.closest('.cv-topbar, .cv-inspector, .cv-minimap-wrap, .cv-empty, .cv-hint')) return;
    // pan gestures: middle button / space / hand tool / Alt — allowed on empty canvas and nodes
    if (e.button === 1 || (e.button === 0 && (C.space || C.hand || e.altKey))) { startPan(e); return; }
    if (e.target.closest('.node') || e.target.closest('.cv-edges')) return;
    if (e.button === 0) startMarquee(e);
  });

  el.addEventListener('dblclick', (e) => { /* handled per node */ });

  C.nodesEl.addEventListener('pointerdown', onNodePointerDown);
  C.nodesEl.addEventListener('input', (e) => {
    const ta = e.target.closest('.node-textarea');
    if (!ta) return;
    const node = findNode(ta.closest('.node').dataset.id);
    if (node) { node.text = ta.value; scheduleSave(); }
  });
  C.nodesEl.addEventListener('focusin', (e) => {
    const ta = e.target.closest('.node-textarea');
    if (!ta) return;
    const id = ta.closest('.node').dataset.id;
    if (!S.selNodes.has(id)) setSelection(new Set([id]), null);
    if (C.editTarget !== ta) { C.editTarget = ta; pushUndo(snapshot()); }
  });
  C.nodesEl.addEventListener('dblclick', (e) => {
    if (e.target.closest('[data-frame]')) return;
    const nodeEl = e.target.closest('.node-image, .node-video');
    if (nodeEl) openNodeViewer(nodeEl.dataset.id);
  });
  C.nodesEl.addEventListener('loadedmetadata', (e) => {
    const v = e.target;
    if (!v.matches || !v.matches('.node-video-el')) return;
    const nodeEl = v.closest('.node'); const node = nodeEl && findNode(nodeEl.dataset.id);
    if (!node || !v.videoWidth) return;
    const h = clamp(Math.round(node.w * v.videoHeight / v.videoWidth), 160, 520);
    if (Math.abs(h - node.h) > 2) { node.h = h; nodeEl.style.height = h + 'px'; renderEdges(); scheduleSave(); }
  }, true);

  C.svg.addEventListener('pointerdown', (e) => {
    const g = e.target.closest('[data-edge]');
    if (!g) return;
    e.stopPropagation();
    setSelection(new Set(), g.dataset.edge);
  });

  C.toolbar.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tool]');
    if (!btn) return;
    const t = btn.dataset.tool;
    if (t === 'hand') { C.hand = !C.hand; btn.classList.toggle('on', C.hand); el.classList.toggle('hand', C.hand); }
    else if (t === 'assets') { shelf.hidden = !shelf.hidden; refreshShelf(); }
    else if (t === 'text') addTextNode('');
    else if (t === 'image') pickFiles('image');
    else if (t === 'video') pickFiles('video');
    else if (t === 'blank-image') addBlankNode('image');
    else if (t === 'blank-video') addBlankNode('video');
    else if (t === 'cozyclay') openCozyclayStudio();
    else if (t === 'undo') undo();
    else if (t === 'redo') redo();
    else if (t === 'zoomin') { const s = viewSize(); zoomAtClientCenter(C.V.k * 1.25); }
    else if (t === 'zoomout') zoomAtClientCenter(C.V.k * 0.8);
    else if (t === 'fit') fitView();
  });
  C.zoomLabel.addEventListener('click', () => zoomAtClientCenter(1));

  C.empty.addEventListener('click', (e) => {
    const b = e.target.closest('[data-empty]');
    if (!b) return;
    const a = b.dataset.empty;
    if (a === 'gen') { setTab('gen'); emit('focus-prompt'); }
    else if (a === 'text') addTextNode('月光下的兔族少年，银白色短发与兔耳，身穿粗布斗篷，站在开满荧光草的草原上，远处是村落灯火，电影感逆光，细腻光影，高细节');
    else if (a === 'image') pickFiles('image');
    else if (a === 'video') pickFiles('video');
  });

  C.inspector.addEventListener('click', onInspectorClick);
  C.inspector.addEventListener('change', onInspectorChange);

  // minimap interactions
  C.minimapWrap.addEventListener('pointerdown', (e) => { C.mmDrag = true; C.minimapWrap.setPointerCapture(e.pointerId); jumpFromMinimap(e); });
  C.minimapWrap.addEventListener('pointermove', (e) => { if (C.mmDrag) jumpFromMinimap(e); });
  C.minimapWrap.addEventListener('pointerup', () => { C.mmDrag = false; scheduleSave(); });
  C.minimapWrap.addEventListener('pointercancel', () => { C.mmDrag = false; });

  window.addEventListener('pointermove', onWindowMove);
  window.addEventListener('pointerup', onWindowUp);
  window.addEventListener('pointercancel', onWindowUp);

  const shelf = el.querySelector('.asset-shelf');
  function refreshShelf() {
    if (shelf.hidden) return;
    const items = S.assets.filter(a => a.projectId === S.projectId && ['image','video'].includes(a.kind)).reverse();
    shelf.innerHTML = `<header>拖到画布或点击添加 <button class="btn sm" data-close>关闭</button></header>` + (items.map(a => `
      <button draggable="true" data-item="${esc(a.id)}" title="${esc(shortTitle(a,80))}">
        ${a.kind === 'video' ? `<video muted preload="metadata" src="${assetUrl(a)}"></video>` : `<img loading="lazy" src="${assetUrl(a)}">`}
        ${a.kind === 'video' ? '▶ ' : ''}${esc(shortTitle(a,14))}</button>`).join('') || '当前项目暂无资产');
  }
  for (const event of ['asset','assets','asset-removed','bootstrap']) on(event, refreshShelf);
  on('canvas', () => { shelf.hidden = true; });
  shelf.addEventListener('click', e => {
    if (e.target.closest('[data-close]')) shelf.hidden = true;
    const a = assetById(e.target.closest('[data-item]')?.dataset.item);
    if (a && a.projectId === S.projectId) placeAssets([a], a.kind);
  });
  shelf.addEventListener('dragstart', e => {
    const item = e.target.closest('[data-item]');
    if (!item) return;
    e.dataTransfer.setData(assetMime, item.dataset.item);
    e.dataTransfer.effectAllowed = 'copy';
  });
  C.nodesEl.addEventListener('click', e => {
    const btn = e.target.closest('[data-frame]');
    if (!btn) return;
    const node = btn.closest('.node');
    captureFrame(node.querySelector('video'), assetById(node.dataset.asset), btn);
  });
  // drag & drop files onto canvas
  el.addEventListener('dragover', (e) => {
    if (S.view.type !== 'canvas') return;
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).some(t => t === 'Files' || t === assetMime)) { e.preventDefault(); el.classList.add('file-over'); }
  });
  el.addEventListener('dragleave', (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove('file-over'); });
  el.addEventListener('drop', async (e) => {
    if (S.view.type !== 'canvas') return;
    el.classList.remove('file-over');
    const id = e.dataTransfer?.getData(assetMime);
    if (id) {
      e.preventDefault();
      const a = assetById(id);
      if (a && a.projectId === S.projectId && !e.target.closest('.asset-shelf')) placeAssets([a], a.kind, screenToWorld(e.clientX, e.clientY));
      return;
    }
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    el.classList.remove('file-over');
    const files = Array.from(e.dataTransfer.files);
    const images = files.filter((f) => /^image\//.test(f.type));
    const videos = files.filter((f) => /^video\//.test(f.type));
    if (images.length) await addUploadedAsNodes(images, 'image', screenToWorld(e.clientX, e.clientY));
    if (videos.length) await addUploadedAsNodes(videos, 'video', screenToWorld(e.clientX, e.clientY));
  });

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('pagehide', () => flushSave(true));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(true); });
}

function bindBus() {
  on('canvas', (cv) => {
    C.undo = []; C.redo = []; C.pan = null; C.drag = null; C.link = null; C.box = null;
    if (S.panel.targetNodeId) clearGenTarget();
    if (!cv) { clearWorld(); return; }
    if (cv.viewport && Number.isFinite(cv.viewport.k)) C.V = { x: cv.viewport.x, y: cv.viewport.y, k: cv.viewport.k };
    else {
      const { w, h } = viewSize();
      C.V = { x: w * 0.5, y: h * 0.40, k: 1 };
      if (cv.nodes && cv.nodes.length) requestAnimationFrame(() => fitView(false));
    }
    C.nameEl.textContent = cv.name;
    renderAll();
    reconcilePlacements();
  });
  on('bootstrap', () => {
    if (S.canvas) { C.nameEl.textContent = S.canvas.name; reconcilePlacements(); renderAll(); }
  });
  on('main-view', (type) => {
    if (type === 'canvas') requestAnimationFrame(() => { applyTransform(); scheduleMinimap(); });
  });
  on('task', (t) => { if (t && t.results && t.results.length) reconcilePlacements(); });
  on('asset', (a) => {
    if (!a || a.kind !== 'image' || a.placedCanvasId) return;
    reconcilePlacements();
    if (S.canvas && S.canvas.nodes.some((n) => n.type === 'image' && n.assetId === a.id)) renderNodeBadges();
  });
  on('asset-removed', () => { if (S.canvas) { pruneSelection(); renderAll(); } });
  on('assets', () => { if (S.canvas) { pruneSelection(); renderAll(); } });
  on('panel', () => {});
}

function clearWorld() {
  C.nodesEl.innerHTML = '';
  C.svg.innerHTML = '';
  C.inspector.classList.add('hidden');
  C.empty.classList.add('hidden');
  C.countEl.textContent = '';
  scheduleMinimap();
}

/* ============================== undo / redo ============================== */
function snapshot() {
  return S.canvas ? JSON.stringify({ nodes: S.canvas.nodes, edges: S.canvas.edges }) : '';
}
function pushUndo(snap) {
  const s = snap || snapshot();
  if (!s) return;
  if (C.undo.length && C.undo[C.undo.length - 1] === s) return;
  C.undo.push(s);
  if (C.undo.length > 80) C.undo.shift();
  C.redo = [];
  updateToolbarState();
}
function restore(json) {
  const o = JSON.parse(json);
  S.canvas.nodes = o.nodes || [];
  S.canvas.edges = o.edges || [];
  pruneSelection();
  renderAll();
  scheduleSave();
  refreshBoundTarget();
}
export function undo() {
  if (!S.canvas || !C.undo.length) return;
  C.redo.push(snapshot());
  const prev = C.undo.pop();
  restore(prev);
  updateToolbarState();
}
export function redo() {
  if (!S.canvas || !C.redo.length) return;
  C.undo.push(snapshot());
  const next = C.redo.pop();
  restore(next);
  updateToolbarState();
}

/* ============================== persistence ============================== */
function scheduleSave() {
  C.dirty = true;
  if (C.saveTimer) return;
  C.saveTimer = setTimeout(() => { C.saveTimer = null; flushSave(false); }, 400);
}
export function flushSave(keepalive) {
  if (!C.dirty || !S.canvas) return;
  const payload = { nodes: S.canvas.nodes, edges: S.canvas.edges, viewport: { x: C.V.x, y: C.V.y, k: C.V.k } };
  C.dirty = false;
  if (C.saveTimer) { clearTimeout(C.saveTimer); C.saveTimer = null; }
  if (keepalive) {
    try {
      fetch(`/api/canvases/${S.canvas.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), keepalive: true }).catch(() => {});
    } catch (e) { /* ignore */ }
    return;
  }
  api(`/api/canvases/${S.canvas.id}`, { method: 'PUT', body: payload }).catch((e) => { C.dirty = true; console.warn('[canvas] save failed', e.message); });
}

/* ============================== view transform ============================== */
function applyTransform() {
  if (!C.world) return;
  C.world.style.transform = `translate(${C.V.x}px, ${C.V.y}px) scale(${C.V.k})`;
  let g = 28 * C.V.k;
  while (g < 18) g *= 2;
  while (g > 72) g /= 2;
  C.el.style.backgroundSize = `${g}px ${g}px`;
  C.el.style.backgroundPosition = `${C.V.x}px ${C.V.y}px`;
  if (C.zoomLabel) C.zoomLabel.textContent = `${Math.round(C.V.k * 100)}%`;
  scheduleMinimap();
}
function zoomAt(clientX, clientY, factor) {
  const r = elRect();
  const px = clientX - r.left, py = clientY - r.top;
  zoomAtPoint(px, py, C.V.k * factor);
}
function zoomAtPoint(px, py, k) {
  const k2 = clamp(k, 0.05, 8);
  if (k2 === C.V.k) return;
  const wx = (px - C.V.x) / C.V.k, wy = (py - C.V.y) / C.V.k;
  C.V.x = px - wx * k2; C.V.y = py - wy * k2; C.V.k = k2;
  applyTransform();
  scheduleSave();
}
function zoomAtClientCenter(k) {
  const { w, h } = viewSize();
  zoomAtPoint(w / 2, h / 2, k);
}
export function fitView(save = true) {
  if (!S.canvas) return;
  const nodes = S.canvas.nodes;
  const { w, h } = viewSize();
  if (!nodes.length) { C.V = { x: w / 2, y: h * 0.42, k: 1 }; applyTransform(); if (save) scheduleSave(); return; }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h); }
  const padX = 90, padTop = 96, padBottom = 110;
  const bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);
  const k = clamp(Math.min((w - padX * 2) / bw, (h - padTop - padBottom) / bh), 0.05, 1.4);
  C.V.k = k;
  C.V.x = w / 2 - ((minX + maxX) / 2) * k;
  C.V.y = (h + padTop - padBottom) / 2 - ((minY + maxY) / 2) * k;
  applyTransform();
  if (save) scheduleSave();
}

/* ============================== interactions ============================== */
function startPan(e) {
  C.pan = { sx: e.clientX, sy: e.clientY, vx: C.V.x, vy: C.V.y };
  C.el.classList.add('panning');
  e.preventDefault();
  e.stopPropagation();
}

function startMarquee(e) {
  const r = elRect();
  C.box = { rect: r, startX: e.clientX - r.left, startY: e.clientY - r.top, curX: e.clientX - r.left, curY: e.clientY - r.top, moved: false, shift: e.shiftKey || e.ctrlKey || e.metaKey };
}

function onNodePointerDown(e) {
  if (S.view.type !== 'canvas' || !S.canvas) return;
  const port = e.target.closest('[data-port]');
  if (port) { startLink(e, port.closest('.node').dataset.id); return; }
  const nodeEl = e.target.closest('.node');
  if (!nodeEl) return;
  if (e.button !== 0) { e.stopPropagation(); return; }
  if (e.target.closest('textarea, video, button, input, a, .node-ctrls')) return;
  const id = nodeEl.dataset.id;
  const node = findNode(id);
  if (!node) return;
  // clicking non-input parts of a node should end text editing (so Delete / shortcuts affect the node)
  const ae = document.activeElement;
  if (ae && ae.classList && ae.classList.contains('node-textarea') && ae !== e.target) ae.blur();
  e.stopPropagation();
  const multi = e.shiftKey || e.ctrlKey || e.metaKey;
  const wasSelected = S.selNodes.has(id);
  if (multi) {
    const next = new Set(S.selNodes);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelection(next, null);
    if (!next.has(id)) return; // toggled off, no drag
  } else if (!wasSelected) {
    setSelection(new Set([id]), null);
  } else {
    // keep multi-selection; clear edge selection
    if (S.selEdge) { S.selEdge = null; renderEdges(); renderInspector(); }
  }
  const selNodes = [...S.selNodes].map(findNode).filter(Boolean);
  if (!selNodes.length) return;
  if (!multi && selNodes.length === 1 && selNodes[0].blank && S.panel.targetNodeId === selNodes[0].id && S.ui.tab !== 'gen') setTab('gen');
  C.drag = {
    startX: e.clientX, startY: e.clientY, moved: false,
    origins: selNodes.map((n) => ({ n, ox: n.x, oy: n.y })),
    snap: snapshot(), clickId: id, clickedWasSelected: wasSelected, multi,
  };
  e.preventDefault();
}

function startLink(e, fromId) {
  e.stopPropagation();
  e.preventDefault();
  const from = findNode(fromId);
  if (!from) return;
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('class', 'edge-temp');
  path.setAttribute('d', '');
  C.svg.appendChild(path);
  C.link = { fromId, path, hoverId: null };
  C.el.classList.add('linking');
}

function onWindowMove(e) {
  if (C.pan) {
    C.V.x = C.pan.vx + (e.clientX - C.pan.sx);
    C.V.y = C.pan.vy + (e.clientY - C.pan.sy);
    applyTransform();
    return;
  }
  if (C.box) {
    const r = C.box.rect;
    C.box.curX = e.clientX - r.left; C.box.curY = e.clientY - r.top;
    const dx = C.box.curX - C.box.startX, dy = C.box.curY - C.box.startY;
    if (!C.box.moved && Math.abs(dx) + Math.abs(dy) > 4) C.box.moved = true;
    if (C.box.moved) {
      C.marquee.classList.remove('hidden');
      C.marquee.style.left = `${Math.min(C.box.startX, C.box.curX)}px`;
      C.marquee.style.top = `${Math.min(C.box.startY, C.box.curY)}px`;
      C.marquee.style.width = `${Math.abs(dx)}px`;
      C.marquee.style.height = `${Math.abs(dy)}px`;
    }
    return;
  }
  if (C.drag) {
    const dxs = e.clientX - C.drag.startX, dys = e.clientY - C.drag.startY;
    if (!C.drag.moved && Math.abs(dxs) + Math.abs(dys) > 3) {
      C.drag.moved = true;
      pushUndo(C.drag.snap);
      C.el.classList.add('dragging-node');
    }
    if (C.drag.moved) {
      const dx = dxs / C.V.k, dy = dys / C.V.k;
      for (const o of C.drag.origins) {
        o.n.x = Math.round(o.ox + dx); o.n.y = Math.round(o.oy + dy);
        const el = C.nodesEl.querySelector(`.node[data-id="${CSS.escape(o.n.id)}"]`);
        if (el) { el.style.left = o.n.x + 'px'; el.style.top = o.n.y + 'px'; }
      }
      renderEdges();
    }
    return;
  }
  if (C.link) {
    const from = findNode(C.link.fromId);
    if (!from) return;
    const w = screenToWorld(e.clientX, e.clientY);
    const sx = from.x + from.w, sy = from.y + from.h / 2;
    const d = Math.max(40, Math.min(240, Math.abs(w.x - sx) * 0.55));
    C.link.path.setAttribute('d', `M ${sx} ${sy} C ${sx + d} ${sy}, ${w.x - d} ${w.y}, ${w.x} ${w.y}`);
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const targetEl = under && under.closest ? under.closest('.node') : null;
    const hid = targetEl && targetEl.dataset.id !== C.link.fromId ? targetEl.dataset.id : null;
    if (hid !== C.link.hoverId) {
      if (C.link.hoverId) { const old = C.nodesEl.querySelector(`.node[data-id="${CSS.escape(C.link.hoverId)}"]`); if (old) old.classList.remove('link-target'); }
      if (hid) targetEl.classList.add('link-target');
      C.link.hoverId = hid;
    }
  }
}

function onWindowUp(e) {
  if (C.pan) {
    C.pan = null; C.el.classList.remove('panning'); scheduleSave();
  }
  if (C.box) {
    const b = C.box; C.box = null;
    C.marquee.classList.add('hidden');
    if (b.moved) {
      const r = b.rect;
      const wx1 = (Math.min(b.startX, b.curX) - C.V.x) / C.V.k, wy1 = (Math.min(b.startY, b.curY) - C.V.y) / C.V.k;
      const wx2 = (Math.max(b.startX, b.curX) - C.V.x) / C.V.k, wy2 = (Math.max(b.startY, b.curY) - C.V.y) / C.V.k;
      const hit = new Set(b.shift ? S.selNodes : []);
      for (const n of S.canvas.nodes) {
        if (n.x < wx2 && n.x + n.w > wx1 && n.y < wy2 && n.y + n.h > wy1) hit.add(n.id);
      }
      setSelection(hit, null);
    } else if (!b.shift) {
      setSelection(new Set(), null);
    }
  }
  if (C.drag) {
    const d = C.drag; C.drag = null;
    C.el.classList.remove('dragging-node');
    if (d.moved) {
      scheduleSave();
    } else {
      // click without drag: collapse multi-selection to the clicked node
      if (!d.multi && d.clickedWasSelected && S.selNodes.size > 1) setSelection(new Set([d.clickId]), null);
    }
    afterInteraction();
  }
  if (C.link) {
    const lk = C.link; C.link = null;
    C.el.classList.remove('linking');
    if (lk.hoverId) {
      if (lk.hoverId) { const old = C.nodesEl.querySelector(`.node[data-id="${CSS.escape(lk.hoverId)}"]`); if (old) old.classList.remove('link-target'); }
      addEdge(lk.fromId, lk.hoverId);
    }
    try { lk.path.remove(); } catch (err) { /* ignore */ }
  }
}

function afterInteraction() {
  if (C.pendingReconcile) { C.pendingReconcile = false; reconcilePlacements(); }
}

/* ============================== edges ============================== */
function edgePath(from, to) {
  const sx = from.x + from.w, sy = from.y + from.h / 2;
  const tx = to.x, ty = to.y + to.h / 2;
  const d = Math.max(40, Math.min(240, Math.abs(tx - sx) * 0.55));
  return `M ${sx} ${sy} C ${sx + d} ${sy}, ${tx - d} ${ty}, ${tx} ${ty}`;
}

function renderEdges() {
  if (!S.canvas) return;
  const edges = S.canvas.edges || [];
  const defs = `<defs>
    <marker id="wbArr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#7f8aa3"/></marker>
    <marker id="wbArrSel" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#ff9a68"/></marker>
  </defs>`;
  let html = defs;
  for (const e of edges) {
    const a = findNode(e.from), b = findNode(e.to);
    if (!a || !b) continue;
    const d = edgePath(a, b);
    const sel = S.selEdge === e.id;
    html += `<g class="edge ${sel ? 'sel' : ''}" data-edge="${esc(e.id)}">
      <path class="edge-hit" d="${d}"></path>
      <path class="edge-line" d="${d}" marker-end="url(#${sel ? 'wbArrSel' : 'wbArr'})"></path>
    </g>`;
  }
  C.svg.innerHTML = html;
}

function addEdge(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return;
  if (!findNode(fromId) || !findNode(toId)) return;
  if (S.canvas.edges.some((e) => e.from === fromId && e.to === toId)) { toast('这两个节点已经建立过关联', 'info', 1600); return; }
  pushUndo(snapshot());
  S.canvas.edges.push({ id: uid('e'), from: fromId, to: toId });
  renderEdges(); renderInspector(); scheduleSave();
  if (S.panel.targetNodeId && (S.panel.targetNodeId === toId || S.panel.targetNodeId === fromId)) refreshBoundTarget();
}

/* ============================== nodes rendering ============================== */
function nodeHTML(n) {
  const selected = S.selNodes.has(n.id) ? ' selected' : '';
  const pos = `left:${n.x}px;top:${n.y}px;width:${n.w}px;height:${n.h}px;`;
  if (n.type === 'text') {
    return `<div class="node node-text${selected}" data-id="${esc(n.id)}" data-type="text" style="${pos}">
      <div class="node-head"><span class="node-kind">${icon('text', 12)} 文本</span><span class="node-grip">${icon('move', 12)}</span></div>
      <textarea class="node-textarea" placeholder="输入提示词或描述…" spellcheck="false">${esc(n.text || '')}</textarea>
      <div class="port" data-port="out" title="拖到另一个节点，建立关联"></div>
    </div>`;
  }
  const asset = n.assetId ? assetById(n.assetId) : null;
  if (n.blank) {
    const isVideo = n.type === 'video';
    const title = isVideo ? '空白视频节点' : '空白图片节点';
    const def = isVideo ? '点击后在右侧上传或选择已有视频' : '点击后在右侧填写提示词生成';
    const sub = n.prompt && n.prompt.trim() ? n.prompt.trim() : def;
    const hint = isVideo ? '连线到本节点的图片会列为参考素材' : '把图片节点连线到本节点即自动成为参考图';
    return `<div class="node node-${isVideo ? 'video' : 'image'} node-blank${selected}" data-id="${esc(n.id)}" data-type="${esc(n.type)}" data-blank="1" style="${pos}">
      ${isVideo ? `<div class="node-head"><span class="node-kind">${icon('video', 12)} 视频</span><span class="node-grip">${icon('move', 12)}</span></div>` : ''}
      <div class="blank-body">
        <div class="blank-ico">${icon(isVideo ? 'video' : 'image', 24)}</div>
        <div class="blank-title">${title}</div>
        <div class="blank-sub">${esc(sub)}</div>
        <div class="blank-hint">${icon('link', 11)} ${hint}</div>
      </div>
      <div class="port" data-port="out" title="拖到另一个节点，建立关联"></div>
    </div>`;
  }
  if (n.type === 'image') {
    if (!asset) {
      return `<div class="node node-image missing${selected}" data-id="${esc(n.id)}" data-type="image" style="${pos}">
        <div class="node-missing">${icon('alert', 20)}<span>素材已删除</span></div>
        <div class="port" data-port="out" title="拖到另一个节点，建立关联"></div>
      </div>`;
    }
    return `<div class="node node-image${selected}" data-id="${esc(n.id)}" data-type="image" data-asset="${esc(asset.id)}" style="${pos}">
      <img class="node-img" src="${assetUrl(asset)}" draggable="false" loading="lazy" alt="">
      <div class="node-cap"><span class="cap-title">${esc(shortTitle(asset, 30))}</span><span class="cap-meta">${esc(asset.model ? modelName(providerOf(asset), asset.model) : '本地导入')}${asset.width ? ` · ${asset.width}×${asset.height}` : ''}</span></div>
      <div class="port" data-port="out" title="拖到另一个节点，建立关联"></div>
    </div>`;
  }
  if (n.type === 'video') {
    const title = asset ? shortTitle(asset, 26) : '素材已删除';
    return `<div class="node node-video${selected}${asset ? '' : ' missing'}" data-id="${esc(n.id)}" data-type="video" data-asset="${asset ? esc(asset.id) : ''}" style="${pos}">
      <div class="node-head"><span class="node-kind">${icon('video', 12)} 视频</span><span class="node-grip">${icon('move', 12)}</span><span class="node-name">${esc(title)}</span>${asset ? '<button class="btn sm" data-frame style="margin-left:auto;flex:none">截取当前帧</button>' : ''}</div>
      ${asset ? `<video class="node-video-el" src="${assetUrl(asset)}" controls preload="metadata" playsinline></video>` : `<div class="node-missing">${icon('alert', 20)}<span>素材已删除</span></div>`}
      <div class="port" data-port="out" title="拖到另一个节点，建立关联"></div>
    </div>`;
  }
  return '';
}
function providerOf(asset) { return S.providers.find((p) => p.id === asset.providerId) || null; }
function shortTitle(a, n) {
  const t = a.title || a.prompt || a.originalName || a.filename || '素材';
  return t.length > n ? t.slice(0, n) + '…' : t;
}
function renderNodeBadges() {}

function renderNodes() {
  if (!S.canvas) { C.nodesEl.innerHTML = ''; return; }
  // keep caret/focus if the user is editing a text node while results stream in
  const ae = document.activeElement;
  let restore = null;
  if (ae && ae.classList && ae.classList.contains('node-textarea') && C.nodesEl.contains(ae)) {
    const nid = ae.closest('.node').dataset.id;
    restore = { id: nid, start: ae.selectionStart, end: ae.selectionEnd, scroll: ae.scrollTop };
  }
  C.nodesEl.innerHTML = S.canvas.nodes.map(nodeHTML).join('');
  if (restore) {
    const ta = C.nodesEl.querySelector(`.node[data-id="${CSS.escape(restore.id)}"] textarea`);
    if (ta) {
      ta.focus({ preventScroll: true });
      try { ta.setSelectionRange(restore.start, restore.end); } catch (e) { /* ignore */ }
      ta.scrollTop = restore.scroll;
      C.editTarget = ta;
    }
  }
}

function renderAll() {
  if (!S.canvas) { clearWorld(); return; }
  if (S.panel.targetNodeId) {
    const tn = findNode(S.panel.targetNodeId);
    if (!tn || !tn.blank) clearGenTarget();
  }
  C.nameEl.textContent = S.canvas.name;
  applyTransform();
  renderNodes();
  renderEdges();
  renderInspector();
  updateToolbarState();
  const empty = !S.canvas.nodes.length && !S.canvas.edges.length;
  C.empty.classList.toggle('hidden', !empty);
  C.countEl.textContent = S.canvas.nodes.length ? `${S.canvas.nodes.length} 节点 · ${S.canvas.edges.length} 连线` : '';
  C.minimapWrap.classList.toggle('hidden', !S.canvas.nodes.length);
  scheduleMinimap();
}

function updateToolbarState() {
  if (!C.toolbar) return;
  const u = C.toolbar.querySelector('[data-tool="undo"]');
  const r = C.toolbar.querySelector('[data-tool="redo"]');
  if (u) u.classList.toggle('off', !C.undo.length);
  if (r) r.classList.toggle('off', !C.redo.length);
}

/* ============================== selection / inspector ============================== */
function setSelection(ids, edgeId = null) {
  S.selNodes = new Set(ids);
  S.selEdge = edgeId;
  if (C.nodesEl) $$('.node', C.nodesEl).forEach((el) => el.classList.toggle('selected', S.selNodes.has(el.dataset.id)));
  renderEdges();
  renderInspector();
  syncTargetFromSelection();
  emit('sel');
}
/**
 * Selecting exactly one blank node binds the right panel to it (image → 生成面板；video → 视频节点面板).
 * Selecting anything else releases the binding and restores the user's own reference list.
 */
function syncTargetFromSelection() {
  const nodes = selectedNodes();
  const one = nodes.length === 1 && nodes[0].blank ? nodes[0] : null;
  if (one) {
    if (S.panel.targetNodeId !== one.id) bindGenTarget(one);
    if (S.view.type === 'canvas' && S.ui.tab !== 'gen') setTab('gen');
    else emit('panel-target', one);
  } else if (S.panel.targetNodeId) {
    clearGenTarget();
  }
}
/** Re-sync references for the bound blank node after edges / nodes change. */
function refreshBoundTarget() {
  const id = S.panel.targetNodeId;
  if (!id) return;
  const node = findNode(id);
  if (!node || !node.blank) { clearGenTarget(); return; }
  syncTargetRefs();
  panelChanged();
}
function pruneSelection() {
  if (!S.canvas) return;
  const alive = new Set(S.canvas.nodes.map((n) => n.id));
  S.selNodes = new Set([...S.selNodes].filter((id) => alive.has(id)));
  if (S.selEdge && !S.canvas.edges.some((e) => e.id === S.selEdge)) S.selEdge = null;
}

function selectedNodes() { return [...S.selNodes].map(findNode).filter(Boolean); }
function selectedImageAssets() {
  const out = [];
  for (const n of selectedNodes()) if (n.type === 'image' && n.assetId && assetById(n.assetId) && !out.includes(n.assetId)) out.push(n.assetId);
  return out;
}

function catSelectHTML(asset) {
  return `<select class="input insp-cat" data-insp-cat title="归档分类">${S.categories.filter((c) => !c.special && (asset.kind === 'video' || c.id !== 'video')).map((c) => `<option value="${c.id}" ${c.id === asset.category ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`;
}

function renderInspector() {
  const insp = C.inspector;
  if (!S.canvas) { insp.classList.add('hidden'); insp.innerHTML = ''; return; }
  const nodes = selectedNodes();
  if (S.selEdge && !nodes.length) {
    const e = S.canvas.edges.find((x) => x.id === S.selEdge);
    if (e) {
      const a = findNode(e.from), b = findNode(e.to);
      insp.innerHTML = `<div class="insp-row"><span class="insp-tag">${icon('link', 13)} 关联</span><span class="insp-text">${esc(nodeLabel(a))} <b>→</b> ${esc(nodeLabel(b))}</span><span class="insp-sep"></span><button class="btn danger-ghost sm" data-act="delete">${icon('trash', 13)} 删除连线</button></div>`;
      insp.classList.remove('hidden');
      return;
    }
  }
  if (!nodes.length) { insp.classList.add('hidden'); insp.innerHTML = ''; return; }
  if (nodes.length === 1) {
    const n = nodes[0];
    let html = '';
    if (n.blank) {
      const linked = nodeLinkedRefs(n.id);
      const srcText = nodeLinkedText(n.id);
      const isVideo = n.type === 'video';
      html = `<div class="insp-row">
        <span class="insp-tag">${icon(isVideo ? 'video' : 'image', 13)} ${isVideo ? '空白视频节点' : '空白图片节点'}</span>
        <span class="insp-text insp-snippet">${esc((n.prompt || '').trim() ? (n.prompt.length > 40 ? n.prompt.slice(0, 40) + '…' : n.prompt) : (isVideo ? '未填写镜头说明' : '未填写提示词'))}</span>
        <span class="insp-sep"></span>
        <span class="insp-mini">${icon('link', 12)} 连线参考 ${linked.length} 张${srcText ? ' · 文本 1 条' : ''}</span>
        <button class="btn primary sm" data-act="blank-open" title="${isVideo ? '在右侧打开视频节点面板' : '在右侧填写提示词并生成，结果回填到本节点'}">${icon(isVideo ? 'video' : 'zap', 13)} ${isVideo ? '打开视频面板' : '去生成'}</button>
        <button class="btn ghost sm" data-act="dup" title="复制节点 (Ctrl+D)">${icon('copy', 13)}</button>
        <button class="btn danger-ghost sm" data-act="delete">${icon('trash', 13)}</button>
      </div>`;
      insp.innerHTML = html;
      insp.classList.remove('hidden');
      return;
    }
    if (n.type === 'image' || n.type === 'video') {
      const a = n.assetId ? assetById(n.assetId) : null;
      if (!a) {
        html = `<div class="insp-row"><span class="insp-tag">${icon('alert', 13)} 素材缺失</span><span class="insp-text">该节点引用的素材已被删除</span><span class="insp-sep"></span><button class="btn danger-ghost sm" data-act="delete">${icon('trash', 13)} 删除节点</button></div>`;
      } else {
        const meta = [
          a.model ? modelName(providerOf(a), a.model) : '本地导入',
          a.kind === 'image' && a.width ? `${a.width}×${a.height}` : '',
          a.validation ? `${a.validation.format ? String(a.validation.format).toUpperCase() : ''}${a.validation.verified === 'full' ? ' · 已校验' : ' · 仅文件头'}` : '',
        ].filter(Boolean).join(' · ');
        html = `<div class="insp-row insp-asset">
          <div class="insp-thumb" data-act="zoom" title="原图预览"><img src="${assetUrl(a)}" alt=""></div>
          <div class="insp-info">
            <div class="insp-title" title="${esc(a.title || a.prompt || a.filename)}">${esc(a.title || (a.prompt ? shortTitle(a, 34) : a.filename))}</div>
            <div class="insp-meta">${esc(meta)}</div>
          </div>
          <div class="insp-acts">
            <button class="btn sm" data-act="zoom" title="原图预览与局部放大">${icon('search', 13)} 原图</button>
            ${a.kind === 'image' ? `<button class="btn sm" data-act="copy-img" title="复制图片到剪贴板 (Ctrl+C)，可直接粘贴到其它软件">${icon('copy', 13)} 复制图片</button>` : ''}
            ${a.kind === 'image' ? `<button class="btn sm" data-act="ref" title="把这张图加入生成参考图">${icon('link', 13)} 设为参考</button>` : ''}
            ${a.source === 'generated' ? `<button class="btn sm" data-act="reuse" title="把提示词、模型与参数填回生成面板">${icon('refresh', 13)} 复用参数</button>` : ''}
            ${catSelectHTML(a)}
            <button class="btn danger-ghost sm" data-act="delete" title="删除节点（素材仍保留在资产库）">${icon('trash', 13)}</button>
          </div>
        </div>`;
      }
    } else if (n.type === 'text') {
      const len = (n.text || '').length;
      html = `<div class="insp-row">
        <span class="insp-tag">${icon('text', 13)} 文本</span>
        <span class="insp-text insp-snippet">${esc(len ? (n.text.length > 46 ? n.text.slice(0, 46) + '…' : n.text) : '（空）')}</span>
        <span class="insp-sep"></span>
        <button class="btn sm" data-act="fill" title="把文本填入右侧提示词">${icon('pencil', 13)} 填入提示词</button>
        <button class="btn primary sm" data-act="gen" title="用当前模型/参数，以这段文字生成并排列在右侧">${icon('zap', 13)} 生成</button>
        <button class="btn ghost sm" data-act="dup" title="复制节点 (Ctrl+D)">${icon('copy', 13)}</button>
        <button class="btn danger-ghost sm" data-act="delete">${icon('trash', 13)}</button>
      </div>`;
    }
    insp.innerHTML = html;
    insp.classList.remove('hidden');
    return;
  }
  // multi selection
  const imgs = nodes.filter((n) => n.type === 'image' && n.assetId && assetById(n.assetId));
  const vids = nodes.filter((n) => n.type === 'video' && n.assetId && assetById(n.assetId));
  const texts = nodes.filter((n) => n.type === 'text');
  const imgAssets = uniqueAssets(imgs);
  const vidAssets = uniqueAssets(vids);
  let html = `<div class="insp-row"><span class="insp-count">已选 ${nodes.length} 个节点</span><span class="insp-sep"></span>`;
  if (texts.length) html += `<button class="btn primary sm" data-act="batch-text" title="每个文本节点各生成一组结果（有连线的图片会作为参考图）">${icon('zap', 13)} 框选批量生成 · ${texts.length} 条提示词</button>`;
  if (imgAssets.length) html += `<button class="btn sm" data-act="ref-imgs">${icon('link', 13)} 作为参考图 (${imgAssets.length})</button>`;
  if (imgAssets.length) html += `<button class="btn sm" data-act="batch-i2i" title="以每张选中图片为参考图，使用右侧提示词分别生成">${icon('zap', 13)} 批量图生图 (${imgAssets.length})</button>`;
  if (imgAssets.length >= 2) html += `<button class="btn sm" data-act="compare">${icon('columns', 13)} 并排对比 (${imgAssets.length})</button>`;
  // 批量归档：图片与视频分别按各自可用的目录归档
  if (imgAssets.length) {
    html += `<span class="insp-sep"></span><span class="insp-mini">${icon('folder', 12)} 归档图片</span><select class="input insp-cat insp-batch-cat" data-insp-batch-cat="image" title="选择图片要归档到的目录">${categoryOptionsHTML('image')}</select><button class="btn sm" data-act="batch-archive" data-kind="image" title="把选中的 ${imgAssets.length} 张图片归档到该目录">归档 (${imgAssets.length})</button>`;
  }
  if (vidAssets.length) {
    html += `<span class="insp-sep"></span><span class="insp-mini">${icon('folder', 12)} 归档视频</span><select class="input insp-cat insp-batch-cat" data-insp-batch-cat="video" title="选择视频要归档到的目录">${categoryOptionsHTML('video')}</select><button class="btn sm" data-act="batch-archive" data-kind="video" title="把选中的 ${vidAssets.length} 个视频归档到该目录">归档 (${vidAssets.length})</button>`;
  }
  html += `<button class="btn ghost sm" data-act="dup" title="复制 (Ctrl+D)">${icon('copy', 13)}</button><button class="btn danger-ghost sm" data-act="delete" title="删除 (Delete)">${icon('trash', 13)} 删除</button></div>`;
  insp.innerHTML = html;
  insp.classList.remove('hidden');
}

function uniqueAssets(nodes) {
  const out = [];
  for (const n of nodes) if (n.assetId && assetById(n.assetId) && !out.some((a) => a.id === n.assetId)) out.push(assetById(n.assetId));
  return out;
}
function categoryOptionsHTML(kind) {
  const list = (S.categories || []).filter((c) => !c.special && (kind === 'video' ? c.media === 'video' : c.media !== 'video'));
  return list.map((c) => `<option value="${esc(c.id)}">${esc(categoryPathSafe(c.id))}</option>`).join('') || '<option value="">无可用目录</option>';
}
function categoryPathSafe(id) {
  const names = [];
  let cur = categoryById(id);
  let guard = 0;
  while (cur && guard++ < 4) { names.unshift(cur.name); cur = cur.parentId ? categoryById(cur.parentId) : null; }
  return names.join(' / ');
}

function nodeLabel(n) {
  if (!n) return '（已删除）';
  if (n.blank) return n.type === 'video' ? '空白视频节点' : '空白图片节点';
  if (n.type === 'text') return `文本「${(n.text || '').trim().slice(0, 14) || '空'}」`;
  const a = n.assetId ? assetById(n.assetId) : null;
  return `${n.type === 'video' ? '视频' : '图片'}「${a ? shortTitle(a, 14) : '素材已删除'}」`;
}

function openNodeViewer(nodeId) {
  const n = findNode(nodeId);
  if (!n || !n.assetId) return;
  const list = S.canvas.nodes.filter((x) => (x.type === 'image' || x.type === 'video') && x.assetId && assetById(x.assetId)).map((x) => x.assetId);
  openLightbox(n.assetId, { list });
}

function onInspectorClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const nodes = selectedNodes();
  const imgs = nodes.filter((n) => n.type === 'image' && n.assetId && assetById(n.assetId));
  if (act === 'delete') { deleteSelection(); return; }
  if (act === 'dup') { duplicateSelection(); return; }
  if (act === 'batch-archive') {
    const kind = btn.dataset.kind === 'video' ? 'video' : 'image';
    const sel = btn.closest('.insp-row')?.querySelector(`[data-insp-batch-cat="${kind}"]`);
    batchArchiveSelection(kind, sel && sel.value);
    return;
  }
  if (act === 'compare') { openCompare(imgs.map((n) => n.assetId)); return; }
  if (act === 'ref-imgs') { const n = addRefs(imgs.map((x) => x.assetId)); if (n) { setTab('gen'); toast(`已把 ${n} 张图片设为参考图`, 'ok'); } return; }
  if (act === 'batch-text') { batchGenerateFromTextNodes(nodes.filter((n) => n.type === 'text')); return; }
  if (act === 'batch-i2i') { batchI2iFromImages(imgs); return; }
  if (nodes.length !== 1) return;
  const n = nodes[0];
  const a = n.assetId ? assetById(n.assetId) : null;
  if (act === 'blank-open') {
    setTab('gen');
    if (n.type === 'image') emit('focus-prompt');
  }
  else if (act === 'copy-img' && a) { copyAssetImage(a); }
  else if (act === 'zoom' && a) openNodeViewer(n.id);
  else if (act === 'ref' && a) { const added = addRefs([a.id]); if (added) { setTab('gen'); toast('已设为参考图，切到右侧「生成」查看', 'ok'); } }
  else if (act === 'reuse' && a) applyAssetToPanel(a);
  else if (act === 'fill' && n.type === 'text') { S.panel.prompt = n.text || ''; panelChanged(); setTab('gen'); toast('已填入右侧提示词', 'ok'); emit('focus-prompt'); }
  else if (act === 'gen' && n.type === 'text') batchGenerateFromTextNodes([n]);
}

async function batchArchiveSelection(kind, catId) {
  const cat = catId ? categoryById(catId) : null;
  if (!cat || cat.special) { toast('请先选择要归档到的目录', 'warn'); return; }
  const nodes = selectedNodes().filter((n) => n.type === kind);
  const targets = uniqueAssets(nodes).filter((a) => a.kind === kind && a.category !== catId);
  if (!targets.length) { toast(`选中的素材都已在「${cat.name}」中`, 'info', 1800); return; }
  const local = [];
  let ok = 0, fail = 0;
  for (const a of targets) {
    try {
      const r = await api(`/api/assets/${a.id}`, { method: 'PATCH', body: { category: catId } });
      const i = S.assets.findIndex((x) => x.id === a.id);
      if (i >= 0) S.assets[i] = r.asset;
      local.push(r.asset); ok++;
    } catch (e) { fail++; }
  }
  for (const a of local) emit('asset', a);
  renderInspector();
  toast(fail ? `已归档 ${ok} 个，失败 ${fail} 个` : `已把 ${ok} 个${kind === 'video' ? '视频' : '图片'}归档到「${cat.name}」`, fail ? 'warn' : 'ok', 2000);
}

async function onInspectorChange(e) {
  const sel = e.target.closest('[data-insp-cat]');
  if (!sel) return;
  const node = selectedNodes()[0];
  const a = node && node.assetId ? assetById(node.assetId) : null;
  if (!a) return;
  if (a.category === sel.value) return;
  try {
    const r = await api(`/api/assets/${a.id}`, { method: 'PATCH', body: { category: sel.value } });
    const i = S.assets.findIndex((x) => x.id === a.id);
    if (i >= 0) S.assets[i] = r.asset;
    emit('asset', r.asset);
    toast(`已归档到「${categoryById(sel.value)?.name || sel.value}」`, 'ok', 1500);
  } catch (err) { toast('归档失败：' + err.message, 'error'); }
}

/* ============================== node operations ============================== */
export function deleteSelection() {
  if (!S.canvas) return;
  if (S.selEdge && !S.selNodes.size) {
    pushUndo(snapshot());
    S.canvas.edges = S.canvas.edges.filter((e) => e.id !== S.selEdge);
    S.selEdge = null;
    renderEdges(); renderInspector(); scheduleSave();
    refreshBoundTarget();
    return;
  }
  const ids = new Set(S.selNodes);
  if (!ids.size) return;
  pushUndo(snapshot());
  S.canvas.nodes = S.canvas.nodes.filter((n) => !ids.has(n.id));
  S.canvas.edges = S.canvas.edges.filter((e) => !ids.has(e.from) && !ids.has(e.to));
  S.selNodes = new Set(); S.selEdge = null;
  renderAll(); scheduleSave();
  refreshBoundTarget();
}

export function duplicateSelection() {
  if (!S.canvas) return;
  const nodes = selectedNodes();
  if (!nodes.length) return;
  pushUndo(snapshot());
  const map = new Map();
  const newIds = new Set();
  for (const n of nodes) {
    const copy = JSON.parse(JSON.stringify(n));
    copy.id = uid('n'); copy.x = n.x + 36; copy.y = n.y + 36;
    map.set(n.id, copy.id); newIds.add(copy.id);
    S.canvas.nodes.push(copy);
  }
  for (const e of S.canvas.edges.slice()) {
    if (map.has(e.from) && map.has(e.to)) S.canvas.edges.push({ id: uid('e'), from: map.get(e.from), to: map.get(e.to) });
  }
  setSelection(newIds, null);
  renderAll(); scheduleSave();
}

export function selectAllNodes() {
  if (!S.canvas) return;
  setSelection(new Set(S.canvas.nodes.map((n) => n.id)), null);
}

function addTextNode(text) {
  if (!S.canvas) return;
  const c = getViewportCenterWorld();
  const spot = findFreeSpot(c.x - 160, c.y - 95, 320, 190, { prefer: 'right', stayInView: true });
  const node = { id: uid('n'), type: 'text', x: spot.x, y: spot.y, w: 320, h: 190, text: text || '' };
  pushUndo(snapshot());
  S.canvas.nodes.push(node);
  renderAll(); scheduleSave();
  setSelection(new Set([node.id]), null);
  const ta = C.nodesEl.querySelector(`.node[data-id="${CSS.escape(node.id)}"] textarea`);
  if (ta) { ta.focus({ preventScroll: true }); if (!text) ta.placeholder = '输入提示词或描述…'; }
}

function addBlankNode(kind) {
  if (!S.canvas) return;
  const c = getViewportCenterWorld();
  const w = kind === 'video' ? 420 : 340;
  const h = kind === 'video' ? 260 : 360;
  const spot = findFreeSpot(c.x - w / 2, c.y - h / 2, w, h, { prefer: 'down', stayInView: true });
  const node = { id: uid('n'), type: kind, assetId: null, blank: true, x: spot.x, y: spot.y, w, h, prompt: '' };
  pushUndo(snapshot());
  S.canvas.nodes.push(node);
  renderAll(); scheduleSave();
  setSelection(new Set([node.id]), null);
  if (kind === 'image') { setTab('gen'); emit('focus-prompt'); }
}

async function pickFiles(kind) {
  const input = document.createElement('input');
  input.type = 'file'; input.multiple = true;
  input.accept = kind === 'video' ? 'video/*' : 'image/*';
  input.addEventListener('change', async () => {
    const files = Array.from(input.files || []);
    if (files.length) await addUploadedAsNodes(files, kind, null);
  });
  input.click();
}

async function addUploadedAsNodes(files, kind, worldPos) {
  const assets = await importFiles(files, { category: kind === 'video' ? 'video' : 'char', kind });
  placeAssets(assets, kind, worldPos);
}
function placeAssets(assets, kind, worldPos) {
  if (!assets.length || !S.canvas) return;
  const c = worldPos || getViewportCenterWorld();
  pushUndo(snapshot());
  const newIds = new Set();
  const reserved = [];
  const sizes = assets.map((a) => (kind === 'image' ? cellForAsset(a) : { w: 420, h: 240 }));
  const maxW = Math.max(...sizes.map((x) => x.w), 320);
  const maxH = Math.max(...sizes.map((x) => x.h), 200);
  assets.forEach((a, i) => {
    const { w, h } = sizes[i];
    const spot = findFreeSpot(c.x - w / 2, c.y - h / 2, w, h, { extra: reserved, prefer: 'down', stayInView: true });
    reserved.push({ x: spot.x, y: spot.y, w, h });
    const node = { id: (S.canvas.nodes.some((n) => n.id === 'n_' + a.id) ? uid('n') : 'n_' + a.id), type: kind, assetId: a.id, x: spot.x, y: spot.y, w, h };
    S.canvas.nodes.push(node); newIds.add(node.id);
    if (kind === 'image') { a.placedCanvasId = S.canvas.id; api(`/api/assets/${a.id}/placed`, { method: 'POST', body: { canvasId: S.canvas.id } }).catch(() => {}); }
  });
  renderAll(); scheduleSave();
  setSelection(newIds, null);
  if (S.view.type === 'canvas') emit('sel');
}

/* ============================== generated-result placement ============================== */
function slotPos(task, idx) {
  const cols = Math.max(1, (task.place && task.place.cols) || 1);
  const row = Math.floor(idx / cols), col = idx % cols;
  let y = task.place.y;
  for (let r = 0; r < row; r++) {
    let rh = 0;
    for (let c = 0; c < cols; c++) {
      const aid = task.results[r * cols + c];
      const a = aid ? assetById(aid) : null;
      rh = Math.max(rh, a ? cellForAsset(a).h : 340);
    }
    y += (rh || 340) + GRID_GAP;
  }
  return { x: task.place.x + col * GRID_STEP, y };
}

function markPlaced(asset) {
  api(`/api/assets/${asset.id}/placed`, { method: 'POST', body: { canvasId: S.canvas.id } }).catch(() => {});
}

function reconcilePlacements() {
  if (!S.canvas) return false;
  if (C.drag || C.link || C.pan || C.box) { C.pendingReconcile = true; return false; }
  if (S.view.type !== 'canvas') { /* still add to state so returning to canvas shows them */ }
  let added = false;
  for (const a of S.assets.slice()) {
    if (a.kind !== 'image' || a.placedCanvasId || !a.taskId) continue;
    const t = S.tasks.find((x) => x.id === a.taskId);
    if (!t || !t.place || t.canvasId !== S.canvas.id) continue;
    const idx = (t.results || []).indexOf(a.id);
    if (idx < 0) continue;
    // generation bound to a blank node: the first result fills the placeholder node itself
    const anchor = t.place.anchorNodeId ? S.canvas.nodes.find((n) => n.id === t.place.anchorNodeId) : null;
    if (anchor && anchor.blank && !anchor.assetId) {
      const { w, h } = cellForAsset(a);
      anchor.assetId = a.id; anchor.blank = false; anchor.w = w; anchor.h = h;
      delete anchor.prompt;
      a.placedCanvasId = S.canvas.id;
      markPlaced(a);
      added = true;
      continue;
    }
    const nid = 'n_' + a.id;
    if (S.canvas.nodes.some((n) => n.id === nid)) { a.placedCanvasId = S.canvas.id; markPlaced(a); continue; }
    const pos = slotPos(t, idx);
    const { w, h } = cellForAsset(a);
    S.canvas.nodes.push({ id: nid, type: 'image', assetId: a.id, x: Math.round(pos.x), y: Math.round(pos.y), w, h });
    if (anchor && !S.canvas.edges.some((e) => e.from === anchor.id && e.to === nid)) {
      S.canvas.edges.push({ id: uid('e'), from: anchor.id, to: nid });
    }
    a.placedCanvasId = S.canvas.id;
    markPlaced(a);
    added = true;
  }
  if (added) {
    renderAll();
    scheduleSave();
    const n = S.canvas.nodes.length;
    const pill = C.countEl;
    if (pill) { pill.classList.add('flash'); setTimeout(() => pill.classList.remove('flash'), 900); }
  }
  return added;
}

/* ============================== batch generation ============================== */
function parseExtraOrThrow() {
  const raw = (S.panel.extra || '').trim();
  if (!raw) return null;
  let obj;
  try { obj = JSON.parse(raw); } catch (e) { throw new Error('「附加请求字段」不是合法 JSON：' + e.message); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('「附加请求字段」必须是 JSON 对象，例如 {"seed": 42}');
  return obj;
}

function baseJobFields(provider) {
  return {
    providerId: provider.id,
    negativePrompt: S.panel.negative.trim() || undefined,
    n: S.panel.n,
    ratio: S.panel.ratio,
    resolution: S.panel.resolution,
    quality: S.panel.quality || undefined,
    extra: parseExtraOrThrow() || undefined,
    category: S.panel.category,
    maxRetries: clamp(Number(S.panel.retries) || 0, 0, 5),
  };
}

function batchGenerateFromTextNodes(textNodes) {
  if (!S.canvas) return;
  const provider = currentProvider();
  if (!provider) { toast('请先在右侧「生成」面板接入并选择服务商', 'warn'); setTab('gen'); return; }
  const picked = selectedPanelModels();
  if (!picked.length) { toast('请先在右侧「生成」面板勾选至少一个模型', 'warn'); setTab('gen'); return; }
  let base;
  try { base = baseJobFields(provider); } catch (e) { toast(e.message, 'error', 4500); return; }
  const valid = textNodes.filter((n) => (n.text || '').trim());
  if (!valid.length) { toast('选中的文本节点没有内容', 'warn'); return; }
  const n = S.panel.n;
  const cols = n > 1 ? Math.ceil(Math.sqrt(n)) : 1;
  const selImgs = selectedNodes().filter((x) => x.type === 'image' && x.assetId && assetById(x.assetId)).map((x) => x.assetId);
  const jobs = [];
  const reserved = [];
  let skipped = 0;
  const rows = Math.ceil(n / cols);
  for (const tn of valid) {
    const neigh = S.canvas.edges.filter((e) => e.to === tn.id || e.from === tn.id)
      .map((e) => (e.to === tn.id ? e.from : e.to))
      .map(findNode)
      .filter((x) => x && x.type === 'image' && x.assetId && assetById(x.assetId))
      .map((x) => x.assetId);
    let refs = [...new Set(neigh)];
    if (!refs.length) refs = [...new Set(selImgs)];
    refs = refs.slice(0, 8);
    const mode = refs.length ? 'i2i' : 't2i';
    const models = picked.filter((m) => (mode === 'i2i' ? m.capabilities && m.capabilities.i2i : m.capabilities && m.capabilities.t2i));
    if (!models.length) { skipped++; continue; }
    const gridW = models.length * cols * GRID_STEP - GRID_GAP + Math.max(0, models.length - 1) * 40;
    const gridH = rows * (GRID_STEP + 40) - GRID_GAP;
    const spot = findFreeSpot(tn.x + tn.w + 110, tn.y, gridW, gridH, { extra: reserved, prefer: 'down' });
    reserved.push({ x: spot.x, y: spot.y, w: gridW, h: gridH });
    models.forEach((m, mi) => {
      jobs.push({
        ...base, model: m.id, mode, prompt: tn.text.trim(), refs,
        size: computeSize(m, S.panel.ratio, S.panel.resolution, refs.length ? assetById(refs[0]) : null),
        place: { x: spot.x + mi * cols * GRID_STEP, y: spot.y, cols },
      });
    });
  }
  if (!jobs.length) { toast(skipped ? '当前勾选的模型都不支持图生图（文本节点关联了参考图）；请换模型或取消勾选' : '没有可生成的任务', 'warn', 4200); return; }
  if (skipped) toast(`${skipped} 条提示词因模型能力不匹配被跳过（图生图需要支持 edits 的模型）`, 'warn', 4200);
  submitJobs(jobs).catch((e) => toast('提交失败：' + e.message, 'error', 5000));
}

function batchI2iFromImages(imgNodes) {
  const provider = currentProvider();
  if (!provider) { toast('请先在右侧「生成」面板接入并选择服务商', 'warn'); setTab('gen'); return; }
  const prompt = S.panel.prompt.trim();
  if (!prompt) { toast('请先在右侧「生成」面板填写提示词，再执行批量图生图', 'warn'); setTab('gen'); return; }
  const picked = selectedPanelModels().filter((m) => m.capabilities && m.capabilities.i2i);
  if (!picked.length) { toast('当前勾选的模型都不支持图生图（需要支持 /images/edits 的模型）', 'warn', 4200); setTab('gen'); return; }
  let base;
  try { base = baseJobFields(provider); } catch (e) { toast(e.message, 'error', 4500); return; }
  const n = S.panel.n;
  const cols = n > 1 ? Math.ceil(Math.sqrt(n)) : 1;
  const jobs = [];
  const reserved = [];
  const rows = Math.ceil(n / cols);
  for (const nd of imgNodes) {
    const gridW = picked.length * cols * GRID_STEP - GRID_GAP + Math.max(0, picked.length - 1) * 40;
    const gridH = rows * (GRID_STEP + 40) - GRID_GAP;
    const spot = findFreeSpot(nd.x + nd.w + 110, nd.y, gridW, gridH, { extra: reserved, prefer: 'down' });
    reserved.push({ x: spot.x, y: spot.y, w: gridW, h: gridH });
    picked.forEach((m, mi) => {
      jobs.push({
        ...base, model: m.id, mode: 'i2i', prompt, refs: [nd.assetId],
        size: computeSize(m, S.panel.ratio, S.panel.resolution, assetById(nd.assetId)),
        place: { x: spot.x + mi * cols * GRID_STEP, y: spot.y, cols },
      });
    });
  }
  submitJobs(jobs).catch((e) => toast('提交失败：' + e.message, 'error', 5000));
}

/* ============================== minimap ============================== */
function scheduleMinimap() {
  if (C.mmRaf) return;
  C.mmRaf = requestAnimationFrame(() => { C.mmRaf = 0; drawMinimap(); });
}
function drawMinimap() {
  if (!C.minimap || !S.canvas) return;
  const cv = C.minimap, ctx = cv.getContext('2d');
  const w = cv.width, h = cv.height;
  ctx.clearRect(0, 0, w, h);
  const nodes = S.canvas.nodes;
  const { w: vwPx, h: vhPx } = viewSize();
  const vw = vwPx / C.V.k, vh = vhPx / C.V.k;
  const vx = -C.V.x / C.V.k, vy = -C.V.y / C.V.k;
  let minX = vx, minY = vy, maxX = vx + vw, maxY = vy + vh;
  for (const n of nodes) { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h); }
  const pad = Math.max(160, Math.max(maxX - minX, maxY - minY) * 0.08);
  minX -= pad; minY -= pad; maxX += pad; maxY += pad;
  const sc = Math.min(w / (maxX - minX), h / (maxY - minY));
  const ox = (w - (maxX - minX) * sc) / 2 - minX * sc;
  const oy = (h - (maxY - minY) * sc) / 2 - minY * sc;
  C.mm = { sc, ox, oy };
  ctx.fillStyle = 'rgba(255,255,255,0.055)';
  ctx.strokeStyle = 'rgba(255,255,255,0.38)';
  ctx.lineWidth = 1;
  ctx.fillRect(vx * sc + ox, vy * sc + oy, vw * sc, vh * sc);
  ctx.strokeRect(vx * sc + ox + 0.5, vy * sc + oy + 0.5, vw * sc - 1, vh * sc - 1);
  for (const n of nodes) {
    ctx.fillStyle = n.type === 'image' ? '#ff7a45' : n.type === 'video' ? '#4fd1c5' : '#9aa3b8';
    if (S.selNodes.has(n.id)) ctx.fillStyle = '#ffd166';
    ctx.fillRect(n.x * sc + ox, n.y * sc + oy, Math.max(2.5, n.w * sc), Math.max(2.5, n.h * sc));
  }
}
function jumpFromMinimap(e) {
  if (!C.mm) return;
  const r = C.minimap.getBoundingClientRect();
  const sx = (e.clientX - r.left) * (C.minimap.width / r.width);
  const sy = (e.clientY - r.top) * (C.minimap.height / r.height);
  const wx = (sx - C.mm.ox) / C.mm.sc, wy = (sy - C.mm.oy) / C.mm.sc;
  const { w, h } = viewSize();
  C.V.x = w / 2 - wx * C.V.k;
  C.V.y = h / 2 - wy * C.V.k;
  applyTransform();
  drawMinimap();
}

/* ============================== keyboard ============================== */
function onKeyDown(e) {
  const modalOpen = document.querySelector('#modalRoot .overlay.show');
  if (modalOpen) {
    if (e.key === 'Escape') { /* handled globally in app.js */ }
    return;
  }
  if (e.code === 'Space' && S.view.type === 'canvas' && !isTyping(e.target)) {
    if (!C.space) { C.space = true; C.el.classList.add('space-pan'); }
    e.preventDefault();
    return;
  }
  if (S.view.type !== 'canvas' || !S.canvas) return;
  if (isTyping(e.target)) {
    if (e.key === 'Escape') { e.target.blur(); }
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (mod && key === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
  if (mod && key === 'y') { e.preventDefault(); redo(); return; }
  if (mod && key === 'd') { e.preventDefault(); duplicateSelection(); return; }
  if (mod && key === 'a') { e.preventDefault(); selectAllNodes(); return; }
  if (mod && key === 'c') {
    const imgNodes = selectedNodes().filter((n) => n.type === 'image' && n.assetId && assetById(n.assetId));
    if (imgNodes.length) { e.preventDefault(); copyAssetImage(assetById(imgNodes[0].assetId)); return; }
  }
  if (key === 'delete' || key === 'backspace') { e.preventDefault(); deleteSelection(); return; }
  if (e.key === 'Escape') {
    if (C.link) { try { C.link.path.remove(); } catch (err) { /* ignore */ } C.link = null; C.el.classList.remove('linking'); }
    if (C.hand) { C.hand = false; C.el.classList.remove('hand'); const b = C.toolbar.querySelector('[data-tool="hand"]'); if (b) b.classList.remove('on'); }
    setSelection(new Set(), null);
    return;
  }
  if (key === '0') { e.preventDefault(); fitView(); return; }
  if (key === '1') { e.preventDefault(); zoomAtClientCenter(1); return; }
  if (key === 'f' && !mod) { e.preventDefault(); fitView(); return; }
  if (e.key.startsWith('Arrow') && S.selNodes.size) {
    e.preventDefault();
    const step = e.shiftKey ? 20 : 4;
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
    if (!C.nudgeSnap) C.nudgeSnap = snapshot();
    for (const n of selectedNodes()) { n.x += dx; n.y += dy; }
    const el = sel0 => C.nodesEl.querySelector(`.node[data-id="${CSS.escape(sel0)}"]`);
    for (const n of selectedNodes()) { const d = el(n.id); if (d) { d.style.left = n.x + 'px'; d.style.top = n.y + 'px'; } }
    renderEdges(); scheduleSave();
    clearTimeout(C.nudgeTimer);
    C.nudgeTimer = setTimeout(() => { if (C.nudgeSnap) { pushUndo(C.nudgeSnap); C.nudgeSnap = null; } }, 450);
  }
}
function onKeyUp(e) {
  if (e.code === 'Space') { C.space = false; if (C.el) C.el.classList.remove('space-pan'); }
}

/* ============================== external node helpers (right panel) ============================== */
/** Bind an uploaded/picked video (or image) asset to a blank node. */
export function bindNodeAsset(nodeId, assetId) {
  const n = findNode(nodeId);
  const a = assetById(assetId);
  if (!n || !n.blank || !a) return false;
  if (a.kind !== n.type) { toast(a.kind === 'video' ? '这里需要视频素材' : '这里需要图片素材', 'warn'); return false; }
  if (!S.canvas) return false;
  pushUndo(snapshot());
  n.assetId = a.id;
  n.blank = false;
  delete n.prompt;
  if (n.type === 'video') { n.w = Math.max(n.w, 420); n.h = Math.max(n.h, 280); }
  else {
    const { w, h } = cellForAsset(a);
    n.w = w; n.h = h;
    a.placedCanvasId = S.canvas.id;
    markPlaced(a);
  }
  renderAll(); scheduleSave();
  setSelection(new Set([n.id]), null);
  toast(n.type === 'video' ? '已把视频绑定到该节点' : '已把图片填入该节点', 'ok', 1600);
  return true;
}
/** Store a note/prompt on a blank node (kept on the node object, saved with the canvas). */
export function setNodePrompt(nodeId, text) {
  const n = findNode(nodeId);
  if (!n || !n.blank) return;
  n.prompt = String(text == null ? '' : text);
  const el = C.nodesEl && C.nodesEl.querySelector(`.node[data-id="${CSS.escape(nodeId)}"] .blank-sub`);
  if (el) el.textContent = n.prompt.trim() || (n.type === 'video' ? '点击后在右侧上传或选择已有视频' : '点击后在右侧填写提示词生成');
  scheduleSave();
}
/** Make sure the panel reflects external changes (e.g. tab switches). */
export function focusCanvasView() {
  if (S.canvas) renderAll();
}
