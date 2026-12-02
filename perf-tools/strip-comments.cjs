// strip.cjs in.js out.js : remove comments, indentation and blank lines (nothing else: statements keep their own lines)
const fs = require('fs'), acorn = require(process.env.ACORN || './h/node_modules/acorn');
const [, , inp, out] = process.argv; let src = fs.readFileSync(inp, 'utf8');
const com = []; acorn.parse(src, { ecmaVersion: 2022, sourceType: 'script', allowReturnOutsideFunction: true, onComment: (b, t, s, e) => com.push([s, e]) });
let r = '', p = 0; for (const [s, e] of com) { r += src.slice(p, s); p = e; } r += src.slice(p);
r = r.split('\n').map((l) => l.trim()).filter(Boolean).join('\n') + '\n';
// shrink the boilerplate "use strict" + header
const head = "'use strict';\n// PERF-D1 (12-02): on CPU-rasterized canvases repaint only what changed. Readable copy with notes: perf-tools/dirty-redraw.readable.js\n";
r = r.replace(/^'use strict';\n/, head);
acorn.parse(r, { ecmaVersion: 2022, sourceType: 'script', allowReturnOutsideFunction: true });
fs.writeFileSync(out, r); console.log(src.length, '->', r.length);
