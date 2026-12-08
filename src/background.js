/* ============================================================================
 * background.js —— 服务工作线程
 *
 * 为什么跨域请求要放这里：MV3 里 content script 受页面同源策略约束，
 * 直接 fetch 第三方接口会被 CORS 挡掉。而 service worker 有 host_permissions，
 * 不受 CORS 限制，所以解析直链、探测格式、发起下载都在这里做。
 * ==========================================================================*/

const METING = 'https://api.qijieya.cn/meting/';
const NE_LYRIC = 'https://music.163.com/api/song/lyric';

// 小于这个字节数就当成「试听片段」而不是整首歌
const PREVIEW_LIMIT = 1500 * 1024;

const DEFAULT_SETTINGS = {
  enabled: true,
  bypassLoginGate: true,
  quality: 'best',          // best | 320 | 128
  subdir: '网易云插件下载',  // 相对浏览器下载目录的路径（浏览器限制，只能是相对路径）
  saveLrc: false,           // 是否单独保存 .lrc，默认关
  showPlayButton: true,
  showDownloadButton: true,
  showFullDownload: true,   // 「完整下载」按钮（需要桌面版下载器在运行）
  dlOutDir: '',             // 完整下载的保存目录（绝对路径，下载器那边生效）
};

// id -> { url, format, size, br, at }
const cache = new Map();
const CACHE_TTL = 20 * 60 * 1000;

async function getSettings() {
  const got = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  return Object.assign({}, DEFAULT_SETTINGS, got);
}

async function setSettings(patch) {
  await chrome.storage.sync.set(patch);
}

