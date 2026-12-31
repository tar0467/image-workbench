import { importFiles, S } from './state.js';
import { toast } from './util.js';

export function frameTime(seconds) {
  const ms = Math.round(seconds * 1000);
  return [Math.floor(ms/3600000), Math.floor(ms/60000)%60, Math.floor(ms/1000)%60]
    .map(n => String(n).padStart(2,'0')).join(':') + '.' + String(ms%1000).padStart(3,'0');
}

export async function captureFrame(video, asset, button) {
  if (button.disabled) return;
  if (!asset || !video?.videoWidth || !video.videoHeight || video.readyState < 2 || video.seeking)
    return toast('请先播放视频，等画面加载完成再截帧', 'warn');
  button.disabled = true;
  try {
    const stamp = frameTime(video.currentTime);
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob?.size) throw new Error('未能导出 PNG');
    if (S.projectId !== asset.projectId) throw new Error('项目已切换');
    const name = (asset.title || asset.originalName || '视频').replace(/\.[^.]+$/, '').slice(0,60);
    const file = new File([blob], `${name}_${stamp.replaceAll(':','-')}.png`, {type:'image/png'});
    const [saved] = await importFiles([file], {category:'storyboard', kind:'image'});
    if (saved) toast(`已保存到分镜图片 · ${stamp} · ${canvas.width}×${canvas.height}`, 'ok');
  } catch (err) {
    toast('截帧失败：' + (err.name === 'SecurityError' ? '请先将视频导入本地工作台' : err.message), 'error');
  } finally { button.disabled = false; }
}
