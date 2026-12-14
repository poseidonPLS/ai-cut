function SCENE(D) {
  var c = cv.getContext('2d');
  return function (t) {
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.fillStyle = PP.paper; c.fillRect(0, 0, 1920, 1080);
    c.fillStyle = PP.cream; c.fillRect(120, 120, 900, 300);
    bpText(c, 'Medical records', 160, 260, { n: 15 * Math.min(1, t * 2), color: PP.ink });
    c.drawImage(stampImg(['STATE', 'SECRETS'], 90, PP.red), 1000, 500);
    bpText(c, 'for decades', 160, 900, { color: PP.teal });
  };
}
