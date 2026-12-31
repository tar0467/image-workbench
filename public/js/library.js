// Sidebar project tree + asset library view + prompt history view + compare tray.
import {
  $, $$, esc, icon, hydrateIcons, fmtDateTime, fmtTime, fmtBytes, fmtDur, fmtCost, fmtSize, fmtRel, toast, askText, confirmDlg, debounce, openModal, copyText,
} from './util.js';
import {
  S, on, emit, api, assetById, categoryById, categoryPath, mediaCategories, currentProject, modelName, providerById, assetUrl,
  selectProject, setView, goCanvas, importFiles, fileKind, applyAssetToPanel, applyHistoryToPanel, createCanvas, refreshCanvases, refreshBootstrap, openCanvas,
  clearPromptHistory,
} from './state.js';
import { openLightbox, openCompare, toggleCompare, clearCompare } from './viewer.js';
import { cozyclayEnabled, importCozyclayExport, captureCozyclayFrame } from './cozyclay.js';

const ui = { expanded: new Set(), collapsedFolders: new Set(), selMode: false, sel: new Set() };

const MEDIA_LABEL = { image: '图片', video: '视频', audio: '音频', text: '文本' };
const PICKERS = { image: '#filePickImage', video: '#filePickVideo', audio: '#filePickAudio', text: '#filePickText' };

function categoryKind(cat) {
  return cat.media === 'video' || cat.id === 'video' ? 'video' : 'mixed';
}

function importButtons(kind, primary = false) {
  const kinds = kind === 'video' ? ['video'] : ['image', 'audio', 'text'];
  return kinds.map((k, i) => `<button class="btn${primary && i === 0 ? ' primary' : ''}" data-lib="import-${k}">${icon(k, 15)} 导入${MEDIA_LABEL[k]}</button>`).join('');
}

async function importIntoLibrary(files, cat, kind = null) {
  const video = categoryKind(cat) === 'video';
  const matches = files.filter((file) => (fileKind(file) === 'video') === video && (!kind || fileKind(file) === kind));
  if (matches.length !== files.length) toast(`已跳过 ${files.length - matches.length} 个类型不匹配的文件`, 'warn');
  if (matches.length) await importFiles(matches, { category: cat.id, kind });
}

export function initLibrary() {
  hydrateIcons(document);

  // ---- top-level static bindings ----
  $('#btnNewProject').addEventListener('click', onNewProject);
  $('#topProjectBtn').addEventListener('click', () => openProjectModal(S.projectId));

  const tree = $('#projectTree');
  tree.addEventListener('click', onTreeClick);
  tree.addEventListener('dblclick', async (e) => {
    if (e.target.closest('button')) return;
    const catEl = e.target.closest('.cat[data-cat]');
    if (!catEl) return;
    const cat = categoryById(catEl.dataset.cat);
    if (!cat || cat.special) return;
    const projEl = catEl.closest('[data-proj-root]');
    const pid = (projEl && projEl.dataset.projRoot) || S.projectId;
    try { await editFolder(pid, 'rename', cat.id); } catch (err) { toast(err.message, 'error'); }
  });
  tree.addEventListener('dragover', (e) => {
    const catEl = e.target.closest('.cat[data-drop]');
    if (!catEl) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    catEl.classList.add('drop-hover');
  });
  tree.addEventListener('dragleave', (e) => {
    const catEl = e.target.closest('.cat[data-drop]');
    if (catEl && !catEl.contains(e.relatedTarget)) catEl.classList.remove('drop-hover');
  });
  tree.addEventListener('drop', async (e) => {
    const catEl = e.target.closest('.cat[data-drop]');
    if (!catEl) return;
    e.preventDefault();
    catEl.classList.remove('drop-hover');
    const raw = e.dataTransfer.getData('text/plain') || '';
    if (!raw.startsWith('asset:')) return;
    await moveAssetToCategoryForName(raw.slice(6), catEl.dataset.cat);
  });

  // ---- library view (delegated, container is static) ----
  const lib = $('#libraryView');
  lib.addEventListener('click', onLibraryClick);
  lib.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.card');
    if (!card || ui.selMode) return;
    e.dataTransfer.setData('text/plain', 'asset:' + card.dataset.id);
    e.dataTransfer.effectAllowed = 'move';
    card.classList.add('dragging');
  });
  lib.addEventListener('dragend', (e) => { const c = e.target.closest('.card'); if (c) c.classList.remove('dragging'); });
  lib.addEventListener('dragover', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
      const cat = categoryById(S.view.category);
      if (!cat) return;
      e.preventDefault();
      lib.classList.add('file-over');
    }
  });
  lib.addEventListener('dragleave', (e) => { if (!lib.contains(e.relatedTarget)) lib.classList.remove('file-over'); });
  lib.addEventListener('drop', async (e) => {
    const cat = categoryById(S.view.category);
    if (!cat) return;
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      e.preventDefault();
      lib.classList.remove('file-over');
      const files = Array.from(e.dataTransfer.files);
      await importIntoLibrary(files, cat);
    }
  });
  lib.addEventListener('change', onLibraryChange);

  // ---- prompt history main view ----
  const hv = $('#historyView');
  hv.addEventListener('click', onHistoryViewClick);

  // ---- compare tray ----
  const tray = $('#compareTray');
  tray.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-remove]');
    if (rm) { toggleCompare(rm.dataset.remove); return; }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    if (act.dataset.act === 'start') { if (S.compareIds.length >= 2) openCompare(S.compareIds.slice()); else toast('至少选择 2 张图片', 'warn'); }
    else if (act.dataset.act === 'clear') clearCompare();
  });

  // ---- static file pickers ----
  for (const [kind, picker] of Object.entries(PICKERS)) {
    $(picker).addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      const cat = categoryById(S.view.category);
      if (files.length && cat) await importIntoLibrary(files, cat, kind);
    });
  }

  // ---- reactive refresh ----
  const refreshSide = debounce(() => { renderSidebar(); renderStorage(); }, 40);
  on('bootstrap', () => { ui.expanded.add(S.projectId); renderAll(); });
  on('settings', () => { if (S.view.type === 'category') renderLibrary(); });
  on('project', () => { ui.expanded.add(S.projectId); renderAll(); });
  on('view', () => { ui.selMode = false; ui.sel.clear(); renderMainView(); renderSidebar(); });
  on('canvases', () => { renderSidebar(); renderCompareTray(); });
  on('asset', (a) => {
    refreshSide();
    if (S.view.type === 'category') renderLibrary();
    renderCompareTray();
  });
  on('assets', () => { refreshSide(); if (S.view.type === 'category') renderLibrary(); renderCompareTray(); });
  on('asset-removed', () => { refreshSide(); if (S.view.type === 'category') renderLibrary(); renderHistoryView(); renderCompareTray(); });
  on('history', () => { refreshSide(); if (S.view.type === 'prompt') renderHistoryView(); });
  on('compare', () => renderCompareTray());
  on('task', (t) => { if (S.view.type === 'category' && S.view.category !== 'video') { /* result thumbs appear via asset events */ } });
}

