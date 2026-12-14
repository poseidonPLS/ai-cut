// ai-cut schema: version, frame math, validation. All times are integer frames at timeline.fps.

export const SCHEMA_VERSION = 1;

// The review verdicts.
export const VERDICTS = ['', 'approve', 'snip', 'fix', 'reroll', 'reject', 'superseded'];

/** Verdicts that ask for work: they put a slot or VO line on the redo queue. */
export const REDO_VERDICTS = ['snip', 'fix', 'reroll', 'reject'];

const REQUIRED_KEYS = ['schema_version', 'rev', 'episode_id', 'title', 'fps', 'vo_lines', 'slots', 'tracks', 'markers', 'seen'];

/** Build an Error carrying a machine-readable .code (E_LOCKED, E_NOT_FOUND, E_INVALID, E_OVERLAP, ...). */
export function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

export const secondsToFrames = (seconds, fps) => Math.round(seconds * fps);
export const framesToSeconds = (frames, fps) => frames / fps;

/** HH:MM:SS:FF, using the nominal (rounded) frame rate for the frame field. */
export function timecode(frames, fps) {
  const base = Math.round(fps);
  const pad = (n) => String(n).padStart(2, '0');
  const totalSeconds = Math.floor(frames / base);
  const hh = Math.floor(totalSeconds / 3600);
  const mm = Math.floor(totalSeconds / 60) % 60;
  return `${pad(hh)}:${pad(mm)}:${pad(totalSeconds % 60)}:${pad(frames % base)}`;
}

/** "120" -> 120 frames; "3.5s" -> round(3.5 * fps). */
export function parseTime(text, fps) {
  const s = String(text).trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (/^\d+(\.\d+)?s$/.test(s)) return secondsToFrames(parseFloat(s), fps);
  throw fail('E_INVALID', `bad time "${text}": use integer frames or seconds like 3.5s`);
}

const own = (obj, key) => Object.hasOwn(obj ?? {}, key);

const ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

/** A safe id: [A-Za-z0-9._-]{1,80}, never "." or "..". Ids reach file names and argv, so this is a security check. */
export const isId = (v) => typeof v === 'string' && ID_RE.test(v) && v !== '.' && v !== '..';

/** A safe media path: relative to the episode root, forward slashes, no "..", no leading "/" or "~", no backslash, no NUL. */
export function isRelPath(v) {
  if (typeof v !== 'string' || !v || v.length > 1024) return false;
  if (v.startsWith('/') || v.startsWith('~') || v.includes('\\') || v.includes('\0')) return false;
  if (/^[A-Za-z]:/.test(v)) return false;
  return v.split('/').every((part) => part !== '..');
}

/** Throw E_INVALID unless v is a safe id. */
export function assertId(v, what) {
  if (!isId(v)) throw fail('E_INVALID', `${what} must match [A-Za-z0-9._-]{1,80} (not "." or ".."), got ${JSON.stringify(v)}`);
}

/** Throw E_INVALID unless v is null/undefined or a safe relative media path. */
export function assertRelPath(v, what) {
  if (v != null && !isRelPath(v)) throw fail('E_INVALID', `${what} must be a relative path inside the episode (no "..", "/", "~", "\\"), got ${JSON.stringify(v)}`);
}

/** Errors for one candidate: its file and its provenance paths. */
export function candidatePathErrors(cand, where) {
  const errors = [];
  if (cand == null || typeof cand !== 'object') return [`${where} must be an object`];
  if (cand.file != null && !isRelPath(cand.file)) errors.push(`${where}.file is not a safe relative path: ${JSON.stringify(cand.file)}`);
  const prov = cand.provenance;
  if (prov != null && typeof prov === 'object') {
    if (prov.prompt_file != null && !isRelPath(prov.prompt_file)) errors.push(`${where}.provenance.prompt_file is not a safe relative path: ${JSON.stringify(prov.prompt_file)}`);
    if (prov.params_file != null && !(isRelPath(prov.params_file) && prov.params_file.split('/').every((x) => x && x !== '.'))) errors.push(`${where}.provenance.params_file is not a safe relative path: ${JSON.stringify(prov.params_file)}`);
    if (prov.refs != null) {
      if (!Array.isArray(prov.refs)) errors.push(`${where}.provenance.refs must be an array`);
      else prov.refs.forEach((r, i) => {
        if (!isRelPath(r)) errors.push(`${where}.provenance.refs[${i}] is not a safe relative path: ${JSON.stringify(r)}`);
      });
    }
  }
  return errors;
}


