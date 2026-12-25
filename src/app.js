import {
  parseLog, findPulls, cruiseData, byMafCell, byMap, bankSplit, forBank, longestLeanRun, shareWithin,
  DEFAULTS, MAPS, STOICH,
} from './analyze.js';
import { drawPulls, drawCells, drawMap } from './charts.js';

const $ = id => document.getElementById(id);
const state = { tab: 'wot', logs: [], pulls: [], selected: new Set(), slots: new Map(), cruise: new Map(), cruiseOff: new Set() };
const COLORS = ['var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s4)'];
const pct = (v, d = 1) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(d)}%`;
const node = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const describe = e => Math.abs(e) < 0.01 ? 'on target' : e > 0 ? 'lean' : 'rich';
const settings = () => ({ lagMs: +$('lag').value, cruiseLagMs: +$('cruiseLag').value, strength: +$('strength').value });
const cruiseSettings = () => ({ ...settings(), minSamples: DEFAULTS.cruiseMinSamples });

function analyze() {
  state.cruise = new Map(state.logs.map(log => [log.id, cruiseData(log, settings())]));
  state.pulls = state.logs.flatMap(log => findPulls(log, settings()).map(p => ({
    ...p, id: `${log.id}:${p.startMs}`, title: `${p.file.replace(/\.csv$/i, '')} @ ${(p.startMs / 1000).toFixed(0)} s`,
  })));
}

function select(id, on) {
  if (on) {
    state.selected.add(id);
    const free = COLORS.findIndex((_, i) => ![...state.slots.values()].includes(i));
    if (free >= 0) state.slots.set(id, free);
  } else { state.selected.delete(id); state.slots.delete(id); }
}

async function addFiles(files) {
  const errors = [];
  for (const file of files) {
    if (!/\.csv$/i.test(file.name)) continue;
    try { state.logs.push({ ...parseLog(await file.text(), file.name), id: crypto.randomUUID() }); }
    catch (e) { errors.push(`${file.name}: ${e.message}`); }
  }
  const before = new Set(state.pulls.map(p => p.id));
  analyze();
  // Start with the widest new pull from each file.
  for (const log of state.logs) {
    const fresh = state.pulls.filter(p => p.id.startsWith(log.id) && !before.has(p.id));
    fresh.sort((a, b) => (b.rpmTo - b.rpmFrom) - (a.rpmTo - a.rpmFrom));
    if (fresh.length) select(fresh[0].id, true);
  }
  $('errors').textContent = errors.join('\n');
  render();
}

function renderList() {
  const body = $('pulls'); body.replaceChildren();
  for (const p of state.pulls) {
    const tr = node('tr'), box = node('input');
    box.type = 'checkbox'; box.checked = state.selected.has(p.id); box.setAttribute('aria-label', `Use ${p.title}`);
    box.addEventListener('change', () => { select(p.id, box.checked); render(); });
    const pick = node('td'), key = node('i', 'key');
    key.style.background = state.selected.has(p.id) ? colorOf(p) : 'transparent';
    pick.append(box, key);
    tr.append(pick, node('td', '', p.title),
      node('td', 'num', `${p.rpmFrom.toLocaleString()}–${p.rpmTo.toLocaleString()}`),
      node('td', 'num', `${(p.durationMs / 1000).toFixed(1)} s`),
      node('td', 'num', `${pct(p.error)} ${describe(p.error)}`));
    body.append(tr);
  }
}

// Past four pulls, separate hues stop being readable, so every line shares one color.
const colorOf = p => state.selected.size > COLORS.length ? COLORS[0] : COLORS[state.slots.get(p.id)] ?? COLORS[0];

function renderFindings(samples, result, pulls, extra) {
  const box = $('findings'); box.replaceChildren();
  const add = (level, title, text) => {
    const d = node('div', `finding ${level}`);
    d.append(node('strong', '', title), node('span', '', text)); box.append(d);
  };
  const { overall, shape, cells } = result;
  if (overall !== null) {
    const e = overall - 1;
    add('info', `Average across MAF cells: ${pct(e)} ${describe(e)}`,
      Math.abs(e) < 0.01 && shape < 0.03 ? 'Fueling is close to target across these cells.'
        : shape < 0.03 ? `Every cell is within ${(shape * 100).toFixed(1)}% of that average. An even error like this fits a change in ethanol content or fuel pressure, so check the overall fuel multiplier before reshaping the MAF curve.`
          : `Cells differ from that average by up to ${(shape * 100).toFixed(1)}%, so the error changes along the MAF curve.`);
  }
  if (pulls) {
    const lean = Math.max(0, ...pulls.map(p => longestLeanRun(p.samples)));
    if (lean >= 3) add('bad', 'Sustained lean spot', `At least ${lean} samples in a row were more than 5% lean of target.`);
    const knock = pulls.reduce((s, p) => s + p.knockSamples, 0);
    if (knock) add('bad', 'Knock activity logged', `${knock} samples have a nonzero knock value. Look at the raw log before adding timing or boost.`);
    if (pulls.some(p => p.peakMaf >= 5)) add('bad', 'MAF sensor maxed out', 'Voltage reached 5 V, so airflow above that point is not measured.');
    const duty = Math.max(...pulls.map(p => p.peakDuty));
    if (duty >= 85) add('warn', 'High injector duty', `Peak was ${duty.toFixed(0)}%.`);
  }
  const clipped = samples.filter(s => s.clipped).length / samples.length;
  if (clipped > 0.02) add('warn', 'Wideband at its rich limit', `${(clipped * 100).toFixed(0)}% of samples read 10.0 AFR, the lowest this sensor reports. The real mixture may be richer.`);
  const split = bankSplit(samples);
  if (split !== null && Math.abs(split) > 0.03) add('warn', 'Banks disagree', `Bank ${split > 0 ? 1 : 2} averages ${(Math.abs(split) * 100).toFixed(1)}% leaner than the other. One MAF curve cannot fix both.`);
  if (extra) extra(add);
  const thin = cells.filter(c => !c.enough).length;
  if (thin) add('info', `No suggestion for ${thin} MAF ${thin === 1 ? 'cell' : 'cells'}`, `Faded bars have fewer than ${pulls ? DEFAULTS.minSamples : DEFAULTS.cruiseMinSamples} samples, or readings that scatter by more than 10%.`);
}

function renderTable(cells) {
  const body = $('cells'); body.replaceChildren();
  for (const c of cells) {
    const tr = node('tr', c.enough ? '' : 'thin');
    const mix = v => ($('unit').value === 'afr' ? (v * STOICH).toFixed(2) : v.toFixed(3));
    tr.append(node('td', 'num', c.volts.toFixed(2)), node('td', 'num', c.n), node('td', 'num', mix(c.target)),
      node('td', 'num', mix(c.measured)), node('td', 'num', `${pct(c.factor - 1)}${c.clipped > 0.2 ? ' or richer' : ''}`),
      node('td', 'num', c.n > 1 ? `±${(c.sd * 100).toFixed(1)}%` : '–'),
      node('td', 'num strong', c.multiplier ? `× ${c.multiplier.toFixed(3)}` : '–'));
    body.append(tr);
  }
}

let current = [], currentMap = null;

/** Multipliers laid out like the table on screen. Cells without a suggestion get 1.000, meaning no change. */
function mapText() {
  const { cells, layout } = currentMap;
  const span = (key, count) => {
    const v = cells.map(c => c[key]), lo = count ? 1 : Math.min(...v), hi = count ?? Math.max(...v);
    return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  };
  const at = new Map(cells.map(c => [`${c.row},${c.col}`, c.multiplier]));
  const cols = span('col', layout.cols);
  return [['RPM', ...cols.map(c => +(c * layout.step).toFixed(2))],
    ...span('row', layout.rows).map(r => [r * layout.rpmStep, ...cols.map(c => (at.get(`${r},${c}`) ?? 1).toFixed(3))]),
  ].map(row => row.join('\t')).join('\n');
}

const inZone = s => $('zone').value === 'both' || s.idle === ($('zone').value === 'idle');
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;

function renderCruiseLogs() {
  const body = $('cruiseLogs'); body.replaceChildren();
  for (const log of state.logs) {
    const all = state.cruise.get(log.id).samples.filter(inZone), used = forBank(all, +$('bank').value);
    const tr = node('tr'), box = node('input'), pick = node('td');
    box.type = 'checkbox'; box.checked = !state.cruiseOff.has(log.id); box.setAttribute('aria-label', `Use ${log.name}`);
    box.addEventListener('change', () => { state.cruiseOff[box.checked ? 'delete' : 'add'](log.id); render(); });
    pick.append(box);
    const bank = n => { const f = forBank(all, n); return f.length ? pct(mean(f.map(s => s.factor)) - 1) : '–'; };
    tr.append(pick, node('td', '', log.name.replace(/\.csv$/i, '')), node('td', 'num', used.length.toLocaleString()),
      node('td', 'num', bank(1)), node('td', 'num', bank(2)),
      node('td', 'num strong', used.length ? `${(shareWithin(used) * 100).toFixed(0)}%` : '–'));
    body.append(tr);
  }
}

function renderCruise() {
  renderCruiseLogs();
  const data = state.logs.filter(l => !state.cruiseOff.has(l.id)).map(l => state.cruise.get(l.id));
  const samples = forBank(data.flatMap(d => d.samples).filter(inZone), +$('bank').value);
  const hasFlow = samples.some(s => s.flow !== null);
  $('flowOption').disabled = !hasFlow;
  if (!hasFlow) $('mapAxis').value = 'load';
  const axis = $('mapAxis').value, layout = MAPS[axis];
  const cells = byMap(samples, layout, cruiseSettings());
  currentMap = { cells, layout };
  $('mapCard').hidden = !cells.length;
  if (cells.length) drawMap($('map'), cells, axis === 'flow'
    ? { pct, xLabel: 'flow ratio', xFmt: v => `${+v.toFixed(2)}%` } : { pct, xLabel: 'ms load', xFmt: v => v.toFixed(1) });
  $('mapNote').textContent = axis === 'flow'
    ? 'RPM by volumetric flow ratio, on the same cells as the fuel compensation table. Only samples that logged the ratio are used.'
    : 'RPM by base fuel schedule (ms). To match the fuel compensation table, also log Fuel Compensation X Trace.';
  const sum = f => data.reduce((s, d) => s + f(d), 0);
  const extra = add => {
    const within = shareWithin(samples);
    add('info', `${(within * 100).toFixed(0)}% of samples within ±5%`, 'Use this to compare logs before and after a change.');
    const limit = samples.filter(s => s.atLimit).length / samples.length;
    if (limit > 0.01) add('bad', 'Trim at its limit', `In ${(limit * 100).toFixed(0)}% of the steady samples, the ECU was correcting by its full 25%. The real error there may be larger.`);
    add('info', 'Left out of the math', `${(sum(d => d.skipped.coasting) / sum(d => d.total) * 100).toFixed(0)}% of rows were coasting, which reads lean whatever the MAF curve says. Cold, open-loop, and changing-throttle rows are also skipped.`);
  };
  return { samples, extra };
}

function render() {
  const cruise = state.tab === 'cruise';
  for (const tab of ['wot', 'cruise']) $(`tab-${tab}`).setAttribute('aria-pressed', String(tab === state.tab));
  $('empty').hidden = state.logs.length > 0;
  $('results').hidden = !state.logs.length;
  $('tabs').hidden = !state.logs.length;
  if (!state.logs.length) return;
  for (const n of document.querySelectorAll('[data-tab]')) n.hidden = n.dataset.tab !== state.tab;
  renderList();
  const chosen = state.pulls.filter(p => state.selected.has(p.id));
  $('noPulls').hidden = state.pulls.length > 0;
  if (!chosen.length) $('pullCard').hidden = true;
  const { samples, extra } = cruise ? renderCruise() : { samples: chosen.flatMap(p => p.samples) };
  const result = byMafCell(samples, cruise ? cruiseSettings() : settings());
  const usable = result.cells.some(c => c.enough);
  $('cellCard').hidden = !usable;
  $('nothing').hidden = usable;
  $('nothing').textContent = cruise
    ? 'Not enough warm, steady, closed-loop driving in these logs. Try a longer log, or switch between cruise and idle.'
    : 'No usable samples. Select a pull below.';
  $('findings').replaceChildren();
  current = result.cells;
  if (!usable) return;
  renderFindings(samples, result, cruise ? null : chosen, extra);
  renderTable(result.cells);
  drawCells($('cellChart'), result.cells, pct);
  if (!cruise) {
    const afr = $('unit').value === 'afr';
    drawPulls($('pullChart'), chosen.map(p => ({ ...p, color: colorOf(p) })), {
      axis: $('axis').value, mix: v => afr ? v * STOICH : v, label: v => v.toFixed(afr ? 1 : 2),
    });
    const legend = $('legend'); legend.replaceChildren();
    const item = (cls, color, text) => { const s = node('span'), i = node('i', cls); if (color) i.style.background = color; s.append(i, text); legend.append(s); };
    if (chosen.length <= COLORS.length) for (const p of chosen) item('key', colorOf(p), p.title);
    else item('key', COLORS[0], `${chosen.length} pulls`);
    item('key dash', null, 'Target');
  }
}

$('files').addEventListener('change', e => { addFiles([...e.target.files]); e.target.value = ''; });
$('clear').addEventListener('click', () => { state.logs = []; state.pulls = []; state.selected.clear(); state.slots.clear(); state.cruise.clear(); state.cruiseOff.clear(); $('errors').textContent = ''; render(); });
for (const id of ['axis', 'unit', 'zone', 'bank', 'mapAxis']) $(id).addEventListener('change', render);
for (const id of ['lag', 'cruiseLag', 'strength']) $(id).addEventListener('change', () => { analyze(); render(); });
for (const tab of ['wot', 'cruise']) $(`tab-${tab}`).addEventListener('click', () => { state.tab = tab; render(); });

async function copy(button, text) {
  const label = button.dataset.label ??= button.textContent;
  try { await navigator.clipboard.writeText(text); button.textContent = 'Copied'; }
  catch { button.textContent = 'Copy failed'; }
  setTimeout(() => { button.textContent = label; }, 1500);
}
$('copyMap').addEventListener('click', () => copy($('copyMap'), mapText()));
$('copy').addEventListener('click', () => {
  const text = ['MAF V\tMultiplier', ...current.filter(c => c.multiplier).map(c => `${c.volts.toFixed(2)}\t${c.multiplier.toFixed(3)}`)].join('\n');
  copy($('copy'), text);
});
async function loadSample() {
  try {
    const res = await fetch('sample/third-gear-pull.csv');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await addFiles([new File([await res.blob()], 'third-gear-pull.csv')]);
  } catch (e) { $('errors').textContent = `Could not load the sample: ${e.message}`; }
}
$('sample').addEventListener('click', loadSample);
addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('drag'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drag'); });
addEventListener('drop', e => { e.preventDefault(); document.body.classList.remove('drag'); addFiles([...e.dataTransfer.files]); });
let timer; addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(render, 120); });
if (location.hash === '#cruise') state.tab = 'cruise';
if (new URLSearchParams(location.search).has('sample')) loadSample(); else render();
