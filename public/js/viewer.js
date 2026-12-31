import { captureFrame } from './frame.js';
// Lightbox (原图预览 + 局部放大), side-by-side compare, compare tray helpers, asset picker.
import {
  openModal, confirmDlg, toast, icon, esc, fmtTime, fmtDateTime, fmtBytes, fmtDur, fmtCost, fmtSize, clamp, copyText, $, $$, debounce,
} from './util.js';
if (!document.querySelector('link[data-viewer-compare-css]')) {
  const link = document.createElement('link'); link.rel = 'stylesheet'; link.href = '/viewer-compare.css'; link.dataset.viewerCompareCss = '1'; document.head.appendChild(link);
}

import {
  S, emit, on, api, assetById, providerById, categoryPath, mediaCategories, modelName, assetUrl,
  addRefs, applyAssetToPanel, upsertAsset, removeAssetLocal, panelChanged, setTab, copyAssetImage,
} from './state.js';

/* ============================== compare helpers ============================== */
export function toggleCompare(id) {
  const a = assetById(id);
  if (!a || a.kind !== 'image') { toast('只有图片可以加入对比', 'warn'); return; }
  const i = S.compareIds.indexOf(id);
  if (i >= 0) S.compareIds.splice(i, 1);
  else {
    if (S.compareIds.length >= 6) { toast('最多同时对比 6 张图片', 'warn'); return; }
    S.compareIds.push(id);
    toast(`已加入对比（${S.compareIds.length} 张）`, 'ok', 1500);
  }
  emit('compare');
}
export function clearCompare() { S.compareIds = []; emit('compare'); }

