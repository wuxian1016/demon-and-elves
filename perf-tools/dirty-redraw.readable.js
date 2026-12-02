'use strict';
// PERF-D1 (2026-12-02): on a CPU-rasterized canvas, repaint only the parts of the screen that changed.
//
// The game redraws its whole 2D canvas 60 times a second although, with a still camera, a few percent of the pixels change.
// While a frame is being drawn, this layer records the calls on the main context instead of executing them. At the end of the
// frame the list is compared with the previous frame's list; only the 32-px cells touched by calls that differ are repainted, by
// replaying, in order and clipped to those cells, every call that touches them. Pixels elsewhere keep what the previous
// frame painted, which is exactly what a full redraw would have produced. Anything that cannot be represented safely is painted
// immediately and completely, like before. No game logic or drawing code changes.
//
// Measured (Mac WebKit, CPU canvas): pixel-identical to a full redraw in every tested scene. Not exact on a GPU canvas
// (CoreGraphics crops geometry and texture coordinates at the clip there), so it is enabled only when the T1 probe found a CPU canvas.
//
// Design notes
//  - Transforms are replayed as the original steps from identity, never as one composed matrix: paths built under a different
//    matrix object, or re-set with the same numbers, antialias differently by one level.
//  - The clip region's bounding box always spans the whole canvas (two opposite corner cells are always repainted): CoreGraphics
//    cuts path geometry at the clip's bounds, and an edge cut there antialiases slightly differently.
//  - A fill or stroke with a gradient or pattern is bit-exact when the region contains the whole call, so a region that touches one is
//    grown to contain it. Calls that are not exact at all (a user clip that cuts the call, gradient text, shadows) make the frame
//    repaint in full when they touch a changed cell.
//  - Every 120th recorded frame, and the first after any pause, is painted in full, so nothing wrong can stay on screen for long.

const CELL0 = 32, MAX_RECTS = 160, FULL_FRACTION = 0.55, HEAL_FRAMES = 120, PAUSE_MS = 250;
const SKIP = 0, PART = 1, FULL = 2, DYNAMIC = 3; // how a frame was finished; DYNAMIC = a full repaint because too much changed
const abs = Math.abs, min = Math.min, max = Math.max, floor = Math.floor, ceil = Math.ceil;
const NEED = 'save restore translate scale rotate transform setTransform beginPath closePath moveTo lineTo quadraticCurveTo bezierCurveTo arc arcTo rect clip fill stroke fillRect strokeRect clearRect drawImage fillText strokeText measureText setLineDash getLineDash getTransform'.split(' ');
const NEEDP = 'fillStyle strokeStyle globalAlpha globalCompositeOperation lineWidth font'.split(' ');
const ALLP = 'fillStyle strokeStyle lineWidth lineCap lineJoin miterLimit lineDashOffset globalAlpha globalCompositeOperation shadowColor shadowBlur shadowOffsetX shadowOffsetY font textAlign textBaseline direction imageSmoothingEnabled imageSmoothingQuality filter letterSpacing wordSpacing fontKerning fontStretch fontVariantCaps textRendering'.split(' ');
const PATHS = 'moveTo lineTo quadraticCurveTo bezierCurveTo arc rect closePath arcTo ellipse roundRect'.split(' ');
const SAFE_GCO = { 'source-over': 1, lighter: 1, multiply: 1, screen: 1, overlay: 1, darken: 1, lighten: 1, 'color-dodge': 1, 'color-burn': 1, 'hard-light': 1, 'soft-light': 1, difference: 1, exclusion: 1 };

