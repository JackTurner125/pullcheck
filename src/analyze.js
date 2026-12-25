// Log parsing and fueling math. No DOM access, so it all runs under node --test.
// Mixtures are held as lambda internally; UpRev can log lambda or gasoline-scale AFR.

export const STOICH = 14.7;

export const DEFAULTS = {
  lagMs: 60,         // wideband delay behind the MAF reading
  settleMs: 300,     // ignored after throttle-on or a step in target
  afterCutMs: 500,   // ignored after a fuel cut, while the sensor sees free air
  maxGapMs: 300,     // a longer gap means logging was paused
  minPullMs: 700,    // second gear goes by quickly
  minRpmGain: 1000,
  cruiseCutMs: 1500, // longer wait in cruise: airflow is low, so exhaust clears slowly
  cellVolts: 0.08,   // 64 cells across 5.12 V
  minSamples: 3,     // per MAF cell, before suggesting a change
  maxSpread: 0.1,    // cells that scatter more than this get no suggestion
  strength: 0.5,     // share of the measured error to correct per revision
  maxChange: 0.1,
};

const COLUMNS = {
  t: 'Time', rpm: 'ENGINE RPM (rpm)', maf: 'MAS A/F -B1 (V)', gs: 'MAF  GM/S (gm/s)',
  target: 'TARGET AFR', wb1: 'AFR WB-B1', wb2: 'AFR WB-B2',
  corr1: 'A/F CORR-B1 (%)', corr2: 'A/F CORR-B2 (%)',
  lt1: 'LT Fuel Trim B1 (%)', lt2: 'LT Fuel Trim B2 (%)',
  loop: 'Open/Closed Loop Decider', pedal: 'ACCEL PED POS 1 (V-Accel)',
  throttle: 'THROTTLE SENSOR 1-B1 (V)', duty: 'INJ DUTY (%)', timing: 'IGN TIMING (BTDC)',
  coolant: 'COOLANT TEMP', knock: 'KNOCK STRENGTH', knockCount: 'Knock Count',
};
const REQUIRED = ['t', 'rpm', 'maf', 'target', 'wb1'];

const FUEL_CUT = 1.9;     // target reads 30 AFR (2.04 lambda) while fuel is cut
const WB_MAX = 1.5;       // leaner than this is free air or a misfire, not fueling
const WB_FLOOR = 0.684;   // sensor reading bottoms out at 10.0 AFR (0.68 lambda)
const WOT_PEDAL = 4.3;
const WOT_THROTTLE = 3.9;

const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
const median = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const norm = s => s.trim().replace(/\s+/g, ' ').toLowerCase();

export function parseLog(text, name = 'log') {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) throw new Error('This file has no data rows.');
  const header = lines[0].split(',').map(norm);
  const index = {};
  for (const [key, label] of Object.entries(COLUMNS)) index[key] = header.indexOf(norm(label));
  const missing = REQUIRED.filter(k => index[k] < 0).map(k => COLUMNS[k]);
  if (missing.length) throw new Error(`Missing columns: ${missing.join(', ')}`);

  const rows = [];
  for (const line of lines.slice(1)) {
    const f = line.split(',');
    const row = {};
    for (const key in index) {
      const raw = index[key] < 0 ? '' : (f[index[key]] ?? '').trim();
      const v = raw === '' ? NaN : Number(raw);
      row[key] = Number.isFinite(v) ? v : null;
    }
    if (REQUIRED.every(k => row[k] !== null)) rows.push(row);
  }
  if (!rows.length) throw new Error('No row has all the required values.');

  const unit = median(rows.map(r => r.target)) > 4 ? 'afr' : 'lambda';
  if (unit === 'afr') for (const r of rows) {
    r.target /= STOICH; r.wb1 /= STOICH;
    if (r.wb2 !== null) r.wb2 /= STOICH;
  }
  return { name, rows, unit };
}

/** Wideband value at a given time, interpolated; null across a gap or the end of the log. */
function sampleAt(rows, from, time, key, maxGap) {
  for (let j = from; j < rows.length; j++) {
    if (j > from && rows[j].t - rows[j - 1].t > maxGap) return null;
    if (rows[j].t >= time) {
      const b = rows[j], a = j > from ? rows[j - 1] : b;
      if (a[key] === null || b[key] === null) return null;
      return a === b ? b[key] : a[key] + (b[key] - a[key]) * (time - a.t) / (b.t - a.t);
    }
  }
  return null;
}

/**
 * Fuel multiplier needed for one bank: above 1 needs more fuel, below 1 needs less.
 * Trims are included because in closed loop they hide the error from the wideband.
 */
function needed(wb, target, corr, lt) {
  if (wb === null || wb > WB_MAX) return null;
  return wb / target * ((corr ?? 100) / 100) * ((lt ?? 100) / 100);
}

function measure(rows, i, opt) {
  const r = rows[i];
  const wb1 = sampleAt(rows, i, r.t + opt.lagMs, 'wb1', opt.maxGapMs);
  const wb2 = sampleAt(rows, i, r.t + opt.lagMs, 'wb2', opt.maxGapMs);
  const f1 = needed(wb1, r.target, r.corr1, r.lt1);
  const f2 = needed(wb2, r.target, r.corr2, r.lt2);
  const fs = [f1, f2].filter(x => x !== null);
  if (!fs.length) return null;
  const ws = [f1 !== null && wb1, f2 !== null && wb2].filter(x => x !== false);
  return {
    t: r.t, rpm: r.rpm, maf: r.maf, gs: r.gs, target: r.target, timing: r.timing,
    measured: mean(ws), factor: mean(fs), f1, f2,
    clipped: ws.some(w => w <= WB_FLOOR),
  };
}

