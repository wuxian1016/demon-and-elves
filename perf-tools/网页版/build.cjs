'use strict';
// 把 R12 微信客户端（client/，一个字节不改）打成可以放到网页上的几个分包。
// 用法：node build.cjs <client 目录> <输出目录>
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const [, , CLIENT, OUT] = process.argv;
if (!CLIENT || !OUT) throw Error('usage: node build.cjs <client> <out>');
const HERE = __dirname, CHUNK = 3 * 1024 * 1024;
// 微信小游戏里没有这些浏览器全局变量；在分包里全部遮成 undefined，让代码走和微信里一样的分支
const SHADOW = ['window', 'document', 'self', 'navigator', 'location', 'performance', 'localStorage', 'sessionStorage', 'indexedDB', 'fetch', 'XMLHttpRequest', 'Image', 'HTMLCanvasElement', 'OffscreenCanvas', 'createImageBitmap', 'setInterval', 'clearInterval', 'queueMicrotask', 'TextDecoder', 'TextEncoder', 'URL', 'Blob', 'atob', 'btoa', 'structuredClone', 'devicePixelRatio', 'innerWidth', 'innerHeight', 'addEventListener', 'removeEventListener', 'postMessage', 'screen', 'crypto', 'frames', 'parent', 'top', 'opener', 'alert', 'origin', 'history', 'getComputedStyle', 'matchMedia', 'DOMMatrix', 'Path2D', 'ImageData', 'Worker', 'MessageChannel', 'FileReader'];
const HOST = ['globalThis', 'GameGlobal', 'wx', 'requestAnimationFrame', 'cancelAnimationFrame'];
const hash = b => crypto.createHash('sha256').update(b).digest('hex').slice(0, 12);
const walk = d => fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
function mime(b) {
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}
const game = JSON.parse(fs.readFileSync(path.join(CLIENT, 'game.json'), 'utf8'));
const packs = [{ name: '', root: '' }, ...game.subpackages.map(p => ({ name: p.name, root: p.root }))];
const owner = f => packs.slice(1).find(p => f.startsWith(p.root)) || packs[0];
for (const p of packs) { p.js = []; p.data = []; }
const all = walk(CLIENT).map(f => path.relative(CLIENT, f).split(path.sep).join('/'));
for (const f of all) (f.endsWith('.js') ? owner(f).js : owner(f).data).push(f);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'p'), { recursive: true });
const emit = (dir, stem, ext, buf) => { const n = dir + stem + '-' + hash(buf) + ext; fs.writeFileSync(path.join(OUT, n), buf); return n; };
const VERSION = /R12-\w+(?=-CLAUDE)/.exec(fs.readFileSync(path.join(CLIENT, 'single-player-build.js'), 'utf8'))[0];
const M = { version: VERSION, build: JSON.parse(fs.readFileSync(path.join(CLIENT, 'release.json'), 'utf8')).diagnosticBuild, appid: JSON.parse(fs.readFileSync(path.join(CLIENT, 'project.config.json'), 'utf8')).appid, types: ['', 'image/png', 'image/jpeg', 'image/webp'], packs: {}, chunks: [], files: {} };
for (const p of packs) {
  const stem = p.name || 'main', entry = M.packs[p.name] = { root: p.root, code: null, codeBytes: 0, chunks: [] };
  if (p.js.length) {
    const body = p.js.map(f => JSON.stringify(f) + ':function(require,module,exports){' + fs.readFileSync(path.join(CLIENT, f), 'utf8') + '\n}').join(',\n');
    const src = 'R12_BUNDLE(' + SHADOW.length + ',function(' + [...SHADOW, ...HOST, 'DEFINE'].join(',') + '){DEFINE({\n' + body + '\n});});\n';
    new Function(src); // 语法检查
    entry.codeBytes = Buffer.byteLength(src);
    entry.code = emit('p/', stem, '.js', Buffer.from(src));
  }
  let parts = [], size = 0;
  const flush = () => { if (!parts.length) return; const b = Buffer.concat(parts); entry.chunks.push(M.chunks.push([emit('p/', stem + entry.chunks.length, '.bin', b), b.length]) - 1); parts = []; size = 0; };
  for (const f of p.data) {
    const b = fs.readFileSync(path.join(CLIENT, f));
    if (size && size + b.length > CHUNK) flush();
    M.files[f] = [M.chunks.length, size, b.length, M.types.indexOf(mime(b))];
    parts.push(b); size += b.length;
  }
  flush();
}
// 代码文件的大小（statSync 要能查到）
for (const f of all) if (f.endsWith('.js')) M.files[f] = [-1, 0, fs.statSync(path.join(CLIENT, f)).size, 0];
const man = emit('', 'manifest', '.js', Buffer.from('window.R12_MANIFEST=' + JSON.stringify(M) + ';\n'));
const host = emit('', 'host', '.js', fs.readFileSync(path.join(HERE, 'host.js')));
fs.writeFileSync(path.join(OUT, 'index.html'), fs.readFileSync(path.join(HERE, 'index.html'), 'utf8').replace('%MANIFEST%', man).replace('%HOST%', host).replace(/%VERSION%/g, VERSION));
const bytes = walk(OUT).reduce((n, f) => n + fs.statSync(f).size, 0);
console.log(all.length + ' 个客户端文件 → ' + walk(OUT).length + ' 个网页文件，' + (bytes / 1e6).toFixed(1) + ' MB');
