'use strict';
// R12 网页外壳：在普通浏览器里提供游戏用到的微信接口。游戏代码和素材来自微信客户端，一个字节不改。
// 网址参数：?canvas=cpu 让所有画布走 CPU；?redraw=off 关掉「省电重画」（用来前后对比）。
(function () {
  const M = window.R12_MANIFEST, Q = new URLSearchParams(location.search), CPU = Q.get('canvas') === 'cpu', REDRAW_OFF = Q.get('redraw') === 'off';
  const PREFIX = 'demon-elves-r12:', USER = 'wxfile://usr', LABEL = /^(R12-\w+)-CLAUDE · 单人测试 · 模式待确认/;
  const $ = id => document.getElementById(id), sleep = ms => new Promise(r => setTimeout(r, ms));

  // ---- 加载界面 ----
  let wanted = 0, got = 0, failed = false;
  function show(phase, detail) {
    if (failed) return;
    $('phase').textContent = phase;
    $('detail').textContent = detail || '';
    $('bar').firstChild.style.width = (wanted ? Math.min(100, got / wanted * 100) : 0) + '%';
  }
  function fail(error) {
    if (failed || $('load').hidden) return;
    failed = true;
    $('phase').textContent = '没有加载成功';
    $('detail').textContent = String(error && (error.stack || error.message) || error).slice(0, 400);
    $('retry').hidden = false;
  }
  $('retry').onclick = () => location.reload();

  // ---- 分包下载：按内容命名，下过的存进浏览器缓存 ----
  const CACHE = 'r12-web-packs', blobs = [], jobs = new Map();
  const cache = (() => { try { return self.caches ? caches.open(CACHE).catch(() => null) : Promise.resolve(null); } catch (_) { return Promise.resolve(null); } })();
  async function chunk(id, onBytes) {
    const [file, size] = M.chunks[id], url = new URL(file, location.href).href, store = await cache;
    try { const hit = store && await store.match(url), b = hit && await hit.blob(); if (b && b.size === size) { onBytes(size); blobs[id] = b; return; } } catch (_) {}
    for (let attempt = 0; ; attempt++) {
      let n = 0, timer = 0;
      const ac = new AbortController(), alive = () => { clearTimeout(timer); timer = setTimeout(() => ac.abort(), 20000); };
      try {
        alive();
        const r = await fetch(url, { signal: ac.signal }), parts = [];
        if (!r.ok) throw Error('HTTP ' + r.status + ' ' + file);
        if (r.body && r.body.getReader) {
          const reader = r.body.getReader();
          for (;;) { const { done, value } = await reader.read(); if (done) break; alive(); parts.push(value); n += value.length; onBytes(value.length); }
        } else { const b = await r.arrayBuffer(); parts.push(b); n = b.byteLength; onBytes(n); }
        if (n !== size) throw Error('文件不完整 ' + file);
        blobs[id] = new Blob(parts);
        if (store) store.put(url, new Response(blobs[id])).catch(() => {});
        return;
      } catch (e) {
        onBytes(-n);
        if (attempt >= 3) throw e;
        await sleep(800 * (attempt + 1));
      } finally { clearTimeout(timer); }
    }
  }
  const script = src => new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => { s.remove(); no(Error('代码没有下载成功 ' + src)); }; document.head.appendChild(s); });
  function pack(name) {
    if (jobs.has(name)) return jobs.get(name).done;
    const p = M.packs[name], job = { total: p.chunks.reduce((n, id) => n + M.chunks[id][1], p.codeBytes), bytes: 0, listeners: new Set() };
    const add = n => { job.bytes += n; for (const f of job.listeners) f(job); };
    job.done = (async () => {
      const queue = p.chunks.slice(), work = async () => { while (queue.length) await chunk(queue.shift(), add); };
      const code = async () => { if (!p.code) return; for (let attempt = 0; ; attempt++) { try { await script(p.code); break; } catch (e) { if (attempt >= 3) throw e; await sleep(800 * (attempt + 1)); } } add(p.codeBytes); };
      await Promise.all([code(), work(), work(), work()]);
    })();
    job.done.catch(() => { if (jobs.get(name) === job) jobs.delete(name); }); // 失败后可以再试
    jobs.set(name, job);
    return job.done;
  }
  const packOf = path => { for (const n in M.packs) if (n && path.startsWith(M.packs[n].root)) return n; return ''; };

  // ---- 文件：包内文件从分包里取，用户文件（存档）放内存并存进 IndexedDB ----
  const clean = p => String(p).replace(/^\.?\//, '');
  const enoent = p => Error('no such file or directory ' + p);
  const isUser = p => p === USER || String(p).startsWith(USER + '/');
  const user = new Map(), dirs = new Set([USER]);
  let db = null;
  const openDb = () => new Promise(ok => {
    try {
      const r = indexedDB.open('demon-elves-r12-web', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('files');
      r.onerror = r.onblocked = () => ok();
      r.onsuccess = () => {
        db = r.result;
        const c = db.transaction('files').objectStore('files').openCursor();
        c.onerror = () => ok();
        c.onsuccess = () => { const k = c.result; if (!k) return ok(); user.set(k.key, k.value); k.continue(); };
      };
    } catch (_) { ok(); }
  });
  const persist = (path, bytes) => new Promise((ok, no) => {
    if (!db) return ok();
    try {
      const t = db.transaction('files', 'readwrite'), s = t.objectStore('files');
      if (bytes) s.put(bytes, path); else s.delete(path);
      t.oncomplete = () => ok();
      t.onerror = t.onabort = () => no(t.error || Error('存储空间不足'));
    } catch (e) { no(e); }
  });
  async function open(path) {
    if (isUser(path)) { if (!user.has(path)) throw enoent(path); return new Blob([user.get(path)]); }
    const f = M.files[clean(path)];
    if (!f || f[0] < 0) throw enoent(path);
    await pack(packOf(clean(path)));
    return blobs[f[0]].slice(f[1], f[1] + f[2], M.types[f[3]]);
  }
  const ok = (o, v) => { o.success && o.success(v || {}); o.complete && o.complete(v || {}); };
  const no = (o, e) => { const v = { errMsg: String(e && e.message || e) }; o.fail && o.fail(v); o.complete && o.complete(v); };
  const settle = (o, p) => { p.then(v => ok(o, v), e => no(o, e)); };
  const stats = (size, dir) => ({ size, isDirectory: () => dir, isFile: () => !dir });
  const toBytes = d => (typeof d === 'string' ? new TextEncoder().encode(d) : new Uint8Array(d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d.slice(0)));
  const write = async (path, bytes) => { if (!isUser(path)) throw Error('包内路径禁止写入'); await persist(path, bytes); user.set(path, bytes); };
  const files = {
    mkdirSync(p) { dirs.add(p); },
    statSync(p) {
      if (isUser(p)) { if (user.has(p)) return stats(user.get(p).length, false); if (dirs.has(p)) return stats(0, true); throw enoent(p); }
      const f = M.files[clean(p)];
      if (!f) throw enoent(p);
      return stats(f[2], false);
    },
    stat(o) { settle(o, (async () => ({ stats: files.statSync(o.path) }))()); },
    readFile(o) {
      settle(o, (async () => {
        let b = await open(o.filePath);
        if (o.position || o.length !== undefined) { const s = o.position || 0; b = b.slice(s, o.length === undefined ? b.size : s + o.length); }
        const data = await b.arrayBuffer();
        return { data: o.encoding ? new TextDecoder().decode(data) : data };
      })());
    },
    writeFile(o) { settle(o, write(o.filePath, toBytes(o.data))); },
    appendFile(o) { settle(o, (async () => { const a = user.get(o.filePath) || new Uint8Array(0), b = toBytes(o.data), c = new Uint8Array(a.length + b.length); c.set(a); c.set(b, a.length); await write(o.filePath, c); })()); },
    copyFile(o) { settle(o, (async () => { await write(o.destPath, new Uint8Array(await (await open(o.srcPath)).arrayBuffer())); })()); },
    unlink(o) { settle(o, (async () => { if (!user.delete(o.filePath)) throw enoent(o.filePath); await persist(o.filePath, null); })()); },
    readdir(o) { settle(o, (async () => { const pre = o.dirPath + '/', out = new Set(); for (const k of [...user.keys(), ...dirs]) if (k.startsWith(pre)) out.add(k.slice(pre.length).split('/')[0]); return { files: [...out] }; })()); },
  };

  // ---- 小数据：localStorage，存不下时退回内存 ----
  const memory = new Map();
  const getKey = k => { if (memory.has(k)) return JSON.parse(memory.get(k)); try { const s = localStorage.getItem(PREFIX + k); return s === null ? '' : JSON.parse(s); } catch (_) { return ''; } };
  const putKey = (k, v) => { const s = JSON.stringify(v); try { localStorage.setItem(PREFIX + k, s); memory.delete(k); } catch (_) { memory.set(k, s); } };
  const delKey = k => { memory.delete(k); try { localStorage.removeItem(PREFIX + k); } catch (_) {} };

  // ---- 窗口、设备 ----
  const pad = document.createElement('div');
  pad.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)';
  document.body.appendChild(pad);
  function windowInfo() {
    const s = getComputedStyle(pad), px = v => parseFloat(v) || 0, w = innerWidth, h = innerHeight;
    return { windowWidth: w, windowHeight: h, screenWidth: w, screenHeight: h, pixelRatio: devicePixelRatio || 1, safeArea: { left: px(s.paddingLeft), top: px(s.paddingTop), right: w - px(s.paddingRight), bottom: h - px(s.paddingBottom) } };
  }
  const ua = navigator.userAgent, ipad = /iPad/.test(ua) || /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  const device = /Android|HarmonyOS/i.test(ua) ? { platform: 'android', model: 'Android 浏览器' } : /iPhone|iPod/.test(ua) ? { platform: 'ios', model: 'iPhone 浏览器' } : ipad ? { platform: 'ios', model: 'iPad 浏览器' } : { platform: /Windows/.test(ua) ? 'windows' : 'mac', model: '电脑浏览器' };
  const app = { SDKVersion: 'web', version: 'web' };

  // ---- 画布、图片、声音 ----
  let main = null;
  const fit = () => { if (main) { main.style.width = innerWidth + 'px'; main.style.height = innerHeight + 'px'; } };
  function createCanvas() {
    const c = document.createElement('canvas');
    c.width = innerWidth; c.height = innerHeight;
    if (CPU) { const native = c.getContext; c.getContext = (type, o) => native.call(c, type, type === '2d' ? { ...o, willReadFrequently: true } : o); }
    if (!main) { main = c; c.id = 'game'; fit(); document.body.insertBefore(c, document.body.firstChild); bindInput(c); }
    return c;
  }
  const nativeSrc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  function createImage() {
    const img = new Image();
    let name = '', url = '', serial = 0;
    const drop = () => { if (url) { URL.revokeObjectURL(url); url = ''; } };
    img.addEventListener('load', drop);
    img.addEventListener('error', drop);
    Object.defineProperty(img, 'src', {
      configurable: true, get: () => name,
      set(v) {
        const my = ++serial;
        name = v || '';
        drop();
        if (!name) { img.removeAttribute('src'); return; } // 释放解码后的图，不触发 onerror
        if (/^(data|blob):/.test(name)) { nativeSrc.set.call(img, name); return; }
        open(name).then(b => { if (my !== serial) return; url = URL.createObjectURL(b); nativeSrc.set.call(img, url); }, e => { if (my === serial && img.onerror) img.onerror({ errMsg: e.message }); });
      },
    });
    return img;
  }
  const audios = [];
  function createWebAudioContext() {
    const ctx = new (window.AudioContext || window.webkitAudioContext)(), suspend = ctx.suspend.bind(ctx), resume = ctx.resume.bind(ctx);
    let want = true;
    ctx.suspend = () => { want = false; return suspend(); };
    ctx.resume = () => { want = true; return resume(); };
    audios.push(() => { if (want && ctx.state !== 'running' && ctx.state !== 'closed') resume().catch(() => {}); });
    return ctx;
  }
  // 浏览器要求在手势里才能出声
  for (const n of ['touchend', 'mouseup', 'keydown']) addEventListener(n, () => { for (const f of audios) f(); }, true);

  // ---- 触摸 ----
  const events = new Map();
  const emit = (n, v) => { for (const f of events.get(n) || []) f(v); };
  function bindInput(c) {
    const point = t => ({ identifier: t.identifier, clientX: t.clientX, clientY: t.clientY, pageX: t.pageX, pageY: t.pageY, x: t.clientX, y: t.clientY, force: t.force || 0 });
    for (const [dom, name] of [['touchstart', 'TouchStart'], ['touchmove', 'TouchMove'], ['touchend', 'TouchEnd'], ['touchcancel', 'TouchCancel']])
      c.addEventListener(dom, e => { e.preventDefault(); emit(name, { touches: Array.from(e.touches, point), changedTouches: Array.from(e.changedTouches, point), timeStamp: e.timeStamp }); }, { passive: false });
    let down = false;
    const mouse = (name, e, held) => { const t = { identifier: 0, clientX: e.clientX, clientY: e.clientY, pageX: e.pageX, pageY: e.pageY, x: e.clientX, y: e.clientY, force: 0 }; emit(name, { touches: held ? [t] : [], changedTouches: [t], timeStamp: e.timeStamp }); };
    c.addEventListener('mousedown', e => { if (e.button) return; down = true; mouse('TouchStart', e, true); });
    addEventListener('mousemove', e => { if (down) mouse('TouchMove', e, true); });
    addEventListener('mouseup', e => { if (!down) return; down = false; mouse('TouchEnd', e, false); });
    for (const n of ['gesturestart', 'contextmenu']) document.addEventListener(n, e => e.preventDefault());
  }

  // ---- 弹窗 ----
  function box(build) { const mask = document.createElement('div'), b = document.createElement('div'); mask.className = 'r12mask'; b.className = 'r12box'; mask.appendChild(b); build(b, () => mask.remove()); document.body.appendChild(mask); }
  const button = (text, f) => { const b = document.createElement('button'); b.className = 'r12'; b.textContent = text; b.onclick = f; return b; };
  function showModal(o) {
    box((b, close) => {
      const h = document.createElement('b'), p = document.createElement('p'), row = document.createElement('div');
      h.textContent = o.title || ''; p.textContent = o.content || ''; row.className = 'r12row';
      if (o.showCancel !== false) row.appendChild(button(o.cancelText || '取消', () => { close(); ok(o, { confirm: false, cancel: true }); }));
      row.appendChild(button(o.confirmText || '确定', () => { close(); ok(o, { confirm: true, cancel: false }); }));
      b.append(h, p, row);
    });
  }
  function showActionSheet(o) {
    box((b, close) => {
      const row = document.createElement('div');
      row.className = 'r12row col';
      (o.itemList || []).forEach((t, i) => row.appendChild(button(t, () => { close(); ok(o, { tapIndex: i }); })));
      row.appendChild(button('取消', () => { close(); no(o, 'showActionSheet:fail cancel'); }));
      b.appendChild(row);
    });
  }
  let toast = null;
  const hideToast = () => { if (toast) { toast.remove(); toast = null; } };
  function showToast(o) { hideToast(); const t = toast = document.createElement('div'); t.className = 'r12toast'; t.textContent = o.title || ''; document.body.appendChild(t); setTimeout(() => { if (toast === t) hideToast(); }, o.duration || 1500); ok(o); }

  // ---- wx ----
  const refuse = n => o => { no(o || {}, '网页测试版没有这个微信功能：' + n); return { onOpen() {}, onMessage() {}, onError() {}, onClose() {}, send() {}, close() {}, abort() {}, onProgressUpdate() {} }; };
  const wx = {
    env: { USER_DATA_PATH: USER },
    getFileSystemManager: () => files,
    getStorageSync: getKey, setStorageSync: putKey, removeStorageSync: delKey,
    getStorage: o => ok(o, { data: getKey(o.key) }),
    setStorage: o => { putKey(o.key, o.data); ok(o); },
    removeStorage: o => { delKey(o.key); ok(o); },
    getWindowInfo: windowInfo, getDeviceInfo: () => ({ ...device }), getAppBaseInfo: () => ({ ...app }), getSystemInfoSync: () => ({ ...windowInfo(), ...device, ...app }),
    getAccountInfoSync: () => ({ miniProgram: { appId: M.appid } }),
    getLaunchOptionsSync: () => ({ scene: 0, query: {} }),
    canIUse: () => false,
    createCanvas, createImage,
    showModal, showActionSheet, showToast, hideToast, showLoading: o => showToast({ title: o && o.title, duration: 60000 }), hideLoading: hideToast,
    setClipboardData: o => settle(o, Promise.resolve().then(() => navigator.clipboard.writeText(String(o.data)))),
    restartMiniProgram: () => location.reload(),
    setPreferredFramesPerSecond() {},
    request: refuse('request'), downloadFile: refuse('downloadFile'), uploadFile: refuse('uploadFile'), connectSocket: refuse('connectSocket'), login: refuse('login'),
    loadSubpackage(o) {
      const done = M.packs[o.name] ? pack(o.name) : Promise.reject(Error('unknown package ' + o.name)), job = jobs.get(o.name);
      let listener = null;
      done.then(() => { run(M.packs[o.name].root + 'game.js'); }).then(() => ok(o), e => no(o, e)).finally(() => { if (listener && job) job.listeners.delete(listener); });
      return { onProgressUpdate(f) { if (!job) return; listener = j => f({ progress: Math.floor(j.bytes / j.total * 100), totalBytesWritten: j.bytes, totalBytesExpectedToWrite: j.total }); job.listeners.add(listener); } };
    },
  };
  if (window.AudioContext || window.webkitAudioContext) wx.createWebAudioContext = createWebAudioContext;
  for (const n of ['Hide', 'Show', 'MemoryWarning', 'Error', 'UnhandledRejection', 'TouchStart', 'TouchMove', 'TouchEnd', 'TouchCancel', 'WindowResize', 'DeviceOrientationChange', 'AudioInterruptionBegin', 'AudioInterruptionEnd']) {
    wx['on' + n] = f => { events.set(n, [...(events.get(n) || []), f]); };
    wx['off' + n] = f => { events.set(n, (events.get(n) || []).filter(x => x !== f)); };
  }
  let hidden = false;
  const lifecycle = h => { if (h === hidden) return; hidden = h; emit(h ? 'Hide' : 'Show', {}); };
  document.addEventListener('visibilitychange', () => lifecycle(document.hidden));
  addEventListener('pagehide', () => lifecycle(true));
  addEventListener('pageshow', () => lifecycle(document.hidden));
  const resized = () => { fit(); emit('WindowResize', { size: { windowWidth: innerWidth, windowHeight: innerHeight } }); };
  addEventListener('resize', resized);
  addEventListener('orientationchange', () => setTimeout(resized, 250));
  addEventListener('error', e => { const x = e.error || e.message; if (!x) return; fail(x); emit('Error', x); });
  addEventListener('unhandledrejection', e => { fail(e.reason); emit('UnhandledRejection', { reason: e.reason }); });

  // ---- 模块 ----
  const G = { wx, console }, defs = Object.create(null), modules = new Map();
  G.GameGlobal = G.globalThis = G;
  const raf = f => window.requestAnimationFrame(f), caf = id => window.cancelAnimationFrame(id);
  window.R12_BUNDLE = (shadow, f) => f(...new Array(shadow).fill(undefined), G, G, wx, raf, caf, d => Object.assign(defs, d));
  const norm = p => { const out = []; for (const s of p.split('/')) { if (s === '..') out.pop(); else if (s && s !== '.') out.push(s); } return out.join('/'); };
  function run(path) {
    const key = norm(path), hit = modules.get(key);
    if (hit) return hit.exports;
    if (!defs[key]) throw Error('module not found: ' + key);
    const m = { exports: {} }, dir = key.slice(0, key.lastIndexOf('/') + 1);
    modules.set(key, m);
    defs[key].call(undefined, n => { const p = norm(dir + n); return run(/\.[a-z0-9]+$/i.test(p.slice(p.lastIndexOf('/') + 1)) && defs[p] ? p : p + '.js'); }, m, m.exports);
    if (key === 'runtime.js') {
      const rt = m.exports.runtime, text = rt.nativeText;
      const label = v => { v = v.replace(LABEL, '$1 网页测试版'); return REDRAW_OFF ? v.replace('关(不支持)', '关(手动)') : v; };
      rt.nativeText = v => text(typeof v === 'string' && v.startsWith('R12-') ? label(v) : v); // 首页标签写明是网页
      if (REDRAW_OFF) m.exports.window.dirtyRedrawOffBN = true;
      window.r12Web = { build: M.build, env: m.exports, get game() { return m.exports.window.game; } }; // 调试用
    }
    return m.exports;
  }

  // ---- 启动：先下主包和首页分包，再进游戏；其余分包在后台接着下 ----
  (async () => {
    const first = ['', 'art163'];
    await openDb();
    const loads = first.map(n => { const p = pack(n), j = jobs.get(n); wanted += j.total; j.listeners.add(() => { got = first.reduce((s, k) => s + (jobs.get(k) ? jobs.get(k).bytes : 0), 0); show('正在下载游戏文件', (got / 1e6).toFixed(1) + ' / ' + (wanted / 1e6).toFixed(1) + ' MB'); }); return p; });
    await Promise.all(loads);
    show('正在启动…');
    run('game.js');
    $('load').hidden = true;
    for (const n in M.packs) if (!first.includes(n)) await pack(n).catch(() => {});
    const store = await cache, keep = new Set(M.chunks.map(c => new URL(c[0], location.href).href));
    if (store) for (const r of await store.keys()) if (!keep.has(r.url)) await store.delete(r); // 清掉旧版本的分包
  })().catch(fail);
})();
