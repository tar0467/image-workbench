// Right panel: generation form (multi-model / t2i+i2i / batch / queue), task list, prompt history.
import {
  $, $$, esc, icon, clamp, toast, confirmDlg, copyText, fmtDateTime, fmtTime, fmtDur, fmtCost, fmtSize, debounce, openModal,
} from './util.js';
import {
  S, on, emit, api, currentProvider, providerById, enabledModels, compatibleModels, selectedPanelModels, computeSize, RATIOS,
  normalizePanel, panelChanged, savePrefs, setTab, submitJobs, assetById, categoryPath, imageCategories, modelName, assetUrl, addRefs, removeRef,
  applyHistoryToPanel, taskById, clearGenTarget, nodeLinkedRefs, nodeLinkedText, clearPromptHistory, importFiles,
} from './state.js';
import { openLightbox, openCompare, openAssetPicker } from './viewer.js';
import { getViewportCenterWorld, findFreeSpot, bindNodeAsset, setNodePrompt } from './canvas.js';
import { cozyclayEnabled, openCozyclayStudio, importCozyclayExport, captureCozyclayFrame } from './cozyclay.js';
import { openSettingsModal, quickPullModels } from './settings.js';

const E = {};
let ticker = null;
const GRID_STEP_CELL = 372;

export function initPanel() {
  E.tabGen = $('#tab-gen'); E.tabTasks = $('#tab-tasks'); E.tabHistory = $('#tab-history');
  E.onboard = $('#genOnboard'); E.form = $('#genForm');
  E.provider = $('#genProvider'); E.models = $('#genModels'); E.modelHint = $('#genModelHint');
  E.mode = $('#genMode'); E.prompt = $('#genPrompt'); E.negative = $('#genNegative'); E.toggleNeg = $('#btnToggleNeg');
  E.refs = $('#genRefs'); E.refCount = $('#genRefCount'); E.refHint = $('#genRefHint');
  E.ratios = $('#genRatios'); E.res = $('#genRes'); E.quality = $('#genQuality'); E.n = $('#genN'); E.category = $('#genCategory');
  E.sizeHint = $('#genSizeHint'); E.retries = $('#genRetries'); E.extra = $('#genExtra'); E.adv = $('#genAdv');
  E.btnGen = $('#btnGenerate'); E.btnLabel = $('#genBtnLabel'); E.pullBtn = $('#btnPanelPull');
  E.taskList = $('#taskList'); E.taskConcurrency = $('#taskConcurrency'); E.taskQueueHint = $('#taskQueueHint');
  E.clearFinished = $('#btnClearFinished'); E.globalLogs = $('#globalLogsList'); E.globalLogCount = $('#globalLogCount');
  E.histFilter = $('#histFilter'); E.histList = $('#histList'); E.taskBadge = $('#taskBadge');
  E.histClear = $('#btnHistClear');
  E.targetBar = $('#genTargetBar'); E.nodePanel = $('#genNodePanel');

  const draft = document.createElement('button');
  draft.className = 'link';
  draft.textContent = '导入对话草稿';
  E.prompt.previousElementSibling.append(draft);
  draft.onclick = () => openModal({
    title:'导入对话草稿', width:520,
    body:'<p>沿用当前服务商和已选参考图。填入仅更新参数，不会发起生成。</p><textarea aria-label="对话草稿 JSON" class="input textarea" rows="9"></textarea>',
    footer:'<button class="btn primary">填入面板</button>',
    onMount(m) {
      const input = m.bodyEl.querySelector('textarea');
      input.focus();
      m.box.querySelector('.modal-foot button').onclick = () => {
        try {
          const {models,prompt,negative='',ratio='auto',resolution='1K',quality='',n=1,refRoles=[]} = JSON.parse(input.value);
          const mode = S.panel.refs.length ? 'i2i' : 't2i';
          const ids = compatibleModels(currentProvider(),mode).map(x=>x.id);
          if (!Array.isArray(models) || !models.length || models.some(id=>!ids.includes(id))) throw Error('模型不可用，请核对当前服务商和参考图');
          if (typeof prompt!=='string' || !prompt.trim() || typeof negative!=='string' || !Number.isInteger(n) || n<1 || n>8) throw Error('请核对提示词和每模型张数（1–8）');
          if (!RATIOS.some(r=>r.id===ratio) || !['1K','2K','original'].includes(resolution) || (resolution==='original' && mode!=='i2i') || !Array.from(E.quality.options).some(o=>o.value===quality)) throw Error('请核对比例、尺寸和质量');
          if (!Array.isArray(refRoles) || refRoles.length!==S.panel.refs.length || refRoles.some(x=>typeof x!=='string'||x.length>60)) throw Error('请为每张已选参考图按顺序提供一个用途，无用途填空字符串');
          Object.assign(S.panel,{models:[...new Set(models)],prompt,negative,ratio,resolution,quality,n,refRoles,mode,extra:''});
          m.close(); panelChanged(); toast('已填入草稿，尚未提交','ok');
        } catch(e) { toast('草稿格式错误：'+e.message,'warn'); }
      };
    }
  });
  buildStaticOptions();
  bindEvents();
  bindBus();
  applyTab();
}

/* ============================== static setup ============================== */
function buildStaticOptions() {
  E.ratios.innerHTML = RATIOS.map((r) => `<button class="chip" data-ratio="${r.id}">${r.label}</button>`).join('');
  renderCategories();
}

