/* ============================================================================
 * content.js —— 隔离世界的内容脚本
 *
 * 职责：
 *   1) 和主世界的 main-hook.js 用 postMessage 通信，帮它预解析直链
 *   2) 在歌曲行/歌曲页/播放条上注入下载按钮
 *   3) 处理设置同步
 * ==========================================================================*/
(function () {
  'use strict';

  const TAG = '__NTM__';
  let cfg = null;

  // ---------------------------------------------------------------- 工具
  function post(msg) {
    try {
      window.postMessage(Object.assign({ [TAG]: true }, msg), location.origin);
    } catch (e) { /* 忽略 */ }
  }

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          void chrome.runtime.lastError;
          resolve(r || { ok: false, error: 'no response' });
        });
      } catch (e) {
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  function songIdFromHref(href) {
    const m = String(href || '').match(/[?&]id=(\d+)/);
    return m ? m[1] : null;
  }

  /**
   * 当前页面是不是单曲页，是就返回歌曲 id。
   *
   * 注意：内容在 iframe 里，而 iframe 用的是真实路径
   * （https://music.163.com/song?id=xxx），不是顶层那种 #/song?id=xxx 的 hash。
   * 所以三种写法都要认，不能只看 location.hash。
   */
  function currentSongId() {
    const hash = location.hash || '';
    const search = location.search || '';
    const path = location.pathname || '';

    let m = hash.match(/song\?id=(\d+)/) || hash.match(/\/song\/(\d+)/);
    if (m) return m[1];

    if (/\/song(\/|$)/.test(path)) {
      m = search.match(/[?&]id=(\d+)/) || path.match(/\/song\/(\d+)/);
      if (m) return m[1];
    }
    return null;
  }

  // ---------------------------------------------------------------- 主世界桥接
  let stateWaiters = [];

  function requestState() {
    return new Promise((res) => {
      stateWaiters.push(res);
      post({ type: 'get-state' });
      setTimeout(() => {
        const i = stateWaiters.indexOf(res);
        if (i >= 0) {
          stateWaiters.splice(i, 1);
          res(null);
        }
      }, 600);
    });
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d[TAG] !== true) return;

    if (d.type === 'need-urls' && Array.isArray(d.ids)) {
      send({ type: 'resolve-many', ids: d.ids }).then((r) => {
        if (r && r.ok && r.map && Object.keys(r.map).length) {
          post({ type: 'urls', map: r.map });
        }
      });
    } else if (d.type === 'hook-ready') {
      pushConfig();
    } else if (d.type === 'state') {
      stateWaiters.splice(0).forEach((f) => f(d));
    } else if (d.type === 'patched') {
      // 主世界改写了一首歌，给个轻提示
      if (cfg && cfg.enabled) {
        // 静默即可，避免打扰
      }
    }
  });

  // 弹窗问状态
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'ntm-status') {
      requestState().then((st) => {
        sendResponse(st || { enabled: !!(cfg && cfg.enabled), patched: 0, seen: 0 });
      });
      return true;
    }
    return false;
  });

  function pushConfig() {
    if (!cfg) return;
    post({
      type: 'config',
      enabled: cfg.enabled,
      bypassLoginGate: cfg.bypassLoginGate,
    });
  }

  async function loadSettings() {
    const r = await send({ type: 'settings' });
    if (r && r.ok) {
      cfg = r.data;
      pushConfig();
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    loadSettings();
    refreshButtons();
  });

  // ---------------------------------------------------------------- Toast
  let toastBox = null;
  function toast(text, kind) {
    if (!toastBox) {
      toastBox = document.createElement('div');
      toastBox.className = 'ntm-toasts';
      document.documentElement.appendChild(toastBox);
    }
    const el = document.createElement('div');
    el.className = 'ntm-toast' + (kind ? ' ntm-' + kind : '');
    el.textContent = text;
    toastBox.appendChild(el);
    setTimeout(() => {
      el.classList.add('ntm-out');
      setTimeout(() => el.remove(), 320);
    }, kind === 'err' ? 6000 : 3200);
  }

  // ---------------------------------------------------------------- 图标
  const ICON_DL = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M12 3a1 1 0 0 1 1 1v9.6l3.3-3.3a1 1 0 1 1 1.4 1.4l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.4L11 13.6V4a1 1 0 0 1 1-1Z"/><path fill="currentColor" d="M4 18a1 1 0 0 1 1 1v1h14v-1a1 1 0 1 1 2 0v1.2A1.8 1.8 0 0 1 19.2 22H4.8A1.8 1.8 0 0 1 3 20.2V19a1 1 0 0 1 1-1Z"/></svg>`;
  const ICON_SPIN = `<svg viewBox="0 0 24 24" width="14" height="14" class="ntm-spin" aria-hidden="true"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="34 18"/></svg>`;
  const ICON_DONE = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" d="m5 12.5 4.5 4.5L19 7"/></svg>`;
  const ICON_PLAY = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M9.2 5.4a1 1 0 0 1 1.5-.9l8 6.6a1 1 0 0 1 0 1.6l-8 6.6a1 1 0 0 1-1.5-.9V5.4Z"/></svg>`;
  // 「完整下载」：下载箭头 + 右上角星标，表示走下载器补全标签
  const ICON_FULL = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M11 3.5a1 1 0 0 1 1 1v8.1l2.6-2.6a1 1 0 0 1 1.4 1.4l-4.3 4.3a1 1 0 0 1-1.4 0L6 11.4a1 1 0 1 1 1.4-1.4L10 12.6V4.5a1 1 0 0 1 1-1Z"/><path fill="currentColor" d="M5 17a1 1 0 0 1 1 1v1.2h12V18a1 1 0 1 1 2 0v1.4A1.6 1.6 0 0 1 18.4 21H5.6A1.6 1.6 0 0 1 4 19.4V18a1 1 0 0 1 1-1Z"/><path fill="currentColor" d="m18.6 3.2.75 1.6 1.65.2-1.2 1.16.3 1.64-1.5-.85-1.5.85.3-1.64-1.2-1.16 1.65-.2.75-1.6Z"/></svg>`;

  // ---------------------------------------------------------------- 下载动作
  async function doDownload(id, title, artist, btn) {
    if (!id) return;
    const busy = btn && btn.dataset.ntmBusy === '1';
    if (busy) return;
    if (btn) {
      btn.dataset.ntmBusy = '1';
      btn.innerHTML = ICON_SPIN;
      btn.classList.add('ntm-on');
    }
    const r = await send({ type: 'download', id, title, artist });
    if (btn) {
      btn.dataset.ntmBusy = '';
      btn.classList.remove('ntm-on');
      if (r && r.ok) {
        btn.innerHTML = ICON_DONE;
        btn.classList.add('ntm-ok');
        setTimeout(() => {
          btn.innerHTML = ICON_DL;
          btn.classList.remove('ntm-ok');
        }, 3000);
      } else {
        btn.innerHTML = ICON_DL;
      }
    }
    if (r && r.ok) {
      const d = r.data;
      const mb = d.size ? (d.size / 1048576).toFixed(1) + ' MB' : '';
      toast(`开始下载：${d.filename}${mb ? '　' + mb : ''}`, 'ok');
    } else {
      toast('下载失败：' + ((r && r.error) || '音源不可用'), 'err');
    }
  }

  /** 完整下载：把歌曲交给桌面版下载器，由它补全标签、封面、歌词 */
  async function doFullDownload(id, title, artist, btn) {
    if (!id) return;
    if (btn && btn.dataset.ntmBusy === '1') return;
    if (btn) {
      btn.dataset.ntmBusy = '1';
      btn.innerHTML = ICON_SPIN;
      btn.classList.add('ntm-on');
    }

    const restore = () => {
      if (btn) {
        btn.dataset.ntmBusy = '';
        btn.classList.remove('ntm-on');
        btn.innerHTML = ICON_FULL;
      }
    };

    // 先探测下载器在不在
    const ping = await send({ type: 'bridge-ping' });
    if (!ping || !ping.ok || !ping.data) {
      restore();
      toast('完整下载需要桌面版下载器在运行：先打开「音乐下载器」，再点这个按钮', 'err');
      return;
    }

    const r = await send({ type: 'bridge-download', id, title, artist });
    if (r && r.ok) {
      if (btn) {
        btn.innerHTML = ICON_DONE;
        btn.classList.add('ntm-ok');
        setTimeout(() => {
          btn.dataset.ntmBusy = '';
          btn.classList.remove('ntm-ok');
          btn.innerHTML = ICON_FULL;
        }, 3000);
      }
      toast(`已交给下载器：${title || id}（无损 + 标签 + 封面 + 歌词）`, 'ok');
    } else {
      restore();
      toast('完整下载失败：' + ((r && r.error) || '下载器没有响应'), 'err');
    }
  }

  // ---------------------------------------------------------------- 迷你播放器
  // 为什么不劫持网站自带播放器：实测对 VIP 曲，网易网页版直接弹「客户端播放」，
  // 压根不去请求播放地址，没有请求可拦。所以自己搭一个小的，完全可控。
  const player = {
    audio: null,
    bar: null,
    queue: [],
    idx: -1,
  };

  function fmtTime(s) {
    if (!isFinite(s) || s < 0) s = 0;
    const m = Math.floor(s / 60);
    const x = Math.floor(s % 60);
    return m + ':' + (x < 10 ? '0' + x : x);
  }

  function ensurePlayer() {
    if (player.audio) return;
    const a = document.createElement('audio');
    a.preload = 'none';
    a.addEventListener('timeupdate', updateBar);
    a.addEventListener('durationchange', updateBar);
    a.addEventListener('ended', () => nextTrack());
    a.addEventListener('playing', updateBar);
    a.addEventListener('pause', updateBar);
    player.audio = a;
    document.documentElement.appendChild(a);

    const bar = document.createElement('div');
    bar.className = 'ntm-player';
    bar.innerHTML = [
      '<div class="ntm-pl-info">',
      '  <span class="ntm-pl-title">—</span>',
      '  <span class="ntm-pl-artist"></span>',
      '</div>',
      '<div class="ntm-pl-ctrl">',
      '  <button class="ntm-pl-btn" data-act="prev" title="上一首">⏮</button>',
      '  <button class="ntm-pl-btn ntm-pl-main" data-act="toggle" title="播放/暂停">▶</button>',
      '  <button class="ntm-pl-btn" data-act="next" title="下一首">⏭</button>',
      '</div>',
      '<div class="ntm-pl-prog" data-act="seek">',
      '  <div class="ntm-pl-bar"></div>',
      '</div>',
      '<div class="ntm-pl-time">0:00 / 0:00</div>',
      '<button class="ntm-pl-btn ntm-pl-close" data-act="close" title="关闭">✕</button>',
    ].join('');
    bar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'toggle') togglePlay();
      else if (act === 'next') nextTrack();
      else if (act === 'prev') prevTrack();
      else if (act === 'close') hidePlayer();
      else if (act === 'seek') {
        const r = btn.getBoundingClientRect();
        const pct = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
        if (isFinite(player.audio.duration)) {
          player.audio.currentTime = pct * player.audio.duration;
        }
      }
    });
    player.bar = bar;
    document.documentElement.appendChild(bar);
  }

  function updateBar() {
    if (!player.bar) return;
    const a = player.audio;
    const main = player.bar.querySelector('.ntm-pl-main');
    if (main) main.textContent = a.paused ? '▶' : '⏸';
    const pct = isFinite(a.duration) && a.duration > 0
      ? (a.currentTime / a.duration) * 100 : 0;
    const fill = player.bar.querySelector('.ntm-pl-bar');
    if (fill) fill.style.width = pct + '%';
    const t = player.bar.querySelector('.ntm-pl-time');
    if (t) t.textContent = fmtTime(a.currentTime) + ' / ' + fmtTime(a.duration);
  }

  function showPlayer() {
    ensurePlayer();
    player.bar.classList.add('ntm-show');
    updateBar();
  }

  function hidePlayer() {
    if (!player.bar) return;
    player.audio.pause();
    player.bar.classList.remove('ntm-show');
  }

  function togglePlay() {
    if (!player.audio) return;
    if (player.audio.paused) player.audio.play().catch(() => {});
    else player.audio.pause();
  }

  async function playSong(id, title, artist) {
    ensurePlayer();
    showPlayer();
    const t = player.bar.querySelector('.ntm-pl-title');
    const ar = player.bar.querySelector('.ntm-pl-artist');
    if (t) t.textContent = title || id;
    if (ar) ar.textContent = artist || '';
    if (t) t.title = title || '';

    player.audio.pause();
    player.audio.removeAttribute('src');

    const r = await send({ type: 'resolve', id, title, artist });
    if (!r || !r.ok || !r.data) {
      toast('这首歌的音源都不可用（可能已版权下架，或只能匹配到翻唱/伴奏，已拒绝）', 'err');
      return;
    }
    const d = r.data;
    player.audio.src = d.url;
    const p = player.audio.play();
    if (p && p.catch) p.catch(() => toast('浏览器拦住了自动播放，点一下播放键', 'err'));
    const q = d.source === 'kuwo' ? '酷我 128K' : (d.format === 'flac' ? '无损' : '320K');
    toast(`正在播放：${title || id}　${q}`, 'ok');
  }

  function collectQueue() {
    const out = [];
    document.querySelectorAll('tr, .itm').forEach((row) => {
      const info = rowInfo(row);
      if (info) out.push(info);
    });
    // 去重
    const seen = new Set();
    return out.filter((s) => {
      if (seen.has(s.id)) return false;
      seen.add(s.id);
      return true;
    });
  }

  function playFromQueue(offset) {
    if (!player.queue.length) return;
    player.idx = (player.idx + offset + player.queue.length) % player.queue.length;
    const s = player.queue[player.idx];
    playSong(s.id, s.title, s.artist);
  }

  function nextTrack() {
    if (!player.queue.length) return;
    if (player.idx < 0) { player.idx = 0; } else { player.idx++; }
    if (player.idx >= player.queue.length) player.idx = 0;
    const s = player.queue[player.idx];
    playSong(s.id, s.title, s.artist);
  }

  function prevTrack() {
    if (!player.queue.length) return;
    player.idx = (player.idx - 1 + player.queue.length) % player.queue.length;
    const s = player.queue[player.idx];
    playSong(s.id, s.title, s.artist);
  }

  async function doPlay(id, title, artist) {
    player.queue = collectQueue();
    player.idx = player.queue.findIndex((s) => s.id === id);
    if (player.idx < 0) {
      player.queue = [{ id, title, artist }];
      player.idx = 0;
    }
    await playSong(id, title, artist);
  }


  // ---------------------------------------------------------------- 注入按钮
  /**
   * 清理元素文本。
   * 网易会在标题/专辑里塞隐藏的反爬诱饵：<div class="soil">随机乱码</div>，
   * 直接 textContent 会把乱码一起读到。所以先克隆再删掉诱饵。
   */
  function cleanText(el) {
    if (!el) return '';
    let s;
    const soil = el.querySelectorAll ? el.querySelectorAll('.soil') : [];
    if (soil.length) {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('.soil').forEach((n) => n.remove());
      s = clone.textContent;
    } else {
      s = el.textContent;
    }
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  /** 优先取 title 属性（网易把真名放这里），否则取清理后的文本 */
  function realName(el) {
    if (!el) return '';
    const t = el.querySelector ? el.querySelector('[title]') : null;
    const attr = (t && t.getAttribute('title')) || el.getAttribute && el.getAttribute('title');
    if (attr && attr.trim()) return attr.trim();
    return cleanText(el);
  }

  function mkBtn(kind, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ntm-btn ntm-btn-' + kind;
    b.innerHTML = kind === 'play' ? ICON_PLAY
                : kind === 'full' ? ICON_FULL
                : ICON_DL;
    b.title = kind === 'play' ? '在线播放'
            : kind === 'full' ? '完整下载：交给桌面版下载器，补全标签/封面/歌词'
            : '下载音频文件';
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onClick(b);
    });
    return b;
  }

  /** 从一行里抠出歌曲信息 */
  function rowInfo(el) {
    const link = el.querySelector('a[href*="song?id="], a[href*="/song/"]');
    if (!link) return null;
    const id = songIdFromHref(link.getAttribute('href'));
    if (!id) return null;
    const title = realName(link);
    let artist = '';
    const aLinks = el.querySelectorAll('a[href*="artist?id="], a[href*="/artist/"]');
    if (aLinks.length) {
      artist = Array.from(aLinks)
        .map((a) => realName(a))
        .filter(Boolean)
        .join('/');
    }
    return { id, title, artist };
  }

  /** 给列表行加按钮（覆盖歌单、搜索结果、专辑、排行榜等表格） */
  function scanRows() {
    if (!cfg || !cfg.showDownloadButton) return;
    const rows = document.querySelectorAll('tr, .m-table tr, .itm, [class*="row"]');
    rows.forEach((row) => {
      if (row.dataset.ntmDone === '1') return;
      // 必须真的含歌曲链接
      if (!row.querySelector('a[href*="song?id="], a[href*="/song/"]')) return;
      // 太宽泛的容器跳过：只处理 table tr 或带 itm 的
      const tag = row.tagName.toLowerCase();
      if (tag !== 'tr' && !/itm|row/.test(row.className)) return;
      const info = rowInfo(row);
      if (!info) return;
      const cell = row.querySelector('td:last-child') || row;
      if (getComputedStyle(cell).position === 'static') {
        cell.style.position = 'relative';
      }
      if (cfg.showPlayButton) {
        const pb = mkBtn('play', () => doPlay(info.id, info.title, info.artist));
        pb.classList.add('ntm-in-cell');
        cell.appendChild(pb);
      }
      const btn = mkBtn('dl', (b) => doDownload(info.id, info.title, info.artist, b));
      btn.classList.add('ntm-in-cell');
      cell.appendChild(btn);
      if (cfg.showFullDownload !== false) {
        const fb = mkBtn('full', (b) => doFullDownload(info.id, info.title, info.artist, b));
        fb.classList.add('ntm-in-cell');
        cell.appendChild(fb);
      }
      row.dataset.ntmDone = '1';
    });
  }

  /**
   * 单曲页的歌手名。
   * 实测 .m-info 里只有操作按钮，歌手/专辑在别的容器，所以按顺序兜底：
   *   1) .m-info 里的 artist 链接（部分版本有）
   *   2) 页面标题「歌名 - 歌手 - 单曲 - 网易云音乐」
   *   3) 全局 artist 链接取前两个
   */
  function songPageArtist() {
    let a = document.querySelectorAll('.m-info a[href*="artist?id="]');
    if (a.length) {
      return Array.from(a).map((x) => realName(x)).filter(Boolean).join('/');
    }
    const t = document.title || '';
    const m = t.match(/^(.+?)\s+-\s+(.+?)\s+-\s+(?:单曲|MV|视频)/);
    if (m && m[2]) return m[2].trim();
    a = document.querySelectorAll('a[href*="artist?id="]');
    if (a.length) {
      return Array.from(a).slice(0, 2).map((x) => realName(x)).filter(Boolean).join('/');
    }
    return '';
  }

  /** 歌曲详情页：在操作栏里加播放/下载按钮 */
  function scanSongPage() {
    if (!cfg || !cfg.showDownloadButton) return;

    // 必须先确认真的在单曲页。歌单页头部也有同样的「播放/收藏/分享」按钮组，
    // 不先卡住的话会把歌单 ID 当成歌曲 ID，多注入一个假按钮。
    const urlId = currentSongId();
    if (!urlId) return;

    const bar = document.querySelector('.m-info .btns, .u-btni-group');
    if (!bar || bar.dataset.ntmDone === '1') return;

    // 操作栏自带 data-rid 时更可信，否则用 URL 里的 id
    const id = (bar.dataset && bar.dataset.rid) || urlId;
    if (!id) return;

    const titleEl = document.querySelector('.m-info .tit em, .f-ff2 + em, .tit em');
    const title = realName(titleEl);
    const artist = songPageArtist();
    if (cfg.showPlayButton) {
      const pb = mkBtn('play', () => doPlay(id, (title || '').trim(), artist));
      pb.classList.add('ntm-in-bar');
      pb.appendChild(document.createTextNode(' 播放'));
      bar.appendChild(pb);
    }
    const btn = mkBtn('dl', (b) =>
      doDownload(id, (title || '').trim(), artist, b));
    btn.classList.add('ntm-in-bar');
    btn.appendChild(document.createTextNode(' 音频'));
    bar.appendChild(btn);
    if (cfg.showFullDownload !== false) {
      const fb = mkBtn('full', (b) =>
        doFullDownload(id, (title || '').trim(), artist, b));
      fb.classList.add('ntm-in-bar');
      fb.appendChild(document.createTextNode(' 完整'));
      bar.appendChild(fb);
    }
    bar.dataset.ntmDone = '1';
  }

  /** 底部播放条：给当前播放的歌加下载按钮 */
  function scanPlayerBar() {
    if (!cfg || !cfg.showDownloadButton) return;
    const bar = document.querySelector('.m-playbar .oper');
    if (!bar || bar.dataset.ntmDone === '1') return;
    const a = bar.querySelector('a[href*="song?id="]');
    if (!a) return;
    const id = songIdFromHref(a.getAttribute('href'));
    if (!id) return;
    const title = realName(a);
    const btn = mkBtn('dl', (b) => doDownload(id, title, '', b));
    btn.classList.add('ntm-in-bar');
    bar.appendChild(btn);
    if (cfg.showFullDownload !== false) {
      const fb = mkBtn('full', (b) => doFullDownload(id, title, '', b));
      fb.classList.add('ntm-in-bar');
      bar.appendChild(fb);
    }
    bar.dataset.ntmDone = '1';
  }

  function refreshButtons() {
    document.querySelectorAll('tr[data-ntm-done], .itm[data-ntm-done]').forEach((r) => {
      r.dataset.ntmDone = '';
      r.querySelectorAll('.ntm-in-cell').forEach((b) => b.remove());
    });
    document.querySelectorAll('[data-ntm-done]:not(tr):not(.itm)').forEach((b) => {
      b.dataset.ntmDone = '';
      b.querySelectorAll('.ntm-in-bar').forEach((x) => x.remove());
    });
    scanAll();
  }

  function scanAll() {
    try {
      scanRows();
      scanSongPage();
      scanPlayerBar();
    } catch (e) { /* 绝不影响页面 */ }
  }

  // ---------------------------------------------------------------- 启动
  let scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      scanAll();
    });
  }

  const mo = new MutationObserver(schedule);
  mo.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('hashchange', () => setTimeout(scanAll, 800));
  window.addEventListener('popstate', () => setTimeout(scanAll, 800));

  loadSettings().then(scanAll);
  setTimeout(scanAll, 1500);
  setTimeout(scanAll, 4000);
})();