function checkIdsAndPaths(tl, errors) {
  for (const coll of ['slots', 'vo_lines']) {
    for (const [id, obj] of Object.entries(tl[coll] ?? {})) {
      if (!isId(id)) errors.push(`${coll} id ${JSON.stringify(id)} is not a safe id`);
      if (coll === 'vo_lines' && obj?.wav != null && !isRelPath(obj.wav)) errors.push(`vo_lines.${id}.wav is not a safe relative path: ${JSON.stringify(obj.wav)}`);
      for (const [cid, cand] of Object.entries(obj?.candidates ?? {})) {
        if (!isId(cid)) errors.push(`${coll}.${id}: candidate id ${JSON.stringify(cid)} is not a safe id`);
        errors.push(...candidatePathErrors(cand, `${coll}.${id}.candidates.${cid}`));
      }
    }
  }
  for (const track of tl.tracks ?? []) {
    if (!isId(track?.id)) errors.push(`track id ${JSON.stringify(track?.id)} is not a safe id`);
    for (const item of track?.items ?? []) {
      if (!isId(item?.id)) errors.push(`item id ${JSON.stringify(item?.id)} is not a safe id`);
      if (item?.file != null && !isRelPath(item.file)) errors.push(`item ${item.id}: file is not a safe relative path: ${JSON.stringify(item.file)}`);
    }
  }
  for (const m of tl.markers ?? []) if (!isId(m?.id)) errors.push(`marker id ${JSON.stringify(m?.id)} is not a safe id`);
}
const isFrame = (v) => Number.isInteger(v) && v >= 0;

function checkFrames(value, where, errors) {
  if (Array.isArray(value)) return value.forEach((v, i) => checkFrames(v, `${where}[${i}]`, errors));
  if (value === null || typeof value !== 'object') return;
  for (const [key, v] of Object.entries(value)) {
    if (/_f$/.test(key) && v !== null && !isFrame(v)) {
      errors.push(`${where}.${key} must be a non-negative integer frame, got ${JSON.stringify(v)}`);
    }
    checkFrames(v, `${where}.${key}`, errors);
  }
}

function checkItemRefs(tl, track, item, errors) {
  const where = `item ${item.id}`;
  if (item.slot != null && !own(tl.slots, item.slot) && !(track.kind === 'gfx' && item.file)) {
    errors.push(`${where}: slot "${item.slot}" does not exist`);
  }
  for (const key of ['vo_line', 'line']) {
    if (item[key] != null && !own(tl.vo_lines, item[key])) errors.push(`${where}: ${key} "${item[key]}" does not exist`);
  }
}

/** U3 track flags: each is true or absent (absent = off), so switching one off gives the old bytes back. */
export const TRACK_FLAGS = ['mute', 'solo', 'lock', 'hidden'];
/** U3 text items: the longest style name. */
export const TEXT_STYLE_MAX = 40;

function checkU3(track, item, errors) {
  if (Object.hasOwn(item, 'enabled') && item.enabled !== false) errors.push(`item ${item.id}: enabled is only ever false (leave it out for on)`);
  if (item.kind === 'text' && track.kind !== 'audio') {
    if (track.kind !== 'video' || track.id === 'V1') errors.push(`item ${item.id}: text items belong on an overlay video track (V2 and up), not ${track.id}`);
    if (typeof item.text !== 'string' || item.text.length > TEXT_LIMITS.text) errors.push(`item ${item.id}: a text item needs text of at most ${TEXT_LIMITS.text} characters`);
    if (item.style !== undefined && !(typeof item.style === 'string' && item.style.length <= TEXT_STYLE_MAX)) errors.push(`item ${item.id}: style must be a name of at most ${TEXT_STYLE_MAX} characters`);
  }
}

