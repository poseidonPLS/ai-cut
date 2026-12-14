window.__problems = [];
window.__render = function (t) { draw(t); };
window.__hf = { buildReady: { scene: Promise.resolve() } };
window.__render(0);