function bindEvents() {
  for (const list of [E.taskList, E.histList]) list.addEventListener('contextmenu', e => {
    const thumb = e.target.closest('[data-asset]');
    if (!thumb) return;
    e.preventDefault();
    if (addRefs([thumb.dataset.asset])) { setTab('gen'); toast('已加入下一次生成的参考图','ok'); }
  });
  // tabs
  $('#rpTabs').addEventListener('click', (e) => {
    const t = e.target.closest('.rp-tab');
    if (t) setTab(t.dataset.tab);
  });

  // onboarding
  $('#btnOnboardApi').addEventListener('click', () => openSettingsModal('providers'));
  $('#btnOnboardDemo').addEventListener('click', async () => {
    try {
      const r = await api('/api/providers', { method: 'POST', body: { type: 'mock' } });
      await quickPullModels(r.provider.id, { silentIfUnchanged: true });
      toast('已添加本地演示服务商：无需 API Key，可直接体验完整流程', 'ok', 3600);
    } catch (e) { toast('添加演示服务商失败：' + e.message, 'error'); }
  });
  $('#btnManageProviders').addEventListener('click', () => openSettingsModal('providers'));
  E.pullBtn.addEventListener('click', async () => {
    const p = currentProvider();
    if (!p) { openSettingsModal('providers'); return; }
    if (p.type !== 'mock' && !p.hasApiKey) {
      // still allow relays without key, but nudge
    }
    E.pullBtn.disabled = true; E.pullBtn.textContent = '拉取中…';
    try { await quickPullModels(p.id); } catch (e) { toast('拉取模型失败：' + e.message, 'error', 5000); }
    finally { E.pullBtn.disabled = false; E.pullBtn.textContent = '拉取模型'; refreshGenUI(); }
  });

  // provider
  E.provider.addEventListener('change', () => {
    const p = providerById(E.provider.value);
    S.panel.providerId = p ? p.id : null;
    S.panel.models = [];
    if (p) {
      const first = compatibleModels(p, S.panel.mode)[0];
      if (first) S.panel.models = [first.id];
    }
    normalizePanel(); savePrefs(); refreshGenUI();
  });

  // models multi-select
  E.models.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-model]');
    if (!chip || chip.disabled) return;
    const id = chip.dataset.model;
    const i = S.panel.models.indexOf(id);
    if (i >= 0) S.panel.models.splice(i, 1); else S.panel.models.push(id);
    normalizePanel(); savePrefs(); refreshGenUI();
  });

  // mode
  E.mode.addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    const mode = b.dataset.mode;
    S.panel.mode = mode;
    S.panel._autoI2i = false;
    if (mode === 'i2i' && !S.panel.refs.length) toast('图生图需要参考图：点「选择参考图」，或在画布中把图片「设为参考」', 'info', 2800);
    normalizePanel(); savePrefs(); refreshGenUI();
  });

  // prompt / negative
  E.prompt.addEventListener('input', () => { S.panel.prompt = E.prompt.value; savePrefs(); updateGenButton(); });
  E.prompt.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); onGenerate(); } });
  E.negative.addEventListener('input', () => { S.panel.negative = E.negative.value; savePrefs(); updateGenButton(); });
  E.toggleNeg.addEventListener('click', () => {
    const showing = !E.negative.classList.contains('hidden');
    if (showing) { E.negative.classList.add('hidden'); }
    else { E.negative.classList.remove('hidden'); E.negative.focus(); }
    updateNegToggle();
  });

  // refs
  $('#btnPickRefs').addEventListener('click', () => {
    openAssetPicker({
      title: '选择参考图', multiple: true, exclude: S.panel.refs,
      onPick: (assets) => { const n = addRefs(assets.map((a) => a.id)); if (n) toast(`已添加 ${n} 张参考图`, 'ok', 1600); },
    });
  });
  E.refs.addEventListener('input',e=>{
    if (e.target.matches('[data-ref-role]')) S.panel.refRoles[Number(e.target.dataset.refRole)] = e.target.value;
  });
  E.refs.addEventListener('click', (e) => {
    if(e.target.closest('input')) return;
    const move=e.target.closest('[data-move]');
    if (move) {
      const i=S.panel.refs.indexOf(move.closest('[data-ref-open]').dataset.refOpen), j=i+Number(move.dataset.move);
      if(i<0 || j<0 || j>=S.panel.refs.length) return;
      for(const list of [S.panel.refs,S.panel.refRoles]) [list[i],list[j]]=[list[j],list[i]];
      panelChanged(); return;
    }
    const rm = e.target.closest('[data-ref-remove]');
    if (rm) { e.stopPropagation(); removeRef(rm.dataset.refRemove); return; }
    const th = e.target.closest('[data-ref-open]');
    if (th) { const id = th.dataset.refOpen; if (assetById(id)) openLightbox(id, { list: S.panel.refs.slice() }); }
  });

  // params
  E.ratios.addEventListener('click', (e) => {
    const c = e.target.closest('[data-ratio]'); if (!c) return;
    S.panel.ratio = c.dataset.ratio; savePrefs(); renderRatios(); renderSizeHint(); updateGenButton();
  });
  E.res.addEventListener('click', (e) => {
    const c = e.target.closest('[data-res]'); if (!c) return;
    S.panel.resolution = c.dataset.res; savePrefs(); renderRes(); renderSizeHint(); updateGenButton();
  });
  E.quality.addEventListener('change', () => { S.panel.quality = E.quality.value; savePrefs(); updateGenButton(); });
  E.n.addEventListener('change', () => {
    S.panel.n = clamp(Math.round(Number(E.n.value) || 1), 1, 8); E.n.value = S.panel.n; savePrefs(); updateGenButton();
  });
  $('#genNMinus').addEventListener('click', () => { S.panel.n = clamp((Number(E.n.value) || 1) - 1, 1, 8); E.n.value = S.panel.n; savePrefs(); updateGenButton(); });
  $('#genNPlus').addEventListener('click', () => { S.panel.n = clamp((Number(E.n.value) || 1) + 1, 1, 8); E.n.value = S.panel.n; savePrefs(); updateGenButton(); });
  E.category.addEventListener('change', () => { S.panel.category = E.category.value; savePrefs(); });
  E.retries.addEventListener('change', () => { S.panel.retries = clamp(Math.round(Number(E.retries.value) || 0), 0, 5); E.retries.value = S.panel.retries; savePrefs(); });
  E.extra.addEventListener('change', () => { S.panel.extra = E.extra.value; savePrefs(); });
  E.btnGen.addEventListener('click', onGenerate);

  // tasks toolbar
  E.taskConcurrency.addEventListener('change', async () => {
    const v = clamp(Math.round(Number(E.taskConcurrency.value) || 1), 1, 16);
    E.taskConcurrency.value = v;
    try {
      const r = await api('/api/settings', { method: 'PUT', body: { concurrency: v } });
      S.settings.concurrency = r.settings.concurrency;
      toast(`全局并发已设为 ${v}`, 'ok', 1500);
      renderQueueHint();
    } catch (e) { toast('设置失败：' + e.message, 'error'); }
  });
  E.clearFinished.addEventListener('click', async () => {
    try {
      const r = await api('/api/tasks/clear-finished', { method: 'POST', body: {} });
      S.tasks = S.tasks.filter((t) => ['queued', 'running'].includes(t.status));
      renderTasksFull(); updateBadge();
      toast(`已清除 ${r.removed || 0} 条已完成任务记录（素材不受影响）`, 'ok', 1800);
    } catch (e) { toast('清除失败：' + e.message, 'error'); }
  });
  E.taskList.addEventListener('click', onTaskClick);

  // history filter + list
  E.histFilter.addEventListener('input', debounce(() => renderHistList(), 120));
  E.histList.addEventListener('click', onHistClick);
  E.histClear.addEventListener('click', async () => {
    const total = S.promptHistory.filter((h) => h.projectId === S.projectId).length;
    if (!total) { toast('当前项目没有提示词历史', 'info', 1500); return; }
    const ok = await confirmDlg({ title: '清空提示词历史', message: `确定一键清空当前项目的全部 ${total} 条提示词历史？只删除历史记录，不影响已生成的图片和任务记录。`, okText: '清空全部', danger: true });
    if (!ok) return;
    try {
      const removed = await clearPromptHistory();
      renderHistList();
      toast(`已清空 ${removed} 条提示词历史`, 'ok', 1800);
    } catch (e) { toast('清空失败：' + e.message, 'error', 4200); }
  });

  // canvas blank-node target bar & video node panel
  E.targetBar.addEventListener('click', (e) => {
    if (e.target.closest('[data-target="unbind"]')) { clearGenTarget(); toast('已取消与画布节点的绑定，已恢复你原来的参考图', 'info', 1800); }
  });
  E.nodePanel.addEventListener('click', onNodePanelClick);
  E.nodePanel.addEventListener('input', (e) => {
    const ta = e.target.closest('[data-np-prompt]');
    if (!ta) return;
    const node = boundTarget();
    if (node) setNodePrompt(node.id, ta.value);
  });
}

