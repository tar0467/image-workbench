// Settings modal: API providers (接入 → 拉取模型 → 勾选模型) + general settings.
import { $, esc, icon, hydrateIcons, toast, confirmDlg, fmtDateTime, clamp } from './util.js';
import {
  S, emit, api, providerById, enabledModels, compatibleModels, selectedPanelModels, normalizePanel, savePrefs, modelName,
} from './state.js';
import { openModal } from './util.js';

export function initSettings() { /* modal is opened on demand */ }

/* ------------------------------ helpers ------------------------------ */
function previewBase(raw) {
  let u = String(raw || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  u = u.replace(/\/(images\/(generations|edits)|models)$/i, '');
  let path = '';
  try { path = new URL(u).pathname.replace(/\/+$/, ''); } catch (e) { return u; }
  if (!/\/v\d+[a-z0-9]*$/i.test(path)) u += '/v1';
  return u;
}
function guessSizeMode(id) { if (/^gpt-image-2/i.test(id)) return 'flexible'; return /(gpt-image|dall-?e)/i.test(id) ? 'openai' : 'flexible'; }

/**
 * Pull models for a provider, merge with existing config (keep user's enable/capability/size choices,
 * auto-enable newly discovered likely-image models), persist and refresh local state.
 */
export async function quickPullModels(providerId) {
  const res = await api(`/api/providers/${providerId}/pull-models`, { method: 'POST', body: {} });
  const p = providerById(providerId);
  if (!p) return res;
  const existing = new Map((p.models || []).map((m) => [m.id, m]));
  const merged = [];
  let added = 0, autoEnabled = 0;
  for (const m of res.models || []) {
    const cur = existing.get(m.id);
    if (cur) merged.push(cur);
    else {
      const caps = m.capabilities || { t2i: true, i2i: false };
      const en = !!m.imageLikely;
      if (en) autoEnabled++;
      merged.push({ id: m.id, label: '', capabilities: { t2i: !!caps.t2i, i2i: !!caps.i2i }, sizeMode: !/^gpt-image-2/i.test(m.id) && m.sizeMode === 'openai' ? 'openai' : 'flexible', enabled: en });
      added++;
    }
  }
  for (const [id, cur] of existing) if (!(res.models || []).some((m) => m.id === id)) merged.push(cur);
  const saved = await api(`/api/providers/${providerId}`, { method: 'PUT', body: { models: merged } });
  const i = S.providers.findIndex((x) => x.id === providerId);
  if (i >= 0) S.providers[i] = saved.provider;
  normalizePanel();
  if (S.panel.providerId === providerId && !selectedPanelModels().length) {
    const first = compatibleModels(saved.provider, S.panel.mode)[0];
    if (first) S.panel.models = [first.id];
  }
  savePrefs();
  emit('panel');
  emit('providers');
  const enabledTotal = saved.provider.models.filter((m) => m.enabled !== false).length;
  toast(`拉取成功：共 ${(res.models || []).length} 个模型，新增 ${added} 个，自动勾选 ${autoEnabled} 个图像模型，当前启用 ${enabledTotal} 个`, 'ok', 4600);
  return res;
}

/* ------------------------------ modal ------------------------------ */
export function openSettingsModal(initialTab = 'providers', opts = {}) {
  const ui = {
    tab: initialTab === 'general' ? 'general' : 'providers',
    providerId: opts.providerId || S.panel.providerId || (S.providers[0] && S.providers[0].id) || null,
    draft: null, dirty: false, showKey: false, saving: false,
  };

  function loadDraft(id) {
    const p = providerById(id);
    if (!p) { ui.draft = null; ui.providerId = null; return; }
    ui.providerId = id;
    ui.draft = {
      id: p.id, isNew: false, name: p.name, type: p.type, baseUrl: p.baseUrl || '', apiKey: '', hasApiKey: p.hasApiKey,
      concurrency: p.concurrency || 2, pricePerImage: p.pricePerImage != null ? String(p.pricePerImage) : '',
      models: JSON.parse(JSON.stringify(p.models || [])), modelsFetchedAt: p.modelsFetchedAt || null,
    };
    ui.dirty = false;
  }
  if (ui.providerId) loadDraft(ui.providerId);

  const modal = openModal({
    title: '设置', width: 980, className: 'settings-modal',
    body: '<div id="setRoot"></div>',
    onClose: () => { emit('panel'); },
  });
  modal.box.querySelector('#setRoot').addEventListener('click', onClick);
  modal.box.querySelector('#setRoot').addEventListener('input', onInput);
  modal.box.querySelector('#setRoot').addEventListener('change', onChange);
  hydrateIcons(modal.box);
  paint();

  function paint() {
    const root = modal.box.querySelector('#setRoot');
    // keep scroll position of editor if possible
    root.innerHTML = `
      <div class="set-tabs">
        <button class="set-tab ${ui.tab === 'providers' ? 'on' : ''}" data-set-tab="providers">${icon('plug', 15)} API 服务商</button>
        <button class="set-tab ${ui.tab === 'general' ? 'on' : ''}" data-set-tab="general">${icon('sliders', 15)} 通用与存储</button>
      </div>
      ${ui.tab === 'providers' ? providersHTML() : generalHTML()}`;
  }

  function providersHTML() {
    const side = S.providers.map((p) => {
      const en = enabledModels(p).length, total = (p.models || []).length;
      return `<button class="set-prov ${p.id === ui.providerId ? 'on' : ''}" data-set-prov="${p.id}">
        <span class="sp-ico">${icon(p.type === 'mock' ? 'zap' : 'plug', 15)}</span>
        <span class="sp-main"><span class="sp-name">${esc(p.name)}</span><span class="sp-type">${p.type === 'mock' ? '本地演示' : 'OpenAI 兼容'} · 启用 ${en}/${total}</span></span>
      </button>`;
    }).join('');
    return `<div class="settings-grid">
      <div class="set-side">
        <div class="set-side-title">服务商 <span class="hint">${S.providers.length}</span></div>
        <div class="set-prov-list">${side || '<div class="hint" style="padding:10px 4px">还没有服务商，点下面按钮开始接入。</div>'}</div>
        <button class="btn block sm" data-act="new-provider">${icon('plus', 14)} 新建服务商</button>
        <button class="btn ghost block sm" data-act="new-demo">${icon('zap', 14)} 添加演示服务商（免 Key）</button>
        <div class="set-tip">
          <b>接入流程</b><br>① 填 Base URL 与 API Key → ② 保存 → ③ 拉取模型 → ④ 勾选要启用的模型并保存。<br><br>
          Base URL 写到 <code>/v1</code> 即可；只填域名会自动补 <code>/v1</code>。Key 通过 Windows 当前账户加密保存在本机，接口地址仅监听 <code>127.0.0.1</code>。
        </div>
      </div>
      <div class="set-main">${editorHTML()}</div>
    </div>`;
  }

  function editorHTML() {
    const d = ui.draft;
    if (!d) return `<div class="ed-empty">${icon('plug', 30)}<h3>选择左侧服务商，或新建一个</h3><p>支持任意 OpenAI 兼容 Images API：<code>GET /models</code>、<code>POST /images/generations</code>、<code>POST /images/edits</code>（multipart）。</p></div>`;
    const isMock = d.type === 'mock';
    const base = isMock ? '（本地演示服务商，由内置模拟接口提供图片）' : (previewBase(d.baseUrl) || '—');
    const en = d.models.filter((m) => m.enabled !== false).length;
    const rows = d.models.map((m) => `
      <div class="m-row ${m.enabled !== false ? 'on' : ''}" data-mid="${esc(m.id)}">
        <input type="checkbox" class="m-en" ${m.enabled !== false ? 'checked' : ''} title="启用该模型">
        <div class="m-id" title="${esc(m.id)}"><span class="mono">${esc(m.id)}</span>${m.isNew ? '<span class="tag new">新</span>' : ''}${m.label ? `<span class="m-label">${esc(m.label)}</span>` : ''}</div>
        <div class="m-caps" title="文 = 文生图 /images/generations · 图 = 图生图 /images/edits">
          <label class="cap-chk"><input type="checkbox" data-cap="t2i" ${m.capabilities && m.capabilities.t2i ? 'checked' : ''}> 文</label>
          <label class="cap-chk"><input type="checkbox" data-cap="i2i" ${m.capabilities && m.capabilities.i2i ? 'checked' : ''}> 图</label>
        </div>
        <select class="m-size" title="尺寸模式">
          <option value="flexible" ${m.sizeMode !== 'openai' ? 'selected' : ''}>自由宽高 ≤2K</option>
          <option value="openai" ${m.sizeMode === 'openai' ? 'selected' : ''}>固定三档</option>
        </select>
        <button class="icon-btn m-del" data-act="del-model" title="移除模型">${icon('x', 14)}</button>
      </div>`).join('');
    return `
      <div class="ed-head">
        <div class="ed-title">${d.isNew ? '新建服务商' : `${esc(d.name)}`} <span class="ed-state ${ui.dirty ? 'dirty' : ''}">${d.isNew ? '未保存' : (ui.dirty ? '有未保存修改' : '已保存')}</span></div>
        ${!d.isNew ? `<span class="hint">ID: <code>${esc(d.id)}</code></span>` : ''}
      </div>
      <div class="ed-row">
        <div class="field"><div class="field-head"><label>名称</label></div><input id="edName" class="input" value="${esc(d.name)}" maxlength="60" placeholder="例如：OpenAI 官方 / 我的中转站"></div>
        <div class="field" style="max-width:230px"><div class="field-head"><label>类型</label></div>
          <select id="edType" class="input">
            <option value="openai" ${!isMock ? 'selected' : ''}>OpenAI 兼容接口</option>
            <option value="mock" ${isMock ? 'selected' : ''}>本地演示（模拟）</option>
          </select>
        </div>
      </div>
      <div class="field"><div class="field-head"><label>Base URL</label><span class="hint">${isMock ? '自动使用本地模拟端点' : '示例：https://api.openai.com/v1'}</span></div>
        <input id="edBase" class="input mono" value="${esc(isMock ? '' : d.baseUrl)}" placeholder="${isMock ? '（演示服务商无需填写）' : 'https://api.openai.com/v1'}" ${isMock ? 'disabled' : ''}></div>
      <div class="field"><div class="field-head"><label>API Key</label><span class="hint">Windows DPAPI 加密</span></div>
        <div class="row-gap"><input id="edKey" type="${ui.showKey ? 'text' : 'password'}" class="input mono" value="${esc(isMock ? '' : d.apiKey)}" placeholder="${isMock ? '（演示服务商无需 Key）' : d.hasApiKey ? '已保存 · 留空不更改' : 'sk-...'}" autocomplete="off" ${isMock ? 'disabled' : ''}><button class="btn sm ghost" data-act="toggle-key">${ui.showKey ? '隐藏' : '显示'}</button></div></div>
      <div class="ed-row3">
        <div class="field"><div class="field-head"><label>并发上限</label></div><input id="edConc" type="number" min="1" max="16" class="input" value="${esc(String(d.concurrency))}"></div>
        <div class="field"><div class="field-head"><label>参考单价 / 张（可选）</label></div><input id="edPrice" type="number" min="0" step="0.0001" class="input" value="${esc(d.pricePerImage)}" placeholder="例如 0.04（可选）"></div>
        <div class="field"><div class="field-head"><label>实际请求地址</label></div><div class="endpoint mono" title="${esc(base)}">${esc(base)}</div></div>
      </div>
      <div class="ed-actions">
        <button class="btn primary" data-act="save">${icon('save', 14)} 保存</button>
        <button class="btn" data-act="test">${icon('refresh', 14)} 拉取模型 / 测试连接</button>
        <span class="spacer"></span>
        ${!d.isNew ? `<button class="btn danger-ghost" data-act="delete">${icon('trash', 14)} 删除服务商</button>` : ''}
      </div>
      <div class="ed-models">
        <div class="ed-models-head">
          <label>模型 <span class="hint">启用 ${en} / 共 ${d.models.length} · 文 = 文生图，图 = 图生图</span></label>
          <span class="hint">${d.modelsFetchedAt ? `上次拉取 ${fmtDateTime(d.modelsFetchedAt)}` : ''}</span>
        </div>
        ${d.models.length ? `<div class="m-list">${rows}</div>` : `<div class="m-empty">还没有模型。点上方「拉取模型 / 测试连接」自动发现，或在下方手动添加模型 ID。</div>`}
        <div class="add-model-row">
          <input id="edNewModel" class="input mono" placeholder="手动添加模型 ID，例如 gpt-image-1 / flux-kontext-pro">
          <button class="btn sm" data-act="add-model">${icon('plus', 13)} 添加</button>
        </div>
        <div class="hint">新拉取到的模型会按名称猜测能力（含 image / flux / seedream 等自动勾选为图像模型），尺寸模式：<b>标准</b> 会把比例映射到 1024×1024 / 1536×1024 / 1024×1536；<b>自由宽高</b> 按比例和分辨率算具体像素。都可以在这里手动改。</div>
      </div>`;
  }

  function generalHTML() {
    const s = S.settings || {};
    const srv = S.server || {};
    return `<div class="gen-set">
      <div class="set-card">
        <div class="field"><div class="field-head"><label>全局并发上限</label><span class="hint">同时运行的任务数</span></div>
          <input id="setConc" type="number" min="1" max="16" class="input tiny" value="${esc(String(s.concurrency || 2))}"></div>
        <div class="field"><div class="field-head"><label>模拟任务重试次数</label><span class="hint">真实生图不自动重发，避免重复计费</span></div>
          <input id="setRetries" type="number" min="0" max="10" class="input tiny" value="${esc(String(s.maxRetries != null ? s.maxRetries : 1))}"></div>
        <button class="btn primary" data-act="save-general">${icon('save', 14)} 保存通用设置</button>
      </div>
      <div class="set-card">
        <div class="set-card-title">3D 预演（CozyClay，可选外挂）</div>
        <label class="cozy-toggle"><input type="checkbox" id="setCozyclay" ${!s.cozyclay || s.cozyclay.enabled !== false ? 'checked' : ''}> 启用 3D 预演入口</label>
        <div class="hint" style="line-height:1.75">在画布工具栏、空白视频节点面板、「视频素材」与「分镜图片」页打开 CozyClay 3D 预演编辑器。CozyClay 不随工作台分发，首次使用会通过 npx 从 npm 下载 <code>cozyclay@4</code>（约 4MB，需联网；Node ≥ 22.19，仅支持 Chrome / Edge）。<br>
        场景文件保存在 <code>data/cozyclay/&lt;项目ID&gt;/scene/content.js</code>，导出的 MP4 落在 <code>scene/exports/</code>，可通过「导入最近导出」接入视频素材；「截当前帧」会存入「分镜图片」。启动时已为本次进程关闭 CozyClay 遥测。CozyClay 以 AGPL-3.0 作为独立程序运行，工作台不打包其源码。关闭开关会立即结束正在运行的 CozyClay 进程。</div>
      </div>
      <div class="set-card">
        <div class="set-card-title">存储与安全</div>
        <div class="info-grid">
          <div><span>数据目录</span><code>${esc(srv.dataDir || 'data')}</code></div>
          <div><span>原图文件</span><code>data/files/originals/&lt;项目ID&gt;/&lt;资产ID&gt;.&lt;真实格式&gt;</code></div>
          <div><span>视频文件</span><code>data/files/videos/&lt;资产ID&gt;.&lt;格式&gt;</code></div>
          <div><span>索引/参数</span><code>data/db.json</code>（原子写入）</div>
          <div><span>删除回收</span><code>data/trash/</code>（删除的素材文件移到这里，可手动找回）</div>
          <div><span>服务地址</span><code>http://127.0.0.1:${esc(String(srv.port || location.port))}</code> · 仅本机监听</div>
          <div><span>版本</span><code>v${esc(srv.version || '1.0.0')}</code></div>
        </div>
        <div class="flow-note">
          <b>原图自动保存流程（全部在本地服务端完成，不依赖浏览器临时地址）：</b>
          <div class="flow-steps">
            <span>接口响应</span>${icon('chevron-right', 12)}<span>取 b64_json 或立即下载 url</span>${icon('chevron-right', 12)}<span>文件头识别真实格式</span>${icon('chevron-right', 12)}<span>结构解码校验（PNG CRC/解压、JPEG 段、WebP/ GIF 等）</span>${icon('chevron-right', 12)}<span>写入磁盘 + SHA-256</span>${icon('chevron-right', 12)}<span>记录提示词 / 模型 / 参数 / 费用 / 耗时</span>${icon('chevron-right', 12)}<span>推送画布、任务与资产库</span>
          </div>
          刷新页面、切屏或关闭浏览器后，图片仍保存在 <code>data/files</code>，重新打开即可访问。
        </div>
      </div>
      <div class="set-card danger-zone">
        <div class="set-card-title">维护</div>
        <button class="btn danger-ghost" data-act="clear-tasks">${icon('trash', 14)} 清除已完成 / 失败任务记录（不影响已保存的图片）</button>
      </div>
    </div>`;
  }

  /* ------------------------------ helpers ------------------------------ */
  function collectDraft() {
    const d = ui.draft; const root = modal.box;
    if (!d || ui.tab !== 'providers') return;
    const name = root.querySelector('#edName'); if (name) d.name = name.value;
    const base = root.querySelector('#edBase'); if (base && d.type !== 'mock') d.baseUrl = base.value;
    const key = root.querySelector('#edKey'); if (key && d.type !== 'mock') d.apiKey = key.value;
    const conc = root.querySelector('#edConc'); if (conc) d.concurrency = clamp(Math.round(Number(conc.value) || 2), 1, 16);
    const price = root.querySelector('#edPrice'); if (price) d.pricePerImage = price.value;
  }
  function setDirty(v) {
    ui.dirty = v;
    const el = modal.box.querySelector('.ed-state');
    if (el) { el.textContent = v ? '有未保存修改' : '已保存'; el.classList.toggle('dirty', v); }
  }
  function validateDraft() {
    const d = ui.draft;
    if (!d.name.trim()) { toast('请填写服务商名称', 'warn'); return false; }
    if (d.type !== 'mock' && !d.baseUrl.trim()) { toast('请填写 Base URL', 'warn'); return false; }
    if (d.type !== 'mock' && !/^https?:\/\//i.test(d.baseUrl.trim())) { toast('Base URL 需以 http:// 或 https:// 开头', 'warn'); return false; }
    return true;
  }
  function draftBody() {
    const d = ui.draft;
    const body = { name: d.name.trim(), type: d.type, concurrency: d.concurrency, models: d.models, pricePerImage: d.pricePerImage === '' ? null : Number(d.pricePerImage) };
    if (d.type !== 'mock') { body.baseUrl = d.baseUrl.trim(); if (d.apiKey.trim()) body.apiKey = (d.apiKey || '').trim(); }
    return body;
  }
  function upsertProviderLocal(p) {
    const i = S.providers.findIndex((x) => x.id === p.id);
    if (i >= 0) S.providers[i] = p; else S.providers.push(p);
  }

  async function saveDraft(silent = false) {
    collectDraft();
    if (!validateDraft()) return false;
    const d = ui.draft;
    try {
      let res;
      if (d.isNew) res = await api('/api/providers', { method: 'POST', body: draftBody() });
      else res = await api(`/api/providers/${d.id}`, { method: 'PUT', body: draftBody() });
      upsertProviderLocal(res.provider);
      ui.providerId = res.provider.id;
      loadDraft(res.provider.id);
      if (S.panel.providerId === res.provider.id) {
        normalizePanel();
        if (!selectedPanelModels().length) {
          const first = compatibleModels(res.provider, S.panel.mode)[0];
          if (first) S.panel.models = [first.id];
        }
      }
      if (!S.panel.providerId) S.panel.providerId = res.provider.id;
      savePrefs();
      if (!silent) toast('服务商已保存', 'ok', 1600);
      emit('panel'); emit('providers');
      return true;
    } catch (e) {
      toast('保存失败：' + e.message, 'error', 4600);
      return false;
    }
  }

  async function pullForDraft() {
    if (ui.saving) return;
    // must exist on server first
    if (ui.draft.isNew || ui.dirty) {
      const ok = await saveDraft(true);
      if (!ok) return;
    }
    const d = ui.draft;
    const btn = modal.box.querySelector('[data-act="test"]');
    if (btn) { btn.disabled = true; btn.innerHTML = `${icon('refresh', 14)} 正在连接并拉取模型…`; }
    try {
      const res = await api(`/api/providers/${d.id}/pull-models`, { method: 'POST', body: {} });
      const byId = new Map(d.models.map((m) => [m.id, m]));
      const merged = [];
      let added = 0, auto = 0, imgCount = 0;
      for (const m of res.models || []) {
        const cur = byId.get(m.id);
        if (cur) { merged.push(cur); }
        else {
          const caps = m.capabilities || { t2i: true, i2i: false };
          const en = !!m.imageLikely;
          if (en) auto++;
          if (m.imageLikely) imgCount++;
          merged.push({ id: m.id, label: '', capabilities: { t2i: !!caps.t2i, i2i: !!caps.i2i }, sizeMode: !/^gpt-image-2/i.test(m.id) && m.sizeMode === 'openai' ? 'openai' : 'flexible', enabled: en, isNew: true });
          added++;
        }
      }
      d.models = merged;
      const saved = await api(`/api/providers/${d.id}`, { method: 'PUT', body: { ...draftBody(), models: merged } });
      upsertProviderLocal(saved.provider);
      loadDraft(saved.provider.id);
      Object.assign(ui.draft, { models: saved.provider.models.map((m) => ({ ...m, isNew: merged.find((x) => x.id === m.id && x.isNew) ? true : undefined })) });
      toast(`连接成功 · ${res.latencyMs}ms · 共 ${(res.models || []).length} 个模型：新增 ${added} 个，疑似图像模型 ${imgCount} 个已自动勾选`, 'ok', 4600);
      if (d.id === S.panel.providerId) {
        normalizePanel();
        if (!selectedPanelModels().length) { const first = compatibleModels(saved.provider, S.panel.mode)[0]; if (first) S.panel.models = [first.id]; }
        savePrefs(); emit('panel');
      }
      emit('providers');
      paint();
    } catch (e) {
      toast('拉取模型失败：' + e.message, 'error', 5600);
      if (btn) { btn.disabled = false; btn.innerHTML = `${icon('refresh', 14)} 拉取模型 / 测试连接`; }
    }
  }

  /* ------------------------------ events ------------------------------ */
  async function onClick(e) {
    if (ui.tab !== 'providers') {
      const act = e.target.closest('[data-act]');
      if (act && act.dataset.act === 'save-general') await saveGeneral();
      else if (act && act.dataset.act === 'clear-tasks') {
        try { const r = await api('/api/tasks/clear-finished', { method: 'POST', body: {} }); toast(`已清除 ${r.removed || 0} 条记录（素材不受影响）`, 'ok'); } catch (err) { toast(err.message, 'error'); }
      }
      return;
    }
    const tab = e.target.closest('[data-set-tab]');
    if (tab) { ui.tab = tab.dataset.setTab; paint(); return; }
    const prov = e.target.closest('[data-set-prov]');
    if (prov) {
      if (ui.dirty && !await confirmDlg({ title: '放弃未保存的修改？', message: '当前服务商有未保存的修改，切换后这些修改会丢失。', okText: '放弃修改', danger: true })) return;
      loadDraft(prov.dataset.setProv); paint(); return;
    }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    const a = act.dataset.act;

    if (a === 'new-provider') {
      ui.draft = { id: null, isNew: true, name: '新服务商', type: 'openai', baseUrl: '', apiKey: '', concurrency: 2, pricePerImage: '', models: [], modelsFetchedAt: null };
      ui.providerId = null; ui.dirty = true; paint();
      setTimeout(() => { const el = modal.box.querySelector('#edBase'); if (el) el.focus(); }, 30);
    } else if (a === 'new-demo') {
      try {
        const res = await api('/api/providers', { method: 'POST', body: { type: 'mock' } });
        upsertProviderLocal(res.provider);
        loadDraft(res.provider.id);
        if (!S.panel.providerId) S.panel.providerId = res.provider.id;
        normalizePanel(); savePrefs(); emit('panel'); emit('providers');
        paint();
        toast(res.existed ? '已存在演示服务商，已为你选中' : '演示服务商已添加：3 个模拟模型已启用，回到生成面板即可体验', 'ok', 3600);
      } catch (err) { toast('添加失败：' + err.message, 'error'); }
    } else if (a === 'toggle-key') {
      collectDraft(); ui.showKey = !ui.showKey; paint();
    } else if (a === 'save') {
      const ok = await saveDraft(false);
      if (ok) paint();
    } else if (a === 'test') {
      await pullForDraft();
    } else if (a === 'delete') {
      const d = ui.draft; if (!d || d.isNew) return;
      const ok = await confirmDlg({ title: '删除服务商', message: `确定删除服务商「${d.name}」？该服务商的模型配置会被移除，已生成的图片和任务记录不受影响。`, okText: '删除', danger: true });
      if (!ok) return;
      try {
        await api(`/api/providers/${d.id}`, { method: 'DELETE' });
        S.providers = S.providers.filter((p) => p.id !== d.id);
        if (S.panel.providerId === d.id) { S.panel.providerId = S.providers[0] ? S.providers[0].id : null; S.panel.models = []; }
        normalizePanel(); savePrefs(); emit('panel'); emit('providers');
        if (S.providers[0]) loadDraft(S.providers[0].id); else { ui.draft = null; ui.providerId = null; }
        paint(); toast('服务商已删除', 'ok', 1800);
      } catch (err) { toast('删除失败：' + err.message, 'error'); }
    } else if (a === 'add-model') {
      collectDraft();
      const inp = modal.box.querySelector('#edNewModel');
      const id = (inp.value || '').trim();
      if (!id) { inp.focus(); return; }
      if (ui.draft.models.some((m) => m.id === id)) { toast('该模型已在列表中', 'info', 1600); return; }
      ui.draft.models.push({ id, label: '', capabilities: { t2i: true, i2i: true }, sizeMode: guessSizeMode(id), enabled: true, isNew: true });
      ui.dirty = true; paint();
      setTimeout(() => { const el = modal.box.querySelector('#edNewModel'); if (el) el.focus(); }, 20);
    } else if (a === 'del-model') {
      collectDraft();
      const row = act.closest('.m-row'); if (!row) return;
      ui.draft.models = ui.draft.models.filter((m) => m.id !== row.dataset.mid);
      ui.dirty = true; paint();
    }
  }

  function onInput(e) {
    if (ui.tab !== 'providers' || !ui.draft) return;
    if (e.target.closest('#edName, #edBase, #edKey, #edConc, #edPrice')) {
      collectDraft(); setDirty(true);
      if (e.target.id === 'edBase' || e.target.id === 'edName') {
        const ep = modal.box.querySelector('.endpoint');
        if (ep) ep.textContent = ui.draft.type === 'mock' ? '（本地演示服务商，由内置模拟接口提供图片）' : (previewBase(e.target.id === 'edBase' ? e.target.value : ui.draft.baseUrl) || '—');
      }
    }
  }

  function onChange(e) {
    if (ui.tab !== 'providers' || !ui.draft) return;
    const t = e.target;
    if (t.id === 'edType') {
      collectDraft();
      ui.draft.type = t.value === 'mock' ? 'mock' : 'openai';
      if (ui.draft.type === 'mock') { ui.draft.baseUrl = ''; ui.draft.apiKey = ''; }
      ui.dirty = true; paint();
      return;
    }
    const row = t.closest('.m-row');
    if (!row) return;
    const m = ui.draft.models.find((x) => x.id === row.dataset.mid);
    if (!m) return;
    if (t.classList.contains('m-en')) { m.enabled = t.checked; ui.dirty = true; row.classList.toggle('on', t.checked); }
    else if (t.dataset.cap) { m.capabilities = m.capabilities || { t2i: false, i2i: false }; m.capabilities[t.dataset.cap] = t.checked; ui.dirty = true; }
    else if (t.classList.contains('m-size')) { m.sizeMode = t.value === 'openai' ? 'openai' : 'flexible'; ui.dirty = true; }
  }

  async function saveGeneral() {
    const conc = clamp(Math.round(Number(modal.box.querySelector('#setConc').value) || 2), 1, 16);
    const retries = clamp(Math.round(Number(modal.box.querySelector('#setRetries').value) || 0), 0, 10);
    const cozyEl = modal.box.querySelector('#setCozyclay');
    const cozy = cozyEl ? !!cozyEl.checked : true;
    try {
      const res = await api('/api/settings', { method: 'PUT', body: { concurrency: conc, maxRetries: retries, cozyclay: { enabled: cozy } } });
      S.settings = res.settings;
      emit('panel'); emit('settings');
      toast(`已保存：全局并发 ${conc}，模拟重试 ${retries} 次，3D 预演已${cozy ? '开启' : '关闭'}`, 'ok');
    } catch (e) { toast('保存失败：' + e.message, 'error'); }
  }

  return modal;
}
