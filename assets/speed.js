import { el, fmtTime, parseTime, clamp, arrowKeyStep, toast } from './common.js';

export const MIN_SPEED = 0.05, MAX_SPEED = 64;
const num = n => String(Math.round(n * 1e6) / 1e6);

/* Piecewise time map from source time t (seconds from the range start) to output time T.
   segs are { start, end, speed } in source time. Overlaps go to the earlier segment, and time outside the segments plays at 1×. */
export class SpeedMap {
  constructor(segs, span) {
    this.span = span;
    this.overlap = false;
    const sorted = segs
      .map(s => ({ start: clamp(s.start, 0, span), end: clamp(s.end, 0, span), speed: clamp(+s.speed || 1, MIN_SPEED, MAX_SPEED) }))
      .filter(s => s.end > s.start)
      .sort((a, b) => a.start - b.start);
    const pieces = [];
    const push = (a, b, speed) => {
      const last = pieces[pieces.length - 1];
      if (last && last.speed === speed) last.b = b; else pieces.push({ a, b, speed });
    };
    let t = 0;
    for (const s of sorted) {
      const a = Math.max(s.start, t);
      if (a > s.start) this.overlap = true;
      if (s.end <= a) continue;
      if (a > t) push(t, a, 1);
      push(a, s.end, s.speed);
      t = s.end;
    }
    push(t, Infinity, 1);
    let o = 0;
    for (const p of pieces) { p.o = o; o += (p.b - p.a) / p.speed; }
    this.pieces = pieces;
  }

  get identity() { return this.pieces.every(p => p.speed === 1); }
  get outDuration() { return this.toOutput(this.span); }

  _at(t) { return this.pieces.find(p => t < p.b) || this.pieces[this.pieces.length - 1]; }
  rateAt(t) { return this._at(t).speed; }
  /* Speed at output time T, and the output time ranges that are not 1×. */
  rateAtOutput(T) { return this._at(this.toSource(T)).speed; }
  outRanges({ ones = false } = {}) {
    return this.pieces.filter(p => ones || p.speed !== 1).map(p => ({ from: p.o, to: p.o + (p.b - p.a) / p.speed, speed: p.speed }));
  }
  toOutput(t) { const p = this._at(t); return p.o + (t - p.a) / p.speed; }
  toSource(T) {
    let p = this.pieces[0];
    for (const q of this.pieces) if (q.o <= T) p = q;
    return p.a + (T - p.o) * p.speed;
  }

  /* ffmpeg setpts filter that applies the map. T is the frame time after the input seek, so it starts at the range start. */
  setpts() {
    const term = p => `${num(p.o)}+(T-${num(p.a)})/${num(p.speed)}`;
    const ps = this.pieces;
    let expr = term(ps[ps.length - 1]);
    for (let i = ps.length - 2; i >= 0; i--) expr = `if(lt(T\\,${num(ps[i].b)})\\,${term(ps[i])}\\,${expr})`;
    return `setpts=(${expr})/TB`;
  }
}

export function speedNote(map) {
  if (!map) return '';
  let note = `Output is ${fmtTime(map.outDuration)} long instead of ${fmtTime(map.span)}, with no sound.`;
  if (map.overlap) note += ' Some ranges overlap. The earlier range is used where they overlap.';
  return note;
}

const MARK_KEY = 'vt_speedmark';
const MARK_POS = [['tl', 'top left'], ['tc', 'top center'], ['tr', 'top right'], ['bl', 'bottom left'], ['bc', 'bottom center'], ['br', 'bottom right']];
const MARK_TARGETS = [['output', 'whole output'], ['both', 'A and B'], ['a', 'A only'], ['b', 'B only']];
const MARK_DEFAULT = { on: false, target: 'output', ones: 'hide', pos: 'tr', x: 24, y: 24, size: 48, color: '#ffffff', box: false, boxColor: '#000000', boxOpacity: 50 };
export const speedLabel = speed => `${num(speed)}×`;

/* Settings for the speed mark: a text such as "4×" drawn on the output while each speed range plays.
   x and y are the distance from the edges of the chosen position (for center, the shift from the middle), in output pixels. */
