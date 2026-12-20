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
  outRanges() { return this.pieces.filter(p => p.speed !== 1).map(p => ({ from: p.o, to: p.o + (p.b - p.a) / p.speed, speed: p.speed })); }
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
export const speedLabel = speed => `${num(speed)}×`;

/* Settings for the speed mark: a text such as "4×" drawn on the output while a speed range plays.
   Size and padding (distance from the edges) are in output pixels. */
export class SpeedMarkPanel {
  constructor(host, { onChange = null } = {}) {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(MARK_KEY) || '{}'); } catch { /* ignore */ }
    const o = { on: false, pos: 'tr', size: 48, color: '#ffffff', pad: 24, ...saved };
    this.f = {
      on: el('input', { type: 'checkbox' }),
      pos: el('select', {}, MARK_POS.map(([v, label]) => el('option', { value: v }, label))),
      size: el('input', { type: 'number', class: 'w-s', min: 8, max: 1000, title: 'font size (px)' }),
      color: el('input', { type: 'color', title: 'text color' }),
      pad: el('input', { type: 'number', class: 'w-s', min: 0, max: 2000, title: 'distance from the edges (px)' }),
    };
    this.f.on.checked = !!o.on;
    for (const k of ['pos', 'size', 'color', 'pad']) this.f[k].value = o[k];
    for (const inp of Object.values(this.f)) inp.addEventListener('input', () => {
      try { localStorage.setItem(MARK_KEY, JSON.stringify(this.opts)); } catch { /* ignore */ }
      onChange?.();
    });
    const field = (label, input) => el('label', { class: 'field inline' }, el('span', {}, label), input);
    host.append(el('div', { class: 'row', style: { gap: '6px 12px' } },
      el('label', { class: 'check', title: 'show the speed of the current range on the output' }, this.f.on, ' speed mark'),
      field('position', this.f.pos), field('size', this.f.size), field('color', this.f.color), field('padding', this.f.pad)));
  }

  get opts() {
    const f = this.f;
    return { on: f.on.checked, pos: f.pos.value, size: clamp(Math.round(+f.size.value || 48), 8, 1000), color: f.color.value, pad: clamp(Math.round(+f.pad.value || 0), 0, 2000) };
  }
}

/* Draws "4×" at the chosen position so the glyphs sit `pad` pixels from the edges, as the ffmpeg filters below do. */
export function drawSpeedMark(ctx, W, H, o, speed, alpha = 1) {
  const text = speedLabel(speed);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.font = `${o.size}px sans-serif`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const m = ctx.measureText(text);
  const x = o.pos[1] === 'l' ? o.pad : o.pos[1] === 'r' ? W - m.width - o.pad : (W - m.width) / 2;
  const y = o.pos[0] === 't' ? o.pad + m.actualBoundingBoxAscent : H - o.pad - m.actualBoundingBoxDescent;
  ctx.fillStyle = o.color;
  ctx.fillText(text, x, y);
  ctx.restore();
}

/* One drawtext per speed range, enabled on that range's output time. Goes after setpts, where t is output time. */
export function speedMarkFilters(o, map) {
  if (!o.on || !map) return [];
  const x = o.pos[1] === 'l' ? `${o.pad}` : o.pos[1] === 'r' ? `w-tw-${o.pad}` : '(w-tw)/2';
  const y = o.pos[0] === 't' ? `${o.pad}` : `h-th-${o.pad}`;
  return map.outRanges().map(r => `drawtext=text='${speedLabel(r.speed)}':font=Sans:fontsize=${o.size}:fontcolor=0x${o.color.replace('#', '')}` +
    `:x=${x}:y=${y}:enable=gte(t\\,${num(r.from)})*lt(t\\,${num(r.to)})`);
}

/* Preview of the mark at one time. Outside every range the first range's mark is drawn faintly, so its place can be set. */
export function previewSpeedMark(ctx, W, H, o, map, t) {
  if (!o.on || !map) return;
  const inside = t >= 0 && t < map.span && map.rateAt(t) !== 1;
  if (inside) drawSpeedMark(ctx, W, H, o, map.rateAt(t));
  else drawSpeedMark(ctx, W, H, o, map.outRanges()[0].speed, 0.35);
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
