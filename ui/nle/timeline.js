// Cut.app timeline: every track, Final Cut tools (select, blade, trim, position, range), drag with a live ghost of the
// ripple, snapping, skimming, filmstrips and waveforms. Every change goes out as ai-cut ops through ctx.edit().

import { takeCount } from './ctxmenu.js';
import {
  clamp, clampZoom, editPoints, findItem, fitZoom, fToX, hitEdge, isDialogue, isMusic, isV1, itemEnd, neighbourAt, trackNeighbour,
  reorderTarget, rulerTicks, snapFrame, tc, totalOf, trackHeight, trackLabel, trackOrder, xToF,
} from './geom.js';
import { Nothing, bladeItemOps, edgeOps, moveOps, rippleTrimOps, slideOps, slipOps, trackToggleOp } from './opbuild.js';

const HEAD_W = 168;
const DRAG_PX = 3;
const THUMB_H = 72; // px of the thumbnail JPEGs asked for
const WAVE_MAX_W = 4096;
const TAKES_SVG = '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="3.5" y="1" width="7.5" height="6" rx="1" fill="none" stroke="currentColor"/><rect x="1" y="4" width="7.5" height="6" rx="1" fill="currentColor"/></svg>';
const LOCK_SVG = '<svg class="lock" viewBox="0 0 12 12" aria-label="Approved"><rect x="2" y="5.5" width="8" height="5.5" rx="1" fill="#57b97a"/><path d="M4 5.5V4a2 2 0 0 1 4 0v1.5" stroke="#57b97a" stroke-width="1.4" fill="none"/></svg>';
const FLAGS = [['mute', 'M', 'Mute'], ['solo', 'S', 'Solo'], ['lock', 'L', 'Lock'], ['hidden', 'H', 'Hide']];