/* ============================== lightbox ============================== */
export function openLightbox(assetId, opts = {}) {
  const list = (opts.list && opts.list.length ? opts.list.slice() : [assetId]).filter((id) => assetById(id));
  if (!list.includes(assetId) && assetById(assetId)) list.unshift(assetId);
  if (!assetById(assetId)) { toast('图片不存在或已删除', 'warn'); return; }

  const st = { list, idx: Math.max(0, list.indexOf(assetId)), z: 1, px: 0, py: 0, loupe: false, timer: null, compareSplit: 50, compareMode: false };
  let modalRef = null;

  const modal = openModal({
    title: '原图预览', className: 'modal-full lightbox-modal', width: 1500,
    body: '<div class="lb" id="lbRoot"></div>',
    onMount: (m) => {
      modalRef = m;
      bindLb(m.box);
      renderLb();
    },
    onClose: () => {
      document.removeEventListener('keydown', onKey, true);
      if (st.timer) { clearInterval(st.timer); st.timer = null; }
    },
  });
  return modal;

  function onKey(e) {
    if (!modalRef || document.querySelector('#modalRoot').lastElementChild !== modalRef.el) return;
    if (e.target.closest?.('input, select, audio, video, textarea')) return;
    if (e.key === 'ArrowLeft') { step(-1); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { step(1); e.preventDefault(); }
  }

  function bindLb(box) {
    document.addEventListener('keydown', onKey, true);
    // stage interactions (delegated)
    const root = box.querySelector('#lbRoot');
    root.addEventListener('wheel', (e) => {
      const stage = e.target.closest('.lb-stage');
      if (!stage || cur()?.kind !== 'image') return;
      e.preventDefault();
      const a = cur();
      if (!a || a.kind !== 'image') return;
      const f = Math.exp(-clamp(e.deltaY, -240, 240) * 0.0016);
      zoomBy(f);
    }, { passive: false });

    let drag = null;
    root.addEventListener('pointerdown', (e) => {
      const a = cur();
      if (!a || a.kind !== 'image') return;
      if (e.target.closest('button, a, input, select')) return;
      const stage = e.target.closest('.lb-stage');
      if (!stage) return;
      drag = { x: e.clientX, y: e.clientY, px: st.px, py: st.py, moved: false };
      stage.setPointerCapture(e.pointerId);
    });
    root.addEventListener('pointermove', (e) => {
      if (drag) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
        st.px = drag.px + dx; st.py = drag.py + dy;
        applyLbTransform();
      }
      updateLoupe(e);
    });
    const endDrag = (e) => {
      if (!drag) return;
      const wasMoved = drag.moved;
      drag = null;
      // double-click emulation for touch? plain click on stage without move is ignored
      if (!wasMoved && e && e.type === 'pointerup') { /* noop */ }
    };
    root.addEventListener('pointerup', endDrag);
    root.addEventListener('pointercancel', endDrag);
    root.addEventListener('pointerleave', () => { const l = root.querySelector('.loupe'); if (l) l.style.display = 'none'; });
    root.addEventListener('dblclick', (e) => {
      if (e.target.closest('.lb-img-wrap') && !st.loupe) { if (st.z > 1.05) resetLbZoom(); else { st.z = 2.5; applyLbTransform(); } }
    });

    root.addEventListener('contextmenu', (e) => {
      if (!e.target.closest('.lb-img-wrap')) return;
      e.preventDefault();
      if (addRefs([cur().id])) { setTab('gen'); toast('已加入下一次生成的参考图','ok'); }
    });

    root.addEventListener('input', (e) => {
      if (e.target.matches('[data-lb="compare-split"]')) {
        st.compareSplit = clamp(Number(e.target.value) || 50, 5, 95);
        const clip = root.querySelector('.lb-compare-top');
        if (clip) clip.style.clipPath = `inset(0 ${100-st.compareSplit}% 0 0)`;
      }
    });

    root.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-lb]');
      const a = cur();
      if (!a) return;
      if (btn) {
        const act = btn.dataset.lb;
        if (act === 'frame') return captureFrame(root.querySelector('.lb-video'), a, btn);
        if (act === 'prev') step(-1);
        else if (act === 'next') step(1);
        else if (act === 'in') zoomBy(1.25);
        else if (act === 'out') zoomBy(0.8);
        else if (act === 'fit') resetLbZoom();
        else if (act === 'actual') {
          const img = root.querySelector('.lb-img');
          if (img && img.clientWidth) { st.z = clamp(img.naturalWidth / img.clientWidth, 0.1, 12); st.px = 0; st.py = 0; applyLbTransform(); }
        } else if (act === 'loupe') {
          st.loupe = !st.loupe;
          btn.classList.toggle('on', st.loupe);
          const l = root.querySelector('.loupe'); if (l && !st.loupe) l.style.display = 'none';
          toast(st.loupe ? '局部放大已开启：在图片上移动鼠标查看 2.5× 细节' : '局部放大已关闭', 'info', 1800);
        } else if (act === 'reuse') {
          modalRef.close();
          applyAssetToPanel(a);
        } else if (act === 'ref') {
          if (a.kind !== 'image') return;
          const n = addRefs([a.id]);
          if (n) toast('已设为生成参考图，切到右侧「生成」查看', 'ok');
        } else if (act === 'compare') {
          toggleCompare(a.id);
          renderLb();
        } else if (act === 'split') {
          st.compareMode = !st.compareMode;
          renderLb();
        } else if (act === 'download') {
          window.open(assetUrl(a, true), '_blank');
        } else if (act === 'copy-img') {
          copyAssetImage(a);
        } else if (act === 'copy-prompt') {
          copyText(a.prompt || '');
        } else if (act === 'copy-sha') {
          copyText(a.sha256 || '');
        } else if (act === 'delete') {
          const ok = await confirmDlg({ title: '删除素材', message: '将从资产库与记录中移除这张素材；原文件会被移入 data/trash 目录（可手动找回）。画布上的引用节点会显示为「素材已删除」。', okText: '删除', danger: true });
          if (!ok) return;
          try {
            await api(`/api/assets/${a.id}`, { method: 'DELETE' });
            removeAssetLocal(a.id);
            st.list = st.list.filter((id) => id !== a.id);
            if (!st.list.length) { modalRef.close(); toast('已删除，原文件已移入 data/trash', 'ok'); return; }
            st.idx = Math.min(st.idx, st.list.length - 1);
            toast('已删除，原文件已移入 data/trash', 'ok');
            renderLb();
          } catch (err) { toast('删除失败：' + err.message, 'error'); }
        } else if (act === 'title-edit') {
          const inp = root.querySelector('.lb-title-input');
          if (!inp) return;
          const t = inp.value.trim();
          try {
            const r = await api(`/api/assets/${a.id}`, { method: 'PATCH', body: { title: t } });
            upsertAsset(r.asset);
            toast('标题已保存', 'ok', 1400);
            renderLb();
          } catch (err) { toast('保存失败：' + err.message, 'error'); }
        }
      }
    });
    root.addEventListener('change', async (e) => {
      const sel = e.target.closest('[data-lb-cat]');
      if (!sel) return;
      const a = cur(); if (!a) return;
      try {
        const r = await api(`/api/assets/${a.id}`, { method: 'PATCH', body: { category: sel.value } });
        upsertAsset(r.asset);
        toast(`已移动到「${categoryPath(sel.value, a.projectId) || sel.value}」`, 'ok', 1500);
      } catch (err) { toast('移动失败：' + err.message, 'error'); }
    });
    root.addEventListener('keydown', (e) => {
      if (e.target.classList && e.target.classList.contains('lb-title-input') && e.key === 'Enter') {
        e.preventDefault();
        root.querySelector('[data-lb="title-edit"]')?.click();
      }
    });
  }

  function step(d) {
    if (st.list.length < 2) return;
    st.idx = (st.idx + d + st.list.length) % st.list.length;
    resetLbZoom();
    renderLb();
  }
  function zoomBy(f) {
    st.z = clamp(st.z * f, 0.1, 14);
    // keep zoom centred on the stage centre: pan already relative to centre, scale px/py proportionally
    st.px *= f; st.py *= f;
    // clamp pan to something reasonable
    st.px = clamp(st.px, -6000, 6000); st.py = clamp(st.py, -6000, 6000);
    applyLbTransform();
  }
  function resetLbZoom() { st.z = 1; st.px = 0; st.py = 0; applyLbTransform(); }
  function applyLbTransform() {
    const root = modalRef && modalRef.box.querySelector('#lbRoot');
    if (!root) return;
    const img = root.querySelector('.lb-img');
    if (img) img.style.transform = `translate(${st.px}px, ${st.py}px) scale(${st.z})`;
    const original = root.querySelector('.lb-compare-top img');
    if (original && img) original.style.transform = img.style.transform;
    const zl = root.querySelector('.lb-zoom-label');
    if (zl) zl.textContent = `${Math.round(st.z * 100)}%`;
  }

  function updateLoupe(e) {
    const root = modalRef && modalRef.box.querySelector('#lbRoot');
    if (!root || !st.loupe) return;
    const loupe = root.querySelector('.loupe');
    const img = root.querySelector('.lb-img');
    const stage = root.querySelector('.lb-stage');
    if (!loupe || !img || !stage) return;
    const a = cur();
    if (!a || a.kind !== 'image') { loupe.style.display = 'none'; return; }
    const rect = img.getBoundingClientRect();
    const srect = stage.getBoundingClientRect();
    const inside = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom && e.clientX >= srect.left && e.clientX <= srect.right && e.clientY >= srect.top && e.clientY <= srect.bottom;
    if (!inside) { loupe.style.display = 'none'; return; }
    const R = 88, F = 2.5;
    loupe.style.display = 'block';
    loupe.style.left = `${e.clientX - srect.left - R}px`;
    loupe.style.top = `${e.clientY - srect.top - R}px`;
    loupe.style.backgroundImage = `url("${assetUrl(a)}")`;
    loupe.style.backgroundSize = `${rect.width * F}px ${rect.height * F}px`;
    loupe.style.backgroundPosition = `${-(e.clientX - rect.left) * F + R}px ${-(e.clientY - rect.top) * F + R}px`;
  }

  function validationBadge(a) {
    const v = a.validation || {};
    if (v.verified === 'full') return `<span class="badge ok" title="文件头识别 + 结构解码校验通过">${icon('check', 12)} 校验通过 · ${String(v.format || '').toUpperCase()}</span>`;
    if (v.verified === 'header') return `<span class="badge warn" title="仅校验文件头">${icon('alert', 12)} 仅文件头校验 · ${String(v.format || '').toUpperCase()}</span>`;
    return '';
  }

  function cur() { return assetById(st.list[st.idx]); }
  function renderLb() {
    const a = cur();
    if (!a || !modalRef) return;
    const label = { image: '原图', video: '视频', audio: '音频', text: '文本' }[a.kind] || '素材';
    modalRef.setTitle(`${label}预览`);
    const root = modalRef.box.querySelector('#lbRoot');
    const isImg = a.kind === 'image';
    const inCompare = S.compareIds.includes(a.id);
    const cats = mediaCategories(a.projectId, a.kind);
    const p = a.params || {};
    const prov = providerById(a.providerId);
    const refs = [];
    if (a.taskId) { const t = S.tasks.find((x) => x.id === a.taskId); if (t) for (const rid of t.references || []) refs.push(rid); }
    const refAssets = (refs.length ? refs : a.references || p.references || []).map(assetById).filter(Boolean);
    if (!refAssets.length) st.compareMode=false;

    root.innerHTML = `
      <div class="lb-stage ${isImg ? '' : 'video'}">
        ${isImg
          ? `<div class="lb-img-wrap ${st.compareMode ? 'lb-compare-active' : ''}">
              <img class="lb-img" src="${assetUrl(a)}" alt="" draggable="false">
              ${st.compareMode ? `<div class="lb-compare-top" style="clip-path:inset(0 ${100-st.compareSplit}% 0 0)"><img src="${assetUrl(refAssets[0] || a)}" alt="" draggable="false"></div><input class="lb-compare-slider" data-lb="compare-split" type="range" min="5" max="95" value="${st.compareSplit}" aria-label="对比滑块">` : ''}
            </div>`
          : a.kind === 'audio' ? `<audio controls preload="metadata" style="width:75%" src="${assetUrl(a)}"></audio>`
          : a.kind === 'text' ? `<pre class="lb-text" tabindex="0" style="max-height:90%;width:80%;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;cursor:text;line-height:1.65;color:#eee">正在读取文本…</pre>`
          : `<video class="lb-video" src="${assetUrl(a)}" controls autoplay playsinline></video>`}
        ${st.list.length > 1 ? `<button class="lb-nav prev" data-lb="prev" title="上一张 (←)">${icon('chevron-right', 22)}</button>
        <button class="lb-nav next" data-lb="next" title="下一张 (→)">${icon('chevron-right', 22)}</button>
        <div class="lb-counter">${st.idx + 1} / ${st.list.length}</div>` : ''}
        ${isImg ? `<div class="loupe"></div>
        <div class="lb-tools">
          <button data-lb="out" title="缩小">${icon('zoom-out', 17)}</button>
          <span class="lb-zoom-label">100%</span>
          <button data-lb="in" title="放大">${icon('zoom-in', 17)}</button>
          <span class="lb-sep"></span>
          <button data-lb="fit" title="适应窗口">${icon('fit', 16)} 适应</button>
          <button data-lb="actual" title="按原始像素 1:1 显示">1:1</button>
          <span class="lb-sep"></span>
          <button data-lb="loupe" class="${st.loupe ? 'on' : ''}" title="局部放大镜：悬停查看 2.5× 细节">${icon('search', 16)} 局部放大</button>
          <button ${refAssets.length ? '' : 'hidden disabled'} data-lb="split" class="${st.compareMode ? 'on' : ''}" title="原图 / 生成图滑动对比">${icon('columns', 16)} 滑动对比</button>
        </div>` : ''}
      </div>
      <div class="lb-meta">
        ${a.kind === 'video' ? '<button class="btn primary sm" data-lb="frame">截取当前帧</button>' : ''}
        <div class="lb-title-row">
          <input class="lb-title-input" value="${esc(a.title || '')}" placeholder="${a.source === 'generated' ? '给这张图起个名字…' : esc(a.originalName || '未命名')}">
          <button class="btn ghost sm" data-lb="title-edit">${icon('save', 14)} 保存</button>
        </div>
        <div class="lb-badges">
          ${validationBadge(a)}
          <span class="badge">${a.source === 'generated' ? `生成 · ${a.origin === 'base64' ? 'Base64' : 'URL 下载'}` : `导入 · ${a.origin === 'upload' ? '本地文件' : a.origin === 'cozyclay' ? 'CozyClay 3D 预演' : a.origin}`}</span>
          ${!isImg ? `<span class="badge">${label}</span>` : ''}
          ${isImg ? `<span class="badge">${fmtSize(a.width, a.height)}</span>` : ''}
        </div>

        ${a.prompt ? `<div class="lb-block">
          <div class="lb-block-head"><label>提示词</label><button class="link" data-lb="copy-prompt">${icon('copy', 13)} 复制</button></div>
          <div class="lb-prompt">${esc(a.prompt)}</div>
        </div>` : ''}
        ${a.negativePrompt ? `<div class="lb-block"><div class="lb-block-head"><label>负向提示词</label></div><div class="lb-prompt neg">${esc(a.negativePrompt)}</div></div>` : ''}
        ${a.revisedPrompt ? `<div class="lb-block"><div class="lb-block-head"><label>模型改写后的提示词</label></div><div class="lb-prompt">${esc(a.revisedPrompt)}</div></div>` : ''}

        <div class="lb-grid">
          ${a.model ? metaRow('模型', `<span class="mono">${esc(a.model)}</span>`) : ''}
          ${a.providerName ? metaRow('服务商', esc(a.providerName)) : ''}
          ${a.mode ? metaRow('模式', a.mode === 'i2i' ? `图生图${refAssets.length ? `（${refAssets.length} 张参考图）` : ''}` : '文生图') : ''}
          ${p.size || p.ratio ? metaRow('尺寸', `${esc(p.size || '接口默认')}${p.ratio ? ` · ${esc(p.ratio)}` : ''}${p.resolution ? ` · ${esc(p.resolution)}` : ''}`) : ''}
          ${p.quality ? metaRow('质量', esc(p.quality)) : ''}
          ${p.n ? metaRow('请求张数', `${p.n} 张`) : ''}
          ${a.cost != null ? metaRow('费用', `${fmtCost(a.cost, a.costSource)}${a.costSource === 'estimate' ? ' <span class="hint">按单价估算</span>' : ''}`) : ''}
          ${a.durationMs != null ? metaRow('耗时', `${fmtDur(a.callDurationMs || a.durationMs)}${a.callDurationMs ? ' <span class="hint">（接口调用）</span>' : ''}`) : ''}
          ${metaRow('创建时间', `${fmtDateTime(a.createdAt)}:${String(new Date(a.createdAt).getSeconds()).padStart(2, '0')}`)}
          ${metaRow('文件', `<span class="mono">${esc(a.filename)}</span> · ${fmtBytes(a.bytes)}`)}
          ${a.sha256 ? metaRow('SHA-256', `<span class="mono" title="${esc(a.sha256)}">${esc(a.sha256.slice(0, 24))}…</span> <button class="link" data-lb="copy-sha">复制</button>`) : ''}
        </div>
        ${refAssets.length ? `<div class="lb-block"><div class="lb-block-head"><label>本次参考图</label></div><div class="lb-refs">${refAssets.map((r) => `<img src="${assetUrl(r)}" title="点击查看参考图" data-ref-thumb="${r.id}" alt="">`).join('')}</div></div>` : ''}

        <div class="lb-actions">
          ${a.source === 'generated' ? `<button class="btn primary" data-lb="reuse">${icon('refresh', 15)} 复用参数</button>` : ''}
          ${isImg ? `<button class="btn" data-lb="copy-img" title="把图片以 PNG 复制到系统剪贴板，可直接粘贴到其它软件">${icon('copy', 15)} 复制图片</button>` : ''}
          ${isImg ? `<button class="btn" data-lb="ref">${icon('image', 15)} 设为参考图</button>` : ''}
          ${isImg ? `<button class="btn ${inCompare ? 'on' : ''}" data-lb="compare">${icon('columns', 15)} ${inCompare ? '已加入对比' : '加入对比'}</button>` : ''}
          <button class="btn" data-lb="download">${icon('download', 15)} 下载${isImg ? '原图' : '原文件'}</button>
          <button class="btn danger-ghost" data-lb="delete">${icon('trash', 15)} 删除</button>
        </div>

        <div class="lb-cat-row">
          <label>归档分类</label>
          <select class="input" data-lb-cat>
            ${cats.map((c) => `<option value="${esc(c.id)}" ${c.id === a.category ? 'selected' : ''}>${esc(categoryPath(c.id, a.projectId))}</option>`).join('')}
          </select>
        </div>
        <div class="lb-path" title="${esc(a.relPath)}">落盘位置：data/files/${esc(a.relPath)}</div>
      </div>`;

    if (a.kind === 'text') {
      const preview = root.querySelector('.lb-text');
      preview.parentElement.style.touchAction = 'pan-y';
      preview.textContent = a.text ?? '无法读取文本，请下载原文件查看。';
    }
    const refThumbs = $$('[data-ref-thumb]', root);
    refThumbs.forEach((el) => el.addEventListener('click', () => { const id = el.dataset.refThumb; if (assetById(id)) openLightbox(id, { list: refAssets.map((r) => r.id) }); }));

    if (isImg) applyLbTransform();
    // refresh periodically while open so cost/duration fill in if generation still running
    if (a.taskId && st.timer) { clearInterval(st.timer); st.timer = null; }
    const t = S.tasks.find((x) => x.id === a.taskId);
    if (t && (t.status === 'running' || t.status === 'queued')) {
      // task still in flight (e.g. partial results arrived): re-render meta once it finishes
      st.timer = setInterval(() => {
        const t2 = S.tasks.find((x) => x.id === a.taskId);
        if (!t2 || (t2.status !== 'running' && t2.status !== 'queued')) {
          clearInterval(st.timer); st.timer = null;
          const cur2 = cur();
          if (modalRef && cur2 && cur2.id === a.id) renderLb();
        }
      }, 1200);
    }
  }

  function metaRow(k, v) { return `<div class="lb-kv"><span class="k">${k}</span><span class="v">${v}</span></div>`; }
}

