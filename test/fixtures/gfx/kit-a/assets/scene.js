function draw(t) {
  var c = X; c.setTransform(1, 0, 0, 1, 0, 0);
  c.fillStyle = P.white; c.fillRect(0, 0, 1920, 1080);
  card(c, 'Cloudflare', 200, 300, P.rose, P.ink);
  card(c, 'Google', 200, 500, P.rose, P.ink);
  typed(c, 'move as soon as possible', 200, 760, 24 * SCENE(t * 1.5), P.red);
  c.save(); c.translate(1200, 600); c.scale(1.5, 1.5); c.drawImage(stamp('DRILL', P.red), 0, 0); c.restore();
}
