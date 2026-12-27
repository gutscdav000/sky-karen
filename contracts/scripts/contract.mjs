// Validates the fixtures in fixtures/v1/ against api-v1.openapi.yaml.
//
// The spec itself says which fixture belongs to which response: every
// `externalValue` in a response example names a fixture file. Each fixture is
// checked against that response's JSON Schema (draft 2020-12, as in OpenAPI
// 3.1) and against the rules that JSON Schema cannot express, such as equal
// column lengths in /live and in each /trace leg.
//
// Fixtures are checked more strictly than the spec: an object may not have a
// property that its schema does not list. This catches typos in fixtures. The
// spec itself stays open, so clients must ignore unknown fields.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { parse } from 'yaml';

export const CONTRACT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SPEC_FILE = 'api-v1.openapi.yaml';
export const FIXTURE_DIR = 'fixtures/v1';

const ROOT_ID = 'https://sky-karen.invalid/contracts/api-v1';
const COMPONENT_PREFIX = '#/components/schemas/';
const STALE_AFTER_S = 60;
const ONGOING_WITHIN_S = 900;
const TRACE_CACHE_S = 300;
const MAX_DECIMALS = 5;
const CODES_BY_STATUS = {
  400: ['bad_request'],
  404: ['not_found'],
  503: ['upstream_unavailable', 'budget_exhausted'],
};

// Rewrites component references to $defs and closes every object schema that
// lists its properties.
function strictSchema(node) {
  if (Array.isArray(node)) return node.map(strictSchema);
  if (node === null || typeof node !== 'object') return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' && typeof value === 'string' && value.startsWith(COMPONENT_PREFIX)) {
      out.$ref = `${ROOT_ID}#/$defs/${value.slice(COMPONENT_PREFIX.length)}`;
    } else {
      out[key] = strictSchema(value);
    }
  }
  if (out.properties && !('additionalProperties' in out)) out.additionalProperties = false;
  return out;
}

function resolve(spec, node) {
  let current = node;
  while (current && typeof current.$ref === 'string') {
    const path = current.$ref.replace(/^#\//, '').split('/');
    current = path.reduce((obj, part) => obj?.[part.replace(/~1/g, '/').replace(/~0/g, '~')], spec);
    if (current === undefined) throw new Error(`unresolved $ref ${node.$ref}`);
  }
  return current;
}

// Lists every (operation, status, fixture) triple that the spec names.
function collectCases(spec) {
  const cases = [];
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const [method, operation] of Object.entries(item)) {
      for (const [status, responseRef] of Object.entries(operation.responses ?? {})) {
        const response = resolve(spec, responseRef);
        for (const media of Object.values(response.content ?? {})) {
          for (const example of Object.values(media.examples ?? {})) {
            const resolved = resolve(spec, example);
            if (!resolved.externalValue) continue;
            cases.push({
              file: resolved.externalValue,
              path,
              method,
              status: Number(status),
              schema: media.schema,
            });
          }
        }
      }
    }
  }
  return cases;
}

export function loadContract(dir) {
  const spec = parse(readFileSync(join(dir, SPEC_FILE), 'utf8'));
  const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
  ajv.addSchema({ $id: ROOT_ID, $defs: strictSchema(spec.components.schemas) });
  const cases = collectCases(spec).map((c) => ({ ...c, validate: ajv.compile(strictSchema(c.schema)) }));
  return { spec, cases };
}

function decimals(n) {
  const text = String(n);
  if (text.includes('e')) return Infinity;
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
}

function checkCoordinates(errors, where, values) {
  values.forEach((value, i) => {
    if (typeof value === 'number' && decimals(value) > MAX_DECIMALS) {
      errors.push(`${where}[${i}] = ${value} has more than ${MAX_DECIMALS} decimal places`);
    }
  });
}

function checkLive(data) {
  const errors = [];
  const columns = Object.entries(data.upd);
  const lengths = new Set(columns.map(([, values]) => values.length));
  if (lengths.size > 1) {
    const detail = columns.map(([name, values]) => `${name}=${values.length}`).join(', ');
    errors.push(`upd columns must have equal length (${detail})`);
  }
  checkCoordinates(errors, 'upd.lat', data.upd.lat);
  checkCoordinates(errors, 'upd.lon', data.upd.lon);
  const ids = new Set(data.upd.id);
  for (const key of Object.keys(data.meta)) {
    if (!ids.has(key)) errors.push(`meta key ${key} is not in upd.id`);
  }
  for (const id of data.rm) {
    if (ids.has(id)) errors.push(`${id} is in both rm and upd.id`);
  }
  if (data.full && data.rm.length > 0) errors.push('rm must be empty in a full snapshot');
  data.upd.id.forEach((id, i) => {
    const age = data.server_time - data.upd.t[i];
    const expected = age > STALE_AFTER_S ? 1 : 0;
    if (data.upd.stale[i] !== expected) {
      errors.push(`${id}: stale is ${data.upd.stale[i]} but the position is ${age.toFixed(1)} s old (expected ${expected})`);
    }
  });
  return errors;
}

function checkAircraft(data) {
  const errors = [];
  if (data.route) {
    for (const end of ['from', 'to']) {
      checkCoordinates(errors, `route.${end}.lat/lon`, [data.route[end].lat, data.route[end].lon]);
    }
  }
  return errors;
}