function renderAll() {
  renderSidebar();
  renderStorage();
  renderMainView();
  renderCompareTray();
}

/* ============================== sidebar ============================== */
// Parent IDs are local to each project (the built-in IDs are shared).
function folderRows(projectId, render, collapsible = false) {
  const children = new Map();
  for (const cat of mediaCategories(projectId)) {
    const key = cat.parentId || '';
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(cat);
  }
  function rows(parentId, level, prefix) {
    return (children.get(parentId) || []).map((cat) => {
      const path = prefix + cat.name;
      const hasChildren = children.has(cat.id) && level < 3;
      const open = !collapsible || !ui.collapsedFolders.has(`${projectId}:${cat.id}`);
      return render(cat, level, path, hasChildren, open) +
        (hasChildren && open ? rows(cat.id, level + 1, path + ' / ') : '');
    }).join('');
  }
  return rows('', 1, '');
}

function renderSidebar() {
  const tree = $('#projectTree');
  if (!tree) return;
  if (!ui.expanded.has(S.projectId) && S.projectId) ui.expanded.add(S.projectId);
  const html = S.projects.map((p) => {
    const active = p.id === S.projectId;
    const expanded = active || ui.expanded.has(p.id);
    const pAssets = S.assets.filter((a) => a.projectId === p.id);
    const pHist = S.promptHistory.filter((h) => h.projectId === p.id);
    const counts = new Map();
    for (const a of pAssets) counts.set(a.category, (counts.get(a.category) || 0) + 1);
    const catRows = expanded ? folderRows(p.id, (c, level, path, hasChildren, open) => {
      const n = counts.get(c.id) || 0;
      const on = active && S.view.type === 'category' && S.view.category === c.id;
      const ico = categoryKind(c) === 'video' ? 'video' : 'folder';
      return `<div class="cat ${on ? 'active' : ''}" style="margin-left:${(level - 1) * 14}px" data-cat="${esc(c.id)}" ${active ? 'data-drop="1"' : ''} title="${esc(path)} · ${n} 个素材">
        ${hasChildren ? `<button class="twisty ${open ? 'open' : ''}" data-folder-toggle="${esc(c.id)}" aria-expanded="${open}" title="${open ? '收起' : '展开'}子目录">${icon('chevron-right', 13)}</button>` : `<span class="cat-ico">${icon(ico, 14)}</span>`}
        <span class="cname">${esc(c.name)}</span><span class="count ${n ? '' : 'zero'}">${n}</span>
        ${active && level < 3 ? `<button class="proj-edit" data-folder-add="${esc(c.id)}" title="在「${esc(c.name)}」下新建子目录">${icon('plus', 13)}</button>` : ''}
      </div>`;
    }, true) : '';
    const histRow = `<div class="cat prompt ${active && S.view.type === 'prompt' ? 'active' : ''}" data-cat="prompt">
        <span class="cat-ico">${icon('history', 14)}</span><span class="cname">提示词历史</span><span class="count ${pHist.length ? '' : 'zero'}">${pHist.length}</span>
      </div>`;
    return `<div class="proj ${active ? 'active' : ''}" data-proj-root="${p.id}">
      <div class="proj-row" data-proj="${p.id}">
        <button class="twisty ${expanded ? 'open' : ''}" data-twist="${p.id}" title="${expanded ? '收起' : '展开'}">${icon('chevron-right', 13)}</button>
        <span class="proj-ico">${icon(active ? 'folder' : 'folder', 15)}</span>
        <span class="pname" title="${esc(p.name)}">${esc(p.name)}</span>
        ${active ? `<button class="proj-edit" data-projedit="${p.id}" title="项目设置 / 画布管理">${icon('pencil', 13)}</button>` : ''}
      </div>
      ${expanded ? `<div class="cat-list">
        <div class="cat canvas-link ${active && S.view.type === 'canvas' ? 'active' : ''}" data-canvas-link="1">
          <span class="cat-ico">${icon('grid', 14)}</span><span class="cname">画布</span><span class="count zero">${S.canvases.filter((c) => c.projectId === p.id).length}</span>
        </div>
        ${catRows}
        ${histRow}
        ${active ? `<div class="row-gap" style="padding:6px 8px"><button class="link" data-folder-add="">${icon('plus', 13)} 新建目录</button><span class="spacer"></span><button class="link" data-projedit="${esc(p.id)}">管理目录</button></div>` : ''}
      </div>` : ''}
    </div>`;
  }).join('');
  tree.innerHTML = html || '<div class="empty-inline">还没有项目</div>';
}

