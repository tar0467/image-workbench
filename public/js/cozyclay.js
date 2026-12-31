// Optional CozyClay 3D previs bridge: opens the local studio tab, imports its MP4 exports,
// and captures the current editor frame into the project library. CozyClay stays an external tool.
import { esc, toast, openModal, copyText } from './util.js';
import { S, api, upsertAsset } from './state.js';

export function cozyclayEnabled() {
  const c = S.settings && S.settings.cozyclay;
  return !c || c.enabled !== false;
}

function ensureEnabled() {
  if (cozyclayEnabled()) return true;
  toast('3D 预演已在「设置 → 通用与存储」中关闭，请先开启', 'warn', 3000);
  return false;
}

/** Start (if needed) the project's CozyClay studio and open it in a new tab. */
export async function openCozyclayStudio() {
  if (!ensureEnabled()) return null;
  if (!S.projectId) { toast('请先选择项目', 'warn'); return null; }
  // Open the tab synchronously so the popup stays tied to the click gesture.
  let win = null;
  try {
    win = window.open('', '_blank');
    if (win) {
      win.document.open();
      win.document.write('<!doctype html><meta charset="utf-8"><title>正在启动 3D 预演…</title><body style="font-family:system-ui,sans-serif;background:#11141c;color:#cfd5e3;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center;line-height:1.8"><div>正在启动 CozyClay 3D 预演…<br><small style="color:#8b93a7">首次使用需要通过 npx 下载 cozyclay@4（约 4MB），请稍候</small></div></body>');
      win.document.close();
    }
  } catch (e) { win = null; }
  try {
    const res = await api('/api/cozyclay/open', { method: 'POST', body: { projectId: S.projectId } });
    if (win) {
      win.location.href = res.url;
      toast('已打开 3D 预演：摆好镜头后在 CozyClay 里导出 MP4，再回来点「导入最近导出」', 'ok', 4200);
    } else {
      toast('3D 预演已启动，但浏览器拦截了新标签页', 'warn', 3600);
      openModal({
        title: '打开 3D 预演', width: 540,
        body: `<p>新标签页被浏览器拦截了。请允许弹窗，或点击下面的地址手动打开：</p>
          <p><a href="${esc(res.url)}" target="_blank" rel="noopener" style="color:var(--accent);word-break:break-all">${esc(res.url)}</a></p>
          <p class="hint">场景目录：<code>${esc(res.sceneDir || '')}</code></p>`,
        footer: '<button class="btn primary" data-cozy-copy>复制地址</button>',
        onMount: (m) => { const b = m.box.querySelector('[data-cozy-copy]'); if (b) b.onclick = () => copyText(res.url); },
      });
    }
    return res;
  } catch (e) {
    if (win) { try { win.close(); } catch (err) { /* ignore */ } }
    toast('启动 3D 预演失败：' + (e && e.message ? e.message : '未知错误'), 'error', 6200);
    return null;
  }
}

/** Import CozyClay's newest exported MP4 into the project as a video asset. */
export async function importCozyclayExport({ category = null, silent = false } = {}) {
  if (!ensureEnabled()) return null;
  try {
    const res = await api('/api/cozyclay/import-export', {
      method: 'POST', body: { projectId: S.projectId, ...(category ? { category } : {}) },
    });
    if (res.asset) upsertAsset(res.asset);
    if (!silent) {
      if (res.existed) toast('这条 3D 预演导出已经导入过了', 'info', 2600);
      else toast('已把 3D 预演导出导入为视频素材', 'ok', 2400);
    }
    return res;
  } catch (e) {
    toast(e && e.message ? e.message : '导入 3D 预演导出失败', 'error', 5600);
    return null;
  }
}

/** Capture the current CozyClay editor frame as an image asset (defaults to 分镜图片). */
export async function captureCozyclayFrame({ category = null, frame = null, silent = false } = {}) {
  if (!ensureEnabled()) return null;
  try {
    const body = { projectId: S.projectId, ...(category ? { category } : {}) };
    if (Number.isInteger(frame) && frame >= 0) body.frame = frame;
    const res = await api('/api/cozyclay/capture', { method: 'POST', body });
    if (res.asset) upsertAsset(res.asset);
    if (!silent) toast('已截取 3D 预演当前帧并保存为图片素材', 'ok', 2600);
    return res;
  } catch (e) {
    toast(e && e.message ? e.message : '截取 3D 预演帧失败', 'error', 5800);
    return null;
  }
}
