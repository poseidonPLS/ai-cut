/* ai-cut gfx shim (docs/DESIGN.md "P3 contract" + revisions 3-6). Injected by the baker right after a canvas kit's kit.js,
   before the scene and runner. It turns what the kit already draws into settings, without touching scene code:
   - text: CanvasRenderingContext2D fillText / strokeText / measureText swap a default string for its override, so widths,
     fit() and layout follow the new words. Kit profiles wrap the primitives that slice text before drawing it (kit A
     typed, kit B bpText) so the swap happens on the whole string. Text drawn on an offscreen canvas (stamps) is tagged
     on that canvas and gets its box when the canvas is drawn onto the stage.
   - colours: every kit palette object (P, B3, BP, PP, SKC) sits behind a Proxy; every key read since the shim loaded
     (also a read made once at load and cached by the scene) is a setting.
   - explicit: param(key, default, {type, label, min, max}) and hit(id, x, y, w, h, label, keys).
   With window.__CUT_PARAMS empty it changes no pixel: every patched call forwards the same arguments.
   Exposes __cut_schema(), __cut_hits(t), __cut_used(), __cut_kit(). Render and frames live in the baker's harness. */
(function () {
  'use strict';
  if (window.__cut_shim) return;
  window.__cut_shim = true;

  var CFG = window.__CUT_PARAMS || {};
  var KEYS_IN = window.__CUT_KEYS || null; // {text: {default: key}, colors: [key]} from a cached schema
  var PALETTE_NAMES = ['P', 'B3', 'BP', 'PP', 'SKC'];
  var SCAN_STEP = 0.5;
  var MIN_ALPHA = 0.08;

  var SWAP = new Map();   // default string -> override
  var COLOR = new Map();  // color.<palette>.<name> -> override
  var PARAM = new Map();  // param key -> override
  Object.keys(CFG).forEach(function (k) {
    var v = CFG[k];
    var val = v !== null && typeof v === 'object' && 'value' in v ? v.value : v;
    if (k.indexOf('text.') === 0) {
      if (v && typeof v === 'object' && typeof v.default === 'string') SWAP.set(v.default, String(val));
    } else if (k.indexOf('color.') === 0) COLOR.set(k, String(val));
    else PARAM.set(k, val);
  });

  var S = {
    rec: false, depth: 0, owner: null, scanned: false,
    texts: [], textSet: new Set(),        // defaults in first-appearance order
    colors: new Map(),                     // key -> {palette, name, default}
    params: new Map(),                     // key -> {type, label, default, min, max}
    hits: null, used: new Set(),
  };

  var C2D = CanvasRenderingContext2D.prototype;
  var protos = [C2D];
  if (window.OffscreenCanvasRenderingContext2D) protos.push(window.OffscreenCanvasRenderingContext2D.prototype);
  var ORIG = { fillText: C2D.fillText, strokeText: C2D.strokeText, measureText: C2D.measureText, drawImage: C2D.drawImage };
  var TAGS = new WeakMap(); // canvas -> [{def, box:[x0,y0,x1,y1] in its pixels, alpha, colors}]

  // ---------- stage ----------
  var _stage = null;
  function stage() {
    if (_stage && _stage.isConnected) return _stage;
    if (window.cv instanceof HTMLCanvasElement && window.cv.isConnected) return (_stage = window.cv);
    var best = null;
    document.querySelectorAll('canvas').forEach(function (c) { if (!best || c.width * c.height > best.width * best.height) best = c; });
    return (_stage = best);
  }
  window.__cut_stage = stage;

  // ---------- keys ----------
  function slug(s) {
    var words = String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[\p{L}\p{N}]+/gu) || [];
    var out = words.slice(0, 3).join('-').slice(0, 32).replace(/-+$/, '');
    return out || 'x';
  }
  var KEYMAP = null; // default -> key
  function keyMap() {
    if (KEYMAP) return KEYMAP; // noteText() drops it when a new string appears
    var map = new Map(), count = new Map(), taken = new Set();
    if (KEYS_IN && KEYS_IN.text) Object.keys(KEYS_IN.text).forEach(function (d) { map.set(d, KEYS_IN.text[d]); taken.add(KEYS_IN.text[d]); });
    S.texts.forEach(function (d) {
      if (map.has(d)) return;
      var base = 'text.' + slug(d), n = count.get(base) || 1, key = n === 1 ? base : base + '.' + n;
      while (taken.has(key)) { n++; key = base + '.' + n; }
      count.set(base, n + 1); taken.add(key); map.set(d, key);
    });
    return (KEYMAP = map);
  }
  function noteText(def) {
    if (S.textSet.has(def)) return;
    S.textSet.add(def); S.texts.push(def); KEYMAP = null;
  }

  // ---------- geometry ----------
  function mapRect(M, x0, y0, x1, y1) {
    var xs = [], ys = [];
    [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].forEach(function (p) { xs.push(M.a * p[0] + M.c * p[1] + M.e); ys.push(M.b * p[0] + M.d * p[1] + M.f); });
    return [Math.min.apply(null, xs), Math.min.apply(null, ys), Math.max.apply(null, xs), Math.max.apply(null, ys)];
  }
  function styleAlpha(style) {
    if (typeof style !== 'string') return 1;
    var m = /^rgba\([^)]*,\s*([\d.]+)\)$/.exec(style);
    if (m) return Number(m[1]);
    if (/^#[0-9a-f]{8}$/i.test(style)) return parseInt(style.slice(7), 16) / 255;
    return 1;
  }
  var _scratch = null, _normCache = new Map();
  function normColor(c) {
    if (typeof c !== 'string') return null;
    if (_normCache.has(c)) return _normCache.get(c);
    if (!_scratch) _scratch = document.createElement('canvas').getContext('2d');
    _scratch.fillStyle = '#000'; _scratch.fillStyle = c;
    var n = _scratch.fillStyle; _normCache.set(c, n); return n;
  }
  /** Palette keys whose current value is this style (so a hit on red text names color.P.red too). */
  function colorKeysFor(style) {
    var n = normColor(style); if (!n) return [];
    var out = [];
    PAL.forEach(function (target, name) {
      Object.keys(target).forEach(function (k) {
        if (typeof target[k] !== 'string') return;
        var key = 'color.' + name + '.' + k, cur = COLOR.has(key) ? COLOR.get(key) : target[k];
        if (normColor(cur) === n) out.push(key);
      });
    });
    return out;
  }

  // ---------- hits ----------
  function addHit(id, label, keys, box, alpha) {
    if (!S.hits || alpha < MIN_ALPHA) return;
    var st = stage(); if (!st) return;
    var sx = 10000 / st.width, sy = 10000 / st.height;
    var b = [Math.max(0, Math.round(box[0] * sx)), Math.max(0, Math.round(box[1] * sy)), Math.min(10000, Math.round(box[2] * sx)), Math.min(10000, Math.round(box[3] * sy))];
    if (b[2] <= b[0] || b[3] <= b[1]) return; // empty or off stage
    for (var i = 0; i < S.hits.length; i++) {
      var h = S.hits[i];
      if (h.base !== id) continue;
      var overlap = b[0] < h.x1 && h.x0 < b[2] && b[1] < h.y1 && h.y0 < b[3];
      if (overlap) { // the same text drawn again (glow pass, shadow pass): one box
        h.x0 = Math.min(h.x0, b[0]); h.y0 = Math.min(h.y0, b[1]); h.x1 = Math.max(h.x1, b[2]); h.y1 = Math.max(h.y1, b[3]);
        keys.forEach(function (k) { if (h.keys.indexOf(k) < 0) h.keys.push(k); });
        return;
      }
    }
    var n = S.hits.filter(function (h) { return h.base === id; }).length;
    S.hits.push({ base: id, id: n ? id + '@' + (n + 1) : id, label: label, keys: keys.slice(), x0: b[0], y0: b[1], x1: b[2], y1: b[3] });
  }
  function textHit(def, drawn, box, alpha, colors) {
    var key = keyMap().get(def);
    if (!key) { noteText(def); key = keyMap().get(def); }
    var known = (colors || []).filter(function (k) { return S.colors.has(k) || (KEYS_IN && (KEYS_IN.colors || []).indexOf(k) >= 0); });
    addHit(key, drawn, [key].concat(known), box, alpha);
  }

  // ---------- canvas patches ----------
  function boxOf(ctx, s, x, y) {
    var m = ORIG.measureText.call(ctx, s);
    // 0 is a real value (right-aligned text ends at x): only a missing metric falls back
    var l = x - (m.actualBoundingBoxLeft != null ? m.actualBoundingBoxLeft : 0);
    var r = x + (m.actualBoundingBoxRight != null ? m.actualBoundingBoxRight : m.width);
    var t = y - (m.actualBoundingBoxAscent != null ? m.actualBoundingBoxAscent : 0);
    var b = y + (m.actualBoundingBoxDescent != null ? m.actualBoundingBoxDescent : 0);
    return mapRect(ctx.getTransform(), l, t, r, b);
  }
  function tag(canvas, def, box, alpha, colors) {
    var list = TAGS.get(canvas);
    if (!list) TAGS.set(canvas, (list = []));
    var key = def + '|' + box.map(Math.round).join(',');
    for (var i = 0; i < list.length; i++) if (list[i].k === key) return;
    list.push({ k: key, def: def, box: box, alpha: alpha, colors: colors });
  }

  function patchText(name) {
    var fn = ORIG[name];
    var patched = function (text, x, y) {
      if (S.depth > 0) return fn.apply(this, arguments);
      S.depth++;
      try {
        var s = String(text), def = S.owner != null ? S.owner : s, drawn = s;
        if (S.owner == null && SWAP.has(s)) drawn = SWAP.get(s);
        if (SWAP.has(def)) S.used.add(def);
        var onStage = this.canvas === stage();
        if (S.rec) noteText(def);
        if ((S.rec && S.hits && onStage) || !onStage) {
          var alpha = this.globalAlpha * styleAlpha(name === 'fillText' ? this.fillStyle : this.strokeStyle);
          var colors = colorKeysFor(name === 'fillText' ? this.fillStyle : this.strokeStyle);
          var box = boxOf(this, drawn, x, y);
          if (onStage) textHit(def, drawn, box, alpha, colors);
          else tag(this.canvas, def, box, alpha, colors);
        }
        if (drawn === s) return fn.apply(this, arguments);
        var args = Array.prototype.slice.call(arguments);
        args[0] = drawn;
        return fn.apply(this, args);
      } finally {
        S.depth--;
      }
    };
    protos.forEach(function (p) { p[name] = patched; });
  }
  patchText('fillText');
  patchText('strokeText');

  var measure = function (text) {
    if (S.depth > 0 || S.owner != null) return ORIG.measureText.apply(this, arguments);
    var s = String(text);
    if (!SWAP.has(s)) return ORIG.measureText.apply(this, arguments);
    S.depth++;
    try { return ORIG.measureText.call(this, SWAP.get(s)); } finally { S.depth--; }
  };
  protos.forEach(function (p) { p.measureText = measure; });

  var drawImage = function (img) {
    var tags = img && TAGS.get(img);
    if (!tags || !tags.length || S.depth > 0) return ORIG.drawImage.apply(this, arguments);
    var a = arguments, sx = 0, sy = 0, sw = img.width, sh = img.height, dx, dy, dw, dh;
    if (a.length >= 9) { sx = a[1]; sy = a[2]; sw = a[3]; sh = a[4]; dx = a[5]; dy = a[6]; dw = a[7]; dh = a[8]; }
    else if (a.length >= 5) { dx = a[1]; dy = a[2]; dw = a[3]; dh = a[4]; }
    else { dx = a[1]; dy = a[2]; dw = sw; dh = sh; }
    var M = this.getTransform(), ga = this.globalAlpha, onStage = this.canvas === stage();
    for (var i = 0; i < tags.length; i++) {
      var t = tags[i];
      var x0 = dx + (t.box[0] - sx) * dw / sw, y0 = dy + (t.box[1] - sy) * dh / sh;
      var x1 = dx + (t.box[2] - sx) * dw / sw, y1 = dy + (t.box[3] - sy) * dh / sh;
      var box = mapRect(M, x0, y0, x1, y1);
      if (onStage) {
        if (S.rec) {
          noteText(t.def);
          if (S.hits) textHit(t.def, SWAP.has(t.def) ? SWAP.get(t.def) : t.def, box, t.alpha * ga, t.colors);
        }
      } else tag(this.canvas, t.def, box, t.alpha * ga, t.colors);
    }
    return ORIG.drawImage.apply(this, arguments);
  };
  protos.forEach(function (p) { p.drawImage = drawImage; });

  // ---------- palettes ----------
  var PAL = new Map(); // name -> target object
  function installPalettes() {
    PALETTE_NAMES.forEach(function (name) {
      if (PAL.has(name)) return;
      var obj = window[name];
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
      if (!Object.keys(obj).some(function (k) { return typeof obj[k] === 'string'; })) return;
      var proxy = new Proxy(obj, {
        get: function (t, k, r) {
          var v = Reflect.get(t, k, r);
          if (typeof k !== 'string' || typeof v !== 'string') return v;
          var key = 'color.' + name + '.' + k;
          if (!S.colors.has(key)) S.colors.set(key, { palette: name, name: k, default: v });
          return COLOR.has(key) ? COLOR.get(key) : v;
        },
      });
      try { window[name] = proxy; } catch (e) { return; }
      if (window[name] === proxy) PAL.set(name, obj);
    });
  }

  // ---------- kit profiles ----------
  var KIT = null;
  function wrapSliced(fnName, argIndex) {
    var fn = window[fnName];
    if (typeof fn !== 'function' || fn.__cutWrapped) return;
    var w = function () {
      var args = Array.prototype.slice.call(arguments), s = args[argIndex];
      if (typeof s !== 'string' || S.owner != null) return fn.apply(this, args);
      var prev = S.owner;
      S.owner = s;
      if (SWAP.has(s)) args[argIndex] = SWAP.get(s);
      try { return fn.apply(this, args); } finally { S.owner = prev; }
    };
    w.__cutWrapped = true;
    try { window[fnName] = w; } catch (e) { /* not writable */ }
  }
  function profile() {
    installPalettes();
    if (KIT) return KIT;
    if (typeof window.typed === 'function' && typeof window.SCENE === 'function' && typeof window.glowText === 'function') {
      KIT = 'a';
      wrapSliced('typed', 1);   // typed(c, s, ...) draws s.slice(0, n)
    } else if (typeof window.stampImg === 'function' && typeof window.bpText === 'function') {
      KIT = 'b';
      wrapSliced('bpText', 1);  // bpText(c, s, ...) draws s.slice(0, n)
    }
    return KIT;
  }
  profile();
  document.addEventListener('DOMContentLoaded', profile);
  window.__cut_kit = profile;

  // ---------- explicit settings ----------
  window.param = function (key, def, opts) {
    opts = opts || {};
    key = String(key);
    if (S.rec && !S.params.has(key)) {
      S.params.set(key, { type: opts.type || (typeof def === 'number' ? 'number' : /^#|^rgb|^hsl/.test(String(def)) ? 'color' : 'text'), label: opts.label || key, default: def, min: opts.min, max: opts.max });
    }
    if (!PARAM.has(key)) return def;
    var v = PARAM.get(key);
    return typeof def === 'number' ? Number(v) : v;
  };
  window.param.__cut = true;
  window.hit = function (id, x, y, w, h, label, keys) {
    if (!(S.rec && S.hits)) return;
    var st = stage(); if (!st) return;
    var ctx = st.getContext('2d');
    var box = mapRect(ctx.getTransform(), x, y, x + w, y + h);
    addHit(String(id), label == null ? String(id) : String(label), Array.isArray(keys) ? keys.map(String) : [], box, ctx.globalAlpha);
  };
  window.hit.__cut = true;

  // ---------- schema and hits ----------
  function duration() { return window.__cut_duration ? window.__cut_duration() : 0; }
  function render(t) { window.__cut_render(t); }

  function scan() {
    profile();
    var D = duration(), times = [];
    if (!(D > 0) || !isFinite(D) || D > 600) throw new Error('this page reports a duration of ' + D + ' s: no scan');
    var step = Math.max(SCAN_STEP, D / 240); // at most ~240 renders, however long the comp
    for (var t = 0; t < D - 1e-9; t += step) times.push(t);
    times.push(Math.max(0, D - 0.001));
    S.rec = true;
    try { times.forEach(render); } finally { S.rec = false; }
    S.scanned = true;
  }

  window.__cut_schema = function () {
    if (!S.scanned) scan();
    var keys = keyMap(), out = [];
    S.texts.forEach(function (d) {
      out.push({ key: keys.get(d), type: 'text', label: d.length > 60 ? d.slice(0, 57) + '...' : d, default: d, value: SWAP.has(d) ? SWAP.get(d) : d });
    });
    S.colors.forEach(function (c, key) {
      out.push({ key: key, type: 'color', label: c.palette + '.' + c.name, default: c.default, value: COLOR.has(key) ? COLOR.get(key) : c.default });
    });
    S.params.forEach(function (p, key) {
      var e = { key: key, type: p.type, label: p.label, default: p.default, value: PARAM.has(key) ? PARAM.get(key) : p.default };
      if (p.min != null) e.min = p.min;
      if (p.max != null) e.max = p.max;
      out.push(e);
    });
    return out;
  };

  /** Hits for the frame at t: boxes in 0..10000 of the stage, top-most last. */
  window.__cut_hits = function (t) {
    profile();
    if (!KEYS_IN && !S.scanned) scan();
    S.hits = [];
    S.rec = true;
    try { render(t); } finally { S.rec = false; }
    var out = S.hits.map(function (h) { return { id: h.id, label: h.label, keys: h.keys, x0: h.x0, y0: h.y0, x1: h.x1, y1: h.y1 }; });
    S.hits = null;
    return out;
  };

  /** Text overrides that were actually drawn since load (stale check after a bake). */
  window.__cut_used = function () { return Array.from(S.used); };
})();
