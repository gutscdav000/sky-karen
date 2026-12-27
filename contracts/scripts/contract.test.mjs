// Tests for the fixture validator. Each mutation test breaks one rule of the
// contract and expects the validator to report it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONTRACT_DIR, checkAll, checkCoverage, checkFixture, loadContract } from './contract.mjs';

const contract = loadContract(CONTRACT_DIR);
const caseFor = (file) => {
  const found = contract.cases.find((c) => c.file === file);
  assert.ok(found, `spec references ${file}`);
  return found;
};
const fixture = (file) => JSON.parse(readFileSync(join(CONTRACT_DIR, file), 'utf8'));
const errorsFor = (file, mutate) => {
  const data = fixture(file);
  mutate(data);
  return checkFixture(contract, caseFor(file), data);
};
const assertRejected = (file, mutate, pattern) => {
  const errors = errorsFor(file, mutate);
  assert.ok(errors.length > 0, 'expected at least one error');
  assert.ok(
    errors.some((e) => pattern.test(e)),
    `expected an error matching ${pattern}, got:\n${errors.join('\n')}`,
  );
};

const FULL = 'fixtures/v1/live-full.json';
const DELTA = 'fixtures/v1/live-delta.json';

test('every fixture in the repository passes', () => {
  assert.deepEqual(checkAll(CONTRACT_DIR), []);
});

test('the spec references one fixture per required case', () => {
  const files = contract.cases.map((c) => c.file).sort();
  for (const name of [
    'live-full', 'live-delta', 'live-stale', 'live-degraded', 'live-emergency', 'aircraft', 'aircraft-no-route',
    'status', 'trace', 'trace-stale-budget', 'trace-stale-upstream', 'error-bad_request', 'error-not_found', 'error-upstream_unavailable',
    'error-budget_exhausted',
  ]) {
    assert.ok(files.includes(`fixtures/v1/${name}.json`), `missing ${name}`);
  }
});

test('live: rejects columns of unequal length', () => {
  assertRejected(FULL, (d) => d.upd.lat.pop(), /equal length/);
});

test('live: rejects a missing column', () => {
  assertRejected(FULL, (d) => delete d.upd.src, /src/);
});

test('live: rejects more than 5 decimal places in lat or lon', () => {
  assertRejected(FULL, (d) => { d.upd.lon[0] = 8.560211; }, /5 decimal places/);
});

test('live: rejects an unknown or misspelled field', () => {
  assertRejected(FULL, (d) => { d.epcoh = 1; }, /additional properties/);
});

test('live: rejects v other than 1', () => {
  assertRejected(FULL, (d) => { d.v = 2; }, /\/v/);
});

test('live: rejects a meta key that is not in upd.id', () => {
  assertRejected(DELTA, (d) => { d.meta.ffffff = { type: null, from: null, to: null }; }, /meta key ffffff/);
});

test('live: rejects an address in both rm and upd.id', () => {
  assertRejected(DELTA, (d) => d.rm.push('3c6444'), /both rm and upd/);
});

test('live: rejects a non-empty rm in a full snapshot', () => {
  assertRejected(FULL, (d) => d.rm.push('ffffff'), /full snapshot/);
});

test('live: rejects a stale flag that disagrees with the position time', () => {
  assertRejected(FULL, (d) => { d.upd.stale[0] = 1; }, /stale/);
  assertRejected(FULL, (d) => { d.upd.t[0] = Math.floor(d.server_time) - 61; }, /stale/);
});

test('live: rejects a fractional position time', () => {
  assertRejected(FULL, (d) => { d.upd.t[0] = 1797432593.5; }, /\/upd\/t\/0/);
});

test('live: rejects a track of 360 degrees', () => {
  assertRejected(FULL, (d) => { d.upd.trk[0] = 360; }, /\/upd\/trk\/0/);
});

test('live: rejects an unknown source code', () => {
  assertRejected(FULL, (d) => { d.upd.src[0] = 4; }, /\/upd\/src\/0/);
});

