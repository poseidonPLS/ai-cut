// Fixture mimicking kit A (mograph/a): globals txt / typed / stamp / glowText / SCENE, palette P, canvas cv.
var P = { ink: '#1b1b1f', rose: '#f4c6c6', white: '#ffffff', red: '#d22b2b', never: '#00ff00' };
var cv = document.getElementById('stage');
var X = cv.getContext('2d');
var FONT = 'bold 64px sans-serif';
function txt(c, s, x, y, col, font) {
  c.font = font || FONT; c.fillStyle = col; c.textBaseline = 'alphabetic'; c.fillText(s, x, y);
  return c.measureText(s).width;
}
function typed(c, s, x, y, n, col) { return txt(c, s.slice(0, Math.max(0, Math.round(n))), x, y, col); }
function glowText(c, s, x, y, col) { c.save(); c.globalAlpha = 0.04; txt(c, s, x + 3, y + 3, col); c.restore(); return txt(c, s, x, y, col); }
var _stamps = new Map();
function stamp(s, col) {
  var k = s + '|' + col;
  if (_stamps.has(k)) return _stamps.get(k);
  var o = document.createElement('canvas'); o.width = 600; o.height = 120;
  var c = o.getContext('2d'); c.font = 'bold 72px sans-serif'; c.fillStyle = col; c.fillText(s, 20, 90);
  _stamps.set(k, o); return o;
}
// a card whose width follows its text (the fit() the shim must keep honest)
function card(c, s, x, y, bg, fg) {
  c.font = FONT; var w = c.measureText(s).width;
  c.fillStyle = bg; c.fillRect(x - 24, y - 70, w + 48, 96);
  return txt(c, s, x, y, fg);
}
function SCENE(t) { return Math.max(0, Math.min(1, t)); }
