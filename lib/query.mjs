// ai-cut read helpers shared by the CLI, the MCP server and the daemon routes.

import { flaggedTargets } from './lint.mjs';
import { fail, framesToSeconds, timecode } from './schema.mjs';

export const allItems = (tl) => tl.tracks.flatMap((t) => t.items);
export const endOf = (tl) => Math.max(0, ...allItems(tl).map((i) => i.start_f + i.dur_f));
const seconds = (frames, tl) => framesToSeconds(frames, tl.fps).toFixed(2);

/** flagged = exactly the redo queue's entries (slots and VO lines with a redo verdict, placed on any track or not). */
export function counts(tl) {
  const reviewables = [...Object.values(tl.slots), ...Object.values(tl.vo_lines)];
  return {
    flagged: flaggedTargets(tl).length,
    locked: reviewables.filter((r) => r.locked).length,
  };
}

export function show(tl) {
  const verdicts = {};
  for (const slot of Object.values(tl.slots)) {
    const v = slot.review?.verdict || '(none)';
    verdicts[v] = (verdicts[v] ?? 0) + 1;
  }
  const lockedSlots = Object.values(tl.slots).filter((s) => s.locked).length;
  const lockedLines = Object.values(tl.vo_lines).filter((l) => l.locked).length;
  const notes = Array.isArray(tl.legacy?.import_notes) ? tl.legacy.import_notes : [];
  return {
    text: [
      `${tl.title} (${tl.episode_id})  ${tl.fps} fps  rev ${tl.rev}  ${seconds(endOf(tl), tl)} s (${endOf(tl)} f)`,
      `tracks: ${tl.tracks.map((t) => `${t.id} ${t.items.length}`).join(', ')}`,
      `slot verdicts: ${Object.entries(verdicts).map(([v, n]) => `${v} ${n}`).join(', ')}`,
      `locked: ${lockedSlots + lockedLines} (slots ${lockedSlots}, vo lines ${lockedLines})`,
      ...(notes.length ? [`import left behind (${notes.length}):`, ...notes.map((n) => `  ${n.kind ?? 'note'}: ${n.message ?? n}`)] : []),
    ].join('\n'),
    data: {
      title: tl.title, fps: tl.fps, rev: tl.rev, duration_f: endOf(tl), tracks: Object.fromEntries(tl.tracks.map((t) => [t.id, t.items.length])), verdicts, locked: lockedSlots + lockedLines,
      ...(notes.length ? { import_notes: notes } : {}),
    },
  };
}

export function listItems(tl, trackId = 'V1') {
  const track = tl.tracks.find((t) => t.id === trackId);
  if (!track) throw fail('E_NOT_FOUND', `track ${trackId} not found`);
  const rows = track.items.map((item) => {
    const slot = tl.slots[item.slot];
    const file = slot?.candidates[slot.active]?.file ?? item.file ?? '-';
    const locked = slot?.locked || tl.vo_lines[item.vo_line ?? item.line]?.locked;
    return {
      id: item.id, slot: item.slot ?? item.line ?? '-', tc: timecode(item.start_f, tl.fps), dur_s: seconds(item.dur_f, tl),
      file, speed: item.speed ?? null, verdict: slot?.review?.verdict ?? '', locked: Boolean(locked),
    };
  });
  const text = rows.map((r) => [r.id, r.slot, r.tc, `${r.dur_s}s`, r.file, r.speed ? `x${r.speed}` : '-', r.verdict || '-', r.locked ? 'LOCK' : ''].join(' ').trim()).join('\n');
  return { text, data: rows };
}

export function getEntity(tl, id) {
  const found = {};
  const item = allItems(tl).find((i) => i.id === id);
  if (item) found.item = item;
  if (Object.hasOwn(tl.slots, id)) found.slot = tl.slots[id];
  if (Object.hasOwn(tl.vo_lines, id)) found.vo_line = tl.vo_lines[id];
  if (!Object.keys(found).length) throw fail('E_NOT_FOUND', `${id} is not an item, slot or VO line`);
  return found;
}

/** Log lines after a rev and/or after the actor's own last edit (excluding that actor). */
export function selectLog(log, { 'since-rev': sinceRev, 'since-actor': sinceActor } = {}) {
  let lines = log;
  if (sinceRev !== undefined && sinceRev !== null) lines = lines.filter((l) => l.rev > Number(sinceRev));
  if (sinceActor !== undefined && sinceActor !== null) {
    const lastMine = lines.findLastIndex((l) => l.actor === sinceActor);
    lines = lines.slice(lastMine + 1).filter((l) => l.actor !== sinceActor);
  }
  return lines;
}

export const logLine = (l) => `#${l.seq} r${l.rev} ${l.actor} ${l.op} ${JSON.stringify(l.args)}`;

/** Ids of every item, slot and VO line an op line touched (read from its inverse). */
export function touchedIds(line) {
  const a = line?.inverse?.args ?? {};
  const ids = [...Object.keys(a.slots ?? {}), ...Object.keys(a.vo_lines ?? {})];
  for (const change of Object.values(a.tracks ?? {})) ids.push(...Object.keys(change.items));
  for (const id of [...(a.drop_tracks ?? []), ...(a.add_tracks ?? []).map((x) => x.track?.id), ...Object.keys(a.track_fields ?? {})]) ids.push(id); // U3 tracks
  if (a.markers) ids.push('markers');
  for (const id of Object.keys(a.views ?? {})) ids.push(`view:${id}`); // P4 views: their own namespace
  return ids;
}

/** Unique ids touched by log lines after `sinceRev`, optionally skipping one actor's own lines. */
export function changedIds(log, sinceRev, { exceptActor } = {}) {
  const lines = log.filter((l) => l.rev > sinceRev && (exceptActor == null || l.actor !== exceptActor));
  return [...new Set(lines.flatMap(touchedIds))];
}
