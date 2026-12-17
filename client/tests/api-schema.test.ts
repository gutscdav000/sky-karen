// Fails when src/api/schema.d.ts no longer matches the contract.
// Fix: run `npm run gen:api` and commit the result.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("generated API types match contracts/api-v1.openapi.yaml", () => {
  const dir = mkdtempSync(join(tmpdir(), "sky-karen-schema-"));
  try {
    const out = join(dir, "schema.d.ts");
    execFileSync(
      process.execPath,
      [
        "node_modules/openapi-typescript/bin/cli.js",
        "../contracts/api-v1.openapi.yaml",
        "-o",
        out,
      ],
      { stdio: "pipe" },
    );
    const committed = readFileSync("src/api/schema.d.ts", "utf8");
    expect(
      committed === readFileSync(out, "utf8"),
      "src/api/schema.d.ts is stale: run `npm run gen:api`",
    ).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
