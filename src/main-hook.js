/* ============================================================================
 * main-hook.js —— 注入页面的「主世界」脚本
 *
 * 职责：拦截网易云网页版的接口响应，做两件事
 *   1) need/login/forplay  → 改成「不需要登录」，让播放流程继续往下走
 *   2) player/url          → 把 url 为 null 的曲目替换成我们从 Meting 取到的直链
 *
 * 为什么缓存要提前预热：XHR 的 responseText 是**同步 getter**，里面没法 await
 * 一个网络请求。所以让「隔离世界」的 content.js 提前把 URL 解析好，通过
 * postMessage 推过来，这里只做同步查表。
 * ==========================================================================*/
(function () {
  'use strict';

  const TAG = '__NTM__';

  // id(string) -> url
  const urlCache = new Map();
  // 已经请求过解析的 id，避免重复打接口
  const requested = new Set();

  const state = {
    enabled: true,
    bypassLoginGate: true,
    seen: 0,
    patched: 0,
    lastIds: [],
  };
  window.__NTM_STATE = state;

  function post(msg) {
    try {
      window.postMessage(Object.assign({ [TAG]: true }, msg), location.origin);
    } catch (e) { /* 忽略 */ }
  }

  function askForUrls(ids) {
    const need = ids
      .map(String)
      .filter((id) => id && !urlCache.has(id) && !requested.has(id));
    if (!need.length) return;
    need.forEach((id) => requested.add(id));
    post({ type: 'need-urls', ids: need });
  }

  // ---------------------------------------------------------------- 收缓存
  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d[TAG] !== true) return;
    if (d.type === 'urls' && d.map) {
      Object.keys(d.map).forEach((id) => {
        const u = d.map[id];
        if (u) urlCache.set(String(id), u);
      });
    } else if (d.type === 'config') {
      if (typeof d.enabled === 'boolean') state.enabled = d.enabled;
      if (typeof d.bypassLoginGate === 'boolean') state.bypassLoginGate = d.bypassLoginGate;
    } else if (d.type === 'get-state') {
      post({
        type: 'state',
        enabled: state.enabled,
        patched: state.patched,
        seen: state.seen,
        cached: urlCache.size,
      });
    }
  });

  // ---------------------------------------------------------------- 工具
  function normUrl(u) {
    return String(u || '');
  }

  function isLoginGate(u) {
    return u.indexOf('need/login/forplay') >= 0;
  }

  function isPlayerUrl(u) {
    return (
      u.indexOf('player/url') >= 0 ||
      u.indexOf('enhance/player/url') >= 0
    );
  }

  function isSongList(u) {
    if (u.indexOf('song/lyric') >= 0) return false;   // 歌词不算
    return (
      u.indexOf('song/detail') >= 0 ||
      u.indexOf('playlist/track/all') >= 0 ||
      u.indexOf('playlist/detail') >= 0 ||
      u.indexOf('/album/') >= 0 ||
      u.indexOf('search/get') >= 0
    );
  }

  /** 从一个响应体里尽量挖出歌曲 id */
  function harvestIds(obj) {
    const ids = [];
    const walk = (o, depth) => {
      if (!o || depth > 8) return;
      if (Array.isArray(o)) {
        o.forEach((x) => walk(x, depth + 1));
        return;
      }
      if (typeof o !== 'object') return;
      // 常见字段名
      if (o.id != null && (o.name || o.song || o.ar || o.artists || o.al || o.album)) {
        ids.push(String(o.id));
      }
      for (const k in o) {
        if (k === 'id') continue;
        const v = o[k];
        if (v && typeof v === 'object') walk(v, depth + 1);
      }
    };
    walk(obj, 0);
    return ids;
  }

  /** 核心：改写播放地址响应 */
  function patchPlayerUrl(text) {
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      return text;
    }
    if (!j || !Array.isArray(j.data)) return text;

    let changed = false;
    const missing = [];
    for (const item of j.data) {
      if (!item) continue;
      const id = String(item.id);
      if (item.url) continue;                 // 本来就有地址，不动
      const cached = urlCache.get(id);
      if (cached) {
        item.url = cached;
        item.code = 200;
        item.freeTrialInfo = null;
        item.fee = 0;
        item.payed = 0;
        item.flag = 0;
        if (!item.br) item.br = 999000;
        changed = true;
        state.patched++;
      } else {
        missing.push(id);
      }
    }
    if (missing.length) askForUrls(missing);
    if (changed) {
      // 顺手让整个响应看起来是成功的
      if (!j.code) j.code = 200;
    }
    return changed ? JSON.stringify(j) : text;
  }

  // ---------------------------------------------------------------- XHR 钩子
  const XHR = window.XMLHttpRequest;
  if (!XHR) return;

  const origOpen = XHR.prototype.open;
  const origSend = XHR.prototype.send;
  const descText = Object.getOwnPropertyDescriptor(XHR.prototype, 'responseText');
  const descResp = Object.getOwnPropertyDescriptor(XHR.prototype, 'response');

  XHR.prototype.open = function (method, url) {
    try {
      this.__ntmUrl = normUrl(url);
    } catch (e) { /* 忽略 */ }
    return origOpen.apply(this, arguments);
  };

  function handleShipped(xhr) {
    const u = xhr.__ntmUrl || '';
    if (!u) return;
    // 从请求体里捞 id，顺便预热
    try {
      const body = xhr.__ntmBody;
      if (body && isPlayerUrl(u)) {
        const m = String(body).match(/ids=(%5B[^&]*|\[[^&]*\])/);
        if (m) {
          const raw = decodeURIComponent(m[1]);
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) askForUrls(arr.map(String));
        }
      }
      if (body && isSongList(u)) {
        const n = String(body).length;
        if (n > 0 && n < 4000) {
          // 有些接口的 ids 就在请求体里
          const m2 = String(body).match(/(?:ids|id)\s*=\s*(%5B[^&]+|\[[^&]+)|\"(?:ids)\"\s*:\s*(\[[^\]]+\])/);
          if (m2) {
            const raw = decodeURIComponent(m2[1] || m2[2] || '');
            try {
              const arr = JSON.parse(raw);
              if (Array.isArray(arr)) askForUrls(arr.map((x) => (typeof x === 'object' ? x.id : x)).map(String));
            } catch (e) { /* 忽略 */ }
          }
        }
      }
    } catch (e) { /* 忽略 */ }
  }

  XHR.prototype.send = function (body) {
    try {
      this.__ntmBody = typeof body === 'string' ? body : '';
      handleShipped(this);
    } catch (e) { /* 忽略 */ }
    return origSend.apply(this, arguments);
  };

  if (descText && descText.get) {
    Object.defineProperty(XHR.prototype, 'responseText', {
      configurable: true,
      enumerable: descText.enumerable,
      get: function () {
        let raw;
        try {
          raw = descText.get.call(this);
        } catch (e) {
          return '';
        }
        try {
          if (!state.enabled || this.readyState !== 4) return raw;
          const u = this.__ntmUrl || '';
          if (isLoginGate(u) && state.bypassLoginGate) {
            return JSON.stringify({ code: 200, isNeedLogin: false });
          }
          if (isPlayerUrl(u)) return patchPlayerUrl(raw);
          if (isSongList(u)) {
            // 顺手预热这个列表里所有歌
            try {
              const j = JSON.parse(raw);
              const ids = harvestIds(j);
              if (ids.length) {
                state.seen += ids.length;
                askForUrls(ids.slice(0, 60));
              }
            } catch (e) { /* 忽略 */ }
          }
        } catch (e) { /* 任何异常都不能影响页面 */ }
        return raw;
      },
      set: function (v) {
        // 页面自己一般不写它，写了就交回原 setter（如果有）
        if (descText.set) descText.set.call(this, v);
      },
    });
  }

  if (descResp && descResp.get) {
    Object.defineProperty(XHR.prototype, 'response', {
      configurable: true,
      enumerable: descResp.enumerable,
      get: function () {
        let raw;
        try {
          raw = descResp.get.call(this);
        } catch (e) {
          return null;
        }
        try {
          if (!state.enabled || this.readyState !== 4) return raw;
          const u = this.__ntmUrl || '';
          if (this.responseType === 'json' && (isPlayerUrl(u) || isLoginGate(u))) {
            const txt = this.responseText;      // 已经过上面的改写
            try {
              return JSON.parse(txt);
            } catch (e) {
              return raw;
            }
          }
        } catch (e) { /* 忽略 */ }
        return raw;
      },
      set: function (v) {
        if (descResp.set) descResp.set.call(this, v);
      },
    });
  }

  // ---------------------------------------------------------------- fetch 钩子
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (input) {
      const u = typeof input === 'string' ? input : (input && input.url) || '';
      return origFetch.apply(this, arguments).then((res) => {
        try {
          if (!state.enabled) return res;
          if (isLoginGate(u) && state.bypassLoginGate) {
            return new Response(JSON.stringify({ code: 200, isNeedLogin: false }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (isPlayerUrl(u)) {
            const clone = res.clone();
            return clone.text().then((txt) => {
              const out = patchPlayerUrl(txt);
              return new Response(out, {
                status: res.status,
                statusText: res.statusText,
                headers: res.headers,
              });
            }).catch(() => res);
          }
          if (isSongList(u)) {
            const clone = res.clone();
            clone.json().then((j) => {
              const ids = harvestIds(j);
              if (ids.length) {
                state.seen += ids.length;
                askForUrls(ids.slice(0, 60));
              }
            }).catch(() => {});
          }
        } catch (e) { /* 忽略 */ }
        return res;
      });
    };
  }

  // ---------------------------------------------------------------- 从 URL 预热
  function warmFromLocation() {
    try {
      const hash = location.hash || '';
      const search = location.search || '';
      const path = location.pathname || '';
      let id = null;
      let m = hash.match(/song\?id=(\d+)/) || hash.match(/\/song\/(\d+)/);
      if (m) id = m[1];
      // iframe 里是真实路径 /song?id=xxx，不是 hash
      if (!id && /\/song(\/|$)/.test(path)) {
        m = search.match(/[?&]id=(\d+)/) || path.match(/\/song\/(\d+)/);
        if (m) id = m[1];
      }
      if (id) {
        state.lastIds = [id];
        askForUrls([id]);
      }
    } catch (e) { /* 忽略 */ }
  }
  warmFromLocation();
  window.addEventListener('hashchange', warmFromLocation);
  window.addEventListener('popstate', warmFromLocation);

  post({ type: 'hook-ready' });
})();