function bindBus() {
  on('bootstrap', () => {
    ensurePanelProvider();
    refreshGenUI();
    E.taskConcurrency.value = S.settings.concurrency || 2;
    renderTasksFull();
    renderHistList();
    renderGlobalLogs();
    updateBadge();
    applyTab();
  });
  on('project', () => { normalizePanel(); refreshGenUI(); renderHistList(); });
  on('panel', () => refreshGenUI());
  on('settings', () => refreshGenUI());
  on('tab', () => applyTab());
  on('panel-target', () => refreshGenUI());
  on('canvas', () => refreshGenUI());
  on('task', (t) => { updateTaskCard(t); updateBadge(); });
  on('task-removed', (d) => { const el = E.taskList.querySelector(`.task[data-id="${CSS.escape(d.id)}"]`); if (el) el.remove(); updateBadge(); });
  on('tasks-removed', () => { renderTasksFull(); updateBadge(); });
  on('history', debounce(() => renderHistList(), 60));
  on('log', debounce(() => { renderGlobalLogs(); }, 120));
  on('focus-prompt', () => { setTab('gen'); setTimeout(() => { try { E.prompt.focus(); } catch (e) { /* ignore */ } }, 30); });
  on('tab-focus-prompt', () => {});
}

function ensurePanelProvider() {
  if (!providerById(S.panel.providerId)) {
    S.panel.providerId = S.providers[0] ? S.providers[0].id : null;
    S.panel.models = [];
  }
  const p = currentProvider();
  if (p) {
    S.panel.models = S.panel.models.filter((id) => compatibleModels(p, S.panel.mode).some((m) => m.id === id));
    if (!S.panel.models.length) {
      const first = compatibleModels(p, S.panel.mode)[0];
      if (first) S.panel.models = [first.id];
    }
  }
  normalizePanel();
}