function checkTracks(tl, errors) {
  const trackIds = new Set();
  const itemIds = new Set();
  for (const track of tl.tracks) {
    if (trackIds.has(track.id)) errors.push(`duplicate track id ${track.id}`);
    trackIds.add(track.id);
    for (const flag of TRACK_FLAGS) if (Object.hasOwn(track, flag) && track[flag] !== true) errors.push(`track ${track.id}: ${flag} is only ever true (leave it out for off)`);
    for (const item of track.items) {
      checkU3(track, item, errors);
      if (itemIds.has(item.id)) errors.push(`duplicate item id ${item.id}`);
      itemIds.add(item.id);
      if (!isFrame(item.start_f) || !isFrame(item.dur_f)) errors.push(`item ${item.id}: start_f and dur_f are required frames`);
      if (Object.hasOwn(item, 'late_f')) {
        // VO re-timing: how far a narration line waits after its home (start_f - late_f); absent = 0
        if (!(track.kind === 'audio' && track.role === 'dialogue')) errors.push(`item ${item.id}: late_f is only for VO (dialogue) items`);
        else if (!(Number.isInteger(item.late_f) && item.late_f > 0)) errors.push(`item ${item.id}: late_f must be a whole number of frames above 0 (leave it out for 0)`);
        else if (isFrame(item.start_f) && item.start_f - item.late_f < 0) errors.push(`item ${item.id}: late_f is more than start_f`);
      }
      checkItemRefs(tl, track, item, errors);
    }
  }
}

function checkV1Order(tl, errors) {
  const v1 = tl.tracks.find((t) => t.id === 'V1');
  for (let i = 1; i < (v1?.items.length ?? 0); i++) {
    const prev = v1.items[i - 1];
    const cur = v1.items[i];
    if (cur.start_f < prev.start_f) errors.push(`V1 not sorted: ${cur.id} starts before ${prev.id}`);
    else if (cur.start_f < prev.start_f + prev.dur_f) errors.push(`V1 overlap: ${cur.id} starts inside ${prev.id}`);
  }
}

function checkReviewables(tl, errors) {
  for (const coll of ['slots', 'vo_lines']) {
    for (const [id, obj] of Object.entries(tl[coll])) {
      if (obj.active != null && !own(obj.candidates, obj.active)) errors.push(`${coll}.${id}: active "${obj.active}" is not a candidate`);
      const verdict = obj.review?.verdict;
      if (verdict !== undefined && !VERDICTS.includes(verdict)) errors.push(`${coll}.${id}: illegal verdict "${verdict}"`);
    }
  }
}

// ---- P4: views (Shorts, dubs), volume shapes, caption cut_f ----

const VIEW_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,39}$/;
/** How a view id must look, for messages. */
export const VIEW_ID_RULE = '1 to 40 letters, digits, ".", "_" or "-", not starting with "-" or "."';
/**
 * A view id: [A-Za-z0-9._-]{1,40}, not starting with "-" (argv flags) or "." (hidden / "." / ".."). It reaches file
 * names and argv, so this is a security check.
 */
export const isViewId = (v) => typeof v === 'string' && VIEW_ID_RE.test(v);
export const VIEW_KINDS = ['short', 'dub'];
export const VIEW_COLOURS = ['WHITE', 'YELLOW', 'CYAN', 'RED'];
/** A view's review verdicts: '' (none), approve, redo. */
export const VIEW_VERDICTS = ['', 'approve', 'redo'];
export const SHORT_LIMITS = { pieces: 4, hook: 3, end: 3, chars: 60 };
const SHORT_KEYS = ['kind', 'title', 'pieces', 'eyebrow', 'hook', 'end', 'captions', 'caption_srt', 'lang', 'review'];
const DUB_KEYS = ['kind', 'lang', 'title', 'lines_file', 'takes', 'max_speed', 'mute_clip_lines', 'review'];
export const GAIN_PTS_MAX = 64;
/** A dub language code: zh, yue, pt-BR, zh-Hant. py/views.py checks the same pattern (LANG_RE). */
export const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
export const isLangCode = (v) => typeof v === 'string' && LANG_RE.test(v);

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max) => typeof v === 'string' && v.length <= max;

/** Errors for [[text, colour], ...] lines (hook / end of a Short). */
function textLines(lines, where, errors) {
  if (!Array.isArray(lines) || lines.length > SHORT_LIMITS.hook) return errors.push(`${where} must be a list of at most ${SHORT_LIMITS.hook} [text, colour] lines`);
  lines.forEach((l, i) => {
    if (!Array.isArray(l) || l.length !== 2) return errors.push(`${where}[${i}] must be [text, colour]`);
    if (!isText(l[0], SHORT_LIMITS.chars) || !l[0].trim()) errors.push(`${where}[${i}] text must be 1 to ${SHORT_LIMITS.chars} characters`);
    if (!VIEW_COLOURS.includes(l[1])) errors.push(`${where}[${i}] colour must be one of ${VIEW_COLOURS.join(', ')}`);
  });
}

