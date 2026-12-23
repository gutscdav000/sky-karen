import { describe, expect, test } from "vitest";
import { ApiClient, liveProblem, type Fetch } from "../src/api/client.ts";
import full from "../../contracts/fixtures/v1/live-full.json";
import badRequest from "../../contracts/fixtures/v1/error-bad_request.json";
import budget from "../../contracts/fixtures/v1/error-budget_exhausted.json";

type Call = { url: string; headers: Headers };

function fake(respond: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, headers: new Headers(init?.headers) });
    return respond();
  };
  return { calls, client: new ApiClient("/api/v1", fetch) };
}

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) => new Response(JSON.stringify(body), { status, headers });

describe("ApiClient.live", () => {
  test("sends bbox, since, sel and If-None-Match, and returns the body and ETag", async () => {
    const { calls, client } = fake(() => json(full, 200, { ETag: '"e812"' }));
    const r = await client.live({
      bbox: "5.80,47.20,15.10,55.10",
      since: 811,
      sel: "3c6444",
      etag: '"e811"',
    });
    expect(calls[0].url).toBe(
      "/api/v1/live?bbox=5.80%2C47.20%2C15.10%2C55.10&since=811&sel=3c6444",
    );
    expect(calls[0].headers.get("If-None-Match")).toBe('"e811"');
    expect(r).toEqual({ kind: "data", body: full, etag: '"e812"' });
  });

  test("names the viewer with the same X-Viewer-Id on every request", async () => {
    const { calls, client } = fake(() => json(full));
    await client.live();
    await client.live({ since: 1 });
    const id = calls[0].headers.get("X-Viewer-Id");
    // The server ignores ids outside 1 to 64 characters of [A-Za-z0-9_-].
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(calls[1].headers.get("X-Viewer-Id")).toBe(id);
    const other = fake(() => json(full));
    await other.client.live();
    expect(other.calls[0].headers.get("X-Viewer-Id")).not.toBe(id);
  });

  test("sends no query and no If-None-Match when there is nothing to send", async () => {
    const { calls, client } = fake(() => json(full));
    await client.live();
    expect(calls[0].url).toBe("/api/v1/live");
    expect(calls[0].headers.has("If-None-Match")).toBe(false);
  });

  test("304 is not-modified", async () => {
    const { client } = fake(() => new Response(null, { status: 304 }));
    expect(await client.live({ etag: '"x"' })).toEqual({
      kind: "not-modified",
    });
  });

  test("400 returns the contract error shape", async () => {
    const { client } = fake(() => json(badRequest, 400));
    expect(await client.live()).toEqual({
      kind: "error",
      status: 400,
      code: "bad_request",
      message: badRequest.error.message,
    });
  });

  test("503 carries retry_after_s, or the Retry-After header", async () => {
    const { client } = fake(() => json(budget, 503, { "Retry-After": "999" }));
    expect(await client.live()).toMatchObject({
      kind: "error",
      status: 503,
      code: "budget_exhausted",
      retryAfterS: budget.error.retry_after_s,
    });
    const bare = fake(
      () =>
        new Response("oops", { status: 503, headers: { "Retry-After": "7" } }),
    );
    expect(await bare.client.live()).toEqual({
      kind: "error",
      status: 503,
      code: "unknown",
      message: "HTTP 503",
      retryAfterS: 7,
    });
  });

  test("a network failure is reported, not thrown", async () => {
    const { client } = fake(() =>
      Promise.reject(new TypeError("Failed to fetch")),
    );
    expect(await client.live()).toEqual({
      kind: "network",
      message: "Failed to fetch",
    });
  });

  test("a 200 body that breaks the contract is an error", async () => {
    const broken = { ...full, upd: { ...full.upd, lat: [1] } };
    const { client } = fake(() => json(broken));
    expect(await client.live()).toMatchObject({
      kind: "error",
      status: 0,
      code: "unknown",
    });
    expect(liveProblem({ ...full, v: 2 })).toMatch(/version/);
    expect(liveProblem(full)).toBeNull();
  });

  test("hands the request's AbortSignal to fetch", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const client = new ApiClient("/api/v1", async (_url, init) => {
      signals.push(init?.signal);
      return json(full);
    });
    const abort = new AbortController();
    await client.live({ signal: abort.signal });
    await client.live();
    expect(signals).toEqual([abort.signal, undefined]);
  });
});