/* ============================== tab switching ============================== */
function applyTab() {
  const tab = S.ui.tab || 'gen';
  $$('.rp-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  E.tabGen.classList.toggle('hidden', tab !== 'gen');
  E.tabTasks.classList.toggle('hidden', tab !== 'tasks');
  E.tabHistory.classList.toggle('hidden', tab !== 'history');
  if (tab === 'tasks') { renderTasksFull(); renderGlobalLogs(); E.taskConcurrency.value = S.settings.concurrency || 2; renderQueueHint(); }
  if (tab === 'history') renderHistList();
  if (tab === 'gen') refreshGenUI();
}

/* ============================== generation form ============================== */
function boundTarget() {
  const id = S.panel.targetNodeId;
  if (!id || !S.canvas) return null;
  const n = (S.canvas.nodes || []).find((x) => x.id === id);
  return n && n.blank ? n : null;
}

function renderTargetBar(node) {
  if (!E.targetBar) return;
  if (!node) { E.targetBar.classList.add('hidden'); E.targetBar.innerHTML = ''; return; }
  const linked = nodeLinkedRefs(node.id);
  const linkedText = nodeLinkedText(node.id);
  E.targetBar.innerHTML = `<span class="gt-ico">${icon('image', 14)}</span>
    <div class="gt-main"><b>生成目标：画布上的空白图片节点</b><span class="hint">${linked.length ? `已通过连线自动带入 ${linked.length} 张参考图` : '把图片节点连线到它，连线图片会自动成为参考图'}${linkedText ? ' · 已关联文本提示词' : ''} · 结果会回填到该节点</span></div>
    <button class="btn ghost sm" data-target="unbind" title="取消与画布节点的绑定，恢复原来的参考图">取消绑定</button>`;
  E.targetBar.classList.remove('hidden');
}

function renderNodePanel(node) {
  if (!E.nodePanel) return;
  if (!node) { E.nodePanel.classList.add('hidden'); E.nodePanel.innerHTML = ''; return; }
  const refs = nodeLinkedRefs(node.id).map(assetById).filter(Boolean);
  E.nodePanel.innerHTML = `
    <div class="np-head">
      <span class="np-tag">${icon('video', 13)} 空白视频节点</span>
      <button class="btn ghost sm" data-np="unbind">返回生成面板</button>
    </div>
    <div class="np-desc">当前版本未接入视频生成 API：可以把视频上传/绑定到这个节点，并用连线把图片节点作为参考素材。绑定后节点会变成普通视频节点（支持播放与截帧）。</div>
    <div class="np-acts">
      <button class="btn primary sm" data-np="upload">${icon('upload', 14)} 上传视频到此节点</button>
      <button class="btn sm" data-np="pick">${icon('layers', 14)} 选择已有视频</button>
      ${cozyclayEnabled() ? `<button class="btn sm" data-np="cozy-open" title="打开 CozyClay 3D 预演（新标签页）">${icon('cube', 14)} 3D 预演</button>
      <button class="btn sm" data-np="cozy-import" title="把 CozyClay 最新导出的 MP4 导入并绑定到此节点">${icon('download', 14)} 导入最近导出</button>
      <button class="btn ghost sm" data-np="cozy-capture" title="把 CozyClay 编辑器当前画面截到「分镜图片」">${icon('image', 14)} 截当前帧</button>` : ''}
    </div>
    ${cozyclayEnabled() ? `<div class="np-hint">${icon('cube', 12)} 在 CozyClay 里摆好镜头后：File › Export 导出 MP4 → 回来点「导入最近导出」；也可把当前画面截帧存入「分镜图片」。首次打开会通过 npx 下载 CozyClay（需 Chrome/Edge）。</div>` : ''}
    <div class="field">
      <div class="field-head"><label>镜头说明 / 提示词</label><span class="hint">记录在节点上</span></div>
      <textarea class="input textarea" rows="3" data-np-prompt placeholder="描述这个镜头想生成的画面、运镜与风格…">${esc(node.prompt || '')}</textarea>
    </div>
    <div class="field">
      <div class="field-head"><label>连线参考图 <span class="hint">${refs.length ? refs.length + ' 张' : ''}</span></label></div>
      ${refs.length
        ? `<div class="np-refs">${refs.map((a) => `<button data-open-asset="${a.id}" title="${esc(a.title || a.prompt || a.filename)}"><img src="${assetUrl(a)}" alt=""></button>`).join('')}</div>`
        : `<div class="refs-empty">${icon('link', 14)} 把图片节点连线到这个视频节点即可列为参考素材</div>`}
    </div>`;
  E.nodePanel.classList.remove('hidden');
}

async function onNodePanelClick(e) {
  const node = boundTarget();
  if (!node || node.type !== 'video') return;
  const open = e.target.closest('[data-open-asset]');
  if (open) {
    const id = open.dataset.openAsset;
    if (assetById(id)) openLightbox(id, { list: nodeLinkedRefs(node.id) });
    return;
  }
  const btn = e.target.closest('[data-np]');
  if (!btn) return;
  const act = btn.dataset.np;
  if (act === 'unbind') { clearGenTarget(); return; }
  if (act === 'upload') {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'video/*';
    input.addEventListener('change', async () => {
      const f = input.files && input.files[0];
      if (!f) return;
      btn.disabled = true;
      try {
        const [asset] = await importFiles([f], { category: 'video', kind: 'video' });
        if (asset) bindNodeAsset(node.id, asset.id);
      } finally { btn.disabled = false; }
    });
    input.click();
    return;
  }
  if (act === 'pick') {
    openAssetPicker({
      title: '选择已有视频', filter: 'video', multiple: false,
      onPick: (assets) => { if (assets[0]) bindNodeAsset(node.id, assets[0].id); },
    });
    return;
  }
  if (act === 'cozy-open') { await openCozyclayStudio(); return; }
  if (act === 'cozy-import') {
    btn.disabled = true;
    try {
      const res = await importCozyclayExport({ category: 'video', silent: true });
      if (res && res.asset) bindNodeAsset(node.id, res.asset.id);
    } finally { btn.disabled = false; }
    return;
  }
  if (act === 'cozy-capture') {
    btn.disabled = true;
    try { await captureCozyclayFrame({}); } finally { btn.disabled = false; }
  }
}

function refreshGenUI() {
  const provider = currentProvider();
  const target = boundTarget();
  const videoTarget = target && target.type === 'video' ? target : null;
  renderNodePanel(videoTarget);
  renderTargetBar(videoTarget ? null : target);
  E.onboard.classList.toggle('hidden', !!provider || !!videoTarget);
  E.form.classList.toggle('hidden', !provider || !!videoTarget);
  if (videoTarget || !provider) { updateGenButton(); return; }
  // provider select
  const opts = S.providers.map((p) => `<option value="${p.id}" ${p.id === provider.id ? 'selected' : ''}>${esc(p.name)} · ${enabledModels(p).length} 个模型${p.type === 'mock' ? '（演示）' : ''}</option>`).join('');
  if (E.provider.dataset.sig !== opts) { E.provider.innerHTML = opts; E.provider.dataset.sig = opts; }
  E.provider.value = provider.id;

  renderModels();
  renderMode();
  syncFormFromPanel();
  renderRatios();
  renderRes();
  renderCategories();
  renderRefs();
  renderSizeHint();
  updateGenButton();
}

function syncFormFromPanel() {
  const setVal = (el, v) => { if (document.activeElement !== el && el.value !== v) el.value = v; };
  setVal(E.prompt, S.panel.prompt || '');
  setVal(E.negative, S.panel.negative || '');
  if ((S.panel.negative || '').trim()) E.negative.classList.remove('hidden');
  updateNegToggle();
  setVal(E.quality, S.panel.quality || '');
  setVal(E.n, String(S.panel.n));
  E.retries.disabled=currentProvider()?.type!=='mock';
  setVal(E.retries,E.retries.disabled?'0':String(S.panel.retries));
  setVal(E.extra, S.panel.extra || '');
  setVal(E.category, S.panel.category || 'char');
  setVal(E.taskConcurrency, String(S.settings.concurrency || 2));
}
function updateNegToggle() {
  const showing = !E.negative.classList.contains('hidden');
  E.toggleNeg.textContent = showing ? '收起负向提示词' : ((S.panel.negative || '').trim() ? '+ 负向提示词（已填写）' : '+ 负向提示词');
}

function renderMode() {
  $$('button', E.mode).forEach((b) => b.classList.toggle('on', b.dataset.mode === S.panel.mode));
}

function renderModels() {
  const p = currentProvider();
  if (!p) { E.models.innerHTML = ''; return; }
  const enabled = enabledModels(p);
  const compat = compatibleModels(p, S.panel.mode);
  const compatIds = new Set(compat.map((m) => m.id));
  if (!enabled.length) {
    E.models.innerHTML = `<div class="chips-empty">该服务商还没有启用的模型。点右上角「拉取模型」自动发现，或到「管理 / 添加」里手动配置。</div>`;
    E.modelHint.textContent = '0 个可用';
    return;
  }
  E.models.innerHTML = enabled.map((m) => {
    const ok = compatIds.has(m.id);
    const on = ok && S.panel.models.includes(m.id);
    const caps = [m.capabilities.t2i ? '文' : '', m.capabilities.i2i ? '图' : ''].filter(Boolean).join('/') || '—';
    const tip = `${m.id}${m.label ? ' · ' + m.label : ''} · 能力: ${m.capabilities.t2i ? '文生图 ' : ''}${m.capabilities.i2i ? '图生图' : ''} · 尺寸: ${m.sizeMode === 'openai' ? '标准(OpenAI)' : '自由宽高'}`;
    return `<button class="chip model-chip ${on ? 'on' : ''} ${ok ? '' : 'unsupported'}" data-model="${esc(m.id)}" ${ok ? '' : 'disabled'} title="${esc(tip)}">
      <span class="mc-check">${on ? icon('check', 11) : ''}</span>
      <span class="mname">${esc(m.label || m.id)}</span>
      <span class="mc-cap">${caps}</span>
    </button>`;
  }).join('');
  const picked = selectedPanelModels().length;
  E.modelHint.textContent = enabled.length ? `已选 ${picked} / 可支持${S.panel.mode === 'i2i' ? '图生图' : '文生图'} ${compat.length} 个` : '';
}

function renderRatios() {
  $$('[data-ratio]', E.ratios).forEach((c) => c.classList.toggle('on', c.dataset.ratio === S.panel.ratio));
}
function renderRes() {
  const models=selectedPanelModels();
  const fixed=models.length && models.every(m=>m.sizeMode==='openai');
  const inherit=S.panel.mode==='i2i' && S.panel.refs.length>0;
  const choices=inherit?['1K','2K','original']:['1K','2K'];
  E.res.innerHTML=fixed?'<button disabled>按模型固定尺寸</button>':choices.map(r=>`<button data-res="${r}">${r==='original'?'继承首图':r}</button>`).join('');
  $$('[data-res]', E.res).forEach((c) => c.classList.toggle('on', c.dataset.res === S.panel.resolution));
}
function renderCategories() {
  const html = imageCategories().map((c) => `<option value="${esc(c.id)}">${esc(categoryPath(c.id))}</option>`).join('');
  if (E.category.innerHTML !== html) E.category.innerHTML = html;
  if (E.category.value !== S.panel.category) E.category.value = S.panel.category;
}

function renderRefs() {
  const refs = S.panel.refs.map(assetById).filter(Boolean);
  E.refCount.textContent = refs.length ? `${refs.length} / 8` : '';
  if (!refs.length) {
    E.refs.innerHTML = `<div class="refs-empty">${icon('image', 14)} 还没有参考图：点右上角「选择参考图」，或在画布选中图片节点后点「设为参考」</div>`;
  } else {
    E.refs.innerHTML = refs.map((a, i) => `<div class="ref-thumb" data-ref-open="${a.id}" title="${esc(a.title || a.prompt || a.filename)} · 图 ${i + 1}">
        <img src="${assetUrl(a)}" alt=""><span class="ref-idx">${i + 1}</span>
        <input class="ref-role" data-ref-role="${i}" value="${esc(S.panel.refRoles[i]||'')}" maxlength="60" placeholder="用途，如服装">
        <div class="ref-order"><button data-move="-1" title="前移" ${i===0?'disabled':''}>←</button><button data-move="1" title="后移" ${i===refs.length-1?'disabled':''}>→</button></div>
        <button class="ref-rm" data-ref-remove="${a.id}" title="移除参考图">${icon('x', 11)}</button>
      </div>`).join('');
  }
  const mode = S.panel.mode;
  if (mode === 'i2i' && !refs.length) { E.refHint.innerHTML = `<span class="warn-text">${icon('alert', 12)} 图生图需要至少 1 张参考图</span>`; }
  else if (mode === 'i2i') { E.refHint.innerHTML = `用途将附加到提示词。以 ${refs.length} 张参考图调用 <code>/images/edits</code>（${refs.length === 1 ? '字段 image' : '字段 image[] 多图'}，multipart 上传）`; }
  else if (refs.length) { E.refHint.innerHTML = `<span class="warn-text">${icon('alert', 12)} 当前是文生图模式：已选的参考图不会被发送，切到「图生图」才会使用</span>`; }
  else { E.refHint.textContent = '图生图会以参考图调用 /images/edits，支持多张参考图（最多 8 张）。'; }
}

function renderSizeHint() {
  const models = selectedPanelModels();
  const p = currentProvider();
  if (!p) { E.sizeHint.innerHTML = ''; return; }
  let html = '';
  if (models.length) {
    const parts = models.map((m) => {
      const sz = computeSize(m, S.panel.ratio, S.panel.resolution);
      return `<span class="sz-item"><b>${esc(m.label || m.id)}</b> → ${sz ? `<code>${sz}</code>` : '接口默认（自动）'}</span>`;
    });
    html = `<div class="sz-title">${icon('info', 12)} 请求尺寸（${S.panel.resolution==='original'?'继承首图':S.panel.ratio==='auto'?'自动 · 跟随首图，无图时默认 16:9':esc(S.panel.ratio)}）</div><div class="sz-list">${parts.join('')}</div>`;
    const openaiPicked = models.filter((m) => m.sizeMode === 'openai');
    if (openaiPicked.length) html += `<div class="sz-note">固定模式忽略分辨率选项，仅接受 1:1 / 横版 / 竖版三种规格，非标准比例已自动映射到最接近的规格。</div>`;
  } else {
    const first = compatibleModels(p, S.panel.mode)[0];
    if (first) {
      const sz = computeSize(first, S.panel.ratio, S.panel.resolution);
      html = `<div class="sz-title dim">${icon('info', 12)} 勾选模型后显示输出尺寸（示例：${esc(first.label || first.id)} → ${sz || '接口默认'}）</div>`;
    }
  }
  E.sizeHint.innerHTML = html;
}

function updateGenButton() {
  const provider = currentProvider();
  const models = selectedPanelModels();
  const n = clamp(Math.round(Number(E.n.value) || S.panel.n || 1), 1, 8);
  const prompt = (E.prompt.value || '').trim();
  const target = (S.panel.targetNodeId && S.canvas) ? (S.canvas.nodes || []).find((n) => n.id === S.panel.targetNodeId) : null;
  const linkedTxt = target && target.blank ? nodeLinkedText(target.id) : '';
  let reason = '';
  if (!provider) reason = '未接入服务商';
  else if (!models.length) reason = '未选择模型';
  else if (S.panel.mode === 'i2i' && !S.panel.refs.length) reason = '图生图缺少参考图';
  else if (S.panel.mode === 't2i' && !prompt && !linkedTxt) reason = '请输入提示词';
  E.btnGen.disabled = !!reason || E.btnGen.dataset.busy === '1';
  E.btnGen.title = reason || '';
  const total = models.length * n;
  const unit=provider?.pricePerImage;
  const price=unit!=null && provider.type!=='mock' ? ' · 估算 $'+Number((unit*total).toFixed(6)) : '';
  $('#requestSummary').textContent = models.length ? '质量 '+(S.panel.quality||'默认')+' · '+(S.panel.mode==='i2i'?S.panel.refs.length:0)+' 张参考 · '+models.length+' 次请求'+price : '';
  E.btnLabel.textContent = models.length
    ? `${S.panel.mode === 'i2i' ? '图生图' : '文生图'} · ${models.length} 模型 × ${n} 张 = ${total} 张`
    : '生成';
}

async function onGenerate() {
  if (E.btnGen.dataset.busy === '1') return;
  const provider = currentProvider();
  if (!provider) { toast('请先接入 API 服务商', 'warn'); openSettingsModal('providers'); return; }
  const models = selectedPanelModels();
  if (!models.length) {
    const enabled = enabledModels(provider);
    const compat = compatibleModels(provider, S.panel.mode);
    toast(!enabled.length ? '该服务商还没有启用模型，请先点「拉取模型」' : (!compat.length ? `已启用的模型都不支持${S.panel.mode === 'i2i' ? '图生图' : '文生图'}，请切换模式或到设置里调整模型能力` : '请至少勾选一个模型'), 'warn', 4200);
    return;
  }
  // pull latest DOM values into panel
  S.panel.prompt = E.prompt.value;
  S.panel.negative = E.negative.value;
  S.panel.quality = E.quality.value;
  S.panel.category = E.category.value;
  S.panel.n = clamp(Math.round(Number(E.n.value) || 1), 1, 8);
  S.panel.retries = clamp(Math.round(Number(E.retries.value) || 0), 0, 5);
  S.panel.extra = E.extra.value;
  E.n.value = S.panel.n; E.retries.value = S.panel.retries;

  const mode = S.panel.mode;
  const targetNode = S.panel.targetNodeId && S.canvas ? (S.canvas.nodes || []).find((n) => n.id === S.panel.targetNodeId) : null;
  const targetBlank = targetNode && targetNode.blank && targetNode.type === 'image' && targetNode.assetId == null;
  let prompt = S.panel.prompt.trim();
  if (!prompt && targetBlank) prompt = nodeLinkedText(targetNode.id).trim();
  if (mode === 't2i' && !prompt) { toast('请输入提示词', 'warn'); E.prompt.focus(); return; }
  if (mode === 'i2i' && !S.panel.refs.length) { toast('图生图至少需要 1 张参考图', 'warn', 3600); return; }
  let extra = null;
  const rawExtra = (S.panel.extra || '').trim();
  if (rawExtra) {
    try { extra = JSON.parse(rawExtra); } catch (e) { toast('「附加请求字段」不是合法 JSON：' + e.message, 'error', 4500); E.adv.open = true; E.extra.focus(); return; }
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) { toast('「附加请求字段」必须是 JSON 对象，例如 {"seed": 42}', 'error', 4500); E.adv.open = true; return; }
  }
  savePrefs();

  const n = S.panel.n;
  const cols = n > 1 ? Math.ceil(Math.sqrt(n)) : 1;
  const jobW = cols * 368;
  const gap = 64;
  const totalW = models.length * jobW + (models.length - 1) * gap;
  const totalH = Math.ceil(n / cols) * (GRID_STEP_CELL + 44);
  // bound to a blank canvas node: place extra results right of the node (the first result fills the node itself)
  const spot = targetBlank
    ? findFreeSpot(targetNode.x + targetNode.w + 90, targetNode.y, totalW, totalH, { prefer: 'down' })
    : findFreeSpot(getViewportCenterWorld().x - totalW / 2, getViewportCenterWorld().y - 170, totalW, totalH, { prefer: 'down', stayInView: true });
  const startX = spot.x;
  const startY = spot.y;
  const jobs = models.map((m, mi) => ({
    providerId: provider.id, model: m.id, mode, prompt,
    negativePrompt: S.panel.negative.trim() || undefined,
    refs: mode === 'i2i' ? S.panel.refs.slice() : [],
    n, ratio: S.panel.ratio, resolution: S.panel.resolution,
    size: computeSize(m, S.panel.ratio, S.panel.resolution),
    quality: S.panel.quality || undefined, extra: extra || undefined,
    category: S.panel.category, maxRetries: S.panel.retries,
    place: { x: Math.round(startX + mi * (jobW + gap)), y: Math.round(startY), cols, ...(targetBlank ? { anchorNodeId: targetNode.id } : {}) },
  }));
  E.btnGen.dataset.busy = '1'; updateGenButton();
  try {
    await submitJobs(jobs);
  } catch (e) {
    toast('提交失败：' + e.message, 'error', 5200);
  } finally {
    delete E.btnGen.dataset.busy;
    updateGenButton();
  }
}

