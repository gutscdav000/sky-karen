import type {
  AircraftResponse,
  ErrorCode,
  LiveQuery,
  LiveResponse,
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
  onHeaders?: OnHeaders;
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

/** A request without a usable answer. */
export interface NetworkFailure {
  kind: "network";
  message: string;
  /** The `Retry-After` header in seconds, if at least the headers came. */
  retryAfterS?: number;
}

/**
 * Gets what the headers alone say about a refusal, or about any answer with a
 * `Retry-After`, before the body is read: it is the result if the body never
 * ends.
 */
export type OnHeaders = (result: ApiError | NetworkFailure) => void;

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
  | NetworkFailure;

export type AircraftResult =
  { kind: "data"; body: AircraftResponse } | ApiError | NetworkFailure;

export type TraceApiResult =
  { kind: "data"; body: TraceResponse } | ApiError | NetworkFailure;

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
    const answer = await this.get(`/live${query ? `?${query}` : ""}`, {
      headers,
      signal: request.signal,
      onHeaders: request.onHeaders,
    });
    if ("kind" in answer) return answer;
    const { response, body, retry } = answer;
    if (response.status === 304) return { kind: "not-modified", ...retry };
    if (!response.ok) return errorResult(response, body);
    const problem = liveProblem(body);
    if (problem) return invalid("/live", problem, retry);
    return {
      kind: "data",
      body: body as LiveResponse,
      etag: response.headers.get("ETag"),
      ...retry,
    };
  }

  /**
   * GET /aircraft/{icao24}: static details and route. A 404 is code `not_found`.
   * Aborting `signal` gives `network`.
   */
  async aircraft(
    icao24: string,
    signal?: AbortSignal,
    onHeaders?: OnHeaders,
  ): Promise<AircraftResult> {
    const answer = await this.get(`/aircraft/${encodeURIComponent(icao24)}`, {
      signal,
      onHeaders,
    });
    if ("kind" in answer) return answer;
    const { response, body, retry } = answer;
    if (!response.ok) return errorResult(response, body);
    const problem = aircraftProblem(body);
    if (problem) return invalid("/aircraft", problem, retry);
    return { kind: "data", body: body as AircraftResponse };
  }

  /**
   * GET /aircraft/{icao24}/trace: stored positions over about the last 24 h.
   * A 404 is code `not_found`; a 503 carries `retryAfterS`. Aborting
   * `signal` gives `network`.
   */
  async trace(
    icao24: string,
    signal?: AbortSignal,
    onHeaders?: OnHeaders,
  ): Promise<TraceApiResult> {
    const answer = await this.get(
      `/aircraft/${encodeURIComponent(icao24)}/trace`,
      { signal, onHeaders },
    );
    if ("kind" in answer) return answer;
    const { response, body, retry } = answer;
    if (!response.ok) return errorResult(response, body);
    const problem = traceProblem(body);
    if (problem) return invalid("/trace", problem, retry);
    return { kind: "data", body: body as TraceResponse };
  }

  /** One GET: the response and its JSON body, undefined if it has none. */
  private async get(
    path: string,
    options: {
      headers?: Record<string, string>;
      signal?: AbortSignal;
      onHeaders?: OnHeaders;
    },
  ): Promise<
    | { response: Response; body: unknown; retry: { retryAfterS?: number } }
    | NetworkFailure
  > {
    const { headers = { Accept: "application/json" }, signal } = options;
    let response: Response;
    try {
      response = await this.fetch(`${this.base}${path}`, {
        headers,
        ...(signal ? { signal } : {}),
      });
    } catch (e) {
      return { kind: "network", message: String((e as Error)?.message ?? e) };
    }
    const retryAfterS = retryAfterHeader(response);
    const retry = retryAfterS === undefined ? {} : { retryAfterS };
    if (response.status === 304) return { response, body: undefined, retry };
    if (!response.ok) options.onHeaders?.(errorResult(response, undefined));
    else if (retryAfterS !== undefined)
      options.onHeaders?.({
        kind: "network",
        message: "the answer did not end",
        retryAfterS,
      });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    return { response, body, retry };
  }
}

/** A 200 whose body is not what the contract says. */
const invalid = (
  path: string,
  problem: string,
  retry: { retryAfterS?: number },
): ApiError => ({
  kind: "error",
  status: 0,
  code: "unknown",
  message: `invalid ${path} response: ${problem}`,
  ...retry,
});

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
  "rate_limited",
  "upstream_unavailable",
  "budget_exhausted",
];

/**
 * The longest wait taken from a response: a day, as long as the server's
 * budgets run. `setTimeout` runs at once if its delay is above 24.8 days.
 */
export const MAX_RETRY_AFTER_S = 86_400;

/** A wait in seconds from a header or a body, if it is a positive number. */
function retryAfter(value: unknown): number | undefined {
  const seconds = Number(value ?? NaN);
  return seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_S) : undefined;
}

/** The `Retry-After` header as a positive number of seconds, if present. */
const retryAfterHeader = (response: Response): number | undefined =>
  retryAfter(response.headers.get("Retry-After"));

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
  const retryAfterS =
    retryAfter(error?.retry_after_s) ?? retryAfterHeader(response);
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
