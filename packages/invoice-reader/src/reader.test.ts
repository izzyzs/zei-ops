import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { readingProblems } from "@zei-ops/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildReaders, extract, loadReaders, money, OUTPUT_SCHEMA, pickExtractor, PROMPT, VisionModelExtractor, type InvoiceDocument } from "./index";

// The same made-up reading as services/invoice-extract/tests/test_vision.py.
const READING = {
  header: { distributor: "Acme Wholesale", invoice_number: "A-1001", invoice_date: "2026-03-02", subtotal: "$1,036.00", freight: "0", invoice_total: "1036.00" },
  lines: [
    { vendor_item_id: "AC-12", barcode: null, description: "Wide tooth comb", quantity: 24, backordered: 0, pack_size: 1, unit_cost: "1.020", line_total: "24.48", page: 1, confidence: 0.97 },
    { vendor_item_id: "AC-40", barcode: "012345678905", description: "Edge brush", quantity: 0, backordered: 6, pack_size: null, unit_cost: "2.5", line_total: "0", page: 2, confidence: 1.3 },
    { vendor_item_id: "AC-77", barcode: null, description: "Clipper set", quantity: 1000, backordered: 0, pack_size: 1, unit_cost: "1.0115", line_total: "1011.52", page: 2, confidence: 0.9 },
  ],
  adjustments: [],
};

const bytes = (s: string) => new TextEncoder().encode(s);
const pdf: InvoiceDocument = { data: bytes("%PDF-1.4 made up"), filename: "a.pdf" };

function fake(answer: unknown = READING, stop_reason = "end_turn") {
  const calls: any[] = [];
  const finalMessage = async () => {
    if (answer instanceof Error) throw answer;
    return {
      content: [{ type: "thinking", thinking: "" }, { type: "text", text: typeof answer === "string" ? answer : JSON.stringify(answer) }],
      usage: { input_tokens: 10_000, output_tokens: 4_000 },
      stop_reason,
    };
  };
  return { calls, client: { messages: { stream: (p: any) => (calls.push(p), { finalMessage }) } } as any };
}
const vision = (client: any, over = {}) => new VisionModelExtractor({ model: "claude-haiku-5-5", prices: { input: 0.1, output: 0.5 }, client, ...over });
const python = readFileSync("services/invoice-extract/invoice_extract/vision.py", "utf8");

afterEach(() => vi.unstubAllEnvs());

describe("VisionModelExtractor", () => {
  it("turns a reading into a valid result with shared checks (E1, E3)", async () => {
    const r = await extract(vision(fake().client), pdf);
    expect(r.errors).toEqual([]);
    expect(readingProblems(r)).toEqual([]);
    expect(r.header).toMatchObject({ subtotal: "1036.00", freight: "0.00" });
    expect(r.lines.map((l) => l.unit_cost)).toEqual(["1.020", "2.50", "1.0115"]);
    expect(r.lines[1]).toMatchObject({ pack_size: null, confidence: 1, source: { page: 2, bbox: [0, 0, 1, 1] } });
    expect(r.checks.total_matches).toBe(true);
  });

  it("names the model and what it cost (E2)", async () => {
    const r = await extract(vision(fake().client), pdf);
    expect(r.extractor).toEqual({ name: "vision:claude-haiku-5-5", version: "1", cost_usd: 0.003 });
  });

  it("sends the file, format, effort, distributor and notes", async () => {
    const f = fake();
    await extract(vision(f.client, { effort: "low", instructions: "Zeros may print slashed." }), pdf, { distributor: "Acme Wholesale" });
    const [doc, prompt] = f.calls[0].messages[0].content;
    expect(doc).toEqual({ type: "document", source: { type: "base64", media_type: "application/pdf", data: Buffer.from(pdf.data).toString("base64") } });
    expect(f.calls[0].output_config).toEqual({ format: { type: "json_schema", schema: OUTPUT_SCHEMA }, effort: "low" });
    expect(prompt.text).toContain("Acme Wholesale");
    expect(prompt.text).toContain("Zeros may print slashed.");
  });

  it("goes by what the file is, not its name", async () => {
    const f = fake();
    await extract(vision(f.client), { data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]), filename: "scan.pdf" });
    expect(f.calls[0].messages[0].content[0]).toMatchObject({ type: "image", source: { media_type: "image/png" } });
  });

  it("asks exactly what the accuracy test asked: the Python reader's prompt and fields", () => {
    expect(PROMPT).toBe(python.match(/PROMPT = """([\s\S]*?)"""/)![1]);
    const fields = [...python.matchAll(/"required": \[([^\]]+)\]/g)].map((m) => [...m[1]!.matchAll(/"(\w+)"/g)].map((x) => x[1]));
    const p: any = OUTPUT_SCHEMA.properties;
    expect([OUTPUT_SCHEMA.required, p.header.required, p.lines.items.required, p.adjustments.items.required]).toEqual(fields);
  });

  const bad: [string, InvoiceDocument, any, RegExp, number][] = [
    ["an empty file", { data: bytes(""), filename: "a.pdf" }, fake(), /empty/, 0],
    ["a Word file", { data: bytes("PK.."), filename: "a.docx" }, fake(), /isn't a PDF/, 0],
    ["a huge file", { data: Object.assign(new Uint8Array(20 * 1024 * 1024 + 1), pdf.data), filename: "a.pdf" }, fake(), /20 MB/, 0],
    ["a huge image", { data: Object.assign(new Uint8Array(7_500_001), [0x89, 0x50, 0x4e, 0x47]), filename: "a.png" }, fake(), /7\.5 MB/, 0],
    ["a cut-off answer", pdf, fake(READING, "max_tokens"), /too long/, 0.003],
    ["a refusal", pdf, fake(READING, "refusal"), /declined/, 0.003],
    ["a schema failure", pdf, fake("", "schema_enforcement_failed"), /stopped before/, 0.003],
    ["broken JSON", pdf, fake('{"header":'), /couldn't be understood/, 0.003],
    ["the wrong shape", pdf, fake({ lines: "none" }), /.+/, 0],
    ["a refused key", pdf, fake(new Anthropic.AuthenticationError(401, undefined, "bad key", new Headers())), /key was refused/, 0],
    ["a busy reader", pdf, fake(new Anthropic.RateLimitError(429, undefined, "slow down", new Headers())), /busy/, 0],
    ["a timeout", pdf, fake(new Anthropic.APIUserAbortError()), /too long/, 0],
    ["no network", pdf, fake(new Anthropic.APIConnectionError({ message: "x" })), /Couldn't reach/, 0],
  ];
  it.each(bad)("E1: %s gives an empty valid result with an error, never a crash", async (_, doc, f, message, cost) => {
    const r = await extract(vision(f.client), doc, { distributor: "Acme Wholesale" });
    expect(r.lines).toEqual([]);
    expect(readingProblems(r)).toEqual([]);
    expect(r.errors.join()).toMatch(message);
    expect(r.header.distributor).toBe("Acme Wholesale");
    expect(r.extractor).toMatchObject({ name: "vision:claude-haiku-5-5", cost_usd: cost });
  });

  it("says so when there is no key, without calling anything", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect((await extract(vision(undefined), pdf)).errors[0]).toMatch(/no key/);
  });

  it("a date it can't trust is left out, not passed on", async () => {
    const r = await extract(vision(fake({ ...READING, header: { ...READING.header, invoice_date: "3/2/26" } }).client), pdf);
    expect(r.header.invoice_date).toBeNull();
    expect(r.lines).toHaveLength(3);
  });

  it("keeps printed decimals within the schema's limits", () => {
    expect(["1.020", "3", "-242.55", "0.123456", "n/a", "1.2.3", "$ 4", null].map((v) => money(v))).toEqual(["1.020", "3.00", "-242.55", "0.1235", null, null, "4.00", null]);
  });
});