function renderStorage() {
  const el = $('#sbStorage');
  if (!el) return;
  const list = S.assets.filter((a) => a.projectId === S.projectId);
  const total = list.reduce((n, a) => n + (a.bytes || 0), 0);
  const dir = (S.server && S.server.dataDir) || 'data';
  el.innerHTML = `
    <div class="sb-foot-line"><span class="dot ok"></span><span>原图已落盘 <b>${list.length}</b> 个 · ${fmtBytes(total)}</span></div>
    <div class="sb-foot-path mono" title="${esc(dir)}">${esc(dir)}</div>`;
}

async function onTreeClick(e) {
  const toggle = e.target.closest('[data-folder-toggle]');
  if (toggle) {
    const key = `${toggle.closest('[data-proj-root]').dataset.projRoot}:${toggle.dataset.folderToggle}`;
    if (!ui.collapsedFolders.delete(key)) ui.collapsedFolders.add(key);
    renderSidebar();
    return;
  }
  const add = e.target.closest('[data-folder-add]');
  if (add) {
    try { await editFolder(S.projectId, 'add', add.dataset.folderAdd); }
    catch (err) { toast(err.message, 'error'); }
    return;
  }
  const twisty = e.target.closest('[data-twist]');
  if (twisty) {
    e.stopPropagation();
    const id = twisty.dataset.twist;
    if (id === S.projectId) {
      // active project stays expanded; toggling just re-affirms
      return;
    }
    if (ui.expanded.has(id)) ui.expanded.delete(id); else ui.expanded.add(id);
    renderSidebar();
    return;
  }
  const edit = e.target.closest('[data-projedit]');
  if (edit) { e.stopPropagation(); openProjectModal(edit.dataset.projedit); return; }
  const projRow = e.target.closest('[data-proj]');
  if (projRow) {
    const id = projRow.dataset.proj;
    if (id === S.projectId) goCanvas(); else selectProject(id);
    return;
  }
  const canvasLink = e.target.closest('[data-canvas-link]');
  if (canvasLink) {
    const projEl = canvasLink.closest('[data-proj-root]');
    const pid = projEl && projEl.dataset.projRoot;
    if (pid && pid !== S.projectId) selectProject(pid); else goCanvas();
    return;
  }
  const cat = e.target.closest('.cat[data-cat]');
  if (cat) {
    const projEl = cat.closest('[data-proj-root]');
    const pid = projEl && projEl.dataset.projRoot;
    if (pid && pid !== S.projectId) selectProject(pid, { keepView: true });
    const cid = cat.dataset.cat;
    if (cid === 'prompt') setView({ type: 'prompt', category: 'prompt' });
    else setView({ type: 'category', category: cid });
  }
}

async function moveAssetToCategoryForName(assetId, catId) {
  const a = assetById(assetId);
  const cat = categoryById(catId);
  if (!a || !cat) return;
  if (a.projectId !== S.projectId) { toast('请切到素材所属项目后再移动分类', 'warn'); return; }
  await moveAssetToCategory(a, catId);
}

async function moveAssetToCategory(a, catId) {
  const cat = categoryById(catId);
  if (!cat || cat.special) return;
  if ((a.kind === 'video') !== (categoryKind(cat) === 'video')) {
    toast(a.kind === 'video' ? '视频只能归入「视频素材」或其子目录' : '视频目录只能放视频文件', 'warn');
    return;
  }
  if (a.category === catId) { toast(`已经在「${cat.name}」中`, 'info', 1400); return; }
  try {
    const r = await api(`/api/assets/${a.id}`, { method: 'PATCH', body: { category: catId } });
    // SSE will deliver the update too; apply locally right away for snappy UI
    const i = S.assets.findIndex((x) => x.id === a.id);
    if (i >= 0) S.assets[i] = r.asset;
    toast(`已把「${a.title || a.filename}」移到「${cat.name}」`, 'ok', 1600);
    emit('asset', r.asset);
  } catch (e) { toast('移动失败：' + e.message, 'error'); }
}

async function onNewProject() {
  const name = await askText({ title: '新建项目', label: '项目名称', placeholder: '例如：兔族少年 · 第二季', okText: '创建' });
  if (!name) return;
  try {
    const res = await api('/api/projects', { method: 'POST', body: { name } });
    await refreshBootstrap();
    selectProject(res.project.id);
    toast(`项目「${name}」已创建（自带主画布与默认目录）`, 'ok');
  } catch (e) { toast('创建失败：' + e.message, 'error'); }
}

async function editFolder(projectId, action, id) {
  const cat = id && categoryById(id, projectId);
  const add = action === 'add';
  if ((id && !cat) || cat?.special) return;
  if (!add && !cat) return;
  if (action === 'delete' && !cat.custom) { toast('默认目录不可删除，但可以改名或在其下新建子目录', 'warn'); return; }
  const url = '/api/categories' + (add ? '' : '/' + encodeURIComponent(id));
  if (action === 'delete') {
    if (mediaCategories(projectId).some((c) => c.parentId === id) ||
        S.assets.some((a) => a.projectId === projectId && a.category === id)) {
      toast('请先移出目录中的素材并删除子目录', 'warn');
      return;
    }
    if (!await confirmDlg({ title: '删除目录', message: `确定删除空目录「${cat.name}」？`, okText: '删除目录', danger: true })) return;
    await api(url, { method: 'DELETE', body: { projectId } });
    ui.collapsedFolders.delete(`${projectId}:${id}`);
    if (S.projectId === projectId && S.view.category === id) {
      setView({ type: 'category', category: cat.parentId || 'char' });
    }
  } else {
    const name = await askText({
      title: add ? (cat ? `在「${cat.name}」下新建子目录` : '新建一级目录') : '重命名目录',
      label: '目录名称（最多 40 个字符）', value: add ? '' : cat.name, okText: add ? '创建' : '保存',
    });
    if (!name || (!add && name === cat.name)) return;
    if (name.length > 40) { toast('目录名称不能超过 40 个字符', 'warn'); return; }
    const body = { projectId, name };
    if (add) body.parentId = id || null;
    await api(url, { method: add ? 'POST' : 'PUT', body });
    let ancestor = cat;
    while (ancestor) {
      ui.collapsedFolders.delete(`${projectId}:${ancestor.id}`);
      ancestor = ancestor.parentId && categoryById(ancestor.parentId, projectId);
    }
  }
  await refreshBootstrap();
  toast(action === 'delete' ? '目录已删除' : add ? '目录已创建' : '目录已重命名', 'ok', 1500);
  return true;
}

