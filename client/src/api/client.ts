import type {
  AircraftResponse,
  ErrorCode,
  LiveQuery,
  LiveResponse,
  StatsResponse,
  TraceResponse,
} from "./types.ts";

/** A fetch function; tests and the mock-live source pass their own. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** What the live poller needs from the API: one GET /api/v1/live. */
export type LiveApi = Pick<ApiClient, "live">;

/** One request to GET /api/v1/live. */
export interface LiveRequest extends LiveQuery {
  /** The ETag of the last 200 response, sent as If-None-Match. */
  etag?: string;
  /** Aborts the request; the result is then `network`. */
  signal?: AbortSignal;
}

/** An HTTP error, or a body that is not a valid response. */
export interface ApiError {
  kind: "error";
  /** HTTP status, or 0 when the body is not a valid response. */
  status: number;
  code: ErrorCode | "unknown";
  message: string;
  /** Seconds before a retry can succeed, if the server said. */
  retryAfterS?: number;
}

export type LiveResult =
  | {
      kind: "data";
      body: LiveResponse;
      etag: string | null;
      /** The `Retry-After` header in seconds, if the response has one. */
      retryAfterS?: number;
    }
  | { kind: "not-modified"; retryAfterS?: number }
  | ApiError
  | { kind: "network"; message: string };

export type AircraftResult =
  | { kind: "data"; body: AircraftResponse }
  | ApiError
  | { kind: "network"; message: string };

export type TraceApiResult =
  | { kind: "data"; body: TraceResponse }
  | ApiError
  | { kind: "network"; message: string };

export type StatsApiResult =
  | { kind: "data"; body: StatsResponse; etag: string | null }
  | { kind: "not-modified" }
  | ApiError
  | { kind: "network"; message: string };

/**
 * Client for the sky-karen HTTP API (contracts/api-v1.openapi.yaml). It never
 * throws for HTTP or network errors: each call returns a result to branch on.
 */
export class ApiClient {
  private readonly fetch: Fetch;
  /**
   * Sent as X-Viewer-Id on /live requests, so the server counts this page as
   * one viewer even behind a proxy. Random per client, so per page load.
   */
  private readonly viewerId = randomViewerId();
  constructor(
    private readonly base = "/api/v1",
    fetchFn?: Fetch,
  ) {
    this.fetch = fetchFn ?? ((url, init) => globalThis.fetch(url, init));
  }