test('live: rejects an uppercase icao24', () => {
  assertRejected(FULL, (d) => { d.upd.id[0] = '3C6444'; }, /\/upd\/id\/0/);
});

test('live: rejects a missing OpenSky attribution', () => {
  assertRejected(FULL, (d) => { d.attribution = ['ADSB.lol']; }, /attribution/);
});

test('live: rejects a missing tier and a tier the server does not emit', () => {
  assertRejected(FULL, (d) => delete d.tier, /tier/);
  assertRejected(FULL, (d) => { d.tier = 'normal'; }, /\/tier/);
});

test('live: accepts every governor tier', () => {
  for (const tier of ['full', 'reduced', 'low', 'exhausted', 'not_started']) {
    assert.deepEqual(errorsFor(FULL, (d) => { d.tier = tier; }), [], tier);
  }
});

test('live: the squawk column is optional, and a squawk is four octal digits or null', () => {
  assert.deepEqual(errorsFor(FULL, (d) => delete d.upd.sq), []);
  for (const bad of ['7800', '770', 7700, ''])
    assertRejected(FULL, (d) => { d.upd.sq[0] = bad; }, /\/upd\/sq\/0/);
  assertRejected(FULL, (d) => d.upd.sq.pop(), /equal length/);
});

test('live: the emergency fixture has every code, a normal, a missing and a stale one', () => {
  const { sq, stale } = fixture('fixtures/v1/live-emergency.json').upd;
  assert.deepEqual(sq.filter((_, i) => !stale[i]), ['7700', '1000', '7500', '7600', null]);
  assert.deepEqual(sq.filter((_, i) => stale[i]), ['7700']);
});

test('aircraft: rejects a missing nullable field', () => {
  assertRejected('fixtures/v1/aircraft-no-route.json', (d) => delete d.route, /route/);
});

test('aircraft: rejects an airport without coordinates', () => {
  assertRejected('fixtures/v1/aircraft.json', (d) => delete d.route.to.lat, /lat/);
});

test('error: rejects a 503 body without retry_after_s', () => {
  assertRejected('fixtures/v1/error-budget_exhausted.json', (d) => delete d.error.retry_after_s, /retry_after_s/);
});

test('error: rejects a code that does not match the HTTP status', () => {
  assertRejected('fixtures/v1/error-not_found.json', (d) => { d.error.code = 'bad_request'; }, /HTTP 404/);
});

test('error: rejects an unknown code', () => {
  assertRejected('fixtures/v1/error-bad_request.json', (d) => { d.error.code = 'teapot'; }, /code/);
});

test('status: rejects a budget without its own ledger', () => {
  assertRejected('fixtures/v1/status.json', (d) => delete d.budgets[0].ledger_remaining, /ledger_remaining/);
});

test('status: rejects a tier the server does not emit', () => {
  assertRejected('fixtures/v1/status.json', (d) => { d.governor.tier = 'normal'; }, /\/governor\/tier/);
});

test('status: accepts every governor tier', () => {
  for (const tier of ['full', 'reduced', 'low', 'exhausted', 'not_started']) {
    assert.deepEqual(errorsFor('fixtures/v1/status.json', (d) => { d.governor.tier = tier; }), [], tier);
  }
});

const TRACE = 'fixtures/v1/trace.json';

test('trace: rejects columns of unequal length', () => {
  assertRejected(TRACE, (d) => d.legs[0].gs.pop(), /equal length/);
});

test('trace: rejects an empty legs array', () => {
  assertRejected(TRACE, (d) => { d.legs = []; }, /legs/);
});

test('trace: rejects a leg without points', () => {
  assertRejected(TRACE, (d) => {
    for (const k of ['t', 'lat', 'lon', 'alt', 'gs', 'trk', 'gnd']) d.legs[0][k] = [];
  }, /\/legs\/0\/t/);
});

