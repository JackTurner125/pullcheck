import { smooth } from './analyze.js';

const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, text) => {
  const n = document.createElementNS(NS, tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  if (text !== undefined) n.textContent = text;
  return n;
};
const ticks = (lo, hi, count) => {
  const raw = (hi - lo) / count, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(6));
  return out;
};

const tip = document.getElementById('tip');
export function showTip(evt, title, rows) {
  tip.replaceChildren();
  const h = document.createElement('div'); h.className = 'tip-title'; h.textContent = title; tip.append(h);
  for (const r of rows) {
    const d = document.createElement('div'); d.className = 'tip-row';
    const key = document.createElement('i'); key.style.background = r.color ?? 'transparent';
    const b = document.createElement('b'); b.textContent = r.value;
    const s = document.createElement('span'); s.textContent = r.label;
    d.append(key, b, s); tip.append(d);
  }
  tip.hidden = false;
  const x = Math.min(evt.clientX + 14, innerWidth - tip.offsetWidth - 8);
  const y = Math.min(evt.clientY + 14, innerHeight - tip.offsetHeight - 8);
  tip.style.transform = `translate(${Math.max(8, x)}px,${Math.max(8, y)}px)`;
}
export const hideTip = () => { tip.hidden = true; };

function frame(host, height, x0, x1, y0, y1, xFmt, yFmt, xTitle) {
  const W = Math.max(320, host.clientWidth), m = { l: 48, r: 14, t: 12, b: 42 };
  const svg = el('svg', { viewBox: `0 0 ${W} ${height}`, width: W, height, role: 'img' });
  const x = v => m.l + (v - x0) / (x1 - x0) * (W - m.l - m.r);
  const y = v => height - m.b - (v - y0) / (y1 - y0) * (height - m.t - m.b);
  for (const v of ticks(y0, y1, 5)) {
    svg.append(el('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: 'grid' }),
      el('text', { x: m.l - 8, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' }, yFmt(v)));
  }
  for (const v of ticks(x0, x1, W < 600 ? 5 : 9)) {
    svg.append(el('text', { x: x(v), y: height - m.b + 18, class: 'tick', 'text-anchor': 'middle' }, xFmt(v)));
  }
  svg.append(el('text', { x: (m.l + W - m.r) / 2, y: height - 6, class: 'tick', 'text-anchor': 'middle' }, xTitle));
  host.replaceChildren(svg);
  return { svg, x, y, W, m, height };
}

/** Measured and target mixture for each pull, against RPM or MAF voltage. */
export function drawPulls(host, pulls, { axis, mix, label }) {
  const xs = pulls.flatMap(p => p.samples.map(s => s[axis]));
  const series = pulls.map(p => {
    const pts = [...p.samples].sort((a, b) => a[axis] - b[axis]);
    const line = smooth(pts.map(s => mix(s.measured)));
    return { ...p, pts, line };
  });
  const ys = series.flatMap(s => [...s.line, ...s.pts.map(p => mix(p.target)), ...s.pts.map(p => mix(p.measured))]);
  const pad = (Math.max(...ys) - Math.min(...ys)) * 0.06 || 0.1;
  const isRpm = axis === 'rpm';
  const f = frame(host, 340, Math.min(...xs), Math.max(...xs), Math.min(...ys) - pad, Math.max(...ys) + pad,
    v => isRpm ? v.toLocaleString() : v.toFixed(1), v => label(v), isRpm ? 'Engine RPM' : 'MAF voltage');
  f.svg.setAttribute('aria-label', 'Measured and target mixture for the selected pulls');
  const path = (pts, val) => pts.map((p, i) => `${i ? 'L' : 'M'}${f.x(p[axis]).toFixed(1)},${f.y(val(p, i)).toFixed(1)}`).join('');
  for (const s of series) {
    for (const p of s.pts) f.svg.append(el('circle', { cx: f.x(p[axis]), cy: f.y(mix(p.measured)), r: 1.8, fill: s.color, opacity: 0.35 }));
  }
  for (const s of series) f.svg.append(el('path', { d: path(s.pts, p => mix(p.target)), class: 'target' }));
  for (const s of series) f.svg.append(el('path', { d: path(s.pts, (_, i) => s.line[i]), fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round' }));

  const hair = el('line', { y1: f.m.t, y2: f.height - f.m.b, class: 'hair', visibility: 'hidden' });
  const hit = el('rect', { x: f.m.l, y: f.m.t, width: f.W - f.m.l - f.m.r, height: f.height - f.m.t - f.m.b, fill: 'transparent' });
  f.svg.append(hair, hit);
  hit.addEventListener('pointermove', e => {
    const px = e.clientX - f.svg.getBoundingClientRect().left;
    let snap = null;
    const found = series.map(s => {
      let best = 0;
      s.pts.forEach((p, i) => { if (Math.abs(f.x(p[axis]) - px) < Math.abs(f.x(s.pts[best][axis]) - px)) best = i; });
      const d = Math.abs(f.x(s.pts[best][axis]) - px);
      if (!snap || d < snap.d) snap = { d, v: s.pts[best][axis] };
      return { s, i: best, d };
    }).filter(o => o.d < 24);
    if (!found.length) { hair.setAttribute('visibility', 'hidden'); return hideTip(); }
    hair.setAttribute('x1', f.x(snap.v)); hair.setAttribute('x2', f.x(snap.v)); hair.setAttribute('visibility', 'visible');
    const rows = found.slice(0, 8).map(({ s, i }) => ({ color: s.color, value: label(s.line[i]), label: s.title }));
    rows.push({ value: label(mix(found[0].s.pts[found[0].i].target)), label: 'Target' });
    showTip(e, isRpm ? `${Math.round(snap.v).toLocaleString()} RPM` : `${snap.v.toFixed(2)} V`, rows);
  });
  hit.addEventListener('pointerleave', () => { hair.setAttribute('visibility', 'hidden'); hideTip(); });
}

/** Fuel error for each MAF cell: up is lean, down is rich. */
export function drawCells(host, cells, pct) {
  const used = cells;
  const reach = Math.max(0.05, ...used.map(c => Math.abs(c.factor - 1))) * 1.15;
  const step = 0.08;
  const f = frame(host, 260, used[0].volts - step, used.at(-1).volts + step, -reach, reach,
    v => v.toFixed(1), v => pct(v, 0), 'MAF voltage');
  f.svg.setAttribute('aria-label', 'Average fuel error at each MAF cell');
  const w = Math.max(3, Math.min(36, f.x(step) - f.x(0) - 2)), zero = f.y(0);
  for (const c of used) {
    const err = c.factor - 1, top = Math.min(zero, f.y(err)), h = Math.max(1, Math.abs(f.y(err) - zero));
    const x = f.x(c.volts) - w / 2, r = Math.min(4, h, w / 2), up = err > 0;
    const d = up
      ? `M${x},${zero}V${top + r}q0,${-r} ${r},${-r}h${w - 2 * r}q${r},0 ${r},${r}V${zero}z`
      : `M${x},${zero}V${top + h - r}q0,${r} ${r},${r}h${w - 2 * r}q${r},0 ${r},${-r}V${zero}z`;
    const bar = el('path', { d, class: `${up ? 'lean' : 'rich'}${c.enough ? '' : ' faint'}` });
    const hit = el('rect', { x: x - 1, y: f.m.t, width: w + 2, height: f.height - f.m.t - f.m.b, fill: 'transparent' });
    hit.addEventListener('pointermove', e => {
      bar.classList.add('on');
      showTip(e, `${c.volts.toFixed(2)} V`, [
        { value: pct(err), label: up ? 'lean of target' : 'rich of target' },
        { value: `±${(c.sd * 100).toFixed(1)}%`, label: 'spread (1 SD)' },
        { value: String(c.n), label: 'samples' }]);
    });
    hit.addEventListener('pointerleave', () => { bar.classList.remove('on'); hideTip(); });
    f.svg.append(bar, hit);
  }
  f.svg.append(el('line', { x1: f.m.l, x2: f.W - f.m.r, y1: zero, y2: zero, class: 'zero' }));
}

/** RPM by load grid. Color shows direction and size; the number is always printed. */
export function drawMap(host, cells, { pct, xLabel, xFmt }) {
  const rows = cells.map(c => c.row), cols = cells.map(c => c.col);
  const range = a => Array.from({ length: Math.max(...a) - Math.min(...a) + 1 }, (_, i) => Math.min(...a) + i);
  const at = new Map(cells.map(c => [`${c.row},${c.col}`, c]));
  const rpmStep = cells[0].rpm / cells[0].row, xStep = cells[0].x / cells[0].col;
  const table = document.createElement('table'), head = table.createTHead().insertRow(), body = table.createTBody();
  const th = (row, text, scope) => { const n = document.createElement('th'); n.textContent = text; n.scope = scope; row.append(n); };
  th(head, 'RPM', 'col');
  for (const c of range(cols)) th(head, xFmt(c * xStep), 'col');
  for (const r of range(rows)) {
    const tr = body.insertRow();
    th(tr, (r * rpmStep).toLocaleString(), 'row');
    for (const k of range(cols)) {
      const td = tr.insertCell(), c = at.get(`${r},${k}`);
      if (!c) continue;
      const err = c.factor - 1;
      td.textContent = pct(err, 0);
      if (c.enough) {
        const share = Math.min(60, Math.abs(err) / 0.15 * 60);
        td.style.background = `color-mix(in oklab, var(${err > 0 ? '--lean' : '--rich'}) ${share.toFixed(0)}%, var(--neutral))`;
      } else td.className = 'thin';
      td.addEventListener('pointermove', e => showTip(e, `${(r * rpmStep).toLocaleString()} RPM, ${xFmt(k * xStep)} ${xLabel}`, [
        { value: pct(err), label: err > 0 ? 'lean of target' : 'rich of target' },
        { value: `±${(c.sd * 100).toFixed(1)}%`, label: 'spread (1 SD)' },
        { value: String(c.n), label: 'samples' },
        { value: c.multiplier ? `× ${c.multiplier.toFixed(3)}` : '–', label: 'suggested' }]));
      td.addEventListener('pointerleave', hideTip);
    }
  }
  host.replaceChildren(table);
}