function createCore(rc, mk, opts) {
  opts = opts || {};
  const CELL = opts.cell || CELL0;
  const canvas = rc.canvas, P = Object.getPrototypeOf(rc), N = {}, D = {};
  for (const n of Object.getOwnPropertyNames(P)) {
    const d = Object.getOwnPropertyDescriptor(P, n);
    if (d && typeof d.value === 'function') N[n] = d.value;
    else if (d && d.get && d.set) D[n] = d;
  }
  for (const n of NEED) if (typeof N[n] !== 'function') throw Error('no ' + n);
  for (const p of NEEDP) if (!D[p]) throw Error('no ' + p);
  const PROPS = ALLP.filter((p) => D[p]);

  // ---- source canvas versions ----------------------------------------------------------------------------------------
  const ver = new WeakMap(), known = new WeakMap(), protos = new Set([P]);
  const bump = (cv) => ver.set(cv, (ver.get(cv) || 0) + 1);
  function srcVersion(img) { // canvases change; images are treated as immutable once drawable. NaN = unknown kind, never equal
    if (!img || typeof img.getContext !== 'function') return 0;
    let t = known.get(img);
    if (t === undefined) { let c = null; try { c = img.getContext('2d'); } catch (e) { } known.set(img, t = !!c && protos.has(Object.getPrototypeOf(c))); }
    return t ? ver.get(img) || 0 : NaN;
  }

  // ---- shadow state (immutable once shared) -----------------------------------------------------------------------------
  // m: matrix numbers for bounding boxes only. ch: the transform steps {op,a,up,d}; clip: {cmds,rule,up}
  const sc = mk(1, 1).getContext('2d'); // scratch context: normalises values, measures text, composes matrices
  const IDENT = [1, 0, 0, 1, 0, 0], slice = (x) => Array.prototype.slice.call(x);
  let cur = null, owned = false, stack = [];
  const mut = () => { if (!owned) { cur = Object.assign({}, cur); owned = true; } return cur; };
  function fresh() {
    const m = N.getTransform.call(rc), a = [m.a, m.b, m.c, m.d, m.e, m.f], s = { m: a, ch: { op: 'S', a, up: null, d: 1 }, dash: N.getLineDash.call(rc), clip: null };
    for (const p of PROPS) s[p] = D[p].get.call(rc);
    return s;
  }
  const cache = {};
  function norm(p, v) { // the value the engine would report after setting v, given the current value
    if (v !== null && typeof v === 'object') return v;
    const m = cache[p] || (cache[p] = new Map());
    let r = m.get(v);
    if (r !== undefined) return r;
    D[p].set.call(sc, cur[p]); D[p].set.call(sc, v); r = D[p].get.call(sc);
    if (r !== cur[p]) { if (m.size > 3000) m.clear(); m.set(v, r); }
    return r;
  }

  // ---- mode flags ---------------------------------------------------------------------------------------------------------
  let on = false, active = false, broken = false, full = false, needSync = false, shadowOk = false, depth = 0, cool = 0, misses = 0, cools = 0, seen = 0, flushed = false;
  let ops = [], prev = null, path = [], pathBox = null;
  const refs = new Set(), stats = { frames: 0, recorded: 0, full: 0, partial: 0, skipped: 0, reasons: {} };
  const note = (r) => { stats.reasons[r] = (stats.reasons[r] || 0) + 1; };

  // ---- geometry -----------------------------------------------------------------------------------------------------------
  const tr = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  function rectBox(m, x, y, w, h) {
    const a = tr(m, x, y), b = tr(m, x + w, y), c = tr(m, x, y + h), d = tr(m, x + w, y + h);
    return [min(a[0], b[0], c[0], d[0]), min(a[1], b[1], c[1], d[1]), max(a[0], b[0], c[0], d[0]), max(a[1], b[1], c[1], d[1])];
  }
  const scaleOf = (m) => Math.sqrt(max(m[0] * m[0] + m[1] * m[1], m[2] * m[2] + m[3] * m[3], abs(m[0] * m[3] - m[1] * m[2])));
  const strokePad = (s) => { const k = scaleOf(s.m) * s.lineWidth; return (s.lineJoin === 'miter' ? k * 0.5 * max(1, min(s.miterLimit, 10)) : k * 0.5) + 1; };
  const shadowed = (s) => (s.shadowBlur > 0 || s.shadowOffsetX || s.shadowOffsetY) && s.shadowColor !== 'rgba(0, 0, 0, 0)' && s.shadowColor !== 'transparent';
  function finishBox(b, s) {
    let x0 = b[0], y0 = b[1], x1 = b[2], y1 = b[3];
    if (shadowed(s)) { const r = s.shadowBlur * 1.6 + 2; x0 = min(x0, x0 + s.shadowOffsetX - r); y0 = min(y0, y0 + s.shadowOffsetY - r); x1 = max(x1, x1 + s.shadowOffsetX + r); y1 = max(y1, y1 + s.shadowOffsetY + r); }
    return [floor(x0) - 1, floor(y0) - 1, ceil(x1) + 1, ceil(y1) + 1];
  }
  const finite = (a) => { for (let i = 0; i < a.length; i++) if (!Number.isFinite(+a[i])) return false; return true; };

  // ---- recording -------------------------------------------------------------------------------------------------------
  function push(kind, box, args, cmds) { owned = false; ops.push({ k: kind, s: cur, b: finishBox(box, cur), a: args, x: cmds || null, sv: 0 }); }
  const grow = (x, y) => { const p = tr(cur.m, x, y); pathBox = pathBox ? [min(pathBox[0], p[0]), min(pathBox[1], p[1]), max(pathBox[2], p[0]), max(pathBox[3], p[1])] : [p[0], p[1], p[0], p[1]]; };
  const growBox = (x, y, w, h) => { const r = rectBox(cur.m, x, y, w, h); pathBox = pathBox ? [min(pathBox[0], r[0]), min(pathBox[1], r[1]), max(pathBox[2], r[2]), max(pathBox[3], r[3])] : r; };
  function bad() { // current state cannot be recorded
    if (!SAFE_GCO[cur.globalCompositeOperation]) return 'composite ' + cur.globalCompositeOperation;
    if (cur.filter && cur.filter !== 'none') return 'filter';
    if (shadowed(cur)) return 'shadow'; // a shadow drawn by a replay differs from the direct call when the save/restore nesting differs
    return null;
  }
  // ops whose result under the region clip could differ from an unclipped draw by a level. Those with a gradient or pattern are exact
  // when the region contains the whole call ('whole'); the others make the frame repaint in full (a reason)
  function unsafe(o) {
    const s = o.s, k = o.k;
    if (s.clip) { if (s.clip.up || s.clip.cmds.length !== 1 || s.clip.cmds[0].n !== 5 || !clipInside(s.clip.cmds[0], o.b)) return 'clip'; }
    if ((k === 0 || k === 6) && typeof s.fillStyle !== 'string' || (k === 1 || k === 7) && typeof s.strokeStyle !== 'string') return opts.noGrad ? 'gradient' : 'whole';
    if (k === 4 && typeof s.fillStyle !== 'string' || k === 5 && typeof s.strokeStyle !== 'string') return 'gradient';
    return null;
  }
  // a user clip is irrelevant to a call that lies well inside a single axis-aligned rect
  function clipInside(cmd, b) {
    const m = cmd.m;
    if (!m || m[1] || m[2]) return false;
    const r = rectBox(m, cmd.a[0], cmd.a[1], cmd.a[2], cmd.a[3]);
    return b[0] > r[0] + 2 && b[1] > r[1] + 2 && b[2] < r[2] - 2 && b[3] < r[3] - 2;
  }

  // ---- replay --------------------------------------------------------------------------------------------------------------
  let tgt = rc, applied = null, rch; // rch: transform chain in force on tgt (undefined = unknown)
  function step(n) {
    switch (n.op) {
      case 'S': N.setTransform.apply(tgt, n.a); break;
      case 'T': N.translate.call(tgt, n.a[0], n.a[1]); break;
      case 'C': N.scale.call(tgt, n.a[0], n.a[1]); break;
      case 'R': N.rotate.call(tgt, n.a[0]); break;
      case 'X': N.transform.apply(tgt, n.a); break;
    }
  }
  function ensure(c) { // put tgt's transform at chain c, issuing only the missing steps when the current chain is an ancestor
    if (c === rch) return;
    let a = c, add = [];
    while (a && a !== rch && rch !== undefined && (!rch || a.d > rch.d)) { add.push(a); a = a.up; }
    if (rch !== undefined && a === rch) { for (let i = add.length - 1; i >= 0; i--) step(add[i]); rch = c; return; }
    N.setTransform.call(tgt, 1, 0, 0, 1, 0, 0);
    const list = [];
    for (let n = c; n; n = n.up) list.push(n);
    for (let i = list.length - 1; i >= 0; i--) step(list[i]);
    rch = c;
  }
  function setAll(s) { // only what differs: assigning a property again, even the same value, can change how the engine draws shadows
    ensure(s.ch);
    const a = applied;
    for (let i = 0; i < PROPS.length; i++) { const p = PROPS[i]; if ((a ? a[p] : D[p].get.call(tgt)) !== s[p]) D[p].set.call(tgt, s[p]); }
    if (!a ? !argsEq(N.getLineDash.call(tgt), s.dash) : a.dash !== s.dash && !argsEq(a.dash, s.dash)) N.setLineDash.call(tgt, s.dash);
    applied = s;
  }
  function runPath(cmds) {
    if (cmds.length) ensure(cmds[0].ch);
    N.beginPath.call(tgt);
    for (const c of cmds) { ensure(c.ch); N[PATHS[c.n]].apply(tgt, c.a); }
  }
  function applyClips(s, from) { // clip nodes of s below `from`, oldest first
    const list = [];
    for (let c = s.clip; c && c !== from; c = c.up) list.push(c);
    for (let i = list.length - 1; i >= 0; i--) { runPath(list[i].cmds); if (list[i].rule) N.clip.call(tgt, list[i].rule); else N.clip.call(tgt); }
    if (list.length) applied = null;
  }
  function exec(o) {
    const s = o.s, clipped = !!s.clip;
    if (clipped) { N.save.call(tgt); applied = null; applyClips(s, null); }
    switch (o.k) {
      case 0: setAll(s); N.fillRect.apply(tgt, o.a); break;
      case 1: setAll(s); N.strokeRect.apply(tgt, o.a); break;
      case 2: setAll(s); N.clearRect.apply(tgt, o.a); break;
      case 3: setAll(s); N.drawImage.apply(tgt, o.a); break;
      case 4: setAll(s); N.fillText.apply(tgt, o.a); break;
      case 5: setAll(s); N.strokeText.apply(tgt, o.a); break;
      default: runPath(o.x); applied = null; setAll(s); if (o.k === 6) N.fill.apply(tgt, o.a); else N.stroke.call(tgt);
    }
    if (clipped) { N.restore.call(tgt); applied = null; rch = undefined; }
  }
  // put the native context in the recorded state: the saved states, their clips, then the current state
  function applyState(s, fromClip) {
    applied = null; rch = undefined; setAll(s); applyClips(s, fromClip); ensure(s.ch);
  }
  function rebuildNative() { // native is at its frame-start state
    let prevClip = null;
    for (let k = 0; k < stack.length; k++) { applyState(stack[k], prevClip); prevClip = stack[k].clip; N.save.call(rc); }
    applyState(cur, prevClip);
    depth = stack.length; stack = []; needSync = false; shadowOk = false;
  }
  function paintAll() { // every recorded call, in order, unclipped
    tgt = rc; applied = null; rch = undefined;
    N.save.call(rc);
    for (const o of ops) exec(o);
    N.restore.call(rc);
  }
  // something that cannot be represented: paint what was recorded, then go on immediately from the exact same state
  function flush(reason) {
    if (!on) return;
    note(reason); on = false; flushed = true;
    paintAll();
    rebuildNative();
    if (path.length) { const pr = path; runPath(pr); ensure(cur.ch); } // the game's half-built path
    prev = null; ops = []; refs.clear();
  }
  function sync() { needSync = false; applyState(cur, null); }

  // ---- diff ----------------------------------------------------------------------------------------------------------------
  function argsEq(a, b) {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !(a[i] !== a[i] && b[i] !== b[i])) return false;
    return true;
  }
  function chainEq(a, b) {
    while (a !== b) {
      if (!a || !b || a.d !== b.d || a.op !== b.op) return false;
      for (let i = 0; i < a.a.length; i++) if (a.a[i] !== b.a[i]) return false;
      a = a.up; b = b.up;
    }
    return true;
  }
  function cmdsEq(a, b) {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i].n !== b[i].n || !argsEq(a[i].a, b[i].a) || !chainEq(a[i].ch, b[i].ch)) return false;
    return true;
  }
  const clipEq = (a, b) => a === b || (!!a && !!b && a.rule === b.rule && cmdsEq(a.cmds, b.cmds) && clipEq(a.up, b.up));
  function stateEq(a, b) {
    if (a === b) return true;
    if (!chainEq(a.ch, b.ch) || !clipEq(a.clip, b.clip) || !argsEq(a.dash, b.dash)) return false;
    for (let i = 0; i < PROPS.length; i++) if (a[PROPS[i]] !== b[PROPS[i]]) return false;
    return true;
  }
  const same = (o, n) => o.k === n.k && o.sv === n.sv && argsEq(o.a, n.a) && stateEq(o.s, n.s) && (o.x ? !!n.x && cmdsEq(o.x, n.x) : !n.x);
  function key(o) {
    let h = o.k, a = o.a;
    if (o.k === 3) h = h * 31 + (a[0] && a[0].width ? (a[0].width * 7 + a[0].height) % 9973 : 0);
    else for (let i = 0; i < a.length && i < 4; i++) { const v = a[i]; if (typeof v === 'number') h = (h * 31 + (v * 8) | 0) | 0; else if (typeof v === 'string') for (let j = 0; j < v.length && j < 12; j++) h = (h * 33 + v.charCodeAt(j)) | 0; }
    return (h ^ (o.b[0] << 3) ^ o.b[1]) | 0;
  }
  // ops kept from the previous frame in relative order; every other op of either list marks its box
  function diff(a, b, mark) {
    let s = 0, ea = a.length, eb = b.length;
    while (s < ea && s < eb && same(a[s], b[s])) s++;
    while (ea > s && eb > s && same(a[ea - 1], b[eb - 1])) { ea--; eb--; }
    const na = ea - s, nb = eb - s;
    if (!na && !nb) return;
    const keepA = new Uint8Array(na), keepB = new Uint8Array(nb);
    if (na && nb) {
      const where = new Map(), used = new Uint8Array(nb), pa = [], pb = [];
      for (let j = 0; j < nb; j++) { const k = key(b[s + j]), l = where.get(k); if (l) l.push(j); else where.set(k, [j]); }
      for (let i = 0; i < na; i++) { const l = where.get(key(a[s + i])); if (!l) continue; for (const j of l) if (!used[j] && same(a[s + i], b[s + j])) { used[j] = 1; pa.push(i); pb.push(j); break; } }
      const tail = [], back = new Int32Array(pb.length); // longest increasing subsequence
      for (let q = 0; q < pb.length; q++) {
        let lo = 0, hi = tail.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (pb[tail[mid]] < pb[q]) lo = mid + 1; else hi = mid; }
        back[q] = lo ? tail[lo - 1] : -1; tail[lo] = q;
      }
      for (let q = tail.length ? tail[tail.length - 1] : -1; q >= 0; q = back[q]) { keepA[pa[q]] = 1; keepB[pb[q]] = 1; }
    }
    for (let i = 0; i < na; i++) if (!keepA[i]) mark(a[s + i].b);
    for (let j = 0; j < nb; j++) if (!keepB[j]) mark(b[s + j].b);
  }

  // ---- frame end ------------------------------------------------------------------------------------------------------------
  let grid = null, gw = 0, gh = 0, healIn = 0;
  // the frame must start by clearing the whole canvas, otherwise its list does not describe the pixels completely
  function selfContained(list, W, H) {
    const o = list[0];
    return !!o && o.k === 2 && !o.s.clip && o.b[0] <= -1 && o.b[1] <= -1 && o.b[2] >= W + 1 && o.b[3] >= H + 1 && chainScaled(o.s);
  }
  const chainScaled = (s) => s.m[1] === 0 && s.m[2] === 0 && s.m[0] > 0 && s.m[3] > 0;
  function finish(list, W, H) { prev = list; prev.W = W; prev.H = H; needSync = true; shadowOk = true; ops = []; path = []; refs.clear(); }
  function endRecorded() {
    const W = canvas.width, H = canvas.height, list = ops, before = prev;
    stats.recorded++;
    if (!selfContained(list, W, H)) { note('not cleared'); paintAll(); rebase(); prev = null; ops = []; refs.clear(); shadowOk = true; return DYNAMIC; }
    if (full || !before || before.W !== W || before.H !== H || --healIn <= 0) {
      stats.full++; if (full || !before) note(full ? 'forced' : 'first'); healIn = HEAL_FRAMES; full = false; paintAll(); rebase(); finish(list, W, H); return FULL;
    }
    if (gw !== ceil(W / CELL) || gh !== ceil(H / CELL) || !grid) { gw = ceil(W / CELL); gh = ceil(H / CELL); grid = new Uint8Array(gw * gh); }
    grid.fill(0);
    let cells = 0;
    const span = (b) => {
      const x0 = max(0, b[0]), y0 = max(0, b[1]), x1 = min(W, b[2]), y1 = min(H, b[3]);
      return x1 > x0 && y1 > y0 ? [(x0 / CELL) | 0, min(gw - 1, ((x1 - 1) / CELL) | 0), (y0 / CELL) | 0, min(gh - 1, ((y1 - 1) / CELL) | 0)] : null;
    };
    const mark = (b) => {
      const q = span(b); if (!q) return;
      for (let r = q[2]; r <= q[3]; r++) for (let c = q[0]; c <= q[1]; c++) if (!grid[r * gw + c]) { grid[r * gw + c] = 1; cells++; }
    };
    const hits = (b) => { const q = span(b); if (!q) return false; for (let r = q[2]; r <= q[3]; r++) for (let c = q[0]; c <= q[1]; c++) if (grid[r * gw + c]) return true; return false; };
    diff(before, list, mark);
    if (!cells) { stats.skipped++; finish(list, W, H); return SKIP; }
    if (!grid[0]) { grid[0] = 1; cells++; }
    if (!grid[gw * gh - 1]) { grid[gw * gh - 1] = 1; cells++; }
    let why = cells > FULL_FRACTION * gw * gh ? 'area' : null;
    if (!why) { // grow the region until every gradient call that it touches is inside it, then look for calls that cannot be clipped
      const wide = [], bad = [];
      for (const o of list) { const u = unsafe(o); if (u === 'whole') wide.push(o); else if (u) bad.push([o, u]); }
      for (let before = -1; before !== cells;) { before = cells; for (const o of wide) if (hits(o.b)) mark(o.b); }
      if (cells > FULL_FRACTION * gw * gh) why = 'area';
      else for (const q of bad) if (hits(q[0].b)) { why = 'unsafe ' + q[1]; break; }
    }
    if (why) { stats.full++; note(why); healIn = HEAL_FRAMES; paintAll(); rebase(); finish(list, W, H); return DYNAMIC; }
    const rects = [], open = new Map();
    for (let r = 0; r < gh; r++) {
      const next = new Map();
      for (let c = 0; c < gw;) {
        if (!grid[r * gw + c]) { c++; continue; }
        let e = c; while (e < gw && grid[r * gw + e]) e++;
        const k = c * 4096 + e, o = open.get(k);
        if (o && o[3] === r) { o[3] = r + 1; next.set(k, o); } else { const q = [c, r, e, r + 1]; rects.push(q); next.set(k, q); }
        c = e;
      }
      open.clear(); for (const [k, v] of next) open.set(k, v);
    }
    if (rects.length > MAX_RECTS) { stats.full++; note('rects'); healIn = HEAL_FRAMES; paintAll(); rebase(); finish(list, W, H); return DYNAMIC; }
    stats.partial++;
    tgt = rc; applied = null; rch = undefined;
    N.save.call(rc);
    N.setTransform.call(rc, 1, 0, 0, 1, 0, 0);
    N.beginPath.call(rc);
    for (const q of rects) N.rect.call(rc, q[0] * CELL, q[1] * CELL, min(W, q[2] * CELL) - q[0] * CELL, min(H, q[3] * CELL) - q[1] * CELL);
    N.clip.call(rc);
    let n = 0;
    for (const o of list) if (hits(o.b)) { exec(o); n++; }
    N.restore.call(rc);
    rebase();
    stats.replayed = (stats.replayed || 0) + n; stats.dirtyPx = (stats.dirtyPx || 0) + cells * CELL * CELL;
    finish(list, W, H);
    return PART;
  }
  // after painting, native is back at its frame-start state (depth 0): the shadow's final state is applied on demand by sync()
  function rebase() { stack = []; depth = 0; needSync = true; tgt = rc; rch = undefined; applied = null; }

  // ---- wrapped methods -----------------------------------------------------------------------------------------------------
  const M = {}, live = () => { if (needSync) sync(); shadowOk = false; };
  const stateOp = (n, fn) => { if (N[n]) M[n] = function () { if (on) return fn(slice(arguments)); live(); return N[n].apply(rc, arguments); }; };
  M.restore = function () { if (on) { if (stack.length) { cur = stack.pop(); owned = false; } return; } live(); if (depth > 0) depth--; return N.restore.call(rc); };
  M.save = function () { if (on) { stack.push(cur); owned = false; return; } live(); depth++; return N.save.call(rc); };
  const stepOp = (op, a, m) => { const c = mut(); c.ch = { op, a, up: c.ch, d: c.ch ? c.ch.d + 1 : 1 }; c.m = m; };
  stateOp('translate', (a) => { if (finite([a[0], a[1]])) { const x = +a[0], y = +a[1], m = cur.m; stepOp('T', [x, y], [m[0], m[1], m[2], m[3], m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]); } });
  stateOp('scale', (a) => { if (finite([a[0], a[1]])) { const x = +a[0], y = +a[1], m = cur.m; stepOp('C', [x, y], [m[0] * x, m[1] * x, m[2] * y, m[3] * y, m[4], m[5]]); } });
  stateOp('rotate', (a) => { if (finite([a[0]])) { const r = +a[0], c = Math.cos(r), s = Math.sin(r), m = cur.m; stepOp('R', [r], [m[0] * c + m[2] * s, m[1] * c + m[3] * s, m[2] * c - m[0] * s, m[3] * c - m[1] * s, m[4], m[5]]); } });
  stateOp('transform', (a) => { if (a.length >= 6 && finite(a.slice(0, 6))) { const q = a.slice(0, 6).map(Number), m = cur.m; stepOp('X', q, [m[0] * q[0] + m[2] * q[1], m[1] * q[0] + m[3] * q[1], m[0] * q[2] + m[2] * q[3], m[1] * q[2] + m[3] * q[3], m[0] * q[4] + m[2] * q[5] + m[4], m[1] * q[4] + m[3] * q[5] + m[5]]); } });
  stateOp('setTransform', (a) => {
    let q = null;
    if (a.length >= 6) { if (!finite(a.slice(0, 6))) return; q = a.slice(0, 6).map(Number); }
    else if (a.length === 0) q = IDENT;
    else if (a[0] && typeof a[0] === 'object') { const m = a[0]; q = ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => +m[k]); if (!finite(q)) return; }
    else return;
    const c = mut(); c.ch = { op: 'S', a: q, up: null, d: 1 }; c.m = q;
  });
  if (N.resetTransform) stateOp('resetTransform', () => { const c = mut(); c.ch = { op: 'S', a: IDENT, up: null, d: 1 }; c.m = IDENT; });
  stateOp('setLineDash', (a) => { N.setLineDash.call(sc, a[0]); const d = N.getLineDash.call(sc); if (!argsEq(d, cur.dash)) mut().dash = d; });
  M.getLineDash = function () { return on ? Array.from(cur.dash) : (live(), N.getLineDash.call(rc)); };
  M.getTransform = function () {
    if (!on) { live(); return N.getTransform.call(rc); }
    const keep = tgt; tgt = sc; rch = undefined; try { ensure(cur.ch); return N.getTransform.call(sc); } finally { tgt = keep; rch = undefined; }
  };
  M.measureText = function (s) {
    if (!on) { live(); return N.measureText.call(rc, s); }
    for (const p of TEXTP) if (D[p]) D[p].set.call(sc, cur[p]);
    return N.measureText.call(sc, s);
  };
  const TEXTP = ['font', 'letterSpacing', 'wordSpacing', 'fontKerning', 'fontStretch', 'fontVariantCaps', 'textRendering', 'direction', 'textAlign', 'textBaseline'];

  // path building
  M.beginPath = function () { if (on) { path = []; pathBox = null; return; } live(); return N.beginPath.call(rc); };
  const cmd = (n, a) => { path.push({ n, ch: cur.ch, m: cur.m, a }); };
  const pathOp = (name, argc, fn) => { if (!N[name]) return; M[name] = function () { if (!on) { live(); return N[name].apply(rc, arguments); } const a = slice(arguments); if (!finite(a.slice(0, argc))) return; fn(a); }; };
  M.closePath = function () { if (on) { cmd(6, []); return; } live(); return N.closePath.call(rc); };
  pathOp('moveTo', 2, (a) => { cmd(0, [+a[0], +a[1]]); grow(+a[0], +a[1]); });
  pathOp('lineTo', 2, (a) => { cmd(1, [+a[0], +a[1]]); grow(+a[0], +a[1]); });
  pathOp('quadraticCurveTo', 4, (a) => { const q = a.slice(0, 4).map(Number); cmd(2, q); grow(q[0], q[1]); grow(q[2], q[3]); });
  pathOp('bezierCurveTo', 6, (a) => { const q = a.slice(0, 6).map(Number); cmd(3, q); for (let i = 0; i < 6; i += 2) grow(q[i], q[i + 1]); });
  pathOp('arc', 5, (a) => { if (!(a[2] >= 0)) return N.arc.apply(rc, a); cmd(4, [+a[0], +a[1], +a[2], +a[3], +a[4], !!a[5]]); growBox(a[0] - a[2], a[1] - a[2], a[2] * 2, a[2] * 2); });
  pathOp('arcTo', 5, (a) => { if (!(a[4] >= 0)) return N.arcTo.apply(rc, a); cmd(7, a.slice(0, 5).map(Number)); grow(+a[0], +a[1]); grow(+a[2], +a[3]); });
  pathOp('rect', 4, (a) => { const q = a.slice(0, 4).map(Number); cmd(5, q); growBox(q[0], q[1], q[2], q[3]); });
  if (N.ellipse) pathOp('ellipse', 7, (a) => { if (!(a[2] >= 0 && a[3] >= 0)) return N.ellipse.apply(rc, a); const q = a.slice(0, 7).map(Number); q.push(!!a[7]); cmd(8, q); const r = max(q[2], q[3]); growBox(q[0] - r, q[1] - r, r * 2, r * 2); });
  if (N.roundRect) pathOp('roundRect', 4, (a) => { flush('roundRect'); return N.roundRect.apply(rc, a); });
  stateOp('clip', (a) => {
    if (a.length && typeof a[0] === 'object') { flush('clip path'); return N.clip.apply(rc, a); }
    const c = mut(); c.clip = { cmds: path.slice(), rule: typeof a[0] === 'string' ? a[0] : null, up: c.clip };
  });

  // drawing
  const draw = (name, kind, build) => {
    M[name] = function () {
      if (!on) { prev = null; live(); return N[name].apply(rc, arguments); }
      const b = bad();
      if (b) { flush(b); return N[name].apply(rc, arguments); }
      return build(slice(arguments));
    };
  };
  draw('fillRect', 0, (a) => { const q = a.slice(0, 4).map(Number); if (finite(q)) push(0, rectBox(cur.m, q[0], q[1], q[2], q[3]), q); });
  draw('strokeRect', 1, (a) => { const q = a.slice(0, 4).map(Number); if (!finite(q)) return; const p = strokePad(cur), r = rectBox(cur.m, q[0], q[1], q[2], q[3]); push(1, [r[0] - p, r[1] - p, r[2] + p, r[3] + p], q); });
  draw('clearRect', 2, (a) => { const q = a.slice(0, 4).map(Number); if (finite(q)) push(2, rectBox(cur.m, q[0], q[1], q[2], q[3]), q); });
  draw('fill', 6, (a) => { if (a.length && typeof a[0] === 'object') { flush('path2d'); return N.fill.apply(rc, a); } if (path.length && pathBox) push(6, pathBox, a, path.slice()); });
  draw('stroke', 7, (a) => { if (a.length && typeof a[0] === 'object') { flush('path2d'); return N.stroke.apply(rc, a); } if (path.length && pathBox) { const p = strokePad(cur); push(7, [pathBox[0] - p, pathBox[1] - p, pathBox[2] + p, pathBox[3] + p], [], path.slice()); } });
  draw('drawImage', 3, (a) => {
    const img = a[0];
    if (img === canvas) { flush('self copy'); return N.drawImage.apply(rc, a); }
    const w = img && (img.naturalWidth || img.width), h = img && (img.naturalHeight || img.height), n = a.slice(1);
    if (!(w > 0 && h > 0) || !finite(n)) return N.drawImage.apply(rc, a); // not drawable: the native call is a no-op or throws, as before
    const d = n.length === 2 ? [+n[0], +n[1], w, h] : n.length === 4 ? n.map(Number) : [+n[4], +n[5], +n[6], +n[7]];
    push(3, rectBox(cur.m, d[0], d[1], d[2], d[3]), [img, ...n.map(Number)]);
    if (typeof img.getContext === 'function') { ops[ops.length - 1].sv = srcVersion(img); refs.add(img); }
  });
  function textBox(s, x, y, maxW) {
    let w = M.measureText(s).width; if (maxW !== undefined && maxW < w) w = maxW;
    const fm = /([\d.]+)px/.exec(cur.font), em = fm ? +fm[1] : 16, pad = em * 0.6 + 2, al = cur.textAlign, rtl = cur.direction === 'rtl';
    const x0 = al === 'center' ? x - w / 2 : al === 'right' || (al === 'end' && !rtl) || (al === 'start' && rtl) ? x - w : x;
    return rectBox(cur.m, x0 - pad, y - em * 1.7, w + pad * 2, em * 3.4);
  }
  const textOp = (name, kind) => draw(name, kind, (a) => {
    const s = String(a[0]), x = +a[1], y = +a[2], mw = a[3] === undefined ? undefined : +a[3];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const q = mw === undefined ? [s, x, y] : [s, x, y, mw], b = textBox(s, x, y, mw);
    if (kind === 5) { const p = strokePad(cur); push(5, [b[0] - p, b[1] - p, b[2] + p, b[3] + p], q); } else push(4, b, q);
  });
  textOp('fillText', 4); textOp('strokeText', 5);
  // calls that read or write pixels directly, or that are not recorded
  for (const n of ['putImageData', 'getImageData', 'drawFocusIfNeeded', 'scrollPathIntoView', 'isPointInPath', 'isPointInStroke', 'reset', 'drawWidgetAsOnScreen', 'drawWindow', 'fillMixedText']) if (N[n]) M[n] = function () { if (on) flush('call ' + n); else { live(); if (/put|reset|draw|fill/i.test(n)) prev = null; } if (n === 'reset') { depth = 0; shadowOk = false; needSync = false; } return N[n].apply(rc, arguments); };

  // ---- install ----------------------------------------------------------------------------------------------------------------
  function install() {
    for (const p of PROPS) Object.defineProperty(rc, p, {
      configurable: true, enumerable: true,
      get() { return on ? cur[p] : (needSync && sync(), D[p].get.call(rc)); },
      set(v) { if (!on) { live(); D[p].set.call(rc, v); return; } const r = norm(p, v); if (r !== cur[p]) mut()[p] = r; },
    });
    for (const n of Object.keys(M)) if (N[n]) rc[n] = M[n];
    if (rc.fillRect !== M.fillRect) throw Error('not installed');
    active = true;
  }
  function uninstall() {
    if (on) flush('uninstall');
    for (const n of Object.keys(M)) if (Object.prototype.hasOwnProperty.call(rc, n)) delete rc[n];
    for (const p of PROPS) if (Object.prototype.hasOwnProperty.call(rc, p)) delete rc[p];
    active = false;
  }
  // every other 2D context: calls that change a canvas bump its version; if that canvas was already used earlier in the recorded frame, finish the frame first
  const restoreFns = [], tracked = new Set();
  function track(proto) {
    if (tracked.has(proto)) return;
    tracked.add(proto); protos.add(proto);
    for (const n of ['fillRect', 'strokeRect', 'clearRect', 'drawImage', 'fill', 'stroke', 'fillText', 'strokeText', 'putImageData', 'reset']) {
      const f = proto[n]; if (typeof f !== 'function') continue;
      const own = Object.prototype.hasOwnProperty.call(proto, n);
      proto[n] = function () {
        if (this !== rc) {
          const cv = this.canvas;
          if (on && n === 'drawImage' && arguments[0] === canvas) flush('main canvas read');
          if (cv && cv !== canvas) { if (on && refs.has(cv)) flush('source changed'); bump(cv); }
        }
        return f.apply(this, arguments);
      };
      restoreFns.push(() => { if (own) proto[n] = f; else delete proto[n]; });
    }
  }
  let cvSetters = null;
  function trackSize() { // resizing a canvas clears it
    const E = typeof HTMLCanvasElement !== 'undefined' ? HTMLCanvasElement.prototype : null;
    if (!E) return;
    for (const p of ['width', 'height']) {
      const d = Object.getOwnPropertyDescriptor(E, p);
      if (!d || !d.set || !d.configurable) continue;
      Object.defineProperty(E, p, { configurable: true, enumerable: d.enumerable, get: d.get, set(v) { if (on && (refs.has(this) || this === canvas)) flush('resized'); bump(this); if (this === canvas) { prev = null; full = true; } d.set.call(this, v); if (this === canvas) { shadowOk = false; needSync = false; } } });
      restoreFns.push(() => Object.defineProperty(E, p, d));
    }
  }
  function hookMainSize() {
    for (const p of ['width', 'height']) {
      let o = canvas, d = null;
      while (o && !(d = Object.getOwnPropertyDescriptor(o, p))) o = Object.getPrototypeOf(o);
      if (!d || !d.get || !d.set) continue;
      try {
        const own = Object.prototype.hasOwnProperty.call(canvas, p);
        Object.defineProperty(canvas, p, { configurable: true, enumerable: d.enumerable !== false, get() { return d.get.call(canvas); }, set(v) { if (on) flush('resized'); prev = null; full = true; d.set.call(canvas, v); shadowOk = false; needSync = false; } });
        restoreFns.push(() => { if (own) Object.defineProperty(canvas, p, d); else delete canvas[p]; });
      } catch (e) { }
    }
  }
  function untrack() { for (const f of restoreFns) f(); restoreFns.length = 0; }

  // ---- frames -------------------------------------------------------------------------------------------------------------------
  function begin() {
    stats.frames++;
    const t = Date.now(), gap = t - seen; seen = t;
    if (!active || broken || on || depth !== 0) return false;
    if (gap > PAUSE_MS) full = true; // the first frame after any pause is painted in full
    if (cool > 0) { cool--; stats.cooled = (stats.cooled || 0) + 1; prev = null; return false; }
    if (!shadowOk) { if (needSync) sync(); cur = fresh(); }
    flushed = false; cur.clip = null; owned = false; stack = []; ops = []; path = []; pathBox = null; refs.clear();
    tgt = rc; on = true;
    return true;
  }
  function end() {
    if (!on) { if (flushed) judge(DYNAMIC); return; }
    on = false;
    let kind = FULL;
    try { kind = endRecorded(); }
    catch (e) { note('error ' + (e && e.message)); broken = true; tgt = rc; paintAll(); rebuildNative(); stack = []; prev = null; ops = []; refs.clear(); }
    judge(kind);
  }
  // camera moving / everything changing / a frame that cannot be recorded: recording costs more than it saves, so watch from outside for a while
  function judge(kind) {
    if (opts.noCool) return;
    if (kind === DYNAMIC) misses++; else if (kind !== FULL) misses = 0;
    if (misses >= 3) { cool = min(16, 2 << min(3, cools)); cools++; misses = 2; } else if (misses === 0) cools = 0;
  }
  return {
    install, uninstall, track, trackSize, hookMainSize, untrack, begin, end, stats,
    isRecording: () => on, setBroken(b) { broken = b; }, invalidate() { prev = null; full = true; },
    setMode(x) { if (x === 'off') { broken = true; } },
    // test hook: paint the last finished frame's calls in full onto another context
    _paintOn(other) { const keep = tgt; tgt = other; applied = null; rch = undefined; N.save.call(other); N.setTransform.call(other, 1, 0, 0, 1, 0, 0); for (const o of prev || []) exec(o); N.restore.call(other); tgt = keep; applied = null; rch = undefined; },
  };
}

