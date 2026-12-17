import type { ErrorCode, LiveQuery, LiveResponse } from "./types.ts";

/** A fetch function; tests and the mock-live source pass their own. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** One request to GET /api/v1/live. */
export interface LiveRequest extends LiveQuery {
  /** The ETag of the last 200 response, sent as If-None-Match. */
  etag?: string;
}

export type LiveResult =
  | { kind: "data"; body: LiveResponse; etag: string | null }
  | { kind: "not-modified" }
  | {
      kind: "error";
      /** HTTP status, or 0 when the body is not a valid response. */
      status: number;
      code: ErrorCode | "unknown";
      message: string;
      /** Seconds before a retry can succeed, if the server said. */
      retryAfterS?: number;
    }
  | { kind: "network"; message: string };

/**
 * Client for the sky-karen HTTP API (contracts/api-v1.openapi.yaml). It never
 * throws for HTTP or network errors: each call returns a result to branch on.
 */
export class ApiClient {
  private readonly fetch: Fetch;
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
    const headers: Record<string, string> = { Accept: "application/json" };
    if (request.etag) headers["If-None-Match"] = request.etag;
    let response: Response;
    try {
      response = await this.fetch(
        `${this.base}/live${query ? `?${query}` : ""}`,
        { headers },
      );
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
      };
    }
    return errorResult(response, body);
  }
}

const ERROR_CODES: readonly string[] = [
  "bad_request",
  "not_found",
  "upstream_unavailable",
  "budget_exhausted",
];

function errorResult(response: Response, body: unknown): LiveResult {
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
