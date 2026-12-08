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
    if (!v) v = '网易云插件下载';
    save({ [k]: v });
    el.value = v;
    updateDirHint();
  }, 500));
});

function updateDirHint() {
  const v = ($('subdir') && $('subdir').value) || '网易云插件下载';
  $('dirHint').textContent = `下载/${v}/`;
}

// ---------------------------------------------------------------- 完整下载的保存位置
// 这个目录属于桌面版下载器，是绝对路径，通过本地接口读写。
function send(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (r) => {
        void chrome.runtime.lastError;
        resolve(r || { ok: false, error: '没有响应' });
      });
    } catch (e) {
      resolve({ ok: false, error: String(e) });
    }
  });
}

let dlDirBound = false;

function bindDlDir() {
  if (dlDirBound) return;
  dlDirBound = true;
  const el = $('dlOutDir');
  let timer = null;
  el.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(saveDlDir, 900);
  });
  el.addEventListener('blur', saveDlDir);
}

/**
 * 这个目录属于桌面版下载器，但设置项不该依赖它开没开。
 * 做法：值永远存在扩展本地，改了立刻记住；下载器在线时顺手推过去，
 * 不在线就等它下次起来（完整下载开始前会自动应用）。
 */
async function loadDownloaderConfig() {
  const el = $('dlOutDir');
  const hint = $('dlHint');

  // 先填本地记住的值，保证任何时候都能编辑
  const st = await chrome.storage.sync.get({ dlOutDir: '' });
  el.value = st.dlOutDir || '';
  el.disabled = false;
  bindDlDir();

  // 下载器在线就用它的实际值覆盖（那个才是真正生效的）
  const r = await send({ type: 'bridge-config' });
  if (r && r.ok && r.data && r.data.config) {
    const cur = r.data.config.outputDir || '';
    if (cur) {
      el.value = cur;
      await chrome.storage.sync.set({ dlOutDir: cur });
    }
    hint.textContent = '已连接下载器';
    hint.className = 'hint ok';
  } else {
    hint.textContent = el.value ? '下载器未运行，下次启动时自动应用' : '下载器未运行';
    hint.className = 'hint dim';
  }
}

async function saveDlDir() {
  const el = $('dlOutDir');
  const hint = $('dlHint');
  const v = (el.value || '').trim();
  if (!v) return;

  // 先记住，这一步跟下载器在不在没关系
  await chrome.storage.sync.set({ dlOutDir: v });

  const r = await send({ type: 'bridge-set-config', patch: { outputDir: v } });
  if (r && r.ok) {
    hint.textContent = '已保存并生效';
    hint.className = 'hint ok';
    setTimeout(() => {
      hint.textContent = '已连接下载器';
      hint.className = 'hint ok';
    }, 1800);
  } else {
    hint.textContent = '已记住，下载器启动后自动应用';
    hint.className = 'hint dim';
  }
}

$('dlOpenFolder').addEventListener('click', async () => {
  const hint = $('dlHint');
  const r = await send({ type: 'bridge-open-folder' });

  if (r && r.ok) {
    hint.textContent = '已打开';
    hint.className = 'hint ok';
    setTimeout(loadDownloaderConfig, 2000);
    return;
  }

  // 没连上：大概率是下载器没开，试着用协议把它拉起来
  hint.textContent = r && r.error ? r.error + '，正在启动…' : '正在启动下载器…';
  hint.className = 'hint dim';
  try {
    window.open('musicdl://show', '_blank');
  } catch (e) { /* 被拦就靠下面的提示 */ }

  let up = false;
  for (let i = 0; i < 12; i++) {
    await new Promise((res) => setTimeout(res, 700));
    const p = await send({ type: 'bridge-ping' });
    if (p && p.ok && p.data) { up = true; break; }
  }
  if (up) {
    const r2 = await send({ type: 'bridge-open-folder' });
    hint.textContent = r2 && r2.ok ? '已打开' : '下载器起来了，但目录打不开';
    hint.className = r2 && r2.ok ? 'hint ok' : 'hint err';
    setTimeout(loadDownloaderConfig, 2000);
  } else {
    hint.textContent = '没启动成功，手动打开「音乐下载器」再试';
    hint.className = 'hint err';
  }
});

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

$('openFolder').addEventListener('click', async () => {
  const hint = $('dirHint');
  const old = hint.textContent;
  const r = await send({ type: 'open-audio-folder' });
  if (r && r.ok && r.data) {
    if (r.data.via === 'root') {
      hint.textContent = '这个文件夹还是空的，已打开下载根目录';
      hint.className = 'hint err';
    } else {
      hint.textContent = '已打开';
      hint.className = 'hint ok';
    }
  } else {
    hint.textContent = '打开失败：' + ((r && r.error) || '未知原因');
    hint.className = 'hint err';
  }
  setTimeout(() => { hint.textContent = old; hint.className = 'hint'; }, 6000);
});

// ---------------------------------------------------------------- 启动
$('ver').textContent = 'v' + chrome.runtime.getManifest().version;

load().then(() => {
  updateDirHint();
  refreshStatus();
  loadDownloaderConfig();
});