/** Errors for one view (shape only: whether its items still exist is lint's job). */
export function viewErrors(id, view, where = `views.${id}`) {
  const errors = [];
  if (!isViewId(id)) errors.push(`view id ${JSON.stringify(id)} must be ${VIEW_ID_RULE}`);
  if (!isObj(view)) return [...errors, `${where} must be an object`];
  if (!VIEW_KINDS.includes(view.kind)) return [...errors, `${where}.kind must be short or dub`];
  const allowed = view.kind === 'short' ? SHORT_KEYS : DUB_KEYS;
  for (const k of Object.keys(view)) if (!allowed.includes(k)) errors.push(`${where}: unknown field ${k} for a ${view.kind} view`);
  if (view.title !== undefined && !isText(view.title, 200)) errors.push(`${where}.title must be text of at most 200 characters`);
  if (view.review !== undefined) {
    if (!isObj(view.review)) errors.push(`${where}.review must be an object {verdict, note}`);
    else {
      if (view.review.verdict !== undefined && !VIEW_VERDICTS.includes(view.review.verdict)) errors.push(`${where}.review.verdict must be "", approve or redo`);
      if (view.review.note !== undefined && !isText(view.review.note, 2000)) errors.push(`${where}.review.note must be text of at most 2000 characters`);
    }
  }
  if (view.kind === 'short') {
    const p = view.pieces;
    if (!Array.isArray(p) || !p.length || p.length > SHORT_LIMITS.pieces) errors.push(`${where}.pieces must hold 1 to ${SHORT_LIMITS.pieces} [from item, to item] pairs`);
    else p.forEach((piece, i) => {
      if (!Array.isArray(piece) || piece.length !== 2 || !piece.every(isId)) errors.push(`${where}.pieces[${i}] must be [from item id, to item id]`);
    });
    if (view.eyebrow !== undefined && !isText(view.eyebrow, SHORT_LIMITS.chars)) errors.push(`${where}.eyebrow must be at most ${SHORT_LIMITS.chars} characters`);
    textLines(view.hook ?? [], `${where}.hook`, errors);
    textLines(view.end ?? [], `${where}.end`, errors);
    if (view.captions !== undefined && typeof view.captions !== 'boolean') errors.push(`${where}.captions must be true or false`);
    if (view.caption_srt != null && (typeof view.caption_srt !== 'string' || !view.caption_srt.toLowerCase().endsWith('.srt'))) errors.push(`${where}.caption_srt must be a path to an .srt file in the episode`);
    if (view.lang != null && !isLangCode(view.lang)) errors.push(`${where}.lang must be a language code like zh (captions, end card and fonts in that language)`);
  } else {
    if (!isLangCode(view.lang)) errors.push(`${where}.lang must be a language code like zh or pt-BR (lower-case language, optional -REGION)`);
    if (view.lines_file != null && !isRelPath(view.lines_file)) errors.push(`${where}.lines_file is not a safe relative path: ${JSON.stringify(view.lines_file)}`);
    if (!isObj(view.takes)) errors.push(`${where}.takes must be an object {line id: {file, dur_f}}`);
    else for (const [line, take] of Object.entries(view.takes)) {
      if (!isId(line)) errors.push(`${where}.takes: line id ${JSON.stringify(line)} is not a safe id`);
      if (!isObj(take) || !isRelPath(take.file)) errors.push(`${where}.takes.${line}.file is not a safe relative path: ${JSON.stringify(take?.file)}`);
      else if (!(Number.isInteger(take.dur_f) && take.dur_f > 0)) errors.push(`${where}.takes.${line}.dur_f must be a whole number of frames above 0`);
      else if (Object.keys(take).some((k) => k !== 'file' && k !== 'dur_f')) errors.push(`${where}.takes.${line} may only hold file and dur_f`);
    }
    if (view.max_speed !== undefined && !(typeof view.max_speed === 'number' && view.max_speed >= 1 && view.max_speed <= 2)) errors.push(`${where}.max_speed must be a number from 1 to 2`);
    if (view.mute_clip_lines !== undefined && !(Array.isArray(view.mute_clip_lines) && view.mute_clip_lines.every(isId))) errors.push(`${where}.mute_clip_lines must be a list of line ids`);
  }
  return errors;
}

