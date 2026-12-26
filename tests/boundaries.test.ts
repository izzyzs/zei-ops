import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** B1: packages/core imports nothing from adapters or apps, and nothing from Shopify. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

describe("B1: core boundaries", () => {
  const forbidden = [/@zei-ops\/adapter-/, /@zei-ops\/shopify-admin/, /@shopify\//, /\.\.\/\.\.\/(apps|adapter-)/, /adapter-shopify/];
  for (const file of files("packages/core/src")) {
    it(`${file} has no forbidden imports`, () => {
      const imports = [...readFileSync(file, "utf8").matchAll(/(?:import|export)[^;]*?from\s+["']([^"']+)["']/g)].map(
        (m) => m[1]!,
      );
      for (const spec of imports) {
        for (const re of forbidden) expect(spec, `${file} imports ${spec}`).not.toMatch(re);
      }
    });
  }
});

describe("request-form package boundaries", () => {
  // Database and sign-in code only: no Shopify, no adapter, no app.
  const forbidden = [/@zei-ops\/adapter-/, /@zei-ops\/shopify-admin/, /@shopify\//, /adapter-shopify/];
  for (const file of files("packages/request-form/src")) {
    it(`${file} has no forbidden imports`, () => {
      const imports = [...readFileSync(file, "utf8").matchAll(/(?:import|export)[^;]*?from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
      for (const spec of imports) for (const re of forbidden) expect(spec, `${file} imports ${spec}`).not.toMatch(re);
    });
  }
});

describe("invoice-reader package boundaries", () => {
  // Turns a document into an ExtractionResult: no Shopify, no adapter, no database, no app.
  const forbidden = [/@zei-ops\/(?!core$)/, /@shopify\//, /adapter-shopify/, /prisma/];
  for (const file of files("packages/invoice-reader/src")) {
    it(`${file} has no forbidden imports`, () => {
      const imports = [...readFileSync(file, "utf8").matchAll(/(?:import|export)[^;]*?from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
      for (const spec of imports) for (const re of forbidden) expect(spec, `${file} imports ${spec}`).not.toMatch(re);
    });
  }
});