function checkTrace(data) {
  const errors = [];
  const age = data.server_time - data.fetched_at;
  if (age < 0) errors.push(`fetched_at ${data.fetched_at} is after server_time ${data.server_time}`);
  if (data.stale_reason === null && age > TRACE_CACHE_S) {
    errors.push(`stale_reason is null but fetched_at is ${age.toFixed(1)} s old (more than ${TRACE_CACHE_S})`);
  }
  let previousEnd = -Infinity;
  data.legs.forEach((leg, n) => {
    const where = `legs[${n}]`;
    const columns = ['t', 'lat', 'lon', 'alt', 'gs', 'trk', 'gnd'].map((name) => [name, leg[name]]);
    const lengths = new Set(columns.map(([, values]) => values.length));
    if (lengths.size > 1) {
      const detail = columns.map(([name, values]) => `${name}=${values.length}`).join(', ');
      errors.push(`${where} columns must have equal length (${detail})`);
    }
    checkCoordinates(errors, `${where}.lat`, leg.lat);
    checkCoordinates(errors, `${where}.lon`, leg.lon);
    leg.t.forEach((t, i) => {
      if (i > 0 && t <= leg.t[i - 1]) errors.push(`${where}.t[${i}] = ${t} does not increase`);
    });
    if (leg.start !== leg.t[0]) errors.push(`${where}.start ${leg.start} is not t[0] ${leg.t[0]}`);
    if (leg.end !== leg.t.at(-1)) errors.push(`${where}.end ${leg.end} is not the last t ${leg.t.at(-1)}`);
    if (leg.start <= previousEnd) errors.push(`${where} starts before the previous leg ends`);
    previousEnd = leg.end;
    const last = n === data.legs.length - 1;
    const expected = last && data.server_time - leg.end <= ONGOING_WITHIN_S;
    if (leg.ongoing !== expected) {
      errors.push(`${where}.ongoing is ${leg.ongoing} but expected ${expected} (last leg: ${last}, last point ${(data.server_time - leg.end).toFixed(1)} s old)`);
    }
  });
  return errors;
}

function checkStats(data) {
  const errors = [];
  const sum = (items) => items.reduce((n, item) => n + item.count, 0);
  const { total, airborne, on_ground, ground_unknown } = data.aircraft;
  const equal = (what, actual, expected) => {
    if (actual !== expected) errors.push(`${what} is ${actual}, expected ${expected}`);
  };
  equal('aircraft.total', total, airborne + on_ground + ground_unknown);
  equal('the sum of categories', sum(data.categories), total);
  for (const name of ['types', 'altitude', 'speed', 'countries', 'emergencies']) {
    equal(`${name}.known + ${name}.unknown`, data[name].known + data[name].unknown, total);
  }
  equal('operators.known + operators.unknown', data.operators.known + data.operators.unknown, airborne);
  for (const name of ['altitude', 'speed']) equal(`the sum of ${name}.bands`, sum(data[name].bands), data[name].known);
  for (const [name, column] of [['highest', 'alt'], ['fastest', 'gs']]) {
    data[name].forEach((a, i) => {
      if (a[column] === null) errors.push(`${name}[${i}] has no ${column}`);
      else if (i > 0 && a[column] > data[name][i - 1][column]) errors.push(`${name} is not in descending order`);
    });
  }
  if (data.snapshot_time > data.server_time) errors.push('snapshot_time is after server_time');
  return errors;
}

function checkError(kase, data) {
  const allowed = CODES_BY_STATUS[kase.status] ?? [];
  if (!allowed.includes(data.error.code)) {
    return [`error code ${data.error.code} is not allowed with HTTP ${kase.status} (allowed: ${allowed.join(', ')})`];
  }
  return [];
}

// Returns a list of problems; an empty list means the fixture is valid.
export function checkFixture(_contract, kase, data) {
  if (!kase.validate(data)) {
    return kase.validate.errors.map((e) => `${e.instancePath || '/'} ${e.message} ${JSON.stringify(e.params)}`);
  }
  if (kase.path === '/api/v1/live' && kase.status === 200) return checkLive(data);
  if (kase.path === '/api/v1/aircraft/{icao24}' && kase.status === 200) return checkAircraft(data);
  if (kase.path === '/api/v1/aircraft/{icao24}/trace' && kase.status === 200) return checkTrace(data);
  if (kase.path === '/api/v1/stats' && kase.status === 200) return checkStats(data);
  if (kase.status >= 400) return checkError(kase, data);
  return [];
}

// Compares the fixtures that the spec references with the files on disk.
export function checkCoverage(referenced, existing) {
  const errors = [];
  for (const file of referenced) {
    if (!existing.includes(file)) errors.push(`${file}: referenced by the spec but does not exist`);
  }
  for (const file of existing) {
    if (!referenced.includes(file)) errors.push(`${file}: not referenced by any externalValue in the spec`);
  }
  return errors;
}

// Checks every fixture and the coverage of codes and files. Returns problems
// prefixed with the fixture name.
export function checkAll(dir) {
  const contract = loadContract(dir);
  const existing = readdirSync(join(dir, FIXTURE_DIR))
    .filter((name) => name.endsWith('.json'))
    .map((name) => relative(dir, join(dir, FIXTURE_DIR, name)));
  const referenced = [...new Set(contract.cases.map((c) => c.file))];
  const errors = checkCoverage(referenced, existing);
  for (const kase of contract.cases) {
    if (!existing.includes(kase.file)) continue;
    const data = JSON.parse(readFileSync(join(dir, kase.file), 'utf8'));
    for (const problem of checkFixture(contract, kase, data)) errors.push(`${kase.file}: ${problem}`);
  }
  const codes = contract.spec.components.schemas.ErrorCode.enum;
  for (const code of codes) {
    if (!referenced.includes(`${FIXTURE_DIR}/error-${code}.json`)) {
      errors.push(`error code ${code} has no fixture ${FIXTURE_DIR}/error-${code}.json`);
    }
  }
  return errors;
}