/** Errors for a volume shape [[f, db], ...]: f 0..durF strictly rising, db -60..12, at most 64 points. */
export function gainPointsErrors(points, durF, where = 'gain_pts') {
  if (!Array.isArray(points) || points.length > GAIN_PTS_MAX) return [`${where} must be a list of at most ${GAIN_PTS_MAX} [frame, dB] points`];
  const errors = [];
  let last = -1;
  points.forEach((p, i) => {
    if (!Array.isArray(p) || p.length !== 2) return errors.push(`${where}[${i}] must be [frame, dB]`);
    const [f, db] = p;
    if (!Number.isInteger(f) || f < 0 || (Number.isInteger(durF) && f > durF)) errors.push(`${where}[${i}]: frame ${JSON.stringify(f)} must be a whole number from 0 to ${durF}`);
    else if (f <= last) errors.push(`${where}[${i}]: frames must rise (${f} after ${last})`);
    if (typeof db !== 'number' || !Number.isFinite(db) || db < -60 || db > 12) errors.push(`${where}[${i}]: ${JSON.stringify(db)} dB must be a number from -60 to 12`);
    if (Number.isInteger(f)) last = Math.max(last, f);
  });
  return errors;
}

function checkP4(tl, errors) {
  if (Object.hasOwn(tl, 'views')) {
    if (!isObj(tl.views)) errors.push('views must be an object {id: view}');
    else for (const [id, view] of Object.entries(tl.views)) errors.push(...viewErrors(id, view));
  }
  for (const track of tl.tracks) {
    for (const item of track.items) {
      if (Object.hasOwn(item, 'gain_pts')) {
        if (!(track.kind === 'audio' && (track.role === 'dialogue' || track.role === 'music'))) errors.push(`item ${item.id}: gain_pts is only for VO and music items (V1 clips keep it in audio)`);
        else errors.push(...gainPointsErrors(item.gain_pts, item.dur_f, `item ${item.id}: gain_pts`));
      }
      if (isObj(item.audio) && Object.hasOwn(item.audio, 'gain_pts')) errors.push(...gainPointsErrors(item.audio.gain_pts, item.dur_f, `item ${item.id}: audio.gain_pts`));
      if (track.kind === 'audio' && track.role === 'dialogue' && (Object.hasOwn(item, 'in_f') || Object.hasOwn(item, 'out_f'))) {
        // a trimmed narration piece: frames into its line's WAV (in_f absent = 0, out_f absent = the file's end)
        if (Object.hasOwn(item, 'in_f') && !(Number.isInteger(item.in_f) && item.in_f > 0)) errors.push(`item ${item.id}: in_f must be a whole number of frames above 0 (leave it out for 0)`);
        if (Object.hasOwn(item, 'out_f') && !(Number.isInteger(item.out_f) && item.out_f === (item.in_f ?? 0) + item.dur_f)) errors.push(`item ${item.id}: out_f must equal in_f + dur_f`);
      }
      if (Object.hasOwn(item, 'cut_f')) {
        if (track.kind !== 'captions') errors.push(`item ${item.id}: cut_f is only for captions`);
        else if (!(Number.isInteger(item.cut_f) && item.cut_f > 0)) errors.push(`item ${item.id}: cut_f must be a whole number of frames above 0 (leave it out for 0)`);
      }
    }
  }
}

/** Check a timeline against the schema rules. Returns {ok, errors[]}. Never throws, whatever `tl` holds. */
export function validate(tl) {
  try {
    return validateUnsafe(tl);
  } catch (e) {
    return { ok: false, errors: [`the timeline's structure is broken (${e?.message ?? e})`] };
  }
}

// ---- input limits (Robustness, 7 Dec 2026): every op argument is checked before it reaches the timeline ----

/** The largest frame number an op may name: 24 h at 120 fps, far past any real episode. */
export const MAX_FRAME = 24 * 60 * 60 * 120;
/** Longest text an op may write, per field. */
export const TEXT_LIMITS = { text: 4000, note: 2000, label: 200, color: 40, kind: 40, actor: 64, tag: 40 };
// C0 controls (tab, newline and carriage return allowed in multi-line text), DEL and C1 controls
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const CONTROL_ONE_LINE_RE = /[\u0000-\u001F\u007F-\u009F]/;