function folderSettings(projectId) {
  return folderRows(projectId, (cat, level, path) => `
    <div class="pm-canvas-row" data-folder-id="${esc(cat.id)}" style="margin-left:${(level - 1) * 18}px">
      ${icon('folder', 14)}<span class="pname" title="${esc(path)}">${esc(cat.name)}</span>
      ${level < 3 ? '<button class="link" data-pm="folder-add">新建子目录</button>' : ''}
      <button class="link" data-pm="folder-rename">重命名</button>
      ${cat.custom ? '<button class="link danger" data-pm="folder-delete">删除</button>' : '<span class="hint">默认</span>'}
    </div>`);
}

/* ============================== project settings modal ============================== */
async function openProjectModal(projectId) {
  let pid = projectId || S.projectId;
  const modal = openModal({
    title: '项目设置', width: 560,
    body: '<div id="projModalBody"></div>',
    onMount: (m) => { m.box.querySelector('#projModalBody').addEventListener('click', onClick); paint(m); },
  });

  function proj() { return S.projects.find((p) => p.id === pid); }
  function paint(m) {
    const p = proj();
    if (!p) { m.close(); return; }
    const canvases = S.canvases.filter((c) => c.projectId === pid).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    m.box.querySelector('#projModalBody').innerHTML = `
      <div class="pm-section">
        <div class="field">
          <div class="field-head"><label>项目名称</label></div>
          <div class="row-gap"><input class="input" id="pmName" value="${esc(p.name)}" maxlength="40"><button class="btn primary" data-pm="rename">保存名称</button></div>
        </div>
      </div>
      <div class="pm-section">
        <div class="pm-head"><label>素材目录</label><span class="hint">最多三级 · 仅可删除空的自定义目录</span>
          <button class="link" data-pm="folder-add">${icon('plus', 13)} 新建一级目录</button>
        </div>
        <div class="pm-canvas-list" id="pmFolders">${folderSettings(pid)}</div>
      </div>
      <div class="pm-section">
        <div class="pm-head"><label>画布 (${canvases.length})</label><span class="hint">每个画布独立保存节点、连线与视口</span></div>
        <div class="pm-canvas-list">
          ${canvases.map((c) => `<div class="pm-canvas-row">
            <span class="pm-cname">${icon('grid', 14)} ${esc(c.name)}</span>
            <span class="hint">${c.nodeCount || 0} 节点</span>
            <span class="spacer"></span>
            ${c.id === S.canvasId && c.projectId === S.projectId ? '<span class="tag">当前</span>' : `<button class="link" data-pm="open" data-id="${c.id}">打开</button>`}
            ${canvases.length > 1 ? `<button class="link danger" data-pm="delcanvas" data-id="${c.id}">删除</button>` : ''}
          </div>`).join('')}
        </div>
        <div class="row-gap" style="margin-top:10px">
          <input class="input" id="pmCanvasName" placeholder="新画布名称，例如：表情设定" maxlength="40">
          <button class="btn" data-pm="newcanvas">${icon('plus', 14)} 新建画布</button>
        </div>
      </div>
      <div class="pm-section danger-zone">
        <div class="pm-head"><label>危险操作</label></div>
        <p class="hint">删除项目会移除该项目的画布、素材记录与任务，素材文件移入 <code>data/trash</code>（可手动找回）。</p>
        <button class="btn danger-ghost" data-pm="delproj" ${S.projects.length <= 1 ? 'disabled title="至少保留一个项目"' : ''}>${icon('trash', 14)} 删除整个项目</button>
      </div>`;
  }
  async function onClick(e) {
    const btn = e.target.closest('[data-pm]');
    if (!btn) return;
    const act = btn.dataset.pm;
    const body = modal.box.querySelector('#projModalBody');
    try {
      if (act.startsWith('folder-')) {
        const id = btn.closest('[data-folder-id]')?.dataset.folderId || '';
        if (await editFolder(pid, act.slice(7), id)) body.querySelector('#pmFolders').innerHTML = folderSettings(pid);
      } else if (act === 'rename') {
        const name = (body.querySelector('#pmName').value || '').trim();
        if (!name) { toast('名称不能为空', 'warn'); return; }
        const r = await api(`/api/projects/${pid}`, { method: 'PUT', body: { name } });
        const i = S.projects.findIndex((p) => p.id === pid);
        if (i >= 0) S.projects[i] = r.project;
        emit('project');
        paint(modal);
        toast('项目名称已更新', 'ok', 1400);
      } else if (act === 'newcanvas') {
        const inp = body.querySelector('#pmCanvasName');
        const name = (inp.value || '').trim() || `画布 ${S.canvases.filter((c) => c.projectId === pid).length + 1}`;
        await createCanvas(pid, name);
        paint(modal);
        toast(`画布「${name}」已创建`, 'ok');
      } else if (act === 'open') {
        const cid = btn.dataset.id;
        modal.close();
        if (pid !== S.projectId) { S.projectId = pid; emit('project'); }
        await openCanvas(cid, { skipProjectSync: true });
        goCanvas();
        ui.expanded.add(pid);
        renderSidebar();
      } else if (act === 'delcanvas') {
        const cid = btn.dataset.id;
        const c = S.canvases.find((x) => x.id === cid);
        const ok = await confirmDlg({ title: '删除画布', message: `确定删除画布「${c ? c.name : ''}」？画布上的节点与连线将丢失（已落盘的素材不受影响）。`, okText: '删除画布', danger: true });
        if (!ok) return;
        await api(`/api/canvases/${cid}`, { method: 'DELETE' });
        await refreshCanvases();
        if (cid === S.canvasId) {
          const next = S.canvases.filter((x) => x.projectId === pid)[0];
          if (next) await openCanvas(next.id, { skipProjectSync: true });
        }
        paint(modal);
        toast('画布已删除', 'ok');
      } else if (act === 'delproj') {
        const p = proj(); if (!p) return;
        const ok = await confirmDlg({ title: '删除项目', message: `确定删除项目「${p.name}」？其画布、素材记录、任务与提示词历史都会被移除，素材文件移入 data/trash。此操作不可撤销。`, okText: '删除项目', danger: true });
        if (!ok) return;
        await api(`/api/projects/${pid}`, { method: 'DELETE' });
        modal.close();
        await refreshBootstrap();
        toast('项目已删除（素材文件在 data/trash 中）', 'ok');
      }
    } catch (err) { toast(err.message, 'error', 4000); }
  }
}