/** 拿一个 id 的直链。fetch 会跟随 302，最终 resp.url 就是 CDN 地址 */
async function metingUrl(id, br) {
  const u = `${METING}?server=netease&type=url&id=${encodeURIComponent(id)}&br=${br}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(u, {
      signal: ctrl.signal,
      credentials: 'omit',
      cache: 'no-store',
    });
    // 只要地址，不要 35MB 的正文
    ctrl.abort();
    clearTimeout(timer);
    if (res.url && /music\.126\.net|music\.163\.com/.test(res.url)) return res.url;
    // 没跟随到 CDN，可能直接返回了 JSON
    return null;
  } catch (e) {
    clearTimeout(timer);
    // abort 之后 res.url 已经拿到了，这里把异常吞掉的情况在上面处理
    return null;
  }
}

/** 用前 4 个字节判断真实格式（网易 CDN 的 Content-Type 不可信，FLAC 也报 audio/mpeg） */
async function sniff(url) {
  try {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-7' },
      credentials: 'omit',
      cache: 'no-store',
    });
    const total = Number(
      (res.headers.get('Content-Range') || '').split('/')[1] ||
      res.headers.get('Content-Length') || 0
    );
    const buf = new Uint8Array(await res.arrayBuffer());
    let format = 'mp3';
    if (buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) format = 'flac';
    else if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) format = 'mp3';
    else if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) format = 'm4a';
    return { format, size: total };
  } catch (e) {
    return { format: 'mp3', size: 0 };
  }
}

// ---------------------------------------------------------------- 酷我兜底
// Meting 是按歌而异的：有的歌 302 给完整文件，有的歌直接 200 空 body。
// 那种时候必须有个第二音源，否则用户点了只会看到失败。

function sim(a, b) {
  a = String(a || '').toLowerCase().replace(/\s+/g, '');
  b = String(b || '').toLowerCase().replace(/\s+/g, '');
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) || 0) + 1);
    }
    return m;
  };
  const ga = grams(a);
  const gb = grams(b);
  let inter = 0;
  let total = 0;
  ga.forEach((v, k) => { inter += Math.min(v, gb.get(k) || 0); total += v; });
  gb.forEach((v) => { total += v; });
  return total ? (2 * inter) / total : 0;
}

async function kuwoSearch(keyword) {
  const u = 'https://search.kuwo.cn/r.s?all=' + encodeURIComponent(keyword) +
    '&ft=music&itemset=web_2013&client=kt&pn=0&rn=8&rformat=json&encoding=utf8';
  const res = await fetch(u, { credentials: 'omit', cache: 'no-store' });
  const raw = await res.text();
  const out = [];
  // 返回的是单引号伪 JSON，按条目切块再抽字段
  const chunks = raw.split("{'AARTIST'").slice(1);
  for (const ck of chunks) {
    const rid = (ck.match(/'DC_TARGETID'\s*:\s*'?(\d+)/) || [])[1];
    if (!rid) continue;
    const name = ((ck.match(/'NAME'\s*:\s*'([^']*)'/) || [])[1] || '')
      .replace(/&nbsp;.*$/, '')
      .replace(/&amp;/g, '&');
    const artist = ((ck.match(/'ARTIST'\s*:\s*'([^']*)'/) || [])[1] || '')
      .replace(/&nbsp;/g, ' ');
    out.push({ rid, name, artist });
  }
  return out;
}

async function kuwoUrl(rid) {
  const u = 'https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=MUSIC_' + rid +
    '&format=mp3&response=url&br=128kmp3';
  const res = await fetch(u, { credentials: 'omit', cache: 'no-store' });
  const txt = (await res.text()).trim();
  if (txt.startsWith('http')) return txt;
  try {
    return JSON.parse(txt).url || '';
  } catch (e) {
    return '';
  }
}

async function kuwoResolve(title, artist) {
  const kw = `${title || ''} ${artist || ''}`.trim();
  if (!kw) return null;
  let rows;
  try {
    rows = await kuwoSearch(kw);
  } catch (e) {
    return null;
  }
  if (!rows.length) return null;
  let best = null;
  let bestSc = 0;
  for (const r of rows) {
    const sc = sim(title, r.name) * 0.7 + sim(kw, r.name + ' ' + r.artist) * 0.3;
    if (sc > bestSc) { bestSc = sc; best = r; }
  }
  if (!best || bestSc < 0.34) return null;
  const url = await kuwoUrl(best.rid);
  if (!url) return null;
  return { url, format: 'mp3', size: 0, quality: 128, source: 'kuwo' };
}

/**
 * 解析直链，带降级和「试听残片」防护。
 * 返回 { url, format, size, quality, source }
 */
async function resolve(id, quality, title, artist) {
  const key = `${id}:${quality}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit;

  const tries = quality === 'best' ? [999, 320, 128]
             : quality === '320' ? [320, 128]
             : [128];

  for (const br of tries) {
    const url = await metingUrl(id, br);
    if (!url) continue;
    const { format, size } = await sniff(url);
    // 试听残片：明显太小，换下一档
    if (size > 0 && size < PREVIEW_LIMIT) continue;
    const out = { url, format, size, quality: br, source: 'meting', at: Date.now() };
    cache.set(key, out);
    return out;
  }

  // Meting 拿不到（有的歌接口直接返回空），走酷我兜底
  const k = await kuwoResolve(title, artist);
  if (k) {
    const out = Object.assign({ at: Date.now() }, k);
    cache.set(key, out);
    return out;
  }

  return null;
}

// ---------------------------------------------------------------- 歌词

async function fetchLyric(id) {
  const u = `${NE_LYRIC}?id=${encodeURIComponent(id)}&lv=1&kv=1&tv=-1`;
  const res = await fetch(u, {
    credentials: 'omit',
    headers: { Referer: 'https://music.163.com/' },
    cache: 'no-store',
  });
  const j = await res.json();
  if (j && j.lrc && j.lrc.lyric) return j.lrc.lyric;
  return '';
}

function b64utf8(s) {
  return btoa(unescape(encodeURIComponent(s)));
}

function dataUrl(text, mime) {
  return `data:${mime};base64,${b64utf8(text)}`;
}

// ---------------------------------------------------------------- 与桌面下载器联动
// 桌面版启动时会在 127.0.0.1:8765 上开一个只监听本机的小接口，
// 扩展把歌曲 ID 递过去，由下载器完成「无损 + 标签 + 封面 + 歌词」的完整下载。
const BRIDGE = 'http://127.0.0.1:8765';