/* ============================== tasks tab ============================== */
const STATUS_TEXT = { queued: '排队中', running: '生成中', succeeded: '成功', partial: '部分成功', failed: '失败', canceled: '已取消' };

function taskHTML(t) {
  const results = (t.results || []).map(assetById).filter(Boolean);
  const running = t.status === 'running' || t.status === 'queued';
  const elapsed = t.startedAt ? (t.status === 'running' ? Date.now() - t.startedAt : (t.durationMs || 0)) : 0;
  const attemptsTxt = t.attempts > 1 ? `<span class="t-attempts" title="共尝试 ${t.attempts} 次">尝试 ${t.attempts} 次</span>` : '';
  const missing = t.n - results.length;
  const thumbs = results.map((a) => `<button class="t-thumb" data-asset="${a.id}" title="${esc(a.title || a.prompt || a.filename)} · 点击查看原图"><img src="${assetUrl(a)}" loading="lazy" alt=""></button>`).join('')
    + (['failed', 'partial', 'canceled'].includes(t.status) && missing > 0 ? `<div class="t-thumb t-missing">${t.status === 'canceled' ? '已取消' : `缺 ${missing} 张`}</div>` : '')
    + (t.status === 'running' ? Array.from({ length: Math.min(2, Math.max(0, t.n - results.length)) }).map(() => `<div class="t-thumb t-loading"><span class="spinner"></span></div>`).join('') : '');
  const errorHtml = t.error ? `<div class="t-error" title="${esc(t.error)}">${icon('alert', 13)} <span>${esc(t.error)}</span></div>` : '';
  const actions = [];
  if (t.status === 'queued' || t.status === 'running') actions.push(`<button class="btn ghost sm" data-act="cancel">${icon('x', 13)} 取消</button>`);
  if (['failed', 'partial', 'canceled'].includes(t.status)) actions.push(`<button class="btn primary sm" data-act="retry" title="按原参数重新提交${t.status === 'partial' ? '缺失的图片' : ''}">${icon('retry', 13)} ${t.status === 'partial' ? '重试缺失部分' : '重试'}</button>`);
  if (results.length >= 2) actions.push(`<button class="btn sm" data-act="compare">${icon('columns', 13)} 并排对比</button>`);
  if (results.length >= 1 && !running) actions.push(`<button class="btn ghost sm" data-act="reuse">${icon('refresh', 13)} 复用参数</button>`);
  if (!running) actions.push(`<button class="btn ghost sm" data-act="dismiss" title="只删除这条任务记录，不影响已保存的图片">${icon('trash', 13)}</button>`);
  const costTxt = t.cost == null ? (running ? '费用待返回' : '费用未知') : (t.costSource==='estimate'?'按单价估算 ':'接口报告 ') + fmtCost(t.cost,'api');
  const logs = (t.logs || []).map((l) => `[${fmtTime(l.t)}] ${String(l.level || 'info').toUpperCase()} ${esc(l.msg)}`).join('\n');
  return `<div class="task ${t.status}" data-id="${esc(t.id)}">
    <div class="t-top">
      <span class="t-status ${t.status}">${t.status === 'running' ? '<span class="spinner sm"></span>' : ''}${STATUS_TEXT[t.status] || t.status}</span>
      <span class="t-model" title="${esc(t.providerName + ' · ' + t.model + (t.size ? ' · ' + t.size : ''))}">${esc(modelName(providerById(t.providerId), t.model))}</span>
      <span class="t-mode">${t.mode === 'i2i' ? `图生图${t.references.length ? ' ×' + t.references.length : ''}` : '文生图'}</span>
      ${attemptsTxt}
      <span class="spacer"></span>
      <span class="t-time" title="${fmtDateTime(t.createdAt)}">${fmtTime(t.createdAt)}</span>
    </div>
    <div class="t-prompt ${t.prompt ? '' : 'empty'}" title="${esc(t.prompt || '')}">${esc(t.prompt || '（无提示词）')}</div>
    ${thumbs ? `<div class="t-thumbs">${thumbs}</div>` : ''}
    ${errorHtml}
    <div class="t-meta">
      <span>耗时 ${running && t.status === 'running' ? `<span class="task-elapsed" data-start="${t.startedAt}">${fmtDur(elapsed)}</span>` : (t.status === 'queued' ? '—' : fmtDur(t.durationMs))}</span>
      <span>·</span><span>${costTxt}</span>
      <span>·</span><span>${t.results.length}/${t.n} 张</span>
      ${t.size ? `<span>·</span><span>${esc(t.size)}</span>` : ''}
      ${t.quality ? `<span>·</span><span>质量 ${esc(t.quality)}${t.mode === 'i2i' && t.negativePrompt ? '' : ''}</span>` : ''}
      ${!running && t.queueWaitMs > 300 ? `<span>·</span><span title="排队等待">排队 ${fmtDur(t.queueWaitMs)}</span>` : ''}
    </div>
    <div class="t-actions">
      ${actions.join('')}
      <span class="spacer"></span>
      <button class="link tiny" data-act="logs">日志 (${(t.logs || []).length})</button>
    </div>
    <pre class="t-logs hidden">${logs || '（暂无日志）'}</pre>
  </div>`;
}