/* ============================== main view switching ============================== */
function renderMainView() {
  const cv = $('#canvasView'), lib = $('#libraryView'), hv = $('#historyView');
  const type = S.view.type;
  cv.classList.toggle('hidden', type !== 'canvas');
  lib.classList.toggle('hidden', type !== 'category');
  hv.classList.toggle('hidden', type !== 'prompt');
  const crumb = $('#topCrumb');
  if (type === 'canvas') crumb.textContent = S.canvas ? `画布 · ${S.canvas.name}` : '画布';
  else if (type === 'category') {
    const path = [];
    let cat = categoryById(S.view.category);
    while (cat && path.length < 3) {
      path.unshift(cat.name);
      cat = cat.parentId && categoryById(cat.parentId);
    }
    crumb.textContent = `资产库 · ${path.join(' / ')}`;
  } else crumb.textContent = '提示词历史';
  crumb.title = crumb.textContent;
  if (type === 'category') renderLibrary();
  else if (type === 'prompt') renderHistoryView();
  renderCompareTray();
  emit('main-view', type);
}

/* ============================== library view ============================== */
const CAT_DESC = {
  char: '角色文字设定、外貌特征、性格背景与固定描述词。生成时可选「归档到 → 角色设定」自动入库。',
  action: '站姿、手势、战斗 / 日常动作参考。',
  scene: '场景氛围、建筑、道具与环境设定。',
  storyboard: '分镜画面与镜头序列。',
  video: '生成或导入的视频素材，可在画布上作为视频节点摆放。',
};

function batchTargets(cat) {
  const isVideo = categoryKind(cat) === 'video';
  return mediaCategories(S.projectId).filter((c) => c.id !== cat.id && (isVideo ? c.media === 'video' : c.media !== 'video'));
}

function renderLibrary() {
  const cat = categoryById(S.view.category);
  const lib = $('#libraryView');
  if (!cat) return;
  const kind = categoryKind(cat);
  const items = S.assets
    .filter((a) => a.projectId === S.projectId && a.category === cat.id)
    .sort((a, b) => b.createdAt - a.createdAt);
  const ids = new Set(items.map((a) => a.id));
  for (const id of Array.from(ui.sel)) if (!ids.has(id)) ui.sel.delete(id);
  if (!items.length) ui.selMode = false;
  const selCount = ui.sel.size;
  const targets = batchTargets(cat);
  const batchBar = ui.selMode ? `
    <div class="batch-bar">
      <span class="bb-count">${icon('check', 13)} 已选 <b>${selCount}</b> / ${items.length}</span>
      <button class="btn ghost sm" data-lib="sel-all">全选</button>
      <button class="btn ghost sm" data-lib="sel-none" ${selCount ? '' : 'disabled'}>清空选择</button>
      <span class="spacer"></span>
      <span class="hint">移动到</span>
      <select class="input bb-target" id="batchTarget" aria-label="批量移动目标目录" ${targets.length ? '' : 'disabled'}>
        ${targets.length ? targets.map((c) => `<option value="${esc(c.id)}">${esc(categoryPath(c.id))}</option>`).join('') : '<option value="">无其它同类目录</option>'}
      </select>
      <button class="btn primary sm" data-lib="sel-move" ${!selCount || !targets.length ? 'disabled' : ''}>移动所选 (${selCount})</button>
    </div>` : '';
  const proj = currentProject();
  lib.innerHTML = `
    <div class="lib-head">
      <div class="lib-title">
        <h2>${esc(cat.name)}</h2>
        <span class="pill">${items.length} 个素材</span>
      </div>
      <div class="lib-desc">${esc(CAT_DESC[cat.id] || (kind === 'video' ? '视频素材' : '图片、音频和文本素材'))}${proj ? ` <span class="dim">· 项目「${esc(proj.name)}」</span>` : ''}</div>
      <div class="lib-actions">
        ${importButtons(kind)}
        ${kind === 'video' && cozyclayEnabled() ? `<button class="btn ghost" data-lib="cozy-import" title="把 CozyClay 最新导出的 MP4 导入到「${esc(cat.name)}」">${icon('cube', 15)} 导入 3D 预演</button>` : ''}
        ${cat.id === 'storyboard' && kind !== 'video' && cozyclayEnabled() ? `<button class="btn ghost" data-lib="cozy-capture" title="把 CozyClay 编辑器当前画面截到「${esc(cat.name)}」">${icon('cube', 15)} 截 3D 预演帧</button>` : ''}
        ${items.length ? `<button class="btn ghost ${ui.selMode ? 'on' : ''}" data-lib="sel-mode" title="批量选择并移动到其它目录">${icon('check', 15)} ${ui.selMode ? '退出批量' : '批量移动'}</button>` : ''}
        ${kind === 'mixed' ? `<button class="btn ghost" data-lib="gen" title="回到画布并打开生成面板">${icon('sparkles', 15)} 去生成</button>` : ''}
      </div>
    </div>
    <div class="lib-hint">${icon('info', 13)} ${ui.selMode ? '点击卡片勾选 / 取消 · 选好后在下方选择目标目录并点「移动所选」' : `点击卡片预览 · 拖动卡片到左侧同类型分类可移动归类 · 拖入${kind === 'video' ? '视频' : '图片、音频或文本'}文件即可导入${kind === 'mixed' ? ' · 点击「对比」加入并排对比' : ''}`}</div>
    ${batchBar}
    ${items.length ? `<div class="lib-grid ${ui.selMode ? 'selecting' : ''}">${items.map((a) => cardHTML(a)).join('')}</div>` : emptyLibraryHTML(cat)}
    <div class="lib-drop-veil"><div class="lib-drop-inner">${icon('upload', 26)}<span>松开鼠标，导入到「${esc(cat.name)}」</span></div></div>`;
}