const isCut = r => r.target > FUEL_CUT;

function isWot(r) {
  if (r.pedal !== null) return r.pedal >= WOT_PEDAL;
  if (r.throttle !== null) return r.throttle >= WOT_THROTTLE;
  return r.target <= 0.87;
}

export function findPulls(log, options = {}) {
  const opt = { ...DEFAULTS, ...options };
  const { rows } = log;
  const pulls = [];
  let start = -1, peak = 0, lastCut = -Infinity;

  const close = end => {
    if (start >= 0) {
      const a = rows[start], b = rows[end];
      if (b.t - a.t >= opt.minPullMs && peak - a.rpm >= opt.minRpmGain) {
        const pull = buildPull(log, start, end, lastCut, opt);
        if (pull) pulls.push(pull);
      }
    }
    start = -1;
  };

  rows.forEach((r, i) => {
    const gap = i > 0 && r.t - rows[i - 1].t > opt.maxGapMs;
    const shifted = start >= 0 && r.rpm < peak - 500;
    if (start >= 0 && (gap || shifted || isCut(r) || !isWot(r))) close(i - 1);
    if (isCut(r)) lastCut = r.t;
    else if (isWot(r) && start < 0) { start = i; peak = r.rpm; }
    if (start >= 0) peak = Math.max(peak, r.rpm);
  });
  close(rows.length - 1);
  return pulls;
}

function buildPull(log, start, end, lastCut, opt) {
  const { rows } = log;
  let usableFrom = Math.max(rows[start].t + opt.settleMs, lastCut + opt.afterCutMs);
  const samples = [];
  for (let i = start; i <= end; i++) {
    if (i > start && Math.abs(rows[i].target - rows[i - 1].target) > 0.03) {
      usableFrom = Math.max(usableFrom, rows[i].t + opt.settleMs);
    }
    // The delayed reading must still fall inside the pull.
    if (rows[i].t < usableFrom || rows[i].t + opt.lagMs > rows[end].t) continue;
    const m = measure(rows, i, opt);
    if (m) samples.push(m);
  }
  if (samples.length < 5) return null;
  const span = rows.slice(start, end + 1);
  const max = key => Math.max(...span.map(r => r[key] ?? 0));
  return {
    file: log.name, startMs: rows[start].t, durationMs: rows[end].t - rows[start].t,
    rpmFrom: rows[start].rpm, rpmTo: max('rpm'), samples,
    error: mean(samples.map(s => s.factor)) - 1,
    peakMaf: max('maf'), peakDuty: max('duty'),
    knockSamples: span.filter(r => r.knock > 0 || r.knockCount > 0).length,
  };
}

/** Warm, steady, closed-loop samples: these calibrate the lower part of the MAF curve. */
export function cruiseSamples(log, options = {}) {
  const opt = { ...DEFAULTS, ...options };
  const { rows } = log;
  const out = [];
  let lastCut = -Infinity;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (isCut(r)) lastCut = r.t;
    if (i < 5 || r.t - lastCut < opt.cruiseCutMs) continue;
    const recent = rows.slice(i - 5, i + 1), volts = recent.map(x => x.maf);
    if (recent.some(x => x.loop !== 1 && x.loop !== 3)) continue;
    if (r.t - recent[0].t > 5 * opt.maxGapMs || Math.max(...volts) - Math.min(...volts) > 0.15) continue;
    if (r.rpm < 500 || Math.abs(r.target - 1) > 0.02) continue;
    if (r.coolant !== null && r.coolant < 160) continue;
    const m = measure(rows, i, opt);
    if (m) out.push(m);
  }
  return out;
}

/** Group samples by MAF cell, then split the error into an overall part and a curve-shape part. */
export function byMafCell(samples, options = {}) {
  const opt = { ...DEFAULTS, ...options };
  const groups = new Map();
  for (const s of samples) {
    const k = Math.round(s.maf / opt.cellVolts);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const limit = x => Math.min(1 + opt.maxChange, Math.max(1 - opt.maxChange, x));
  const cells = [...groups].sort((a, b) => a[0] - b[0]).map(([k, list]) => {
    const fs = list.map(s => s.factor), factor = mean(fs);
    const sd = Math.sqrt(mean(fs.map(f => (f - factor) ** 2)));
    const enough = list.length >= opt.minSamples && sd <= opt.maxSpread;
    return {
      volts: k * opt.cellVolts, n: list.length, factor, enough, sd,
      target: mean(list.map(s => s.target)), measured: mean(list.map(s => s.measured)),
      clipped: list.filter(s => s.clipped).length / list.length,
      multiplier: enough ? limit(1 + (factor - 1) * opt.strength) : null,
    };
  });
  const good = cells.filter(c => c.enough);
  if (!good.length) return { cells, overall: null, shape: null };
  // Each cell counts once, so time spent at high airflow does not dominate.
  const overall = mean(good.map(c => c.factor));
  const shape = Math.max(...good.map(c => Math.abs(c.factor / overall - 1)));
  return { cells, overall, shape };
}

export function bankSplit(samples) {
  const both = samples.filter(s => s.f1 !== null && s.f2 !== null);
  return both.length ? mean(both.map(s => s.f1 - s.f2)) : null;
}

/** Longest run of consecutive samples leaner than target by more than the limit. */
export function longestLeanRun(samples, limit = 0.05) {
  let run = 0, best = 0;
  for (const s of samples) { run = s.factor > 1 + limit ? run + 1 : 0; best = Math.max(best, run); }
  return best;
}

/** Centered moving average, for drawing only. */
export function smooth(values, radius = 2) {
  return values.map((_, i) => mean(values.slice(Math.max(0, i - radius), i + radius + 1)));
}