test('trace: rejects times that do not increase', () => {
  assertRejected(TRACE, (d) => { d.legs[0].t[1] = d.legs[0].t[0]; }, /does not increase/);
});

test('trace: rejects a start or end that does not match the points', () => {
  assertRejected(TRACE, (d) => { d.legs[1].start += 1; }, /start/);
  assertRejected(TRACE, (d) => { d.legs[1].end -= 1; }, /end/);
});

test('trace: rejects overlapping legs', () => {
  assertRejected(TRACE, (d) => {
    const leg = d.legs[1];
    leg.t[0] = d.legs[0].end - 1;
    leg.start = leg.t[0];
  }, /previous leg/);
});

test('trace: rejects an ongoing flag that disagrees with the rule', () => {
  assertRejected(TRACE, (d) => { d.legs[0].ongoing = true; }, /ongoing/);
  assertRejected(TRACE, (d) => { d.legs[1].ongoing = false; }, /ongoing/);
  assertRejected(TRACE, (d) => { d.server_time = d.legs[1].end + 901; }, /ongoing/);
});

test('trace: rejects a fetched_at after server_time', () => {
  assertRejected(TRACE, (d) => { d.fetched_at = d.server_time + 0.1; }, /fetched_at .* is after server_time/);
});

test('trace: rejects a fresh answer whose copy is older than the cache time', () => {
  assertRejected(TRACE, (d) => { d.fetched_at = d.server_time - 300.1; }, /stale_reason is null/);
  assert.deepEqual(errorsFor(TRACE, (d) => { d.fetched_at = d.server_time - 300; }), []);
  assert.deepEqual(errorsFor(TRACE, (d) => {
    d.fetched_at = d.server_time - 3600;
    d.stale_reason = 'upstream_unavailable';
  }), []);
});

test('trace: rejects an unknown stale_reason or a missing fetched_at', () => {
  assertRejected(TRACE, (d) => { d.stale_reason = 'stale'; }, /stale_reason/);
  assertRejected(TRACE, (d) => delete d.stale_reason, /stale_reason/);
  assertRejected(TRACE, (d) => delete d.fetched_at, /fetched_at/);
});

test('trace: rejects a missing ADSB.lol attribution or source', () => {
  assertRejected(TRACE, (d) => { d.attribution = ['OpenSky Network']; }, /attribution/);
  assertRejected(TRACE, (d) => { d.sources = ['OpenSky Network']; }, /sources/);
});

test('trace: rejects more than 5 decimal places in lat or lon', () => {
  assertRejected(TRACE, (d) => { d.legs[1].lat[0] = 50.033011; }, /5 decimal places/);
});

test('trace: rejects a track of 360 degrees', () => {
  assertRejected(TRACE, (d) => { d.legs[1].trk[0] = 360; }, /\/legs\/1\/trk\/0/);
});

test('stats: rejects sums that do not add up', () => {
  const file = 'fixtures/v1/stats.json';
  assertRejected(file, (d) => { d.aircraft.total++; }, /aircraft.total/);
  assertRejected(file, (d) => { d.altitude.unknown = 0; }, /altitude.known/);
  assertRejected(file, (d) => { d.speed.bands[0].count++; }, /speed.bands/);
});

test('stats: rejects an unknown value or a wrong order in the extremes', () => {
  const file = 'fixtures/v1/stats.json';
  assertRejected(file, (d) => { d.highest[0].alt = null; }, /highest\[0\] has no alt/);
  assertRejected(file, (d) => d.fastest.reverse(), /descending/);
});

test('coverage: reports fixtures that the spec does not reference, and missing files', () => {
  const errors = checkCoverage(['fixtures/v1/a.json', 'fixtures/v1/b.json'], ['fixtures/v1/a.json', 'fixtures/v1/c.json']);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((e) => e.includes('b.json') && e.includes('does not exist')));
  assert.ok(errors.some((e) => e.includes('c.json') && e.includes('not referenced')));
});
