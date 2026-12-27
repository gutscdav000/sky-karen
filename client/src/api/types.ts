// Names for the generated contract types (src/api/schema.d.ts). Regenerate the
// schema with `npm run gen:api` after a contract change; a test fails while it
// is stale.
import type { components, operations } from "./schema";

type Schemas = components["schemas"];
export type LiveResponse = Schemas["LiveResponse"];
export type LiveColumns = Schemas["LiveColumns"];
export type LiveMeta = Schemas["LiveMeta"];
export type LiveStatus = Schemas["LiveStatus"];
export type AircraftResponse = Schemas["AircraftResponse"];
export type ErrorCode = Schemas["ErrorCode"];
export type ApiErrorBody = Schemas["Error"] | Schemas["ErrorUnavailable"];
export type LiveQuery = NonNullable<
  operations["getLive"]["parameters"]["query"]
>;
export type StatsResponse = Schemas["StatsResponse"];
export type TraceResponse = Schemas["TraceResponse"];
export type TraceLegColumns = Schemas["TraceLeg"];