// ---- game side ---------------------------------------------------------------------------------------------------------------
// The T1 probe tells whether the main canvas is drawn by the CPU (mode 'image'). Only then is the layer used, after a short
// self check on small canvases: the same script is drawn through the layer and straight, and every pixel must agree.
function selfCheck(mk, grad) {
  const W = 256, H = 256;
  const tile = mk(24, 32), t = tile.getContext('2d');
  t.fillStyle = '#3a6'; t.fillRect(0, 0, 24, 32); t.fillStyle = 'rgba(230,60,20,.7)'; t.fillRect(3, 5, 9, 14); t.fillStyle = '#ff0'; t.fillRect(13, 18, 7, 9);
  // everything that the game draws with, mostly still, a few calls moving with f
  const script = (c, f, made) => { // made: this context's gradients, one set per f so that a repeated frame really repeats
    c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = 1; c.globalCompositeOperation = 'source-over';
    c.clearRect(0, 0, W, H); c.fillStyle = '#284554'; c.fillRect(0, 0, W, H);
    c.imageSmoothingEnabled = false; c.drawImage(tile, 8, 8, 24, 32); c.drawImage(tile, 200, 12, 36, 48);
    c.save(); c.translate(120.3, 60.7); c.scale(1.5, 1.25); c.rotate(.2); c.imageSmoothingEnabled = true; c.globalAlpha = .6; c.drawImage(tile, -12, -16, 24, 32); c.restore();
    c.fillStyle = 'rgba(120,180,255,.5)'; c.fillRect(20.5, 130.25, 63.3, 40);
    c.strokeStyle = '#fff8cb'; c.lineWidth = 2.5; c.strokeRect(8.5, 190.5, 60, 36);
    c.beginPath(); c.moveTo(180, 120); c.lineTo(238, 136); c.lineTo(200, 180); c.closePath(); c.fillStyle = 'rgba(20,200,120,.6)'; c.fill();
    c.lineJoin = 'round'; c.lineCap = 'round'; c.beginPath(); c.moveTo(10, 240); c.lineTo(40, 204); c.lineTo(90, 242); c.stroke();
    c.beginPath(); c.arc(130, 120, 22, 0, 5.4); c.stroke(); c.beginPath(); c.arc(180, 60, 16, .3, 4.2); c.fillStyle = '#e8e'; c.fill();
    c.save(); c.setLineDash([5, 3]); c.beginPath(); c.moveTo(100, 180); c.lineTo(170, 226); c.stroke(); c.restore();
    c.font = 'bold 14px sans-serif'; c.textBaseline = 'middle'; c.fillStyle = '#fff'; c.fillText('等级 37', 8, 110); c.lineWidth = 3; c.strokeStyle = '#123'; c.strokeText('37', 140, 200);
    c.globalCompositeOperation = 'lighter'; c.globalAlpha = .4; c.drawImage(tile, 210, 196, 24, 32); c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
    if (grad) { // two panels that the moving sprite crosses, a still glow and a moving arrow
      const g = made.still || (made.still = [c.createLinearGradient(64, 68, 64, 100), c.createRadialGradient(214, 150, 2, 214, 150, 14), c.createLinearGradient(44, 66, 139, 111)]), x = 24 + f * 3;
      let a = made[f];
      if (!a) {
        a = made[f] = c.createLinearGradient(x, 176, x, 149); a.addColorStop(0, 'rgba(96,255,146,1)'); a.addColorStop(.4, 'rgba(96,255,146,.94)'); a.addColorStop(1, 'rgba(96,255,146,.25)');
        if (!f) {
          g[0].addColorStop(0, 'rgba(25,39,39,.97)'); g[0].addColorStop(1, 'rgba(90,24,25,.6)'); g[1].addColorStop(0, 'rgba(255,226,167,.7)'); g[1].addColorStop(1, 'rgba(255,226,167,0)');
          g[2].addColorStop(0, 'rgba(201,40,90,.83)'); g[2].addColorStop(.5, 'rgba(31,163,222,.41)'); g[2].addColorStop(1, 'rgba(120,250,17,.67)');
        }
      }
      c.fillStyle = g[2]; c.fillRect(44.25, 66.5, 95.5, 45.25);
      c.fillStyle = g[0]; c.beginPath(); c.moveTo(70, 68.5); c.lineTo(118, 68.5); c.quadraticCurveTo(124, 68.5, 124, 75); c.lineTo(124, 100); c.lineTo(64, 100); c.lineTo(64, 75); c.quadraticCurveTo(64, 68.5, 70, 68.5); c.closePath(); c.fill();
      c.fillStyle = g[1]; c.fillRect(200, 136, 28, 28);
      c.fillStyle = a; c.beginPath(); c.moveTo(x - 5, 149); c.lineTo(x + 5, 149); c.lineTo(x + 5, 164); c.lineTo(x + 13, 164); c.lineTo(x, 176); c.lineTo(x - 13, 164); c.lineTo(x - 5, 164); c.closePath(); c.fill();
    }
    // moving: a sprite, a number and a line
    c.imageSmoothingEnabled = false; c.drawImage(tile, 60 + f * 5, 70, 24, 32);
    c.fillStyle = '#ffe19a'; c.fillText('HP ' + (40 + f), 150, 14); c.beginPath(); c.moveTo(8, 60); c.lineTo(40 + f * 2, 66.5); c.lineWidth = 2; c.strokeStyle = '#f66'; c.stroke();
  };
  const A = mk(W, H).getContext('2d'), B = mk(W, H).getContext('2d'), core = createCore(A, mk, { noGrad: !grad }), ma = {}, mb = {};
  core.track(Object.getPrototypeOf(A)); core.install();
  try {
    for (let f = 0; f < 10; f++) {
      if (!core.begin()) return 'recording did not start';
      script(A, f >> 1, ma); core.end(); script(B, f >> 1, mb);
      const x = A.getImageData(0, 0, W, H).data, y = B.getImageData(0, 0, W, H).data;
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return 'pixel differs at frame ' + f;
    }
    return core.stats.partial >= 3 && core.stats.skipped >= 1 ? '' : 'no partial repaint (' + core.stats.partial + '/' + core.stats.skipped + '/' + JSON.stringify(core.stats.reasons) + ')';
  } finally { core.uninstall(); core.untrack(); }
}