/* ============================== compare modal ============================== */
export function openCompare(rawIds) {
  const ids = [];
  for (const id of rawIds || []) { const a = assetById(id); if (a && a.kind === 'image' && !ids.includes(id)) ids.push(id); }
  if (ids.length < 2) { toast('至少需要 2 张图片才能并排对比', 'warn'); return; }
  if (ids.length > 6) { ids.length = 6; toast('最多同时对比 6 张，已取前 6 张', 'warn'); }
  const assets = ids.map(assetById);
  const cols = assets.length <= 3 ? assets.length : Math.ceil(assets.length / 2);
  const st = { z: 1, px: 0, py: 0 };
  let modalRef = null;

  const modal = openModal({
    title: `并排对比 · ${assets.length} 张`,
    className: 'modal-full compare-modal', width: 1600,
    body: `
      <div class="compare-wrap">
        <div class="compare-bar">
          <span class="hint">${icon('info', 13)} 滚轮缩放 / 拖拽平移，所有画面同步，方便逐张比较构图、细节与一致性</span>
          <div class="spacer"></div>
          <button class="btn ghost sm" data-cmp="out" title="缩小">${icon('zoom-out', 15)}</button>
          <span class="cmp-zoom">100%</span>
          <button class="btn ghost sm" data-cmp="in" title="放大">${icon('zoom-in', 15)}</button>
          <button class="btn ghost sm" data-cmp="reset">${icon('fit', 14)} 适应</button>
        </div>
        <div class="compare-grid" style="grid-template-columns:repeat(${cols}, minmax(0, 1fr))">
          ${assets.map((a) => `
            <div class="cmp-col" data-id="${a.id}">
              <div class="cmp-head">
                <div class="cmp-title" title="${esc(a.model || '')}">
                  <span class="cmp-model">${esc(modelName(providerById(a.providerId), a.model || '') || (a.title || '图片'))}</span>
                  <span class="cmp-sub">${fmtSize(a.width, a.height)} · ${fmtDur(a.durationMs)} · ${fmtCost(a.cost, a.costSource)}</span>
                </div>
                <button class="icon-btn" data-cmp="open" title="打开原图预览">${icon('eye', 15)}</button>
              </div>
              <div class="cmp-stage"><img src="${assetUrl(a)}" draggable="false" alt=""></div>
              <div class="cmp-foot">
                <div class="cmp-prompt" title="${esc(a.prompt || '')}">${esc(a.prompt || '（无提示词）')}</div>
                <div class="cmp-meta">${esc(a.providerName || '')} · ${fmtDateTime(a.createdAt)}</div>
              </div>
            </div>`).join('')}
        </div>
      </div>`,
    onMount: (m) => {
      modalRef = m;
      const box = m.box;
      const imgs = () => $$('.cmp-stage img', box);
      const apply = () => {
        for (const img of imgs()) img.style.transform = `translate(${st.px}px, ${st.py}px) scale(${st.z})`;
        const zl = box.querySelector('.cmp-zoom');
        if (zl) zl.textContent = `${Math.round(st.z * 100)}%`;
        for (const stage of $$('.cmp-stage', box)) stage.classList.toggle('pannable', st.z > 1.02);
      };
      const zoomBy = (f, cx = 0, cy = 0) => {
        const z2 = clamp(st.z * f, 0.2, 12);
        const real = z2 / st.z;
        st.px = cx - (cx - st.px) * real;
        st.py = cy - (cy - st.py) * real;
        st.z = z2;
        apply();
      };
      box.addEventListener('wheel', (e) => {
        const stage = e.target.closest('.cmp-stage');
        if (!stage) return;
        e.preventDefault();
        const r = stage.getBoundingClientRect();
        zoomBy(Math.exp(-clamp(e.deltaY, -240, 240) * 0.0016), e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
      }, { passive: false });
      let drag = null;
      box.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        const stage = e.target.closest('.cmp-stage');
        if (!stage) return;
        drag = { x: e.clientX, y: e.clientY, px: st.px, py: st.py };
        stage.setPointerCapture(e.pointerId);
      });
      box.addEventListener('pointermove', (e) => {
        if (!drag) return;
        st.px = drag.px + (e.clientX - drag.x);
        st.py = drag.py + (e.clientY - drag.y);
        apply();
      });
      const up = () => { drag = null; };
      box.addEventListener('pointerup', up);
      box.addEventListener('pointercancel', up);
      box.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-cmp]');
        if (!btn) return;
        const act = btn.dataset.cmp;
        if (act === 'in') zoomBy(1.25);
        else if (act === 'out') zoomBy(0.8);
        else if (act === 'reset') { st.z = 1; st.px = 0; st.py = 0; apply(); }
        else if (act === 'open') {
          const col = btn.closest('.cmp-col');
          if (col) openLightbox(col.dataset.id, { list: ids });
        }
      });
      apply();
    },
  });
  return modal;
}