function cardHTML(a) {
  const title = a.title || (a.prompt ? a.prompt.slice(0, 40) : a.filename);
  const isImage = a.kind === 'image';
  const sub = !isImage
    ? `${MEDIA_LABEL[a.kind]} · ${fmtBytes(a.bytes)} · ${fmtDateTime(a.createdAt)}`
    : `${a.model ? modelName(providerById(a.providerId), a.model) : '导入'} · ${fmtSize(a.width, a.height)} · ${fmtBytes(a.bytes)} · ${fmtDateTime(a.createdAt)}`;
  const inCompare = S.compareIds.includes(a.id);
  const picked = ui.selMode && ui.sel.has(a.id);
  return `<div class="card ${inCompare ? 'in-compare' : ''} ${ui.selMode ? 'selectable' : ''} ${picked ? 'picked' : ''}" data-id="${a.id}" draggable="${ui.selMode ? 'false' : 'true'}">
    ${ui.selMode ? `<span class="card-check" title="点击勾选">${picked ? icon('check', 13) : ''}</span>` : ''}
    <div class="card-thumb" data-act="open" title="${ui.selMode ? '点击勾选 / 取消' : '点击预览'}">
      ${a.kind === 'video'
        ? `<video src="${assetUrl(a)}" muted preload="metadata" playsinline></video><span class="play-badge">${icon('play', 18)}</span>`
        : isImage ? `<img src="${assetUrl(a)}" loading="lazy" draggable="false" alt="">`
        : `<div class="file-art ${a.kind}">${icon(a.kind, 44)}<span>${esc((a.originalName || a.filename || '').split('.').pop().toUpperCase())}</span></div>`}
      ${a.source === 'generated' ? `<span class="card-badge gen" title="模型生成 · 已校验落盘">${icon('sparkles', 11)} ${esc(a.mode === 'i2i' ? '图生图' : '文生图')}</span>` : `<span class="card-badge">${a.origin === 'cozyclay' ? '3D 预演' : '导入'}</span>`}
      <div class="card-hover">
        ${isImage ? `<button class="chip-btn" data-act="cmp" title="${inCompare ? '移出对比' : '加入并排对比'}">${icon('columns', 14)} ${inCompare ? '移出对比' : '对比'}</button>` : ''}
        ${a.source === 'generated' ? `<button class="chip-btn" data-act="reuse" title="复用提示词、模型与参数">${icon('refresh', 14)} 复用</button>` : ''}
        <button class="chip-btn" data-act="zoom" title="预览">${icon('search', 14)} ${isImage ? '原图' : '预览'}</button>
      </div>
    </div>
    <div class="card-info">
      <div class="card-title" title="${esc(a.title || a.prompt || a.filename)}">${esc(title)}</div>
      <div class="card-sub" title="${esc(sub)}">${esc(sub)}</div>
    </div>
    <div class="card-acts">
      ${a.source === 'generated' ? `<button data-act="reuse" title="复用参数">${icon('refresh', 14)}</button>` : ''}
      ${isImage ? `<button data-act="cmp" title="加入对比" class="${inCompare ? 'on' : ''}">${icon('columns', 14)}</button>` : ''}
      <button data-act="del" title="删除">${icon('trash', 14)}</button>
    </div>
  </div>`;
}

function emptyLibraryHTML(cat) {
  const kind = categoryKind(cat);
  const hint = kind === 'video' ? '拖入视频文件（MP4 / WebM）即可导入，点击卡片播放或截取画面。'
    : '可拖入图片、音频（MP3 / WAV / M4A / OGG / FLAC / AAC）或文本（TXT / MD）。点击卡片可查看原图、试听音频或阅读文本。';
  return `<div class="lib-empty">
    <div class="lib-empty-ico">${icon(kind, 34)}</div>
    <h3>「${esc(cat.name)}」还是空的</h3>
    <p>${hint}</p>
    <div class="lib-empty-acts">
      ${importButtons(kind, true)}
      ${kind === 'mixed' ? `<button class="btn ghost" data-lib="gen">${icon('sparkles', 15)} 去画布生成</button>` : ''}
    </div>
  </div>`;
}