export class SpeedMarkPanel {
  constructor(host, { onChange = null, targets = false } = {}) {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(MARK_KEY) || '{}'); } catch { /* ignore */ }
    const o = { ...MARK_DEFAULT, ...(saved.pad != null ? { x: saved.pad, y: saved.pad } : {}), ...saved };
    const sel = opts => el('select', {}, opts.map(([v, label]) => el('option', { value: v }, label)));
    const numIn = (min, max, title) => el('input', { type: 'number', class: 'w-s', min, max, title });
    this.f = {
      on: el('input', { type: 'checkbox' }),
      target: sel(MARK_TARGETS),
      ones: sel([['hide', 'no mark'], ['show', 'show 1×']]),
      pos: sel(MARK_POS),
      x: numIn(-4000, 4000, 'distance from the left or right edge (px). For center, the shift from the middle.'),
      y: numIn(-4000, 4000, 'distance from the top or bottom edge (px)'),
      size: numIn(8, 1000, 'font size (px)'),
      color: el('input', { type: 'color', title: 'text color' }),
      box: el('input', { type: 'checkbox' }),
      boxColor: el('input', { type: 'color', title: 'background color' }),
      boxOpacity: numIn(0, 100, 'background opacity (%)'),
    };
    for (const [k, inp] of Object.entries(this.f)) {
      if (inp.type === 'checkbox') inp.checked = !!o[k]; else inp.value = o[k];
      if (inp.tagName === 'SELECT' && !inp.value) inp.value = MARK_DEFAULT[k];
      inp.addEventListener('input', () => { this._save(); onChange?.(); });
    }
    const field = (label, ...inputs) => el('label', { class: 'field inline' }, el('span', {}, label), ...inputs);
    const check = (inp, label, title) => el('label', { class: 'check', title }, inp, ` ${label}`);
    const row = (...items) => el('div', { class: 'row', style: { gap: '6px 12px' } }, ...items);
    for (const k of ['x', 'y', 'size', 'boxOpacity']) this.f[k].style.width = '60px';
    host.append(el('div', { class: 'stack', style: { gap: '6px' } },
      row(check(this.f.on, 'speed mark', 'show the speed of the current range on the output'), field('1× parts', this.f.ones)),
      row(targets && field('on', this.f.target), field('position', this.f.pos)),
      row(field('x', this.f.x), field('y', this.f.y), field('size', this.f.size), field('color', this.f.color)),
      row(check(this.f.box, 'background', 'box behind the mark, like the labels'), this.f.boxColor, field('opacity %', this.f.boxOpacity))));
  }

  _save() { try { localStorage.setItem(MARK_KEY, JSON.stringify(this.opts)); } catch { /* ignore */ } }

  get opts() {
    const f = this.f, int = (v, d, lo, hi) => clamp(Math.round(Number.isFinite(+v) && v !== '' ? +v : d), lo, hi);
    return {
      on: f.on.checked, target: f.target.value, ones: f.ones.value, pos: f.pos.value,
      x: int(f.x.value, 24, -4000, 4000), y: int(f.y.value, 24, -4000, 4000), size: int(f.size.value, 48, 8, 1000), color: f.color.value,
      box: f.box.checked, boxColor: f.boxColor.value, boxOpacity: int(f.boxOpacity.value, 50, 0, 100),
    };
  }

  /* After a drag of (dx, dy) output pixels from offsets (sx, sy). Edge positions do not go past the edge. */
  dragTo(sx, sy, dx, dy) {
    const pos = this.f.pos.value;
    const x = pos[1] === 'r' ? sx - dx : sx + dx, y = pos[0] === 'b' ? sy - dy : sy + dy;
    this.f.x.value = Math.round(pos[1] === 'c' ? x : Math.max(0, x));
    this.f.y.value = Math.round(Math.max(0, y));
    this._save();
  }
}

/* Where the mark goes inside rect: the text start (x, baseline) and its box. With a background the x/y distance is to the box edge. */
function markLayout(ctx, o, rect, speed) {
  const text = speedLabel(speed);
  ctx.font = `${o.size}px sans-serif`;
  const m = ctx.measureText(text);
  const bw = o.box ? Math.round(o.size / 4) : 0;
  const th = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
  const ix = o.x + bw, iy = o.y + bw;
  const x = o.pos[1] === 'l' ? rect.x + ix : o.pos[1] === 'r' ? rect.x + rect.w - ix - m.width : rect.x + rect.w / 2 + o.x - m.width / 2;
  const top = o.pos[0] === 't' ? rect.y + iy : rect.y + rect.h - iy - th;
  return { text, x, baseline: top + m.actualBoundingBoxAscent, box: { x: x - bw, y: top - bw, w: m.width + 2 * bw, h: th + 2 * bw } };
}

const rgba = (hex, opacity) => `rgba(${[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(',')},${opacity / 100})`;

export function drawSpeedMark(ctx, o, rects, speed) {
  ctx.save();
  for (const rect of rects) {
    const L = markLayout(ctx, o, rect, speed);
    if (o.box) { ctx.fillStyle = rgba(o.boxColor, o.boxOpacity); ctx.fillRect(L.box.x, L.box.y, L.box.w, L.box.h); }
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = o.color;
    ctx.fillText(L.text, L.x, L.baseline);
  }
  ctx.restore();
}

/* Speed whose mark shows at source time t, or null when no mark shows there. */
export function markSpeedAt(o, map, t) {
  if (!o.on || !map || t < 0 || t >= map.span) return null;
  const r = map.rateAt(t);
  return r === 1 && o.ones === 'hide' ? null : r;
}
export function markSpeedAtOutput(o, map, T) {
  if (!o.on || !map) return null;
  const r = map.rateAtOutput(T);
  return r === 1 && o.ones === 'hide' ? null : r;
}

export function hitSpeedMark(ctx, o, rects, speed, x, y) {
  if (speed == null) return false;
  const pad = 6;
  return rects.some(rect => {
    const b = markLayout(ctx, o, rect, speed).box;
    return x >= b.x - pad && x < b.x + b.w + pad && y >= b.y - pad && y < b.y + b.h + pad;
  });
}

