/* 设置弹窗逻辑 */
const $ = (id) => document.getElementById(id);

const REPOS = {
  ext: 'https://github.com/nishicouqie/netease-music-unlock',
  dl: 'https://github.com/nishicouqie/music-downloader',
};

const FIELDS = ['enabled', 'bypassLoginGate', 'showDownloadButton', 'showFullDownload', 'saveLrc'];
const SELECTS = ['quality'];
const TEXTS = ['subdir'];

function paint(cfg) {
  FIELDS.forEach((k) => { if ($(k)) $(k).checked = !!cfg[k]; });
  SELECTS.forEach((k) => { if ($(k)) $(k).value = cfg[k]; });
  TEXTS.forEach((k) => { if ($(k) && document.activeElement !== $(k)) $(k).value = cfg[k] || ''; });
}

async function load() {
  const cfg = await chrome.storage.sync.get(null);
  paint(cfg);
}

async function save(patch) {
  await chrome.storage.sync.set(patch);
}

function debounce(fn, ms) {
  let t = null;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

// ---------------------------------------------------------------- 绑定
FIELDS.forEach((k) => {
  const el = $(k);
  if (!el) return;
  el.addEventListener('change', () => save({ [k]: el.checked }));
});

SELECTS.forEach((k) => {
  const el = $(k);
  if (!el) return;
  el.addEventListener('change', () => save({ [k]: el.value }));
});

TEXTS.forEach((k) => {
  const el = $(k);
  if (!el) return;
  el.addEventListener('input', debounce(() => {
    // 目录允许用 / 分层（如「我的音乐/网易」），只挡掉真正不能出现在文件名里的字符
    let v = (el.value || '')
      .replace(/[\\:*?"<>|]/g, '')
      .replace(/\.\./g, '')
      .replace(/\/{2,}/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .trim();
    if (!v) v = '音乐下载';
    save({ [k]: v });
    el.value = v;
    updateDirHint();
  }, 500));
});

function updateDirHint() {
  const v = ($('subdir') && $('subdir').value) || '音乐下载';
  $('dirHint').textContent = `下载/${v}/`;
}

// ---------------------------------------------------------------- 状态
async function refreshStatus() {
  const el = $('status');
  let tab = null;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch (e) { /* 忽略 */ }

  if (!tab || !/^https:\/\/music\.163\.com\//.test(tab.url || '')) {
    el.textContent = '请先打开 music.163.com 再使用';
    el.className = 'status';
    return;
  }

  chrome.tabs.sendMessage(tab.id, { type: 'ntm-status' }, (r) => {
    if (chrome.runtime.lastError || !r) {
      el.textContent = '已注入，但页面还没响应（刷新一下试试）';
      el.className = 'status';
      return;
    }
    if (!r.enabled) {
      el.textContent = '解锁已关闭';
      el.className = 'status';
      return;
    }
    const n = r.patched || 0;
    el.textContent = n > 0
      ? `运行中 · 已改写 ${n} 首播放地址`
      : `运行中 · 已预热 ${r.seen || 0} 首歌的直链`;
    el.className = 'status on';
  });
}

// ---------------------------------------------------------------- 使用说明
function openHelp() {
  $('help').classList.add('show');
}
function closeHelp() {
  $('help').classList.remove('show');
}

$('helpOpen').addEventListener('click', openHelp);
$('helpOpen2').addEventListener('click', openHelp);
$('helpClose').addEventListener('click', closeHelp);
$('help').addEventListener('click', (e) => {
  if (e.target === $('help')) closeHelp();   // 点遮罩关闭
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeHelp();
});

// ---------------------------------------------------------------- GitHub
function bindRepo(id, url) {
  const el = $(id);
  if (!el) return;
  el.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url });
  });
}

bindRepo('ghExt', REPOS.ext);
bindRepo('ghDl', REPOS.dl);

$('openFolder').addEventListener('click', () => {
  chrome.downloads.showDefaultFolder();
});

// ---------------------------------------------------------------- 启动
$('ver').textContent = 'v' + chrome.runtime.getManifest().version;

load().then(() => {
  updateDirHint();
  refreshStatus();
});
