// Cut.app viewer. Inside Cut.app (window.webkit.messageHandlers.cut) the native AVPlayer plays behind a transparent
// hole: this module reports the hole's rect, sends the plan URL and transport messages, and takes native events.
// In a plain browser it plays the rendered preview MP4 (Director's method). Captions and text cards are drawn here
// over the picture in both cases. Contract: docs/DESIGN.md "Cut.app contract", Bridge.

import { clamp, findItem, isV1, itemEnd, previewToTimeline, tc, timelineToPreview } from './geom.js';

export function createViewer(ctx) {
  const { S, el } = ctx;
  const native = window.webkit?.messageHandlers?.cut ?? null;
  const post = (type, data = {}) => {
    if (!native) return;
    try {
      native.postMessage({ type, ...data });
    } catch (e) {
      console.warn('cut bridge', e);
    }
  };
  if (native) { document.body.classList.add('native'); document.documentElement.classList.add('native'); }

  const video = el.video;
  let rafId = 0;
  let reverseTimer = 0;
  let lastPlanUrl = '';
  let srcPlanUrl = '';
  let manifestKey = '';
  let sentRect = '';

  // ---- native -> page ----
  window.cutNative = {
    on(evt) {
      try {
        handleNative(evt ?? {});
      } catch (e) {
        console.error('cutNative.on', e);
      }
    },
  };

  function handleNative(e) {
    switch (e.type) {
      case 'ready':
        sentRect = '';
        sendRect();
        lastPlanUrl = '';
        syncPlan();
        break;
      case 'time':
        if (Number.isFinite(e.f)) ctx.onTime(Math.round(e.f), Boolean(e.playing), Number(e.rate) || 0);
        break;
      case 'plan-loaded':
        // reopening an episode: the native player starts at 0, the page remembers where the editor was
        if (S.pendingSeek != null && S.mode !== 'source') {
          const f = S.pendingSeek;
          S.pendingSeek = null;
          seek(f);
        }
        if (Array.isArray(e.warnings) && e.warnings.length) ctx.status(`${e.warnings.length} playback warning(s): ${String(e.warnings[0]).slice(0, 120)}`);
        break;
      case 'ended':
        ctx.onTime(S.mode === 'source' ? S.srcF : S.playhead, false, 0);
        break;
      case 'error':
        ctx.say(e.message || 'The player had a problem.', 'bad');
        break;
      case 'menu':
        ctx.menu(e.command);
        break;
      case 'drop':
        ctx.importPaths(e.paths);
        break;
      case 'opened':
        if (typeof e.root === 'string' && e.root) location.search = `?root=${encodeURIComponent(e.root)}`;
        break;
      default:
        break;
    }
  }

  // ---- the hole's rect, in CSS px of the web view ----
  function sendRect() {
    const r = el.hole.getBoundingClientRect();
    const key = `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`;
    if (key === sentRect) return;
    sentRect = key;
    post('viewer', { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
    layoutOverlay();
  }
  new ResizeObserver(() => {
    sendRect();
    layoutOverlay();
  }).observe(el.hole);
  window.addEventListener('resize', sendRect);

  // ---- plan / source ----
  const planUrl = () => `/api/cut/plan?root=${encodeURIComponent(S.root)}`;

  /** Native: (re)send the plan URL when the rev changed (the native side keeps its time). */
  function syncPlan() {
    if (!native || !S.tl) return;
    if (S.mode === 'source') {
      if (srcPlanUrl && srcPlanUrl !== lastPlanUrl) {
        lastPlanUrl = srcPlanUrl;
        post('plan', { url: srcPlanUrl });
      }
      return;
    }
    const url = `${planUrl()}&rev=${S.tl.rev}`;
    if (url === lastPlanUrl) return;
    lastPlanUrl = url;
    post('plan', { url });
  }

  // ---- plain browser: the preview mp4 ----
  const mItems = () => S.preview?.manifest?.items ?? [];
  const stale = () => Boolean(S.preview?.manifest && S.preview.manifest.rev !== S.tl?.rev);
  const fps = () => S.tl?.fps || 24;

  function previewUrl() {
    const m = S.preview?.manifest;
    return m?.file ? `${ctx.mediaUrl(m.file)}&v=${encodeURIComponent(m.built_at ?? '')}` : '';
  }

  function showEmpty(text, button = null) {
    el.empty.hidden = !text;
    el.empty.innerHTML = '';
    if (!text) return;
    const p = document.createElement('div');
    p.textContent = text;
    el.empty.append(p);
    if (button) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = button.label;
      b.onclick = button.run;
      el.empty.append(b);
    }
  }

  /** Called after every timeline reload: keep the player on the newest preview (browser) or plan (native). */
  function sync() {
    if (native) {
      showEmpty('');
      syncPlan();
      render();
      return;
    }
    if (S.mode === 'source') return render();
    const m = S.preview?.manifest;
    if (!S.preview?.built || !m?.file) {
      manifestKey = '';
      video.removeAttribute('src');
      showEmpty(S.preview?.building ? 'Making the preview of the cut...' : 'No preview of this cut yet.', S.preview?.building ? null : { label: 'Make preview', run: () => ctx.makePreview() });
      return render();
    }
    showEmpty('');
    const key = `${m.file}|${m.built_at}|${m.rev}`;
    if (key !== manifestKey) {
      const wasPlaying = S.playing;
      manifestKey = key;
      load(previewUrl(), (timelineToPreview(S.playhead, mItems(), S.tl, stale()) + 0.1) / fps(), wasPlaying);
    }
    render();
  }

  function load(src, time, play) {
    stopLoops();
    el.img.hidden = true;
    video.hidden = false;
    video.src = src;
    video.addEventListener(
      'loadedmetadata',
      () => {
        try {
          video.currentTime = Math.max(0, time);
        } catch {
          /* ignore */
        }
        if (play) video.play().catch(() => {});
      },
      { once: true },
    );
  }

  const curPf = () => Math.floor((video.currentTime || 0) * fps() + 1e-3);
  const curF = () => (S.mode === 'source' ? curPf() : previewToTimeline(curPf(), mItems(), S.tl, stale()));

  function tick() {
    rafId = 0;
    if (native) return;
    ctx.onTime(curF(), !video.paused, S.rate || (video.paused ? 0 : 1));
    if (!video.paused) rafId = requestAnimationFrame(tick);
  }
  video.addEventListener('play', () => {
    if (!rafId) rafId = requestAnimationFrame(tick);
  });
  video.addEventListener('pause', () => ctx.onTime(curF(), false, 0));
  video.addEventListener('ended', () => ctx.onTime(curF(), false, 0));
  video.addEventListener('seeked', () => {
    if (video.paused) ctx.onTime(curF(), false, 0);
  });

  function stopLoops() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    clearInterval(reverseTimer);
    reverseTimer = 0;
  }

  // ---- transport (both modes) ----
  function play() {
    if (native) {
      // optimistic: a second click before the player's first tick must pause, not play again
      S.rate = 1;
      S.playing = true;
      ctx.onTime(S.mode === 'source' ? S.srcF : S.playhead, true, 1);
      post('play');
      return;
    }
    clearInterval(reverseTimer);
    reverseTimer = 0;
    video.playbackRate = 1;
    S.rate = 1;
    video.play().catch((e) => ctx.say(`Cannot play: ${e.message}`, 'bad'));
  }
  function pause() {
    S.rate = 0;
    if (native) {
      ctx.onTime(S.mode === 'source' ? S.srcF : S.playhead, false, 0);
      post('pause');
      return;
    }
    stopLoops();
    video.pause();
    ctx.onTime(curF(), false, 0);
  }
  const toggle = () => (S.playing || S.rate ? pause() : play());

  /** J / K / L: rate r (negative = backwards). */
  function setRate(r) {
    S.rate = r;
    if (native) {
      if (!r) post('pause');
      else post('rate', { r });
      return;
    }
    clearInterval(reverseTimer);
    reverseTimer = 0;
    if (!r) return pause();
    if (r > 0) {
      video.playbackRate = r;
      video.play().catch(() => {});
      return;
    }
    video.pause();
    const stepMs = 1000 / fps();
    reverseTimer = setInterval(() => {
      const t = video.currentTime + (r * stepMs) / 1000;
      if (t <= 0) {
        video.currentTime = 0;
        return setRate(0);
      }
      video.currentTime = t;
      ctx.onTime(curF(), true, r);
    }, stepMs);
  }

  /** Seek to timeline frame f (or source frame in source mode). */
  function seek(f, { exact = true } = {}) {
    const frame = Math.max(0, Math.round(f));
    if (native) {
      post('seek', { f: frame, exact });
      return;
    }
    if (!video.src) return;
    const pf = S.mode === 'source' ? frame : timelineToPreview(frame, mItems(), S.tl, stale());
    try {
      video.currentTime = (pf + 0.1) / fps();
    } catch {
      /* not loaded yet */
    }
  }

  function step(n) {
    if (native) {
      post('step', { n });
      return;
    }
    pause();
    seek((S.mode === 'source' ? S.srcF : S.playhead) + n);
  }

  // ---- source mode (a bin take in the viewer, with I/O) ----
  function openSource(src) {
    pause();
    S.mode = 'source';
    S.source = src;
    S.srcF = src.in_f ?? 0;
    el.viewerWhat.textContent = src.label;
    el.viewerWhat.title = `Browser clip: ${src.file ?? src.label}`;
    el.viewerBack.hidden = false;
    if (native) {
      srcPlanUrl = `/api/cut/source-plan?root=${encodeURIComponent(S.root)}&file=${encodeURIComponent(src.file)}`;
      syncPlan();
      setTimeout(() => seek(S.srcF), 60);
    } else if (src.kind === 'image') {
      stopLoops();
      video.removeAttribute('src');
      video.hidden = true;
      el.img.src = src.url;
      el.img.hidden = false;
    } else {
      load(src.url, (S.srcF + 0.1) / fps(), false);
    }
    showEmpty('');
    render();
    ctx.renderAll();
  }

  function backToTimeline() {
    if (S.mode !== 'source') return;
    pause();
    S.mode = 'timeline';
    el.viewerWhat.textContent = S.tl?.title || 'Timeline';
    el.viewerWhat.title = 'The cut';
    el.viewerBack.hidden = true;
    srcPlanUrl = '';
    manifestKey = '';
    lastPlanUrl = '';
    if (native) {
      syncPlan();
      setTimeout(() => seek(S.playhead), 60);
    }
    sync();
    ctx.renderAll();
  }

  // ---- overlay: captions and text cards over the picture ----
  function fitted() {
    const r = el.hole.getBoundingClientRect();
    const [w, h] = S.tl?.size ?? [1920, 1080];
    const s = Math.min(r.width / w, r.height / h) || 0;
    return { left: (r.width - w * s) / 2, top: (r.height - h * s) / 2, width: w * s, height: h * s };
  }
  function layoutOverlay() {
    const f = fitted();
    Object.assign(el.overlay.style, { left: `${f.left}px`, top: `${f.top}px`, width: `${f.width}px`, height: `${f.height}px`, fontSize: `${Math.max(9, f.height * 0.042)}px` });
  }

  /** Captions and texts at frame f: from the plan when it matches the timeline's rev, else straight from the timeline. */
  function overlayAt(f) {
    const caps = [];
    const texts = [];
    const tracks = S.tl?.tracks ?? [];
    if (S.plan && S.plan.rev === S.tl?.rev) {
      for (const c of S.plan.captions ?? []) if (c.start_f <= f && f < c.end_f) caps.push({ text: c.text ?? c.en ?? c.zh ?? '', pos: c.pos });
      // Cut.app's viewer shows a text item as its rendered card (a still layer with card: true): draw only the rest
      const cards = native ? new Set((S.plan.video ?? []).filter((ly) => ly.card).map((ly) => ly.item ?? ly.id)) : new Set();
      for (const t of S.plan.texts ?? []) if (t.start_f <= f && f < t.end_f && !cards.has(t.id)) texts.push(t.text);
    } else {
      for (const t of tracks) {
        if (t.hidden) continue;
        for (const i of t.items) {
          if (!(i.start_f <= f && f < itemEnd(i))) continue;
          if (t.kind === 'captions') caps.push({ text: i.en || i.zh || '', pos: i.pos });
          else if (i.kind === 'text' && i.enabled !== false && !(native && cardIds().has(i.id))) texts.push(i.text);
        }
      }
    }
    return { caps: caps.filter((c) => c.text), texts: texts.filter(Boolean) };
  }

  /** Text items the last plan already shows as card layers (the native viewer plays that plan until the next one). */
  function cardIds() {
    return new Set((S.plan?.video ?? []).filter((ly) => ly.card).map((ly) => ly.item ?? ly.id));
  }

  let lastOverlay = '';
  // ---- source scrub bar: an opened browser clip can be dragged through (Final Cut skims it) ----
  const srcDur = () => Math.max(1, S.source?.dur_f ?? 1);
  function renderScrub() {
    const on = S.mode === 'source' && S.source && S.source.kind !== 'image';
    el.scrub.hidden = !on;
    if (!on) return;
    const d = srcDur();
    el.scrubHead.style.left = `${(Math.min(S.srcF, d) / d) * 100}%`;
    const a = S.source.in_f;
    const b = S.source.out_f;
    el.scrubRange.hidden = a == null && b == null;
    el.scrubRange.style.left = `${((a ?? 0) / d) * 100}%`;
    el.scrubRange.style.width = `${(((b ?? d) - (a ?? 0)) / d) * 100}%`;
  }
  let scrubSeekAt = 0;
  function scrubTo(f) {
    S.srcF = Math.max(0, Math.min(srcDur() - 1, Math.round(f)));
    renderScrub();
    ctx.renderTransport?.();
    // AVPlayer gets at most one exact seek per animation frame while dragging
    if (scrubSeekAt) return;
    scrubSeekAt = requestAnimationFrame(() => {
      scrubSeekAt = 0;
      seek(S.srcF);
    });
  }
  const scrubFrameAt = (clientX) => {
    const r = el.scrub.getBoundingClientRect();
    return ((clientX - r.left) / Math.max(1, r.width)) * srcDur();
  };
  el.scrub.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    pause();
    el.scrub.setPointerCapture(e.pointerId);
    scrubTo(scrubFrameAt(e.clientX));
    const move = (ev) => scrubTo(scrubFrameAt(ev.clientX));
    const up = () => {
      el.scrub.removeEventListener('pointermove', move);
      el.scrub.removeEventListener('pointerup', up);
      el.scrub.removeEventListener('pointercancel', up);
    };
    el.scrub.addEventListener('pointermove', move);
    el.scrub.addEventListener('pointerup', up);
    el.scrub.addEventListener('pointercancel', up);
  });
  // wheels over the viewer or the bar scrub an opened clip (main wheel and thumb wheel alike)
  let wheelAcc = 0;
  const onWheel = (e) => {
    if (S.mode !== 'source' || !S.source || S.source.kind === 'image') return;
    e.preventDefault();
    pause();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const d = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit;
    wheelAcc += (d / 400) * srcDur() * 0.1; // a full slow spin covers about a tenth of the clip
    const n = Math.trunc(wheelAcc);
    if (!n) return;
    wheelAcc -= n;
    scrubTo(S.srcF + n);
  };
  el.scrub.addEventListener('wheel', onWheel, { passive: false });
  el.stage.addEventListener('wheel', onWheel, { passive: false });

  function render() {
    renderScrub();
    const f = S.mode === 'source' ? S.srcF : S.playhead;
    let html = '';
    if (S.mode === 'source') {
      const s = S.source;
      if (s) html = `<div class="src-io tabular">In ${s.in_f != null ? tc(s.in_f, fps()) : 'not set'} &nbsp; Out ${s.out_f != null ? tc(s.out_f, fps()) : 'not set'}</div>`;
    } else {
      const { caps, texts } = overlayAt(f);
      html += caps.map((c) => `<div class="cap" style="${c.pos === 'top' ? 'top:6%' : 'bottom:7%'}">${ctx.esc(c.text)}</div>`).join('');
      html += texts.map((t) => `<div class="card">${ctx.esc(t)}</div>`).join('');
    }
    if (html !== lastOverlay) {
      el.overlay.innerHTML = html;
      lastOverlay = html;
    }
  }

  /** Pointer skimming: show frame f without moving the playhead (paused only). */
  function skimTo(f) {
    if (S.playing) return;
    seek(f, { exact: false });
  }

  return { native: Boolean(native), post, sync, syncPlan, play, pause, toggle, setRate, seek, step, openSource, backToTimeline, render, skimTo, sendRect, curF };
}

/** The V1 or overlay item under the playhead, for tint clearing while playing. */
export function playedIds(tl, f) {
  const out = [];
  for (const t of tl?.tracks ?? []) for (const i of t.items) if (i.start_f <= f && f < itemEnd(i)) out.push(i.id);
  return out;
}
export { clamp, findItem, isV1 };
