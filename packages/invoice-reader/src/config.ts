/**
 * Choosing a reader is config, not code (docs/architecture.md). This reads the
 * same YAML file as services/invoice-extract/invoice_extract/config.py: named
 * extractors, a default, and per-distributor overrides.
 *
 * The app can run `vision` readers. A `template` reader is the Python one,
 * which runs only on someone's computer, so here it answers with how to use it.
 */

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { ReadError, type Extractor } from "./extractor";
import { VisionModelExtractor, type VisionOptions } from "./vision";

export interface ReaderConfig {
  default: Extractor;
  /** By distributor name, lower case. */
  byDistributor: Map<string, Extractor>;
}

export const pickExtractor = (config: ReaderConfig, distributor?: string): Extractor =>
  (distributor && config.byDistributor.get(distributor.trim().toLowerCase())) || config.default;

class LocalTemplateExtractor implements Extractor {
  readonly name = "template";
  readonly version = "1";
  async read(): Promise<never> {
    throw new ReadError("This distributor is set to the template reader, which runs on a computer, not in the app. Load its .json file instead, or enter the invoice by hand.");
  }
}

const EFFORTS = ["low", "medium", "high"];

function price(spec: any, name: string): VisionOptions["prices"] {
  const p = spec.price_per_mtok;
  if (p == null) return undefined;
  if (typeof p.input !== "number" || typeof p.output !== "number") throw new Error(`Extractor ${name}: price_per_mtok needs input and output numbers`);
  return { input: p.input, output: p.output };
}

/** `readNotes` returns a notes file's text by its path in the config, or null when there is no such file. */
export async function buildReaders(
  config: any,
  readNotes: (path: string) => Promise<string | null>,
  client?: VisionOptions["client"],
): Promise<ReaderConfig> {
  const specs = Object.entries<any>(config?.extractors ?? {});
  if (!specs.length) throw new Error("The reader config names no extractors");
  const built = new Map<string, Extractor>();
  for (const [name, spec] of specs) {
    if (spec?.type === "template") built.set(name, new LocalTemplateExtractor());
    else if (spec?.type === "vision") {
      if (typeof spec.model !== "string") throw new Error(`Extractor ${name} has no model`);
      if (spec.effort != null && !EFFORTS.includes(spec.effort)) throw new Error(`Extractor ${name}: effort must be ${EFFORTS.join(", ")}`);
      // As in the Python config: a path to a notes file, or the notes themselves.
      const notes = spec.instructions ? String(spec.instructions) : "";
      built.set(
        name,
        new VisionModelExtractor({
          model: spec.model,
          effort: spec.effort ?? "medium",
          prices: price(spec, name),
          instructions: notes ? ((await readNotes(notes)) ?? notes) : "",
          maxTokens: spec.max_tokens ?? undefined,
          client,
        }),
      );
    } else throw new Error(`Extractor ${name} has an unknown type: ${spec?.type}`);
  }
  const get = (name: string, where: string): Extractor => {
    const e = built.get(name);
    if (!e) throw new Error(`${where} names extractor "${name}", which isn't defined`);
    return e;
  };
  return {
    default: get(config.default ?? specs[0]![0], "default"),
    byDistributor: new Map(Object.entries<string>(config.distributors ?? {}).map(([d, n]) => [d.trim().toLowerCase(), get(n, `distributors.${d}`)])),
  };
}

/** Reads a deployment's YAML config; notes files resolve next to it. */
export async function loadReaders(path: string): Promise<ReaderConfig> {
  const base = dirname(resolve(path));
  return buildReaders(parse(await readFile(path, "utf8")), async (notes) => {
    if (!/^[\w./ -]+\.(md|txt)$/.test(notes)) return null;
    try {
      return await readFile(resolve(base, notes), "utf8");
    } catch (e) {
      throw new Error(`Couldn't read the notes file ${notes}: ${e instanceof Error ? e.message : e}`);
    }
  });
}