/** Throw E_INVALID naming `field` unless v is a whole frame number in min..max (default 0..MAX_FRAME). */
export function assertFrame(v, field, { min = 0, max = MAX_FRAME } = {}) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw fail('E_INVALID', `${field} must be a whole number of frames, got ${describe(v)}`, { field });
  if (!Number.isInteger(v)) throw fail('E_INVALID', `${field} must be a whole number of frames (no fractions), got ${v}`, { field });
  if (v < min || v > max) throw fail('E_INVALID', `${field} must be from ${min} to ${max}, got ${v}`, { field });
  return v;
}

/** Throw E_INVALID naming `field` unless v is a finite number in min..max. */
export function assertNumber(v, field, min, max) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw fail('E_INVALID', `${field} must be a number, got ${describe(v)}`, { field });
  if (v < min || v > max) throw fail('E_INVALID', `${field} must be from ${min} to ${max}, got ${v}`, { field });
  return v;
}

/** Throw E_INVALID naming `field` unless v is text of at most `max` characters without control characters. */
export function assertText(v, field, max, { multiline = false, nonEmpty = false } = {}) {
  if (typeof v !== 'string') throw fail('E_INVALID', `${field} must be text, got ${describe(v)}`, { field });
  if (nonEmpty && !v) throw fail('E_INVALID', `${field} must not be empty`, { field });
  if (v.length > max) throw fail('E_INVALID', `${field} is ${v.length} characters long; at most ${max} are allowed`, { field });
  if ((multiline ? CONTROL_RE : CONTROL_ONE_LINE_RE).test(v)) throw fail('E_INVALID', `${field} holds a control character (only plain text${multiline ? ', tabs and new lines' : ''} is allowed)`, { field });
  return v;
}

/** Throw E_INVALID naming `field` unless v is true or false. */
export function assertBool(v, field) {
  if (typeof v !== 'boolean') throw fail('E_INVALID', `${field} must be true or false, got ${describe(v)}`, { field });
  return v;
}

/** Throw E_INVALID naming `field` unless the JSON of v is at most maxBytes long. */
export function assertJsonSize(v, field, maxBytes) {
  let n;
  try {
    n = Buffer.byteLength(JSON.stringify(v) ?? '');
  } catch {
    throw fail('E_INVALID', `${field} cannot be written as JSON`, { field });
  }
  if (n > maxBytes) throw fail('E_INVALID', `${field} is ${n} bytes as JSON; at most ${maxBytes} are allowed`, { field });
  return v;
}

/** A short, safe description of a bad value for messages. */
export function describe(v) {
  if (typeof v === 'number') return Number.isNaN(v) ? 'NaN' : String(v);
  if (typeof v === 'string') return JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}...` : v);
  if (v === null || v === undefined) return String(v);
  if (Array.isArray(v)) return 'a list';
  return typeof v === 'object' ? 'an object' : typeof v;
}

function validateUnsafe(tl) {
  const missing = REQUIRED_KEYS.filter((k) => tl == null || !own(tl, k));
  if (missing.length) return { ok: false, errors: [`missing top-level keys: ${missing.join(', ')}`] };
  const errors = [];
  if (tl.schema_version !== SCHEMA_VERSION) errors.push(`schema_version must be ${SCHEMA_VERSION}`);
  if (!(typeof tl.fps === 'number' && Number.isFinite(tl.fps) && tl.fps > 0)) errors.push('fps must be a positive number');
  if (!(Number.isInteger(tl.rev) && tl.rev >= 0)) errors.push('rev must be a whole number, 0 or more');
  if (!Array.isArray(tl.tracks) || !tl.tracks.every((t) => t && Array.isArray(t.items))) return { ok: false, errors: ['tracks must be an array of {id, items[]}'] };
  if (!tl.tracks.every((t) => t.items.every(isObj))) return { ok: false, errors: ['every track item must be an object'] };
  if (!Array.isArray(tl.markers) || !tl.markers.every(isObj)) return { ok: false, errors: ['markers must be an array of objects'] };
  if (!isObj(tl.seen)) return { ok: false, errors: ['seen must be an object'] };
  for (const coll of ['slots', 'vo_lines']) {
    if (tl[coll] === null || typeof tl[coll] !== 'object' || Array.isArray(tl[coll])) return { ok: false, errors: [`${coll} must be an object`] };
  }
  checkIdsAndPaths(tl, errors);
  checkFrames(tl, 'timeline', errors);
  checkTracks(tl, errors);
  checkV1Order(tl, errors);
  checkReviewables(tl, errors);
  checkP4(tl, errors);
  return { ok: errors.length === 0, errors };
}