function onLibraryChange(e) {
  // reserved for footer selects (not used currently)
}

async function batchMoveSelected(targetId) {
  const cat = categoryById(S.view.category);
  const target = categoryById(targetId);
  if (!cat || !target || target.special || target.id === cat.id) return;
  const wantVideo = categoryKind(target) === 'video';
  const picked = S.assets.filter((a) => a.projectId === S.projectId && a.category === cat.id && ui.sel.has(a.id));
  const movers = picked.filter((a) => (a.kind === 'video') === wantVideo);
  const skipped = picked.length - movers.length;
  if (!movers.length) { toast('所选素材类型与目标目录不匹配', 'warn'); return; }
  let ok = 0, fail = 0;
  for (const a of movers) {
    try {
      const r = await api(`/api/assets/${a.id}`, { method: 'PATCH', body: { category: target.id } });
      const i = S.assets.findIndex((x) => x.id === a.id);
      if (i >= 0) S.assets[i] = r.asset;
      ok++;
    } catch (err) { fail++; }
  }
  ui.sel.clear();
  ui.selMode = false;
  emit('assets');
  emit('compare');
  toast(fail ? `已移动 ${ok} 个，失败 ${fail} 个` : `已把 ${ok} 个素材移动到「${target.name}」${skipped ? `（跳过 ${skipped} 个类型不匹配）` : ''}`, fail ? 'warn' : 'ok', 2200);
}

async function onLibraryClick(e) {
  const libBtn = e.target.closest('[data-lib]');
  if (libBtn) {
    const act = libBtn.dataset.lib;
    if (act.startsWith('import-')) $(PICKERS[act.slice(7)]).click();
    else if (act === 'gen') { goCanvas(); emit('focus-prompt'); }
    else if (act === 'sel-mode') { ui.selMode = !ui.selMode; ui.sel.clear(); renderLibrary(); }
    else if (act === 'sel-all') {
      const catId = S.view.category;
      ui.sel = new Set(S.assets.filter((a) => a.projectId === S.projectId && a.category === catId).map((a) => a.id));
      renderLibrary();
    }
    else if (act === 'sel-none') { ui.sel.clear(); renderLibrary(); }
    else if (act === 'sel-move') {
      const sel = $('#batchTarget');
      if (sel && sel.value) await batchMoveSelected(sel.value);
    }
    else if (act === 'cozy-import') {
      libBtn.disabled = true;
      try { await importCozyclayExport({ category: S.view.category }); } finally { libBtn.disabled = false; }
    }
    else if (act === 'cozy-capture') {
      libBtn.disabled = true;
      try { await captureCozyclayFrame({ category: S.view.category }); } finally { libBtn.disabled = false; }
    }
    return;
  }
  const card = e.target.closest('.card');
  if (!card) return;
  const id = card.dataset.id;
  const a = assetById(id);
  if (!a) return;
  if (ui.selMode) {
    if (ui.sel.has(id)) ui.sel.delete(id); else ui.sel.add(id);
    renderLibrary();
    return;
  }
  const act = e.target.closest('[data-act]');
  const action = act ? act.dataset.act : null;
  const list = S.assets.filter((x) => x.projectId === S.projectId && x.category === S.view.category).sort((x, y) => y.createdAt - x.createdAt).map((x) => x.id);
  if (!action || action === 'open' || action === 'zoom') { openLightbox(id, { list }); return; }
  if (action === 'cmp') { toggleCompare(id); renderLibrary(); return; }
  if (action === 'reuse') { applyAssetToPanel(a); return; }
  if (action === 'del') {
    const ok = await confirmDlg({ title: '删除素材', message: `确定删除「${a.title || a.filename}」？记录会被移除，原文件移入 data/trash（可手动找回）。`, okText: '删除', danger: true });
    if (!ok) return;
    try { await api(`/api/assets/${a.id}`, { method: 'DELETE' }); } catch (err) { toast('删除失败：' + err.message, 'error'); }
  }
}

/* ============================== prompt history main view ============================== */
function entryResults(entry) {
  const ids = [];
  for (const tid of entry.taskIds || []) {
    const t = S.tasks.find((x) => x.id === tid);
    if (t) for (const rid of t.results || []) if (!ids.includes(rid) && assetById(rid)) ids.push(rid);
  }
  return ids;
}

