// Draws one review mark (pen, box, arrow, text) on a canvas. Mark coordinates are 0..10000 of the frame.
// Used by the standalone Director page (ui/director.html) and passed to director.js as host.renderMark.

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function renderMark(ctx, m, ox, oy, w, h) {
  if (!m || w <= 0 || h <= 0) return;
  const kind = m.t || m.kind || m.tool || 'pen';
  const color = m.c || m.color || '#ff3b30';
  const rawSize = Number(m.w || m.size) || 8;
  const strokeW = Math.max(1.5, rawSize * (w / 1000));

  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = strokeW;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const toX = (nx) => ox + (Number(nx) / 10000) * w;
  const toY = (ny) => oy + (Number(ny) / 10000) * h;
  const flatPts = Array.isArray(m.p)
    ? m.p
    : Array.isArray(m.pts)
      ? m.pts.flat()
      : [];

  if (kind === 'pen') {
    if (flatPts.length < 2) {
      ctx.restore();
      return;
    }
    if (flatPts.length < 4) {
      ctx.beginPath();
      ctx.arc(toX(flatPts[0]), toY(flatPts[1]), strokeW / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(toX(flatPts[0]), toY(flatPts[1]));
      for (let i = 2; i + 1 < flatPts.length; i += 2) {
        ctx.lineTo(toX(flatPts[i]), toY(flatPts[i + 1]));
      }
      ctx.stroke();
    }
  } else if (kind === 'box' || kind === 'rect') {
    const x0 = flatPts.length >= 4 ? flatPts[0] : m.x0;
    const y0 = flatPts.length >= 4 ? flatPts[1] : m.y0;
    const x1 = flatPts.length >= 4 ? flatPts[flatPts.length - 2] : m.x1;
    const y1 = flatPts.length >= 4 ? flatPts[flatPts.length - 1] : m.y1;
    if (x0 != null && x1 != null) {
      const px0 = toX(x0);
      const py0 = toY(y0);
      const px1 = toX(x1);
      const py1 = toY(y1);
      ctx.strokeRect(Math.min(px0, px1), Math.min(py0, py1), Math.abs(px1 - px0), Math.abs(py1 - py0));
    }
  } else if (kind === 'arrow') {
    const x0 = flatPts.length >= 4 ? flatPts[0] : m.x0;
    const y0 = flatPts.length >= 4 ? flatPts[1] : m.y0;
    const x1 = flatPts.length >= 4 ? flatPts[flatPts.length - 2] : m.x1;
    const y1 = flatPts.length >= 4 ? flatPts[flatPts.length - 1] : m.y1;
    if (x0 != null && x1 != null) {
      const px0 = toX(x0);
      const py0 = toY(y0);
      const px1 = toX(x1);
      const py1 = toY(y1);
      const head = Math.max(8, strokeW * 3.2);
      const angle = Math.atan2(py1 - py0, px1 - px0);
      ctx.beginPath();
      ctx.moveTo(px0, py0);
      ctx.lineTo(px1, py1);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(px1, py1);
      ctx.lineTo(px1 - head * Math.cos(angle - Math.PI / 6), py1 - head * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(px1 - head * Math.cos(angle + Math.PI / 6), py1 - head * Math.sin(angle + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    }
  } else if (kind === 'text' && (m.s || m.text)) {
    const px = toX(flatPts[0] ?? m.x ?? 5000);
    const py = toY(flatPts[1] ?? m.y ?? 5000);
    const fontPx = Math.max(12, Math.round(w * 0.024 * (rawSize / 8)));
    ctx.font = `700 ${fontPx}px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif`;
    ctx.textBaseline = 'top';
    const text = String(m.s || m.text);
    const metrics = ctx.measureText(text);
    const padX = Math.max(4, Math.round(fontPx * 0.35));
    const padY = Math.max(2, Math.round(fontPx * 0.2));
    const boxW = metrics.width + padX * 2;
    const boxH = fontPx * 1.25 + padY * 2;
    const drawX = clamp(px, ox + 2, ox + w - boxW - 2);
    const drawY = clamp(py, oy + 2, oy + h - boxH - 2);
    ctx.fillStyle = 'rgba(10, 14, 16, 0.82)';
    ctx.beginPath();
    ctx.roundRect(drawX, drawY, boxW, boxH, Math.max(3, Math.round(fontPx * 0.25)));
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(1, strokeW * 0.35);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fillText(text, drawX + padX, drawY + padY);
  }
  ctx.restore();
}
