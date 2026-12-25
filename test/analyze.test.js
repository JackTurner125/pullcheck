import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLog, findPulls, cruiseSamples, byMafCell, bankSplit, longestLeanRun } from '../src/analyze.js';

const HEAD = 'Time,ENGINE RPM (rpm),MAS A/F -B1 (V),TARGET AFR,AFR WB-B1,AFR WB-B2,A/F CORR-B1 (%),A/F CORR-B2 (%),LT Fuel Trim B1 (%),LT Fuel Trim B2 (%),Open/Closed Loop Decider,ACCEL PED POS 1 (V-Accel)';
const csv = rows => [HEAD, ...rows.map(r => r.join(','))].join('\n');
// A 3 second pull. `edit` can change any row.
const pull = (edit = r => r, n = 50) => Array.from({ length: n }, (_, i) =>
  edit([i * 60, 3000 + i * 60, 3 + i * 0.02, 11.33, 11.33, 11.33, 100, 100, 100, 100, 0, 4.6], i));
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${a} is not close to ${b}`);
const only = rows => { const p = findPulls(parseLog(csv(rows))); assert.equal(p.length, 1); return p[0]; };

test('AFR and lambda logs give the same result', () => {
  const a = parseLog(csv(pull())), b = parseLog(csv(pull(r => { r[3] = r[4] = r[5] = 11.33 / 14.7; return r; })));
  assert.equal(a.unit, 'afr'); assert.equal(b.unit, 'lambda');
  near(a.rows[0].target, b.rows[0].target);
});

test('missing columns are named and bad rows are skipped', () => {
  assert.throws(() => parseLog('Time,ENGINE RPM (rpm)\n0,900'), /TARGET AFR/);
  assert.equal(parseLog(csv(pull((r, i) => { if (i === 3) r[4] = ''; return r; }))).rows.length, 49);
});

test('lean needs more fuel and rich needs less', () => {
  near(only(pull(r => { r[4] = r[5] = 11.33 * 1.04; return r; })).error, 0.04);
  near(only(pull(r => { r[4] = r[5] = 11.33 * 0.95; return r; })).error, -0.05);
});

test('wideband delay moves a reading back to the airflow that caused it', () => {
  // Airflow at sample 30 causes a lean reading one sample later.
  const p = only(pull((r, i) => { if (i === 31) r[4] = r[5] = 12.4; return r; }));
  const worst = p.samples.reduce((a, b) => b.factor > a.factor ? b : a);
  assert.equal(worst.t, 30 * 60);
});

test('a pause in logging, a fuel cut, or a shift splits a pull', () => {
  const twice = edit => findPulls(parseLog(csv(pull(edit, 100))));
  assert.equal(twice((r, i) => { if (i >= 50) r[0] += 5000; return r; }).length, 2);
  assert.equal(twice((r, i) => { if (i === 50) r[3] = 30; return r; }).length, 2);
  assert.equal(twice((r, i) => { if (i >= 50) r[1] -= 2000; return r; }).length, 2);
});

test('readings just after a fuel cut are ignored', () => {
  const p = findPulls(parseLog(csv(pull((r, i) => {
    if (i === 40) r[3] = 30;
    if (i > 40 && i < 47) r[4] = r[5] = 16;
    return r;
  }, 90))));
  assert.equal(p.length, 2);
  near(p[1].error, 0);
});

test('part throttle is not a pull', () => {
  assert.equal(findPulls(parseLog(csv(pull(r => { r[11] = 3; return r; })))).length, 0);
});

test('cruise error includes the trims that hide it', () => {
  const log = parseLog(csv(pull(r => { r[1] = 2500; r[2] = 2; r[3] = r[4] = r[5] = 14.7; r[6] = r[7] = 105; r[8] = r[9] = 102; r[10] = 3; r[11] = 1.2; return r; })));
  near(byMafCell(cruiseSamples(log)).overall, 1.05 * 1.02);
});

test('cruise ignores throttle changes and readings after a decel fuel cut', () => {
  const cruise = edit => cruiseSamples(parseLog(csv(pull((r, i) => { r[1] = 2500; r[2] = 2; r[3] = r[4] = r[5] = 14.7; r[10] = 3; r[11] = 1.2; return edit(r, i); }))));
  assert.ok(cruise((r, i) => { if (i === 10) r[3] = 30; return r; }).every(s => s.t < 600 || s.t >= 2100));
  assert.equal(cruise((r, i) => { r[2] = i % 2 ? 2 : 2.4; return r; }).length, 0);
});

test('an even error has no shape; suggestions are damped and capped', () => {
  const at = (maf, factor) => Array.from({ length: 6 }, () => ({ maf, factor, target: 0.77, measured: 0.77, clipped: false }));
  const even = byMafCell([...at(3.04, 1.06), ...at(4, 1.06)]);
  near(even.overall, 1.06); near(even.shape, 0); near(even.cells[0].multiplier, 1.03);
  near(byMafCell(at(3.04, 1.5)).cells[0].multiplier, 1.1);
  assert.equal(byMafCell(at(3.04, 1.06).slice(0, 2)).cells[0].multiplier, null);
});

test('a cell with scattered readings gets no suggestion', () => {
  const mixed = [0.8, 1.2, 0.8, 1.2].map(factor => ({ maf: 1.68, factor, target: 1, measured: 1, clipped: false }));
  assert.equal(byMafCell(mixed).cells[0].multiplier, null);
});

test('bank split, rich limit, and lean runs are reported', () => {
  const p = only(pull(r => { r[4] = 12; r[5] = 10; return r; }));
  assert.ok(bankSplit(p.samples) > 0.15);
  assert.ok(p.samples.every(s => s.clipped));
  assert.equal(longestLeanRun([1.1, 1.1, 1, 1.1].map(factor => ({ factor }))), 2);
});
