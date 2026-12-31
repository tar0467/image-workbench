// App bootstrap: wire top bar, start modules, load state, global shortcuts.
import { $, esc, icon, hydrateIcons, toast, closeTopModal, hasOpenModal } from './util.js';
import { S, on, bootstrap, setTab, api } from './state.js';
import { initCanvas } from './canvas.js';
import { initPanel } from './panel.js';
import { initLibrary } from './library.js';
import { initSettings, openSettingsModal } from './settings.js';

async function init() {
  hydrateIcons();
  initSettings();
  initCanvas();
  initPanel();
  initLibrary();
  bindTop();

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && hasOpenModal()) {
      e.preventDefault();
      e.stopPropagation();
      closeTopModal();
    }
  }, true);

  try {
    await bootstrap();
    updateTopStats();
    document.body.classList.add('ready');
  } catch (e) {
    console.error(e);
    const app = $('#app');
    if (app) {
      const div = document.createElement('div');
      div.className = 'fatal';
      div.innerHTML = `<b>无法连接本地服务</b>：${esc(e.message)}<br>请在终端确认 <code>node server.js</code> 仍在运行，然后刷新本页。`;
      app.prepend(div);
    }
  }
}

function bindTop() {
  $('#btnOpenSettings').addEventListener('click', () => openSettingsModal('providers'));
  $('#topStats').addEventListener('click', () => {
    setTab('tasks');
  });
  on('task', () => updateTopStats());
  on('task-removed', () => updateTopStats());
  on('tasks-removed', () => updateTopStats());
  on('bootstrap', () => {
    updateTopStats();
    const proj = $('#topProjectName');
    if (proj) proj.textContent = (S.projects.find((p) => p.id === S.projectId) || {}).name || '未选择项目';
  });
  on('project', () => {
    const proj = $('#topProjectName');
    if (proj) proj.textContent = (S.projects.find((p) => p.id === S.projectId) || {}).name || '未选择项目';
  });
}

function updateTopStats() {
  const el = $('#topStats');
  if (!el) return;
  const running = S.tasks.filter((t) => t.status === 'running').length;
  const queued = S.tasks.filter((t) => t.status === 'queued').length;
  if (!running && !queued) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  el.classList.remove('hidden');
  el.innerHTML = `<span class="spinner sm"></span><span>${running ? `生成中 ${running}` : '队列处理中'}${queued ? ` · 排队 ${queued}` : ''}</span>`;
}

init();