function renderQueueHint() {
  const running = S.tasks.filter((t) => t.status === 'running').length;
  const queued = S.tasks.filter((t) => t.status === 'queued').length;
  E.taskQueueHint.textContent = running + queued ? `运行中 ${running} · 排队 ${queued}` : `空闲 · 并发上限 ${S.settings.concurrency || 2}`;
}

function renderTasksFull() {
  if (!E.taskList) return;
  const list = S.tasks.slice().reverse().slice(0, 80);
  E.taskList.innerHTML = list.length
    ? list.map(taskHTML).join('')
    : `<div class="empty-inline big">${icon('zap', 22)}<div><b>还没有任务</b><br>在「生成」页填好提示词点生成，任务会在这里排队、显示耗时 / 费用 / 错误日志。</div></div>`;
  renderQueueHint();
  ensureTicker();
}

function updateTaskCard(t) {
  if (!E.taskList) return;
  const el = E.taskList.querySelector(`.task[data-id="${CSS.escape(t.id)}"]`);
  if (el) {
    const logsOpen = el.querySelector('.t-logs') && !el.querySelector('.t-logs').classList.contains('hidden');
    const tmp = document.createElement('div');
    tmp.innerHTML = taskHTML(t);
    const fresh = tmp.firstElementChild;
    if (logsOpen) { const lg = fresh.querySelector('.t-logs'); if (lg) lg.classList.remove('hidden'); }
    el.replaceWith(fresh);
  } else {
    const empty = E.taskList.querySelector('.empty-inline');
    if (empty) { E.taskList.innerHTML = taskHTML(t); }
    else E.taskList.insertAdjacentHTML('afterbegin', taskHTML(t));
    // trim very old cards in DOM
    while (E.taskList.children.length > 80) E.taskList.lastElementChild.remove();
  }
  renderQueueHint();
  ensureTicker();
}