export function createTimeline(ctx) {
  const { S, el } = ctx;
  let drag = null; // the gesture in progress
  let renderedKey = '';
  let scrollTimer = 0;
  const peaks = new Map(); // file -> Promise<{pps, peaks}> | data

  const fps = () => S.tl?.fps || 24;
  const laneX = (clientX) => clientX - el.rows.getBoundingClientRect().left - HEAD_W;
  const laneW = () => Math.max(200, el.scroll.clientWidth - HEAD_W);
  const visibleF = () => {
    const x0 = el.scroll.scrollLeft;
    const pad = laneW();
    return [xToF(Math.max(0, x0 - pad), S.ppf), xToF(x0 + laneW() + pad, S.ppf)];
  };

  // ---- what a clip shows ----
  const slotOf = (i) => (i.slot != null ? S.tl.slots?.[i.slot] : null);
  const candOf = (i) => {
    const s = slotOf(i);
    return s?.candidates?.[s.active] ?? null;
  };
  function clipClass(track, i) {
    if (track.kind === 'captions') return 'cap';
    if (i.kind === 'text') return 'text';
    if (isV1(track)) return 'v1';
    if (track.kind === 'video') return 'over';
    if (track.kind === 'gfx') return 'gfx';
    if (isDialogue(track)) return 'vo';
    if (isMusic(track)) return 'music';
    return 'sfx';
  }
  function labelOf(track, i) {
    if (track.kind === 'captions') return i.en || i.zh || '';
    if (i.kind === 'text') return i.text;
    if (isDialogue(track)) return `${i.line ?? i.id}`;
    if (i.slot) {
      const s = slotOf(i);
      const n = Object.keys(s?.candidates ?? {}).length;
      return `${i.slot}${n > 1 ? ` (take ${s.active})` : ''}`;
    }
    if (typeof i.file === 'string') return i.file.split('/').pop();
    return i.id;
  }
  /** {file, t0_s, len_s} of the picture shown by a clip, or null. */
  function pictureOf(track, i) {
    if (track.kind === 'captions' || i.kind === 'text' || track.kind === 'audio') return null;
    const c = candOf(i);
    const file = c?.file ?? (typeof i.file === 'string' ? i.file : null);
    if (!file || /\.(wav|mp3|m4a|aac|flac|ogg|aiff?)$/i.test(file)) return null;
    const a = Number.isInteger(i.src_in_f) ? i.src_in_f : 0;
    const b = Number.isInteger(i.src_out_f) ? i.src_out_f : a + i.dur_f;
    return { file, t0: a / fps(), len: Math.max(0, b - a) / fps() };
  }
  /** {file, off_s, speed} of the sound drawn as a waveform, or null. */
  function soundOf(track, i) {
    if (isDialogue(track)) {
      const l = S.tl.vo_lines?.[i.line];
      const file = (l?.active != null && l.candidates?.[l.active]?.file) || l?.wav || (i.line ? `vo/lines/${i.line}.wav` : null);
      return file ? { file, off: (i.in_f ?? 0) / fps(), speed: 1 } : null;
    }
    if (track.kind === 'audio' && typeof i.file === 'string') return { file: i.file, off: (i.in_f ?? 0) / fps(), speed: 1 };
    if (isV1(track) || track.kind === 'video') {
      const c = candOf(i);
      if (!c?.file || c.has_audio === false || i.audio?.enabled === false || !i.audio) return null;
      return { file: c.file, off: (i.src_in_f ?? 0) / fps(), speed: i.speed || 1 };
    }
    return null;
  }

  // ---- render ----
  function render() {
    if (!S.tl) {
      el.rows.innerHTML = '';
      return;
    }
    const total = totalOf(S.tl);
    const width = HEAD_W + fToX(total, S.ppf) + Math.max(400, laneW() * 0.5);
    el.canvas.style.width = `${width}px`;
    const [f0, f1] = visibleF();
    const tracks = trackOrder(S.tl);
    const tint = S.tint;
    const parts = [];
    for (const t of tracks) {
      const h = trackHeight(t);
      const cls = ['tl-row', isV1(t) ? 'v1' : '', t.lock ? 'locked' : '', t.mute ? 'muted' : '', t.hidden ? 'hidden' : ''].join(' ');
      const flags = FLAGS.filter(([f]) => !(f === 'hidden' && t.kind === 'audio') && !(f === 'mute' && (t.kind === 'captions' || t.kind === 'gfx')))
        .map(([f, short, name]) => `<button type="button" data-flag="${f}" data-track="${ctx.esc(t.id)}" aria-pressed="${Boolean(t[f])}" title="${name} ${ctx.esc(trackLabel(t))}" aria-label="${name} ${ctx.esc(trackLabel(t))}">${short}</button>`)
        .join('');
      let lane = '';
      if (isV1(t)) {
        // gaps on the storyline
        const items = [...t.items].sort((a, b) => a.start_f - b.start_f);
        let end = 0;
        for (const i of items) {
          if (i.start_f > end) lane += `<div class="tl-gap" style="left:${fToX(end, S.ppf)}px;width:${fToX(i.start_f - end, S.ppf)}px" title="Gap"></div>`;
          end = Math.max(end, itemEnd(i));
        }
      }
      for (const i of t.items) {
        const x = fToX(i.start_f, S.ppf);
        const w = Math.max(2, fToX(i.dur_f, S.ppf) - 1);
        const vis = itemEnd(i) >= f0 && i.start_f <= f1;
        const k = clipClass(t, i);
        const c = ['clip', k, takeCount(S.tl, i) > 1 ? 'multi' : '', S.sel.has(i.id) ? 'sel' : '', i.enabled === false ? 'off' : '', tint.has(i.id) ? 'agent' : S.moved?.has(i.id) ? 'moved' : ''].join(' ');
        const label = labelOf(t, i);
        const title = `${label}\n${tc(i.start_f, fps())} for ${(i.dur_f / fps()).toFixed(2)} s${tint.has(i.id) ? `\nChanged by ${tint.get(i.id)}` : S.moved?.has(i.id) ? `\nMoved along after an edit by ${S.moved.get(i.id)}` : ''}${i.enabled === false ? '\nSwitched off' : ''}`;
        let inner = '';
        if (vis && w > 6) {
          const pic = pictureOf(t, i);
          if (pic) {
            const th = Math.max(20, h - 4 - (k === 'v1' ? 16 : 0));
            const tw = Math.round((th * 16) / 9);
            const n = clamp(Math.ceil(w / tw), 1, 10);
            let imgs = '';
            for (let j = 0; j < n; j++) {
              const tt = Math.round((pic.t0 + ((j + 0.5) / n) * pic.len) * 2) / 2;
              imgs += `<img src="${ctx.thumbUrl(pic.file, tt, THUMB_H)}" alt="" style="width:${tw}px" loading="lazy" decoding="async" draggable="false">`;
            }
            inner += `<div class="strip">${imgs}</div>`;
          }
          if (soundOf(t, i)) inner += `<canvas class="wave" data-wave="${ctx.esc(i.id)}"></canvas>`;
        }
        inner += `<span class="lbl">${ctx.esc(label)}</span>`;
        const nTakes = takeCount(S.tl, i);
        if (nTakes > 1) {
          const obj = i.slot ? S.tl.slots[i.slot] : S.tl.vo_lines[i.line];
          inner += `<button type="button" class="takes-pill" data-takes="${ctx.esc(i.id)}"${slotOf(i)?.locked ? ' style="right:18px"' : ''} title="${nTakes} takes, ${ctx.esc(obj.active ?? '')} in the cut. Click to see and switch">${TAKES_SVG}${w > 70 ? `${ctx.esc(obj.active ?? '')} of ${nTakes}` : nTakes}</button>`;
        }
        if (slotOf(i)?.locked) inner += LOCK_SVG;
        const edge = S.edge?.id === i.id ? S.edge.side : null;
        inner += `<div class="edge in${edge === 'in' ? ' sel' : ''}"></div><div class="edge out${edge === 'out' ? ' sel' : ''}"></div>`;
        lane += `<div class="${c}" data-id="${ctx.esc(i.id)}" style="left:${x}px;width:${w}px" title="${ctx.esc(title)}">${inner}</div>`;
      }
      parts.push(`<div class="${cls}" style="height:${h}px" data-track="${ctx.esc(t.id)}"><div class="tl-head"><span class="name" title="${ctx.esc(t.id)}">${ctx.esc(trackLabel(t))}</span>${flags}</div><div class="tl-lane tool-${S.tool}" data-track="${ctx.esc(t.id)}">${lane}</div></div>`);
    }
    el.rows.innerHTML = parts.join('');
    renderRuler();
    renderRange();
    placePlayhead();
    drawWaves();
    renderedKey = `${S.tl.rev}:${S.ppf}`;
  }

  function renderRuler() {
    const [f0, f1] = visibleF();
    const t = rulerTicks(f0, f1, S.ppf, fps());
    let html = '';
    for (const f of t.minor) html += `<div class="tick" style="left:${fToX(f, S.ppf)}px"></div>`;
    for (const f of t.major) html += `<div class="tick major" style="left:${fToX(f, S.ppf)}px"><span>${tc(f, fps()).replace(/^00:/, '')}</span></div>`;
    for (const m of S.tl?.markers ?? []) html += `<div class="marker" style="left:${fToX(m.at_f, S.ppf)}px" title="${ctx.esc(m.label || 'Marker')}"></div>`;
    el.rulerLane.innerHTML = html;
    el.corner.textContent = `${tc(totalOf(S.tl), fps())}`;
    el.corner.title = 'Length of the cut';
  }

  function renderRange() {
    const r = S.range;
    if (!r || r.out_f == null || r.in_f == null || r.out_f <= r.in_f || S.mode === 'source') {
      el.range.hidden = true;
      return;
    }
    el.range.hidden = false;
    el.range.style.left = `${HEAD_W + fToX(r.in_f, S.ppf)}px`;
    el.range.style.width = `${fToX(r.out_f - r.in_f, S.ppf)}px`;
  }

  function placePlayhead() {
    el.playhead.style.left = `${HEAD_W + fToX(S.playhead, S.ppf)}px`;
  }

  /** While playing, jump the view a page when the playhead leaves it (no continuous scrolling). */
  function follow() {
    const x = fToX(S.playhead, S.ppf);
    const x0 = el.scroll.scrollLeft;
    if (x < x0 || x > x0 + laneW() - 20) el.scroll.scrollLeft = Math.max(0, x - 40);
  }

  // ---- waveforms ----
  function peaksFor(file) {
    if (!peaks.has(file)) {
      peaks.set(file, ctx.getPeaks(file).then((d) => {
        peaks.set(file, d);
        return d;
      }, () => {
        peaks.set(file, { peaks: [], pps: 50 });
        return null;
      }));
    }
    return peaks.get(file);
  }
  function drawWaves() {
    for (const cv of el.rows.querySelectorAll('canvas[data-wave]')) {
      const hit = findItem(S.tl, cv.dataset.wave);
      if (!hit) continue;
      const snd = soundOf(hit.track, hit.item);
      const p = peaksFor(snd.file);
      if (p && typeof p.then === 'function') p.then((d) => d && cv.isConnected && paintWave(cv, hit.item, snd, d));
      else paintWave(cv, hit.item, snd, p);
    }
  }
  function paintWave(cv, item, snd, d) {
    if (!d?.peaks?.length) return;
    const w = Math.min(WAVE_MAX_W, Math.max(1, Math.round(cv.clientWidth)));
    const h = Math.max(1, Math.round(cv.clientHeight));
    cv.width = w;
    cv.height = h;
    const g = cv.getContext('2d');
    g.fillStyle = 'rgba(210,240,220,.75)';
    const durS = (item.dur_f / fps()) * snd.speed;
    const per = durS / w;
    for (let x = 0; x < w; x++) {
      const a = Math.floor((snd.off + x * per) * d.pps);
      const b = Math.max(a + 1, Math.floor((snd.off + (x + 1) * per) * d.pps));
      let m = 0;
      for (let k = a; k < b && k < d.peaks.length; k++) if (d.peaks[k] > m) m = d.peaks[k];
      const bh = Math.max(1, Math.round((m / 255) * (h - 1)));
      g.fillRect(x, h - bh, 1, bh);
    }
  }

  // ---- zoom ----
  function setZoom(ppf, anchorF = null) {
    const old = S.ppf;
    const next = clampZoom(ppf);
    if (next === old) return;
    const af = anchorF ?? S.playhead;
    const screenX = fToX(af, old) - el.scroll.scrollLeft;
    S.ppf = next;
    render();
    el.scroll.scrollLeft = Math.max(0, fToX(af, next) - screenX);
    ctx.onZoom();
  }
  const fit = () => {
    setZoom(fitZoom(totalOf(S.tl), laneW()));
    el.scroll.scrollLeft = 0;
  };

  // ---- pointer gestures ----
  const snapOn = () => S.snap;
  function snapped(f, exclude = [], e = null) {
    if (!snapOn(e)) return { f, snapped: false };
    return snapFrame(f, editPoints(S.tl, { exclude, extra: [S.playhead, S.range?.in_f, S.range?.out_f] }), S.ppf);
  }
  function showSnap(s) {
    el.snapline.hidden = !s?.snapped;
    if (s?.snapped) el.snapline.style.left = `${HEAD_W + fToX(s.f, S.ppf)}px`;
  }

  el.rows.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-flag]');
    if (!b) return;
    const t = S.tl.tracks.find((x) => x.id === b.dataset.track);
    if (t) ctx.edit([trackToggleOp(t, b.dataset.flag)], null);
  });

  el.rows.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('.tl-head, .takes-pill')) return;
    const laneEl = e.target.closest('.tl-lane');
    if (!laneEl || !S.tl) return;
    e.preventDefault();
    el.scroll.focus({ preventScroll: true });
    const track = S.tl.tracks.find((t) => t.id === laneEl.dataset.track);
    const x = laneX(e.clientX);
    const f = xToF(x, S.ppf);
    const clipEl = e.target.closest('.clip');
    const hit = clipEl ? findItem(S.tl, clipEl.dataset.id) : null;
    const base = { x0: e.clientX, y0: e.clientY, f0: f, moved: false, pointerId: e.pointerId, track, alt: e.altKey };

    if (S.tool === 'range' || (!hit && S.tool === 'range')) {
      drag = { ...base, kind: 'range' };
      S.range = { in_f: snapped(f).f, out_f: null };
      renderRange();
    } else if (!hit) {
      if (!e.shiftKey && !e.metaKey) ctx.select([], null);
      drag = { ...base, kind: 'scrub' };
      ctx.seek(snapped(f).f);
    } else if (S.tool === 'blade') {
      const at = snapped(f).f;
      try {
        ctx.edit(bladeItemOps(S.tl, hit.item.id, at), `Cut ${labelOf(hit.track, hit.item)} at ${tc(at, fps())}.`);
      } catch (err) {
        if (err instanceof Nothing) ctx.say(err.message);
        else throw err;
      }
      return;
    } else {
      const edge = hitEdge(hit.item, x, S.ppf);
      if (e.shiftKey || e.metaKey) ctx.toggleSelect(hit.item.id);
      else if (!S.sel.has(hit.item.id) || edge) ctx.select([hit.item.id], edge ? { id: hit.item.id, side: edge } : null);
      let kind = 'click';
      if (track.lock) kind = 'click';
      else if (edge && (S.tool === 'select' || S.tool === 'trim')) kind = 'trim'; // narration trims too (8 Dec 2026)
      else if (!edge && S.tool === 'trim') kind = isV1(track) ? (e.altKey ? 'slide' : 'slip') : 'click';
      else if (S.tool === 'select' || S.tool === 'position') kind = 'move';
      drag = { ...base, kind, hit, edge, clipEl, grabOffsetF: f - hit.item.start_f };
      if (kind === 'trim' && isV1(track)) {
        // the narration floor (GET /api/cut/trim-range): the ghost stops there once it arrives
        const d = drag;
        ctx.getJSON('/api/cut/trim-range', { id: hit.item.id }).then((r) => {
          if (Number.isInteger(r?.min_dur_f)) d.floor = { min_dur_f: r.min_dur_f, why: r.why };
        }, () => {});
      }
    }
    try {
      el.rows.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  });

  el.rows.addEventListener('pointermove', (e) => {
    const x = laneX(e.clientX);
    const f = xToF(x, S.ppf);
    if (!drag) {
      if (S.skim && S.tl && e.target.closest('.tl-lane')) {
        el.skim.hidden = false;
        el.skim.style.left = `${HEAD_W + fToX(f, S.ppf)}px`;
        ctx.viewer.skimTo(f);
      }
      hoverCursor(e, x);
      return;
    }
    if (!drag.moved && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < DRAG_PX) return;
    drag.moved = true;
    const dt = f - drag.f0;
    if (drag.kind === 'scrub') {
      const s = snapped(f);
      showSnap(s);
      ctx.seek(s.f);
    } else if (drag.kind === 'range') {
      const s = snapped(f);
      showSnap(s);
      S.range = { in_f: Math.min(drag.f0, s.f), out_f: Math.max(drag.f0, s.f) };
      renderRange();
      ctx.status(`Range ${tc(S.range.in_f, fps())} to ${tc(S.range.out_f, fps())} (${((S.range.out_f - S.range.in_f) / fps()).toFixed(2)} s)`);
    } else if (drag.kind === 'trim') ghostTrim(dt, e);
    else if (drag.kind === 'slip') {
      drag.dt = dt;
      ctx.status(`Slip ${labelOf(drag.track, drag.hit.item)}: ${dt > 0 ? 'earlier' : 'later'} picture by ${Math.abs(dt)} frames`);
    } else if (drag.kind === 'slide') ghostSlide(dt);
    else if (drag.kind === 'move') ghostMove(e, f);
  });

  function hoverCursor(e, x) {
    const clipEl = e.target.closest('.clip');
    for (const c of el.rows.querySelectorAll('.clip.can-trim-in, .clip.can-trim-out')) c.classList.remove('can-trim-in', 'can-trim-out');
    if (!clipEl || !(S.tool === 'select' || S.tool === 'trim')) return;
    const hit = findItem(S.tl, clipEl.dataset.id);
    if (!hit || isDialogue(hit.track) || hit.track.lock) return;
    const edge = hitEdge(hit.item, x, S.ppf);
    if (edge) clipEl.classList.add(`can-trim-${edge}`);
  }

  el.rows.addEventListener('pointerleave', () => {
    if (!S.skim || drag) return;
    el.skim.hidden = true;
    ctx.viewer.skimTo(S.playhead);
  });

  el.rows.addEventListener('pointerup', (e) => finish(e, false));
  el.rows.addEventListener('pointercancel', (e) => finish(e, true));

  function clearGhost() {
    for (const c of el.rows.querySelectorAll('.clip')) {
      c.style.transform = '';
      c.classList.remove('ghost');
    }
    el.rows.querySelector('.tl-insert')?.remove();
    showSnap(null);
  }

  function finish(e, cancelled) {
    const d = drag;
    drag = null;
    try {
      el.rows.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (!d) return;
    showSnap(null);
    if (cancelled) {
      clearGhost();
      render();
      return;
    }
    if (!d.moved) {
      if (d.kind !== 'scrub' && d.kind !== 'range') ctx.seek(d.f0);
      if (d.kind === 'range') {
        S.range = null;
        renderRange();
      }
      return;
    }
    const f = xToF(laneX(e.clientX), S.ppf);
    const run = (fn, text) => {
      try {
        const ops = fn();
        ctx.edit(ops, text);
      } catch (err) {
        clearGhost();
        render();
        if (err instanceof Nothing) ctx.say(err.message);
        else ctx.say(err.message, 'bad');
      }
    };
    const name = d.hit ? labelOf(d.track, d.hit.item) : '';
    if (d.kind === 'trim') run(() => (d.result?.ops ?? edgeOps(S.tl, d.hit.item.id, d.edge, d.dt ?? 0, { tool: S.tool }).ops), d.result?.kind === 'roll' ? `Rolled the cut at ${name}.` : `Trimmed ${name}.`);
    else if (d.kind === 'slip') run(() => slipOps(S.tl, d.hit.item.id, d.dt ?? f - d.f0), `Slipped ${name}.`);
    else if (d.kind === 'slide') run(() => slideOps(S.tl, d.hit.item.id, d.dt ?? f - d.f0), `Slid ${name}.`);
    else if (d.kind === 'move') {
      const overRow = document.elementFromPoint(e.clientX, e.clientY)?.closest('.tl-row');
      const toTrack = overRow?.dataset.track ?? null;
      const dest = toTrack && S.tl.tracks.find((t) => t.id === toTrack);
      const sameKind = dest && dest.kind === d.track.kind && (dest.role ?? null) === (d.track.role ?? null) && !isV1(dest) && !isV1(d.track);
      const dropF = d.snapF ?? f;
      run(() => moveOps(S.tl, d.hit.item.id, isV1(d.track) && S.tool !== 'position' ? f : dropF + d.grabOffsetF, { tool: S.tool, toTrack: sameKind ? toTrack : null, grabOffsetF: d.grabOffsetF }), `Moved ${name}.`);
    } else if (d.kind === 'scrub' || d.kind === 'range') {
      /* done live */
    }
  }

  // ---- ghosts ----
  const clipElOf = (id) => el.rows.querySelector(`.clip[data-id="${CSS.escape(id)}"]`);

  function ghostTrim(dtRaw, e) {
    const d = drag;
    const item = d.hit.item;
    const edgeF = d.edge === 'out' ? itemEnd(item) : item.start_f;
    const s = snapped(edgeF + dtRaw, [item.id], e);
    showSnap(s);
    const dt = s.f - edgeF;
    d.dt = dt;
    clearGhostTransforms();
    let res;
    try {
      res = edgeOps(S.tl, item.id, d.edge, dt, { tool: S.tool, floor: d.floor ?? null });
    } catch (err) {
      d.result = null;
      if (err instanceof Nothing) ctx.status(err.message);
      return;
    }
    d.result = res;
    const me = clipElOf(item.id);
    if (res.kind === 'edge') {
      if (me) {
        me.style.left = `${fToX(res.start_f, S.ppf)}px`;
        me.style.width = `${Math.max(2, fToX(res.dur_f, S.ppf) - 1)}px`;
      }
      ctx.status(`Trim ${res.d > 0 ? '+' : ''}${res.d} frames, ${labelOf(d.track, item)} now ${(res.dur_f / fps()).toFixed(2)} s${res.why ? `. ${res.why}` : ''}`);
      return;
    }
    if (res.kind === 'roll') {
      const rollDt = res.ops[0][1].delta_f;
      const other = isV1(d.track) ? neighbourAt(S.tl, item, d.edge) : trackNeighbour(d.track, item, d.edge);
      const [left, right] = d.edge === 'out' ? [item, other] : [other, item];
      const le = clipElOf(left.id);
      const re = clipElOf(right.id);
      if (le) le.style.width = `${Math.max(2, fToX(left.dur_f + rollDt, S.ppf) - 1)}px`;
      if (re) {
        re.style.left = `${fToX(right.start_f + rollDt, S.ppf)}px`;
        re.style.width = `${Math.max(2, fToX(right.dur_f - rollDt, S.ppf) - 1)}px`;
      }
      ctx.status(`Roll ${rollDt > 0 ? '+' : ''}${rollDt} frames${res.why ? `: ${res.why}` : ''}`);
      return;
    }
    const newDur = res.dur_f;
    const shift = newDur - item.dur_f;
    if (me) me.style.width = `${Math.max(2, fToX(newDur, S.ppf) - 1)}px`;
    // the live ripple: everything that starts at or after the old end moves with it (music stays)
    for (const t of S.tl.tracks) {
      if (isMusic(t)) continue;
      for (const i of t.items) {
        if (i.id === item.id || i.start_f < itemEnd(item)) continue;
        const c = clipElOf(i.id);
        if (c) c.style.transform = `translateX(${fToX(shift, S.ppf)}px)`;
      }
    }
    ctx.status(`Ripple trim ${shift > 0 ? '+' : ''}${shift} frames, ${labelOf(d.track, item)} now ${(newDur / fps()).toFixed(2)} s${res.why ? `. ${res.why}` : ''}`);
  }

  function clearGhostTransforms() {
    if (!S.tl) return;
    for (const t of S.tl.tracks) {
      for (const i of t.items) {
        const c = clipElOf(i.id);
        if (!c) continue;
        c.style.transform = '';
        c.style.left = `${fToX(i.start_f, S.ppf)}px`;
        c.style.width = `${Math.max(2, fToX(i.dur_f, S.ppf) - 1)}px`;
      }
    }
  }

  function ghostSlide(dt) {
    const d = drag;
    d.dt = dt;
    const me = clipElOf(d.hit.item.id);
    if (me) me.style.transform = `translateX(${fToX(dt, S.ppf)}px)`;
    ctx.status(`Slide ${dt > 0 ? '+' : ''}${dt} frames`);
  }

  function ghostMove(e, f) {
    const d = drag;
    const item = d.hit.item;
    const me = d.clipEl;
    if (!me) return;
    me.classList.add('ghost');
    if (isV1(d.track) && S.tool !== 'position') {
      me.style.transform = `translateX(${e.clientX - d.x0}px)`;
      const t = reorderTarget(S.tl, item.id, f);
      let mark = el.rows.querySelector('.tl-insert');
      const lane = me.parentElement;
      if (!mark) {
        mark = document.createElement('div');
        mark.className = 'tl-insert';
        lane.append(mark);
      }
      mark.style.left = `${fToX(t.at_f, S.ppf)}px`;
      ctx.status(t.same ? 'Drop here: no change' : `Move ${labelOf(d.track, item)} ${t.before ? `before ${t.before}` : 'to the end'}`);
      return;
    }
    const s = snapped(f - d.grabOffsetF, [item.id], e);
    const s2 = s.snapped ? s : snapped(f - d.grabOffsetF + item.dur_f, [item.id], e);
    const start = s.snapped ? s.f : s2.snapped ? s2.f - item.dur_f : f - d.grabOffsetF;
    showSnap(s.snapped ? s : s2);
    d.snapF = Math.max(0, start);
    me.style.transform = `translate(${fToX(d.snapF - item.start_f, S.ppf)}px, ${e.clientY - d.y0}px)`;
    ctx.status(`Move ${labelOf(d.track, item)} to ${tc(d.snapF, fps())}`);
  }

  // ---- ruler: scrub ----
  el.rulerLane.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const at = (ev) => xToF(ev.clientX - el.rulerLane.getBoundingClientRect().left, S.ppf);
    ctx.seek(snapped(at(e)).f);
    el.rulerLane.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const s = snapped(at(ev));
      showSnap(s);
      ctx.seek(s.f);
    };
    const up = () => {
      showSnap(null);
      el.rulerLane.removeEventListener('pointermove', move);
      el.rulerLane.removeEventListener('pointerup', up);
    };
    el.rulerLane.addEventListener('pointermove', move);
    el.rulerLane.addEventListener('pointerup', up);
  });

  // double-click a picture clip: open its take as the source
  el.rows.addEventListener('dblclick', (e) => {
    const clipEl = e.target.closest('.clip');
    const hit = clipEl && findItem(S.tl, clipEl.dataset.id);
    if (!hit || !hit.item.slot) return;
    ctx.openSlotSource(hit.item.slot, null, hit.item);
  });

  // Mouse (a two-wheel mouse such as the MX Master): the main wheel zooms around the pointer, the thumb wheel (sideways deltaX) scrolls left
  // and right as usual, Option + wheel scrolls the tracks up and down. Pinch (ctrl+wheel) zooms too.
  // Zoom steps are gathered per frame so a fast spin re-renders once per frame, not once per wheel event.
  let zoomDelta = 0;
  let zoomAt = 0;
  let zoomRaf = 0;
  el.scroll.addEventListener(
    'wheel',
    (e) => {
      if (e.altKey) return; // tracks up/down
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const dy = e.deltaY * unit;
      if (!e.ctrlKey && Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return; // sideways: the browser scrolls
      e.preventDefault();
      zoomDelta += e.ctrlKey ? dy * 4 : dy;
      zoomAt = xToF(laneX(e.clientX), S.ppf);
      if (!zoomRaf)
        zoomRaf = requestAnimationFrame(() => {
          zoomRaf = 0;
          const d = Math.max(-400, Math.min(400, zoomDelta));
          zoomDelta = 0;
          setZoom(S.ppf * Math.exp(-d * 0.0025), zoomAt);
        });
    },
    { passive: false },
  );
  el.scroll.addEventListener('scroll', () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      if (!drag) render(); // filmstrips and waveforms only for what is on screen
    }, 140);
  });

  /** Timeline frame under a screen x (right-click menu). */
  const frameAt = (clientX) => Math.max(0, Math.round(xToF(laneX(clientX), S.ppf)));
  return { render, renderRange, placePlayhead, follow, setZoom, fit, laneW, labelOf, frameAt, get dragging() { return Boolean(drag); }, get key() { return renderedKey; } };
}

export { rippleTrimOps };
