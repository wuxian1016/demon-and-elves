'use strict';
// 核对：网页分包里的每个模块和素材，与 client/ 里的原文件逐字节一致。用法：node verify.cjs <client> <网页目录>
const fs = require('fs'), path = require('path'), vm = require('vm');
const [, , CLIENT, SITE] = process.argv;
const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(SITE, fs.readdirSync(SITE).find(f => /^manifest-.*\.js$/.test(f))), 'utf8'), ctx);
const M = ctx.window.R12_MANIFEST, defs = {};
for (const n in M.packs) if (M.packs[n].code) vm.runInNewContext(fs.readFileSync(path.join(SITE, M.packs[n].code), 'utf8'), { R12_BUNDLE: (k, f) => f(...new Array(k + 5).fill(undefined), d => Object.assign(defs, d)) });
const chunks = M.chunks.map(([f, size]) => { const b = fs.readFileSync(path.join(SITE, f)); if (b.length !== size) throw Error('size ' + f); return b; });
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
let same = 0; const bad = [];
for (const abs of walk(CLIENT)) {
  const f = path.relative(CLIENT, abs).split(path.sep).join('/'), src = fs.readFileSync(abs);
  let ok;
  if (f.endsWith('.js')) ok = !!defs[f] && defs[f].toString() === 'function(require,module,exports){' + src.toString('utf8') + '\n}';
  else { const r = M.files[f]; ok = !!r && chunks[r[0]].subarray(r[1], r[1] + r[2]).equals(src); }
  if (ok) same++; else bad.push(f);
}
console.log('一致 ' + same + ' 个，不一致 ' + bad.length + ' 个', bad.slice(0, 10));
process.exit(bad.length ? 1 : 0);