describe("the reader config", () => {
  const config = (over = {}) => ({
    default: "haiku",
    extractors: {
      template: { type: "template", templates_dir: "t" },
      haiku: { type: "vision", model: "claude-haiku-5-5", price_per_mtok: { input: 0.1, output: 0.5 } },
      sonnet: { type: "vision", model: "claude-sonnet-5-5", effort: "low", instructions: "notes.md" },
    },
    distributors: { "Acme Wholesale": "sonnet", Northside: "template" },
    ...over,
  });
  const build = (over = {}) => buildReaders(config(over), async (p) => (p === "notes.md" ? "Codes start with AC-." : null));

  it("uses the default, and a distributor's own reader whatever the capitals", async () => {
    const c = await build();
    expect(pickExtractor(c).name).toBe("vision:claude-haiku-5-5");
    expect(pickExtractor(c, "Somebody New").name).toBe("vision:claude-haiku-5-5");
    const acme = pickExtractor(c, " acme wholesale ") as VisionModelExtractor;
    expect(acme.options).toMatchObject({ model: "claude-sonnet-5-5", effort: "low", instructions: "Codes start with AC-." });
  });

  it("a distributor set to the template reader is told how to load it", async () => {
    const r = await extract(pickExtractor(await build(), "Northside"), pdf);
    expect(r).toMatchObject({ lines: [], extractor: { name: "template" } });
    expect(r.errors[0]).toMatch(/\.json/);
  });

  it.each([
    [{ extractors: {} }, /no extractors/],
    [{ default: "opus" }, /isn't defined/],
    [{ distributors: { A: "opus" } }, /distributors\.A/],
    [{ extractors: { haiku: { type: "ocr" } } }, /unknown type/],
    [{ extractors: { haiku: { type: "vision" } } }, /no model/],
    [{ extractors: { haiku: { type: "vision", model: "m", effort: "huge" } } }, /effort/],
  ])("refuses a config that can't work: %j", async (over, message) => {
    await expect(build(over)).rejects.toThrow(message);
  });

  it("loads YAML, with notes files next to it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "readers-"));
    writeFileSync(join(dir, "notes.md"), "Zeros print slashed.");
    writeFileSync(join(dir, "extract.yaml"), "default: h\nextractors:\n  h: {type: vision, model: claude-haiku-5-5, instructions: notes.md}\n");
    expect(((await loadReaders(join(dir, "extract.yaml"))).default as VisionModelExtractor).options.instructions).toBe("Zeros print slashed.");
    writeFileSync(join(dir, "extract.yaml"), "extractors:\n  h: {type: vision, model: claude-haiku-5-5, instructions: gone.md}\n");
    await expect(loadReaders(join(dir, "extract.yaml"))).rejects.toThrow(/gone\.md/);
  });
});
