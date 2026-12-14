// Fixture mimicking kit B (mograph/b): stampImg (cached offscreen text), bpText (slices), PP palette, canvas #c, hf-seek.
var PP = { cream: '#f2e8d2', paper: '#fbf5e6', ink: '#2c2621', teal: '#21b3bb', red: '#d9472f', unread: '#123456' };
var cv = document.getElementById('c');
var MISSING = [];
var KIT = { ready: function () { return document.fonts.ready; } };
function bpText(c, s, x, y, o) {
  var n = o && o.n != null ? o.n : s.length;
  c.font = (o && o.font) || '600 56px sans-serif'; c.fillStyle = (o && o.color) || PP.ink;
  c.fillText(s.slice(0, Math.max(0, Math.floor(n))), x, y);
}
var _cache = new Map();
function stampImg(lines, size, color) {
  var k = lines.join('\n') + '|' + size + '|' + color;
  if (_cache.has(k)) return _cache.get(k);
  var o = document.createElement('canvas'); o.width = 900; o.height = Math.round(size * 1.3 * lines.length + 20);
  var c = o.getContext('2d'); c.font = 'bold ' + size + 'px sans-serif'; c.fillStyle = color;
  lines.forEach(function (l, i) { c.fillText(l, 10, size * 1.1 * (i + 1)); });
  _cache.set(k, o); return o;
}
