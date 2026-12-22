import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** Runs the hosted start script with stand-ins for npx and npm that print the addresses they were given. */
function start(env: Record<string, string>): { migrate: string[]; serve: string[] } {
  const bin = mkdtempSync(join(tmpdir(), "zei-start-"));
  for (const name of ["npx", "npm"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name}|$DATABASE_URL|$DIRECT_DATABASE_URL"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const out = execFileSync("sh", [resolve("apps/shopify-admin/scripts/hosted-start.sh")], {
    env: { PATH: `${bin}${delimiter}${process.env.PATH}`, ...env },
    encoding: "utf8",
  });
  const lines = out.trim().split("\n").map((l) => l.split("|"));
  expect(lines.map((l) => l[0])).toEqual(["npx", "npm"]);
  return { migrate: lines[0]!.slice(1), serve: lines[1]!.slice(1) };
}

describe("the hosted start script", () => {
  it("gives a sleeping database time to wake, for migrations and the app", () => {
    const want = "postgres://u:p@db/x?connect_timeout=40&pool_timeout=45";
    expect(start({ DATABASE_URL: "postgres://u:p@db/x" })).toEqual({ migrate: [want, want], serve: [want, want] });
  });

  it("keeps the address's own settings and a separate direct address", () => {
    const r = start({ DATABASE_URL: "postgres://pool/x?pgbouncer=true&connect_timeout=9", DIRECT_DATABASE_URL: "postgres://direct/x?sslmode=require" });
    expect(r.serve).toEqual([
      "postgres://pool/x?pgbouncer=true&connect_timeout=9&pool_timeout=45",
      "postgres://direct/x?sslmode=require&connect_timeout=40&pool_timeout=45",
    ]);
  });

  it("stops when there is no database address", () => {
    expect(() => start({})).toThrow();
  });
});