function ensureTicker() {
  if (ticker) return;
  ticker = setInterval(() => {
    let any = false;
    $$('.task-elapsed', E.taskList).forEach((sp) => {
      any = true;
      const start = Number(sp.dataset.start) || Date.now();
      sp.textContent = fmtDur(Date.now() - start);
    });
    if (!any && !S.tasks.some((t) => t.status === 'running' || t.status === 'queued')) {
      clearInterval(ticker); ticker = null;
    }
  }, 500);
}

function updateBadge() {
  const active = S.tasks.filter((t) => t.status === 'running' || t.status === 'queued').length;
  if (E.taskBadge) {
    E.taskBadge.classList.toggle('hidden', !active);
    E.taskBadge.textContent = active ? String(active) : '';
  }
  renderQueueHint();
  emit('active-tasks', active);
}

async function onTaskClick(e) {
  const card = e.target.closest('.task');
  if (!card) return;
  const t = taskById(card.dataset.id);
  if (!t) return;
  const thumb = e.target.closest('[data-asset]');
  if (thumb && !e.target.closest('[data-act]')) {
    const ids = (t.results || []).filter((id) => assetById(id));
    openLightbox(thumb.dataset.asset, { list: ids });
    return;
  }
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'logs') { const pre = card.querySelector('.t-logs'); if (pre) pre.classList.toggle('hidden'); return; }
  if (act === 'compare') { openCompare(t.results.slice()); return; }
  if (act === 'reuse') {
    applyHistoryToPanel({
      projectId: t.projectId, prompt: t.prompt, negativePrompt: t.negativePrompt, mode: t.mode, references: t.references, refRoles:t.refRoles,
      ratio: t.ratio, resolution: t.resolution, quality: t.quality, n: t.n, category: t.category, extra: t.extra,
      providerId: t.providerId, models: [t.model], taskIds: [t.id],
    });
    return;
  }
  if (act === 'cancel') {
    try { const r = await api(`/api/tasks/${t.id}/cancel`, { method: 'POST', body: {} }); if (r.task) { upsertLocal(r.task); } } catch (err) { toast('取消失败：' + err.message, 'error'); }
    return;
  }
  if (act === 'retry') {
    if (!S.server.billingGuard) return toast('请重启服务并刷新后再操作','warn');
    const ok = await confirmDlg({ title: '确认重试', message: '重试会重新调用模型，可能产生重复费用。确定继续吗？', okText: '确认重试', danger: true });
    if (!ok) return;
    try {
      const r = await api(`/api/tasks/${t.id}/retry`, { method: 'POST', body: {} });
      upsertLocal(r.task);
      toast('已重新加入队列（新任务会保留原任务记录）', 'ok', 2200);
    } catch (err) { toast('重试失败：' + err.message, 'error', 4200); }
    return;
  }
  if (act === 'dismiss') {
    try {
      await api(`/api/tasks/${t.id}`, { method: 'DELETE' });
      S.tasks = S.tasks.filter((x) => x.id !== t.id);
      card.remove(); updateBadge();
      if (!E.taskList.children.length) renderTasksFull();
    } catch (err) { toast('删除失败：' + err.message, 'error'); }
  }
}