/* drawtext filters, one per speed range and rect, each enabled on that range's output time. Place after setpts, where t is output time. */
export function speedMarkFilters(o, map, rects) {
  if (!o.on || !map) return [];
  const bw = o.box ? Math.round(o.size / 4) : 0;
  const ix = o.x + bw, iy = o.y + bw;
  const style = `font=Sans:fontsize=${o.size}:fontcolor=0x${o.color.slice(1)}` + (o.box ? `:box=1:boxcolor=0x${o.boxColor.slice(1)}@${num(o.boxOpacity / 100)}:boxborderw=${bw}` : '');
  const out = [];
  for (const r of map.outRanges({ ones: o.ones === 'show' })) {
    const enable = isFinite(r.to) ? `gte(t\\,${num(r.from)})*lt(t\\,${num(r.to)})` : `gte(t\\,${num(r.from)})`;
    for (const rect of rects) {
      const x = o.pos[1] === 'l' ? num(rect.x + ix) : o.pos[1] === 'r' ? `${num(rect.x + rect.w - ix)}-tw` : `${num(rect.x + rect.w / 2 + o.x)}-tw/2`;
      const y = o.pos[0] === 't' ? num(rect.y + iy) : `${num(rect.y + rect.h - iy)}-th`;
      out.push(`drawtext=text='${speedLabel(r.speed)}':${style}:x=${x}:y=${y}:enable=${enable}`);
    }
  }
  return out;
}

/* Thin marks under a slider for each speed segment. segs are in the slider's own time. */
export function renderSpeedBands(track, segs, total) {
  track.querySelectorAll('.speed-band').forEach(b => b.remove());
  if (!total) return;
  for (const s of segs) {
    if (s.speed === 1 || s.end <= s.start) continue;
    const a = clamp(s.start / total, 0, 1), b = clamp(s.end / total, 0, 1);
    if (b <= a) continue;
    track.append(el('div', {
      class: 'speed-band', 'data-label': `${num(s.speed)}×`, title: `${fmtTime(s.start)} – ${fmtTime(s.end)} at ${num(s.speed)}×`,
      style: { left: `${a * 100}%`, width: `${(b - a) * 100}%` },
    }));
  }
}

/* Editable list of speed segments. getTime() gives the current time and getRange() the [start, end] that segments may cover,
   both in the page's own time (source time on Crop, comparison time on Side by side). */
export class SpeedSegments {
  constructor(host, addBtn, { getTime, getRange, getFps = () => 30, onChange = null }) {
    this.host = host;
    this.items = [];
    Object.assign(this, { getTime, getRange, getFps, onChange });
    addBtn.addEventListener('click', () => this.add());
  }

  active() { return this.items.filter(s => s.end > s.start && s.speed !== 1).map(s => ({ ...s })); }

  add() {
    const [lo, hi] = this.getRange();
    if (!(hi > lo)) { toast('Load the video first.'); return; }
    let start = clamp(this.getTime(), lo, hi);
    if (hi - start < 0.1) start = lo;
    this.items.push({ start, end: Math.min(hi, start + 2), speed: 2 });
    this.renderRows();
    this.onChange?.();
  }

  renderRows() {
    this.host.replaceChildren(...this.items.map((s, i) => {
      const timeField = (key, label) => {
        const input = el('input', { type: 'text', class: 'mono w-s', value: fmtTime(s[key]), title: `${label} (m:ss.mmm or seconds, arrow keys step one frame)` });
        const set = t => { s[key] = Math.max(0, t); input.value = fmtTime(s[key]); this.onChange?.(); };
        input.addEventListener('change', () => { const t = parseTime(input.value); if (isNaN(t)) input.value = fmtTime(s[key]); else set(t); });
        arrowKeyStep(input, n => set(s[key] + n / this.getFps()));
        return el('label', { class: 'field inline' }, el('span', {}, label), input,
          el('button', { class: 'btn sm', title: `use the current frame as the ${label}`, onclick: e => { e.preventDefault(); set(this.getTime()); } }, 'here'));
      };
      const speed = el('input', { type: 'number', class: 'w-s', value: s.speed, min: MIN_SPEED, max: MAX_SPEED, step: 0.25, title: 'speed: 2 plays twice as fast, 0.5 at half speed' });
      speed.addEventListener('input', () => { const v = +speed.value; if (v > 0) { s.speed = clamp(v, MIN_SPEED, MAX_SPEED); this.onChange?.(); } });
      return el('div', { class: 'row', style: { gap: '6px' } },
        timeField('start', 'from'), timeField('end', 'to'),
        el('label', { class: 'field inline' }, el('span', {}, 'speed'), speed, el('span', {}, '×')),
        el('button', { class: 'btn sm icon', title: 'remove this speed change', onclick: () => { this.items.splice(i, 1); this.renderRows(); this.onChange?.(); } }, '✕'),
      );
    }));
  }
}
