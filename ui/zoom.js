// Director tab: full-size still in a zoom / pan viewer (wheel or pinch to zoom, drag to pan, Esc closes).

let dlg = null;
let view = { s: 1, x: 0, y: 0 };

function ensure() {
  if (dlg) return dlg;
  dlg = document.createElement('dialog');
  dlg.className = 'cut-zoom-dialog';
  dlg.setAttribute('closedby', 'any');
  dlg.setAttribute('aria-labelledby', 'cut-zoom-title');
  dlg.innerHTML = `
    <div class="cut-zoom-shell">
      <div class="row-between">
        <h2 id="cut-zoom-title" class="cut-zoom-title">Frame</h2>
        <div class="cut-zoom-actions">
          <span class="muted-meta">Scroll or pinch to zoom, drag to move</span>
          <button type="button" class="btn-ghost" data-act="fit">Fit</button>
          <button type="button" class="btn-ghost" data-act="close">Close [Esc]</button>
        </div>
      </div>
      <div class="cut-zoom-view"></div>
    </div>`;
  document.body.appendChild(dlg);
  const vp = dlg.querySelector('.cut-zoom-view');
  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  vp.appendChild(img);
  const apply = () => {
    img.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.s})`;
  };
  const zoomAt = (cx, cy, factor) => {
    const r = vp.getBoundingClientRect();
    const px = cx - r.left;
    const py = cy - r.top;
    const s = Math.min(12, Math.max(1, view.s * factor));
    const k = s / view.s;
    view = { s, x: px - (px - view.x) * k, y: py - (py - view.y) * k };
    if (s === 1) view = { s: 1, x: 0, y: 0 };
    apply();
  };
  vp.addEventListener(
    'wheel',
    (ev) => {
      ev.preventDefault();
      zoomAt(ev.clientX, ev.clientY, Math.exp(-ev.deltaY * 0.0025));
    },
    { passive: false },
  );
  const pts = new Map();
  let pinch = null;
  vp.addEventListener('pointerdown', (ev) => {
    vp.setPointerCapture(ev.pointerId);
    pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) };
    }
  });
  vp.addEventListener('pointermove', (ev) => {
    const prev = pts.get(ev.pointerId);
    if (!prev) return;
    const cur = { x: ev.clientX, y: ev.clientY };
    pts.set(ev.pointerId, cur);
    if (pts.size === 2 && pinch) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, d / (pinch.d || d));
      pinch.d = d;
    } else if (pts.size === 1) {
      view.x += cur.x - prev.x;
      view.y += cur.y - prev.y;
      apply();
    }
  });
  const up = (ev) => {
    pts.delete(ev.pointerId);
    if (pts.size < 2) pinch = null;
    try {
      if (vp.hasPointerCapture(ev.pointerId)) vp.releasePointerCapture(ev.pointerId);
    } catch {
      /* already released */
    }
  };
  vp.addEventListener('pointerup', up);
  vp.addEventListener('pointercancel', up);
  vp.addEventListener('lostpointercapture', (ev) => {
    pts.delete(ev.pointerId);
    if (pts.size < 2) pinch = null;
  });
  // a drag or pinch cut short by closing the dialog must not leave a finger behind (the next touch would pinch)
  const forget = () => {
    pts.clear();
    pinch = null;
  };
  dlg.addEventListener('close', forget);
  dlg._forget = forget;
  vp.addEventListener('dblclick', (ev) => zoomAt(ev.clientX, ev.clientY, view.s > 1 ? 1 / view.s : 3));
  dlg.addEventListener('click', (ev) => {
    const act = ev.target.closest('[data-act]')?.dataset.act;
    if (act === 'close') dlg.close();
    if (act === 'fit') {
      view = { s: 1, x: 0, y: 0 };
      apply();
    }
  });
  // <dialog closedby="any"> fallback (Safari / WKWebView), same as the host
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    dlg.addEventListener('click', (ev) => {
      if (ev.target === dlg) dlg.close();
    });
  }
  dlg._apply = apply;
  return dlg;
}

export function openStill(url, title) {
  const d = ensure();
  view = { s: 1, x: 0, y: 0 };
  d._forget();
  d._apply();
  d.querySelector('.cut-zoom-title').textContent = title;
  d.querySelector('img').src = url;
  d.showModal();
}