function upsertLocal(task) {
  const i = S.tasks.findIndex((t) => t.id === task.id);
  if (i >= 0) S.tasks[i] = task; else S.tasks.push(task);
  updateTaskCard(task); updateBadge();
}

/* ============================== global logs ============================== */
function renderGlobalLogs() {
  if (!E.globalLogs) return;
  const logs = S.logs.slice(-40).slice().reverse();
  E.globalLogCount.textContent = logs.length ? `最近 ${logs.length} 条` : '';
  E.globalLogs.innerHTML = logs.length
    ? logs.map((l) => `<div class="log-line ${esc(l.level || 'info')}"><span class="lt">${fmtTime(l.t)}</span><span class="ll">${esc(String(l.level || 'info').toUpperCase())}</span><span class="ls">${esc(l.scope || '')}</span><span class="lm">${esc(l.message || '')}</span></div>`).join('')
    : '<div class="hint" style="padding:8px 2px">暂无日志</div>';
}

/* ============================== history tab ============================== */
function renderHistList() {
  if (!E.histList) return;
  if (E.histClear) E.histClear.disabled = !S.promptHistory.some((h) => h.projectId === S.projectId);
  const q = (E.histFilter.value || '').trim().toLowerCase();
  const entries = S.promptHistory
    .filter((h) => h.projectId === S.projectId)
    .filter((h) => !q || (h.prompt || '').toLowerCase().includes(q) || (h.models || []).some((m) => m.toLowerCase().includes(q)) || (h.negativePrompt || '').toLowerCase().includes(q))
    .slice().sort((a, b) => b.createdAt - a.createdAt);
  if (!entries.length) {
    E.histList.innerHTML = `<div class="empty-inline big">${icon('history', 22)}<div><b>${q ? '没有匹配的记录' : '还没有提示词历史'}</b><br>${q ? '换个关键词试试' : '每次提交生成都会自动记录提示词、模型与参数，可一键复用。'}</div></div>`;
    return;
  }
  E.histList.innerHTML = entries.map((h) => {
    const ids = [];
    for (const tid of h.taskIds || []) { const t = taskById(tid); if (t) for (const rid of t.results || []) if (!ids.includes(rid) && assetById(rid)) ids.push(rid); }
    const params = [h.mode === 'i2i' ? `图生图${h.references.length ? ' ×' + h.references.length : ''}` : '文生图', h.ratio, h.resolution, h.quality ? `质量 ${h.quality}` : '', `${h.n} 张`, categoryPath(h.category, h.projectId)].filter(Boolean).join(' · ');
    const models = (h.models || []).map((m) => {
      const sz = h.modelSizes && h.modelSizes[m];
      return `<span class="h-chip" title="${esc(m)}">${esc(modelName(providerById(h.providerId), m))}${sz ? ` · ${esc(sz)}` : ''}</span>`;
    }).join('');
    return `<div class="hitem" data-hid="${esc(h.id)}">
      <div class="hitem-prompt" title="${esc(h.prompt)}">${esc(h.prompt || '（无提示词）')}</div>
      <div class="hitem-models">${models}</div>
      <div class="hitem-meta">${esc(providerById(h.providerId)?.name || h.providerName || '')} · ${esc(params)} · ${fmtDateTime(h.createdAt)}</div>
      ${ids.length ? `<div class="hitem-thumbs">${ids.slice(0, 4).map((rid) => `<button data-asset="${rid}" title="查看原图"><img src="${assetUrl(assetById(rid))}" loading="lazy" alt=""></button>`).join('')}${ids.length > 4 ? `<span class="hint">+${ids.length - 4}</span>` : ''}</div>` : ''}
      <div class="hitem-acts">
        <button class="btn primary sm" data-act="reuse">${icon('refresh', 13)} 复用参数</button>
        <button class="btn ghost sm" data-act="copy">${icon('copy', 13)} 复制</button>
        <span class="spacer"></span>
        <button class="btn ghost sm" data-act="del" title="删除这条历史">${icon('trash', 13)}</button>
      </div>
    </div>`;
  }).join('');
}

async function onHistClick(e) {
  const item = e.target.closest('[data-hid]');
  if (!item) return;
  const entry = S.promptHistory.find((h) => h.id === item.dataset.hid);
  if (!entry) return;
  const thumb = e.target.closest('[data-asset]');
  if (thumb && !e.target.closest('[data-act]')) {
    const ids = [];
    for (const tid of entry.taskIds || []) { const t = taskById(tid); if (t) for (const rid of t.results || []) if (assetById(rid)) ids.push(rid); }
    openLightbox(thumb.dataset.asset, { list: ids.length ? ids : [thumb.dataset.asset] });
    return;
  }
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'reuse') { applyHistoryToPanel(entry); return; }
  if (act === 'copy') { copyText(entry.prompt || ''); return; }
  if (act === 'del') {
    const ok = await confirmDlg({ title: '删除历史记录', message: '只删除这条提示词历史，不影响已生成的图片和任务记录。', okText: '删除', danger: true });
    if (!ok) return;
    try {
      await api(`/api/history/${entry.id}`, { method: 'DELETE' });
      S.promptHistory = S.promptHistory.filter((h) => h.id !== entry.id);
      renderHistList(); emit('history', entry);
      toast('已删除历史记录', 'ok', 1400);
    } catch (err) { toast('删除失败：' + err.message, 'error'); }
  }
}