function historyEntryHTML(entry) {
  const resIds = entryResults(entry);
  const refs = (entry.references || []).map(assetById).filter(Boolean);
  const models = (entry.models || []).map((m) => {
    const sz = entry.modelSizes && entry.modelSizes[m];
    return `<span class="h-chip" title="${esc(m)}">${icon('sparkles', 11)} ${esc(m)}${sz ? ` · ${esc(sz)}` : ''}</span>`;
  }).join('');
  const params = [
    entry.mode === 'i2i' ? '图生图' : '文生图',
    entry.ratio ? `比例 ${entry.ratio}` : '', entry.resolution || '', entry.quality ? `质量 ${entry.quality}` : '', `${entry.n} 张/模型`,
    categoryById(entry.category) ? `归档 ${categoryById(entry.category).name}` : '',
  ].filter(Boolean).join(' · ');
  return `<div class="hist-card" data-hist="${entry.id}">
    <div class="hist-main">
      <div class="hist-prompt">${esc(entry.prompt || '（无提示词）')}</div>
      <div class="hist-meta">
        ${models}
        <span class="hint">${esc(entry.providerName || '')}${entry.providerName ? ' · ' : ''}${esc(params)} · ${fmtDateTime(entry.createdAt)}</span>
      </div>
      ${refs.length ? `<div class="hist-refs"><span class="hint">参考图</span>${refs.map((r) => `<img src="${assetUrl(r)}" data-asset="${r.id}" title="查看参考图" alt="">`).join('')}</div>` : ''}
      <div class="hist-acts">
        <button class="btn primary sm" data-act="reuse">${icon('refresh', 13)} 复用参数</button>
        <button class="btn ghost sm" data-act="copy">${icon('copy', 13)} 复制提示词</button>
        ${entry.negativePrompt ? `<span class="hint">负向：${esc(entry.negativePrompt.slice(0, 40))}</span>` : ''}
        <span class="spacer"></span>
        <button class="btn ghost sm" data-act="del">${icon('trash', 13)} 删除记录</button>
      </div>
    </div>
    <div class="hist-results">
      ${resIds.length ? resIds.slice(0, 6).map((rid) => `<button class="hist-thumb" data-asset="${rid}" title="查看大图"><img src="${assetUrl(assetById(rid))}" loading="lazy" alt=""></button>`).join('') + (resIds.length > 6 ? `<span class="hint">+${resIds.length - 6}</span>` : '') : '<span class="hint">尚无结果图（任务可能仍在进行或失败）</span>'}
    </div>
  </div>`;
}

function renderHistoryView() {
  const hv = $('#historyView');
  const entries = S.promptHistory.filter((h) => h.projectId === S.projectId).slice().sort((a, b) => b.createdAt - a.createdAt);
  hv.innerHTML = `
    <div class="hist-head-main">
      <div class="lib-title"><h2>提示词历史</h2><span class="pill">${entries.length} 条</span><span class="spacer"></span>
        <button class="btn danger-ghost sm" data-hist-act="clear" ${entries.length ? '' : 'disabled'} title="一键清空当前项目的全部提示词历史">${icon('trash', 13)} 清空全部</button>
      </div>
      <div class="lib-desc">每次提交都会记录提示词、模型与参数（含参考图、比例、尺寸、费用）。点「复用参数」即可把整套参数填回生成面板。</div>
    </div>
    ${entries.length ? `<div class="hist-cards">${entries.map(historyEntryHTML).join('')}</div>` : `<div class="lib-empty"><div class="lib-empty-ico">${icon('history', 34)}</div><h3>还没有提示词记录</h3><p>在画布右侧「生成」面板提交一次生成后，这里会自动沉淀提示词与参数。</p></div>`}`;
}

async function onHistoryViewClick(e) {
  const clearBtn = e.target.closest('[data-hist-act="clear"]');
  if (clearBtn) {
    const total = S.promptHistory.filter((h) => h.projectId === S.projectId).length;
    if (!total) return;
    const ok = await confirmDlg({ title: '清空提示词历史', message: `确定一键清空当前项目的全部 ${total} 条提示词记录？只删除历史记录，不影响已生成的图片和任务记录。`, okText: '清空全部', danger: true });
    if (!ok) return;
    try {
      const removed = await clearPromptHistory();
      toast(`已清空 ${removed} 条提示词历史`, 'ok', 1800);
    } catch (err) { toast('清空失败：' + err.message, 'error', 4200); }
    return;
  }
  const thumb = e.target.closest('[data-asset]');
  const card = e.target.closest('[data-hist]');
  if (thumb && (!e.target.closest('[data-act]'))) {
    const id = thumb.dataset.asset;
    if (!assetById(id)) return;
    const entry = card ? S.promptHistory.find((h) => h.id === card.dataset.hist) : null;
    const list = entry ? entryResults(entry).concat((entry.references || []).filter((r) => assetById(r))) : [id];
    openLightbox(id, { list: Array.from(new Set(list)) });
    return;
  }
  if (!card) return;
  const act = e.target.closest('[data-act]');
  if (!act) return;
  const entry = S.promptHistory.find((h) => h.id === card.dataset.hist);
  if (!entry) return;
  const action = act.dataset.act;
  if (action === 'reuse') applyHistoryToPanel(entry);
  else if (action === 'copy') copyText(entry.prompt || '');
  else if (action === 'del') {
    const ok = await confirmDlg({ title: '删除历史记录', message: '只删除这条提示词记录，不影响已生成的图片和任务。', okText: '删除', danger: true });
    if (!ok) return;
    try {
      await api(`/api/history/${entry.id}`, { method: 'DELETE' });
      S.promptHistory = S.promptHistory.filter((h) => h.id !== entry.id);
      emit('history', entry);
      toast('已删除记录', 'ok', 1400);
    } catch (err) { toast('删除失败：' + err.message, 'error'); }
  }
}

/* ============================== compare tray ============================== */
function renderCompareTray() {
  const tray = $('#compareTray');
  if (!tray) return;
  const visible = S.view.type === 'category' && S.compareIds.length > 0;
  tray.classList.toggle('hidden', !visible);
  if (!visible) { tray.innerHTML = ''; return; }
  const assets = S.compareIds.map(assetById).filter(Boolean);
  tray.innerHTML = `
    <div class="ct-label">${icon('columns', 15)} 对比 <b>${assets.length}</b>/6</div>
    <div class="ct-thumbs">
      ${assets.map((a) => `<div class="ct-thumb" title="${esc(a.title || a.prompt || '')}"><img src="${assetUrl(a)}" alt=""><button data-remove="${a.id}" title="移出对比">${icon('x', 11)}</button></div>`).join('')}
    </div>
    <button class="btn primary sm" data-act="start" ${assets.length < 2 ? 'disabled title="至少 2 张"' : ''}>${icon('columns', 14)} 并排对比</button>
    <button class="btn ghost sm" data-act="clear">清空</button>`;
}