/** 把浏览器的原始网络错误翻译成人话 */
function friendly(e) {
  const s = String((e && e.message) || e || '');
  if (/Failed to fetch|NetworkError|net::ERR|ERR_CONNECTION/i.test(s)) {
    return '连不上下载器（它没在运行）';
  }
  if (/aborted|AbortError/i.test(s)) return '下载器没有及时响应';
  return s || '未知错误';
}

async function bridgePing(timeout = 1200) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(`${BRIDGE}/ping`, { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(timer);
    if (!res.ok) return null;
    const j = await res.json();
    return j && j.ok ? j : null;
  } catch (e) {
    clearTimeout(timer);
    return null;
  }
}

async function bridgeDownload(payload) {
  const res = await fetch(`${BRIDGE}/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`下载器返回 ${res.status}`);
  return res.json();
}

/** 查任务进度：优先按 jobId，拿不到就按歌曲 ID */
async function bridgeJob(opts) {
  const q = opts.jobId
    ? `?id=${encodeURIComponent(opts.jobId)}`
    : `?sid=${encodeURIComponent(opts.songId)}`;
  const res = await fetch(`${BRIDGE}/job${q}`, { cache: 'no-store' });
  if (res.status === 404) return { ok: true, job: null };
  if (!res.ok) throw new Error(`下载器返回 ${res.status}`);
  return res.json();
}

/** 读下载器自己的配置（主要是它那个输出目录） */
async function bridgeConfig() {
  const res = await fetch(`${BRIDGE}/config`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`下载器返回 ${res.status}`);
  return res.json();
}

async function bridgeSetConfig(patch) {
  const res = await fetch(`${BRIDGE}/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
    cache: 'no-store',
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `下载器返回 ${res.status}`);
  return j;
}

/** 打开下载器自己的输出目录 */
async function bridgeOpenFolder() {
  const res = await fetch(`${BRIDGE}/open-folder`, { method: 'POST', cache: 'no-store' });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `下载器返回 ${res.status}`);
  return j;
}

/**
 * 打开音频下载所在的文件夹。
 *
 * 注意：chrome.downloads.showDefaultFolder() 只能打开浏览器的下载**根目录**，
 * 没有「打开指定子目录」的接口。所以先从下载记录里找一个落在该子目录下的文件，
 * 用 show(id) 定位过去；找不到才退回根目录。
 */
