// Cut.app timeline geometry (ui/nle/geom.js): frames <-> pixels, zoom, timecode, snapping, hit testing, ordering.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  editPoints, findItem, fitZoom, fToX, hitEdge, MAX_PPF, MIN_PPF, neighbourAt, nextEdit, parseTc, prevEdit, previewToTimeline,
  reorderTarget, rippleGhost, rulerTicks, snapFrame, tc, timelineToPreview, totalOf, trackOrder, xToF, zoomIn, zoomOut,
} from '../ui/nle/geom.js';
import { fixture } from './_helpers.mjs';

test('frames and pixels round-trip; zoom stays in bounds; fit fills the lane', () => {
  assert.equal(fToX(48, 2), 96);
  assert.equal(xToF(97, 2), 49);
  assert.equal(xToF(-5, 2), 0);
  assert.equal(zoomIn(MAX_PPF), MAX_PPF);
  assert.equal(zoomOut(MIN_PPF), MIN_PPF);
  assert.ok(zoomIn(1) > 1 && zoomOut(1) < 1);
  const tl = fixture();
  assert.equal(totalOf(tl), 357);
  const ppf = fitZoom(totalOf(tl), 1248);
  assert.ok(Math.abs(357 * ppf - 1200) < 1, 'fit leaves a 48 px margin');
});

test('timecode formats and parses (absolute, relative, plain frames)', () => {
  assert.equal(tc(0, 24), '00:00:00:00');
  assert.equal(tc(24 * 3661 + 5, 24), '01:01:01:05');
  assert.equal(tc(25, 25), '00:00:01:00');
  assert.equal(parseTc('01:00', 24), 24);
  assert.equal(parseTc('1:02:03', 24), (62 * 24) + 3);
  assert.equal(parseTc('00:01:00:00', 24), 24 * 60);
  assert.equal(parseTc('120', 24), 120);
  assert.equal(parseTc('+12', 24, 100), 112);
  assert.equal(parseTc('-1:00', 24, 10), 0, 'never before 0');
  assert.equal(parseTc('abc', 24), null);
  assert.equal(parseTc('', 24), null);
});

test('track order: graphics on top, then overlays (V9 first), V1, captions, dialogue, music', () => {
  const tl = fixture();
  tl.tracks.push({ id: 'V2', kind: 'video', items: [] }, { id: 'V3', kind: 'video', items: [] });
  assert.deepEqual(trackOrder(tl).map((t) => t.id), ['G1', 'V3', 'V2', 'V1', 'CAP', 'A_VO', 'A_MUS']);
});

test('edit points and snapping within 8 px only', () => {
  const tl = fixture();
  const pts = editPoints(tl, { exclude: ['mus_a'] });
  assert.ok(pts.includes(0) && pts.includes(48) && pts.includes(120) && pts.includes(357));
  assert.deepEqual(snapFrame(51, pts, 2), { f: 48, snapped: true, to: 48 });
  assert.deepEqual(snapFrame(53, pts, 2), { f: 53, snapped: false, to: null }, '5 frames at 2 px/frame is 10 px: too far');
  assert.equal(prevEdit(tl, 120), 48);
  assert.equal(nextEdit(tl, 120), 216);
  assert.equal(nextEdit(tl, 400), 357);
});

test('edge hit testing and neighbours', () => {
  const tl = fixture();
  const { item } = findItem(tl, 'v1_002'); // 48..120
  assert.equal(hitEdge(item, 48 * 2 + 3, 2), 'in');
  assert.equal(hitEdge(item, 120 * 2 - 4, 2), 'out');
  assert.equal(hitEdge(item, 84 * 2, 2), null);
  assert.equal(neighbourAt(tl, item, 'out').id, 'v1_003');
  assert.equal(neighbourAt(tl, item, 'in').id, 'v1_001');
  assert.equal(neighbourAt(tl, findItem(tl, 'v1_005').item, 'out'), null);
});

test('reorder target: before the clip whose middle is past the drop frame; own place is a no-op', () => {
  const tl = fixture();
  assert.deepEqual(reorderTarget(tl, 'v1_005', 10), { before: 'v1_001', same: false, at_f: 0 });
  assert.equal(reorderTarget(tl, 'v1_001', 10).same, true);
  const end = reorderTarget(tl, 'v1_001', 350);
  assert.equal(end.before, null);
  assert.equal(end.at_f, 357);
});

test('ripple ghost and preview mapping when the preview is a rev behind', () => {
  assert.deepEqual(rippleGhost({ start_f: 48, dur_f: 72 }, 60), { start_f: 48, dur_f: 60, shiftFrom: 120, shift: -12 });
  const tl = fixture();
  const manifest = [{ id: 'v1_001', start_f: 0, dur_f: 48 }, { id: 'v1_002', start_f: 60, dur_f: 72 }];
  assert.equal(previewToTimeline(65, manifest, tl, true), 53);
  assert.equal(previewToTimeline(65, manifest, tl, false), 65);
  assert.equal(timelineToPreview(53, manifest, tl, true), 65);
});

test('ruler ticks keep major ticks at least 80 px apart', () => {
  const r = rulerTicks(0, 2400, 0.5, 24);
  assert.ok(r.major.length > 1);
  for (let i = 1; i < r.major.length; i++) assert.ok((r.major[i] - r.major[i - 1]) * 0.5 >= 80);
});