/* ============================== asset picker ============================== */
export function openAssetPicker({ title = '选择参考图', filter = 'image', multiple = true, exclude = [], onPick, okText = '添加所选' } = {}) {
  const ex = new Set(exclude);
  const items = S.assets
    .filter((a) => a.projectId === S.projectId && (filter === 'video' ? a.kind === 'video' : a.kind === 'image') && !ex.has(a.id))
    .sort((a, b) => b.createdAt - a.createdAt);
  const picked = new Set();
  let modalRef = null;

  const modal = openModal({
    title, className: 'modal-picker', width: 860,
    body: `
      <div class="picker-wrap">
        ${items.length ? `<div class="picker-grid">
          ${items.map((a) => `
            <button class="pick-card" data-pick="${a.id}" title="${esc(a.title || a.prompt || a.filename)}">
              <div class="pick-thumb">
                ${a.kind === 'video' ? `<video src="${assetUrl(a)}" muted preload="metadata"></video><span class="play-dot">${icon('play', 16)}</span>` : `<img src="${assetUrl(a)}" loading="lazy" alt="">`}
                <span class="pick-check">${icon('check', 14)}</span>
              </div>
              <div class="pick-name">${esc(a.title || (a.prompt ? a.prompt.slice(0, 26) : '未命名'))}</div>
            </button>`).join('')}
        </div>` : `<div class="empty-inline">当前项目还没有${filter === 'video' ? '视频' : '图片'}素材。可以先生成或导入。</div>`}
      </div>`,
    footer: `<span class="hint" id="pickHint">${multiple ? '可多选' : '单选'}</span><span class="spacer"></span><button class="btn ghost" data-act="cancel">取消</button><button class="btn primary" data-act="ok" disabled>${esc(okText)}</button>`,
    onMount: (m) => {
      modalRef = m;
      const box = m.box;
      const okBtn = box.querySelector('[data-act="ok"]');
      const hint = box.querySelector('#pickHint');
      const refresh = () => {
        const n = picked.size;
        okBtn.disabled = n === 0;
        okBtn.textContent = n ? `${okText} (${n})` : okText;
        if (multiple) hint.textContent = `已选 ${n} 张 · 可多选`;
      };
      box.addEventListener('click', (e) => {
        const card = e.target.closest('[data-pick]');
        if (card) {
          const id = card.dataset.pick;
          if (!multiple) { picked.clear(); picked.add(id); }
          else if (picked.has(id)) picked.delete(id); else picked.add(id);
          $$('.pick-card', box).forEach((c) => c.classList.toggle('on', picked.has(c.dataset.pick)));
          refresh();
        } else if (e.target.closest('[data-act="ok"]')) {
          const sel = items.filter((i) => picked.has(i.id));
          if (sel.length) onPick && onPick(sel);
          m.close();
        } else if (e.target.closest('[data-act="cancel"]')) {
          m.close();
        }
      });
      refresh();
    },
  });
  return modal;
}