  async live(request: LiveRequest = {}): Promise<LiveResult> {
    const q = new URLSearchParams();
    if (request.bbox !== undefined) q.set("bbox", request.bbox);
    if (request.since !== undefined) q.set("since", String(request.since));
    if (request.sel !== undefined) q.set("sel", request.sel);
    const query = q.toString();
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Viewer-Id": this.viewerId,
    };
    if (request.etag) headers["If-None-Match"] = request.etag;
    let response: Response;
    try {
      response = await this.fetch(
        `${this.base}/live${query ? `?${query}` : ""}`,
        { headers, ...(request.signal ? { signal: request.signal } : {}) },
      );
    } catch (e) {
      return { kind: "network", message: String((e as Error)?.message ?? e) };
    }
    const retryAfterS = retryAfterHeader(response);
    const retry = retryAfterS === undefined ? {} : { retryAfterS };
    if (response.status === 304) return { kind: "not-modified", ...retry };
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    if (response.ok) {
      const problem = liveProblem(body);
      if (problem)
        return {
          kind: "error",
          status: 0,
          code: "unknown",
          message: `invalid /live response: ${problem}`,
        };
      return {
        kind: "data",
        body: body as LiveResponse,
        etag: response.headers.get("ETag"),
        ...retry,
      };
    }
    return errorResult(response, body);
  }

  /**
   * GET /stats: statistics of the server's last global snapshot. It carries
   * no viewer id: only /live counts viewers. `etag` is that of the last answer.
   */
  async stats(etag?: string): Promise<StatsApiResult> {
    let response: Response;
    try {
      response = await this.fetch(`${this.base}/stats`, {
        headers: {
          Accept: "application/json",
          ...(etag ? { "If-None-Match": etag } : {}),
        },
      });
    } catch (e) {
      return { kind: "network", message: String((e as Error)?.message ?? e) };
    }
    if (response.status === 304) return { kind: "not-modified" };
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    if (!response.ok) return errorResult(response, body);
    const problem = statsProblem(body);
    if (problem)
      return {
        kind: "error",
        status: 0,
        code: "unknown",
        message: `invalid /stats response: ${problem}`,
      };
    return {
      kind: "data",
      body: body as StatsResponse,
      etag: response.headers.get("ETag"),
    };
  }

  /** GET /aircraft/{icao24}: static details and route. A 404 is code `not_found`. */
  async aircraft(icao24: string): Promise<AircraftResult> {
    let response: Response;
    try {
      response = await this.fetch(
        `${this.base}/aircraft/${encodeURIComponent(icao24)}`,
        { headers: { Accept: "application/json" } },
      );
    } catch (e) {
      return { kind: "network", message: String((e as Error)?.message ?? e) };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    if (!response.ok) return errorResult(response, body);
    const problem = aircraftProblem(body);
    if (problem)
      return {
        kind: "error",
        status: 0,
        code: "unknown",
        message: `invalid /aircraft response: ${problem}`,
      };
    return { kind: "data", body: body as AircraftResponse };
  }

  /**
   * GET /aircraft/{icao24}/trace: stored positions over about the last 24 h.
   * A 404 is code `not_found`; a 503 carries `retryAfterS`.
   */
  async trace(icao24: string): Promise<TraceApiResult> {
    let response: Response;
    try {
      response = await this.fetch(
        `${this.base}/aircraft/${encodeURIComponent(icao24)}/trace`,
        { headers: { Accept: "application/json" } },
      );
    } catch (e) {
      return { kind: "network", message: String((e as Error)?.message ?? e) };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    if (!response.ok) return errorResult(response, body);
    const problem = traceProblem(body);
    if (problem)
      return {
        kind: "error",
        status: 0,
        code: "unknown",
        message: `invalid /trace response: ${problem}`,
      };
    return { kind: "data", body: body as TraceResponse };
  }
}

const isNumberOrNull = (v: unknown) => v === null || typeof v === "number";
const isNames = (v: unknown) =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((s) => typeof s === "string" && s.length > 0);

/** Column checks of one trace leg: every value must pass. */
const LEG_COLUMNS: Record<string, (v: unknown) => boolean> = {
  t: Number.isInteger,
  lat: (v) => typeof v === "number",
  lon: (v) => typeof v === "number",
  alt: isNumberOrNull,
  gs: isNumberOrNull,
  trk: isNumberOrNull,
  gnd: (v) => v === 0 || v === 1,
};

/**
 * A short reason why a body is not a usable /trace response, or null. Checks
 * version, the credit lists and that every leg has equal, non-empty columns.
 */
export function traceProblem(body: unknown): string | null {
  if (!body || typeof body !== "object") return "not an object";
  const b = body as Record<string, unknown>;
  if (b.v !== 1) return `unsupported version ${String(b.v)}`;
  if (typeof b.icao24 !== "string") return "icao24 is not a string";
  if (typeof b.server_time !== "number") return "server_time is not a number";
  if (typeof b.fetched_at !== "number") return "fetched_at is not a number";
  if (b.fetched_at > b.server_time) return "fetched_at is after server_time";
  if (
    b.stale_reason !== null &&
    b.stale_reason !== "budget_exhausted" &&
    b.stale_reason !== "upstream_unavailable"
  )
    return `unknown stale_reason ${String(b.stale_reason)}`;
  if (!isNames(b.sources)) return "sources is not a list of names";
  if (!isNames(b.attribution)) return "attribution is not a list of names";
  if (!Array.isArray(b.legs) || b.legs.length === 0)
    return "legs is not a non-empty array";
  for (const [i, raw] of b.legs.entries()) {
    const leg = raw as Record<string, unknown> | null;
    if (!leg || typeof leg !== "object") return `legs[${i}] is not an object`;
    if (!Number.isInteger(leg.start) || !Number.isInteger(leg.end))
      return `legs[${i}] start or end is not an integer`;
    if (typeof leg.ongoing !== "boolean")
      return `legs[${i}].ongoing is not a boolean`;
    const n = (leg.t as unknown[] | undefined)?.length;
    if (!n) return `legs[${i}].t is empty`;
    for (const [column, ok] of Object.entries(LEG_COLUMNS)) {
      const values = leg[column];
      if (!Array.isArray(values) || values.length !== n || !values.every(ok))
        return `legs[${i}].${column} does not match legs[${i}].t`;
    }
  }
  return null;
}

type Fields = Record<string, unknown>;
const isCount = (v: unknown) => Number.isInteger(v) && Number(v) >= 0;
const isList = (v: unknown, ok: (item: Fields) => boolean) =>
  Array.isArray(v) &&
  v.every((item) => !!item && typeof item === "object" && ok(item));
/** A list of `{ [name]: string, count }`. */
const isCounted = (v: unknown, name: string) =>
  isList(v, (x) => typeof x[name] === "string" && isCount(x.count));
/** A list of aircraft that all have the value which the list is about. */
const isListed = (v: unknown, about: "alt" | "gs" | "squawk") =>
  isList(
    v,
    (a) =>
      typeof a.icao24 === "string" &&
      isText(a.callsign) &&
      isText(a.type) &&
      isText(a.squawk) &&
      typeof a.lat === "number" &&
      typeof a.lon === "number" &&
      isNumberOrNull(a.alt) &&
      isNumberOrNull(a.gs) &&
      a[about] !== null,
  );

/** The groups of /stats that count known and unknown values, and their lists. */
const STATS_GROUPS: Record<string, (group: Fields) => boolean> = {
  operators: (g) => isCounted(g.top, "code"),
  types: (g) => isCounted(g.top, "code") && isCounted(g.military, "code"),
  altitude: (g) => isCounted(g.bands, "id"),
  speed: (g) => isCounted(g.bands, "id"),
  countries: (g) => isCounted(g.top, "name"),
  emergencies: (g) => isCount(g.count) && isListed(g.aircraft, "squawk"),
};

/** A short reason why a body is not a usable /stats response, or null. */
export function statsProblem(body: unknown): string | null {
  if (!body || typeof body !== "object") return "not an object";
  const b = body as Fields;
  if (b.v !== 1) return `unsupported version ${String(b.v)}`;
  if (typeof b.server_time !== "number") return "server_time is not a number";
  if (typeof b.snapshot_time !== "number")
    return "snapshot_time is not a number";
  if (!["ok", "degraded", "stale"].includes(String(b.status)))
    return `unknown status ${String(b.status)}`;
  if (!isNames(b.attribution)) return "attribution is not a list of names";
  const aircraft = b.aircraft as Fields | undefined;
  for (const key of [
    "total",
    "airborne",
    "on_ground",
    "ground_unknown",
    "stale",
    "without_position",
  ])
    if (!isCount(aircraft?.[key])) return `aircraft.${key} is not a count`;
  if (!isCounted(b.categories, "id")) return "categories is not usable";
  for (const [name, ok] of Object.entries(STATS_GROUPS)) {
    const group = b[name] as Fields | undefined;
    if (
      !group ||
      !isCount(group.known) ||
      !isCount(group.unknown) ||
      !ok(group)
    )
      return `${name} is not usable`;
  }
  if (!isListed(b.highest, "alt")) return "highest is not usable";
  if (!isListed(b.fastest, "gs")) return "fastest is not usable";
  return null;
}

const isText = (v: unknown) => v === null || typeof v === "string";

function airportProblem(a: unknown): boolean {
  const p = a as Record<string, unknown> | null;
  return (
    !p ||
    typeof p.icao !== "string" ||
    !isText(p.iata) ||
    !isText(p.name) ||
    typeof p.lat !== "number" ||
    typeof p.lon !== "number"
  );
}

/** A short reason why a body is not a usable /aircraft response, or null. */
export function aircraftProblem(body: unknown): string | null {
  if (!body || typeof body !== "object") return "not an object";
  const b = body as Record<string, unknown>;
  if (typeof b.icao24 !== "string") return "icao24 is not a string";
  for (const key of ["reg", "type_code", "type_name", "operator", "callsign"])
    if (!isText(b[key])) return `${key} is not a string or null`;
  if (
    !Array.isArray(b.sources) ||
    !b.sources.every((s) => typeof s === "string")
  )
    return "sources is not a list of strings";
  const route = b.route as Record<string, unknown> | null;
  if (
    route !== null &&
    (typeof route !== "object" ||
      airportProblem(route.from) ||
      airportProblem(route.to))
  )
    return "route is not a route or null";
  return null;
}

/** 32 hex digits. getRandomValues works on plain HTTP too, unlike randomUUID. */
function randomViewerId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const ERROR_CODES: readonly string[] = [
  "bad_request",
  "not_found",
  "upstream_unavailable",
  "budget_exhausted",
];

/** The `Retry-After` header as a positive number of seconds, if present. */
function retryAfterHeader(response: Response): number | undefined {
  const value = Number(response.headers.get("Retry-After") ?? NaN);
  return value > 0 ? value : undefined;
}

function errorResult(response: Response, body: unknown): ApiError {
  const error = (body as { error?: Record<string, unknown> } | undefined)
    ?.error;
  const code =
    typeof error?.code === "string" && ERROR_CODES.includes(error.code)
      ? (error.code as ErrorCode)
      : "unknown";
  const message =
    typeof error?.message === "string" && error.message
      ? error.message
      : `HTTP ${response.status}`;
  const fromBody = Number(error?.retry_after_s);
  const fromHeader = Number(response.headers.get("Retry-After"));
  const retryAfterS =
    fromBody > 0 ? fromBody : fromHeader > 0 ? fromHeader : undefined;
  return {
    kind: "error",
    status: response.status,
    code,
    message,
    ...(retryAfterS === undefined ? {} : { retryAfterS }),
  };
}

const COLUMNS = [
  "id",
  "cs",
  "t",
  "lat",
  "lon",
  "alt",
  "gs",
  "trk",
  "vr",
  "gnd",
  "src",
  "stale",
] as const;

/**
 * A short reason why a body is not a usable /live response, or null. Checks
 * only what the client relies on: version, epoch, timing and equal columns.
 */
export function liveProblem(body: unknown): string | null {
  if (!body || typeof body !== "object") return "not an object";
  const b = body as Partial<Record<keyof LiveResponse, unknown>>;
  if (b.v !== 1) return `unsupported version ${String(b.v)}`;
  if (!Number.isInteger(b.epoch)) return "epoch is not an integer";
  if (typeof b.full !== "boolean") return "full is not a boolean";
  if (typeof b.server_time !== "number") return "server_time is not a number";
  if (!(Number(b.next_poll_s) >= 1)) return "next_poll_s is below 1";
  if (!Array.isArray(b.rm)) return "rm is not an array";
  if (!b.meta || typeof b.meta !== "object") return "meta is not an object";
  const upd = b.upd as Record<string, unknown> | undefined;
  if (!upd || typeof upd !== "object") return "upd is not an object";
  const n = (upd.id as unknown[] | undefined)?.length;
  for (const column of COLUMNS) {
    const values = upd[column];
    if (!Array.isArray(values) || values.length !== n)
      return `upd.${column} does not match upd.id`;
  }
  return null;
}