module.exports = function (env) {
  const W = env.window, doc = env.document;
  const mk = (w, h) => { const c = doc.createElement('canvas'); c.width = w; c.height = h; return c; };
  let core = null, state = 'idle', reason = '', busy = false;
  const off = (why) => { state = 'off'; reason = why; return state; };
  // called while the probe is running (loading and home frames) and whenever a frame is drawn; cheap once decided
  function arm(game) {
    if (state !== 'idle' || !game || !game.ctx) return state;
    if (W.dirtyRedrawOffBN) return off('switch');
    try { const i = typeof wx !== 'undefined' && (wx.getDeviceInfo ? wx.getDeviceInfo() : wx.getSystemInfoSync()); if (i && /android|ohos|harmony/i.test(i.platform)) return off('platform ' + i.platform); } catch (e) { }
    const force = W.dirtyRedrawModeBN;
    const tint = W.screenTintStateBN, mode = tint && tint.mode ? tint.mode() : null;
    if (force !== 'on' && mode !== 'image') return mode === null ? state : off(mode === 'fill' ? 'gpu' : 'no probe');
    try {
      let why = selfCheck(mk, true);
      const noGrad = !!why; // gradients are not exact here: as before, a frame in which one is touched is painted in full
      if (noGrad) { why = selfCheck(mk, false); if (why) return off('self check: ' + why); reason = 'no gradients'; }
      core = createCore(game.ctx, mk, { noGrad });
      core.track(Object.getPrototypeOf(game.ctx)); core.track(Object.getPrototypeOf(mk(1, 1).getContext('2d'))); core.trackSize(); core.hookMainSize();
      core.install();
      const draw = game.draw;
      game.draw = function () {
        if (busy || state !== 'on') return draw.apply(this, arguments);
        busy = true;
        let rec = false;
        try { rec = core.begin(); return draw.apply(this, arguments); }
        finally { busy = false; if (rec) core.end(); }
      };
      state = 'on';
    } catch (e) { try { if (core) core.uninstall(); } catch (_) { } core = null; off('error ' + (e && e.message)); }
    return state;
  }
  return {
    arm, state: () => state, reason: () => reason, stats: () => (core ? core.stats : null), invalidate: () => { if (core) core.invalidate(); },
    label: () => {
      const t = W.screenTintStateBN, m = t && t.mode ? t.mode() : null;
      const why = reason === 'gpu' ? '显卡画布' : /^self/.test(reason) ? '自检不一致' : /^platform/.test(reason) ? '平台' : reason ? '不支持' : '';
      return ' · 画布' + (m === 'image' ? 'CPU' : m === 'fill' ? '显卡' : '检测中') + ' · 省电重画' + (state === 'on' ? '开' : state === 'off' ? '关(' + why + ')' : '…');
    },
    createCore, selfCheck,
  };
};
module.exports.createCore = createCore;
module.exports.selfCheck = selfCheck;