/** 取文件所在目录（Windows 反斜杠风格） */
function dirOf(p) {
  const s = String(p || '').replace(/\//g, "\\");
  const i = s.lastIndexOf("\\");
  return i > 0 ? s.slice(0, i) : "";
}

/**
 * 打开音频下载所在的文件夹。
 *
 * 浏览器没有「打开指定文件夹」的接口，所以按可靠性依次：
 *   1) 子目录里有**还在**的文件  → show(id)，不需要任何外部程序
 *   2) 只有**已删除**的记录      → 从 filename 推出绝对路径，交给系统打开
 *   3) 一条记录都没有            → 只能打开下载根目录
 */
async function openAudioFolder() {
  const cfg = await getSettings();
  const dir = safeDir(cfg.subdir);
  const want = "/" + dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") + "/";

  let folder = "";
  let liveId = null;

  try {
    const items = await chrome.downloads.search({
      limit: 1000,
      orderBy: ["-startTime"],
    });
    for (const d of items || []) {
      const f = String(d.filename || "").replace(/\\/g, "/");
      if (f.indexOf(want) < 0) continue;
      if (!folder) folder = dirOf(d.filename);
      if (d.exists !== false) {        // 最近一条还在的文件即可
        liveId = d.id;
        break;
      }
    }
  } catch (e) {
    // 读不到记录就走兜底
  }

  if (liveId != null) {
    chrome.downloads.show(liveId);
    return { ok: true, via: "file" };
  }
  if (folder) {
    // 文件删了但目录还在，让它交给系统打开
    return { ok: true, via: "protocol", folder };
  }

  chrome.downloads.showDefaultFolder();
  return { ok: true, via: "root", dir };
}

// ---------------------------------------------------------------- 元数据
/**
 * 按歌曲 ID 拿权威的歌名/歌手。
 * 页面 DOM 有反爬诱饵、有 iframe、还可能翻页，抓来的名字不可靠；
 * 直接用网易自己的接口查最稳，文件名不会出错。
 */
async function songMeta(id) {
  try {
    const u = `https://music.163.com/api/song/detail?ids=%5B${encodeURIComponent(id)}%5D`;
    const res = await fetch(u, {
      credentials: 'omit',
      headers: { Referer: 'https://music.163.com/' },
      cache: 'no-store',
    });
    const j = await res.json();
    const s = (j.songs || [])[0];
    if (!s) return null;
    const artists = (s.artists || []).map((a) => a.name).filter(Boolean).join('/');
    return { name: s.name || '', artist: artists, album: (s.album || {}).name || '' };
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------- 文件名
// chrome.downloads.download() 的 filename 参数实测会被忽略（会退回 URL 的哈希名），
// 所以改用 onDeterminingFilename 事件来指定——这是唯一保证生效的机制。
const nameByUrl = new Map();

if (chrome.downloads && chrome.downloads.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    let want = nameByUrl.get(item.url) || nameByUrl.get(item.finalUrl);
    if (!want) {
      // 模糊匹配：同一文件的不同 URL 变体（带参数、跳转后）
      for (const [u, n] of nameByUrl) {
        if (item.url && u && (item.url.startsWith(u) || u.startsWith(item.url))) {
          want = n;
          break;
        }
      }
    }
    if (want) {
      nameByUrl.delete(item.url);
      suggest({ filename: want, conflictAction: 'uniquify' });
      return true;
    }
    suggest();
    return true;
  });
}

// ---------------------------------------------------------------- 下载

function safeName(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || '未命名';
}

/** 目录可以分层（用 /），但每一段仍要合法 */
function safeDir(s) {
  const out = String(s || '')
    .replace(/[\\:*?"<>|\r\n\t]/g, '')
    .replace(/\.\./g, '')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .map((x) => String(x || '').replace(/^\.+/, '').trim())
    .filter(Boolean)
    .join('/');
  return out || '音乐下载';
}

/** 下载一个 URL 并强制用给定的文件名 */
async function downloadAs(url, filename) {
  nameByUrl.set(url, filename);
  try {
    const id = await chrome.downloads.download({
      url,
      filename,
      conflictAction: 'uniquify',
      saveAs: false,
    });
    return id;
  } catch (e) {
    nameByUrl.delete(url);
    throw e;
  }
}

async function startDownload({ id, title, artist, kind }) {
  const cfg = await getSettings();
  const r = await resolve(id, cfg.quality, title, artist);
  if (!r) {
    throw new Error('这首歌的音源都不可用（可能已版权下架，或只能匹配到翻唱/伴奏，已拒绝）');
  }

  // 优先用接口返回的权威名字，拿不到才退回页面抓的
  const meta = await songMeta(id);
  const finalTitle = (meta && meta.name) || title || id;
  const finalArtist = (meta && meta.artist) || artist || '';

  const base = safeName(finalArtist ? `${finalArtist} - ${finalTitle}` : finalTitle);
  const dir = safeDir(cfg.subdir);
  const filename = `${dir}/${base}.${r.format}`;

  const downloadId = await downloadAs(r.url, filename);

  let lrcId = null;
  if (cfg.saveLrc) {
    try {
      const lrc = await fetchLyric(id);
      if (lrc.trim()) {
        lrcId = await downloadAs(dataUrl(lrc, 'text/plain;charset=utf-8'),
                                 `${dir}/${base}.lrc`);
      }
    } catch (e) { /* 歌词失败不影响音频 */ }
  }

  return {
    downloadId, lrcId, filename,
    format: r.format, size: r.size, quality: r.quality,
    title: finalTitle, artist: finalArtist,
  };
}

// ---------------------------------------------------------------- 消息路由

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg && msg.type) {
        case 'resolve': {
          const cfg = await getSettings();
          const r = await resolve(msg.id, msg.quality || cfg.quality,
                                  msg.title, msg.artist);
          sendResponse({ ok: !!r, data: r });
          break;
        }
        case 'resolve-many': {
          const cfg = await getSettings();
          const map = {};
          const ids = (msg.ids || []).slice(0, 40);
          // 限一点并发，别把对方打挂
          for (let i = 0; i < ids.length; i += 4) {
            const batch = ids.slice(i, i + 4);
            const got = await Promise.all(
              batch.map((id) =>
                resolve(id, msg.quality || cfg.quality)
                  .then((r) => [id, r && r.url])
                  .catch(() => [id, null])
              )
            );
            got.forEach(([id, url]) => { if (url) map[id] = url; });
          }
          sendResponse({ ok: true, map });
          break;
        }
        case 'download': {
          const out = await startDownload(msg);
          sendResponse({ ok: true, data: out });
          break;
        }
        case 'bridge-ping': {
          const alive = await bridgePing();
          if (alive) {
            // 顺手把用户在设置里指定的目录推过去，保证「改了就会生效」
            try {
              const c = await getSettings();
              if (c.dlOutDir) await bridgeSetConfig({ outputDir: c.dlOutDir });
            } catch (e) { /* 设不上不影响探活 */ }
          }
          sendResponse({ ok: true, data: alive });
          break;
        }
        case 'bridge-job': {
          try {
            sendResponse({ ok: true, data: await bridgeJob(msg) });
          } catch (e) {
            sendResponse({ ok: false, error: friendly(e) });
          }
          break;
        }
        case 'bridge-config': {
          try {
            sendResponse({ ok: true, data: await bridgeConfig() });
          } catch (e) {
            sendResponse({ ok: false, error: friendly(e) });
          }
          break;
        }
        case 'bridge-set-config': {
          try {
            sendResponse({ ok: true, data: await bridgeSetConfig(msg.patch || {}) });
          } catch (e) {
            sendResponse({ ok: false, error: friendly(e) });
          }
          break;
        }
        case 'bridge-open-folder': {
          try {
            sendResponse({ ok: true, data: await bridgeOpenFolder() });
          } catch (e) {
            sendResponse({ ok: false, error: friendly(e) });
          }
          break;
        }
        case 'open-audio-folder': {
          try {
            sendResponse({ ok: true, data: await openAudioFolder() });
          } catch (e) {
            sendResponse({ ok: false, error: friendly(e) });
          }
          break;
        }
        case 'bridge-download': {
          try {
            // 用户在扩展里设的目录优先，先推给下载器再下
            const cfg = await getSettings();
            if (cfg.dlOutDir) {
              try {
                await bridgeSetConfig({ outputDir: cfg.dlOutDir });
              } catch (e) { /* 设不上就算了，别影响下载 */ }
            }
            const out = await bridgeDownload({
              id: msg.id,
              title: msg.title || '',
              artist: msg.artist || '',
            });
            sendResponse({ ok: true, data: out || {} });
          } catch (e) {
            sendResponse({ ok: false, error: friendly(e) });
          }
          break;
        }
        case 'lyric': {
          const lrc = await fetchLyric(msg.id);
          sendResponse({ ok: true, lrc });
          break;
        }
        case 'settings': {
          sendResponse({ ok: true, data: await getSettings() });
          break;
        }
        case 'save-settings': {
          await setSettings(msg.patch || {});
          sendResponse({ ok: true, data: await getSettings() });
          break;
        }
        case 'open-github': {
          chrome.tabs.create({ url: msg.url });
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: friendly(e) });
    }
  })();
  return true;   // 保持消息通道，支持异步响应
});

// 首次安装时把默认设置写进去，方便设置页读取
chrome.runtime.onInstalled.addListener(async () => {
  const cur = await chrome.storage.sync.get(null);
  const merged = Object.assign({}, DEFAULT_SETTINGS, cur);
  // 老版本的默认目录叫「音乐下载」，容易和桌面版的重名混淆，迁移一次
  if (!cur.subdirMigrated) {
    if (!cur.subdir || cur.subdir === '音乐下载') {
      merged.subdir = '网易云插件下载';
    }
    merged.subdirMigrated = true;
  }
  await chrome.storage.sync.set(merged);
});
