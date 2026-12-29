/**
 * Shopify bulk operations: a bulk query reads a whole catalog in one
 * background job; a bulk mutation runs one mutation per line of an uploaded
 * JSONL file. Used where tens of thousands of records are read or written at
 * once (the go-live opening step). Each call starts or checks a job and
 * returns, so no request has to wait for a job to finish.
 */

import type { AdminGraphql } from "./setup/runSetup";

export type BulkStatus = "CREATED" | "RUNNING" | "COMPLETED" | "CANCELING" | "CANCELED" | "FAILED" | "EXPIRED";

export interface BulkJob {
  id: string;
  status: BulkStatus;
  errorCode: string | null;
  objectCount: number;
  /** Top-level records in the result, not counting nested ones; null if Shopify gave none. */
  rootObjectCount: number | null;
  url: string | null;
  partialDataUrl: string | null;
}

export type TextFetcher = (url: string, init?: { method?: string; body?: FormData }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const errors = (list: { message: string }[]) => list.map((e) => e.message).join("; ");

const RUN_QUERY = `#graphql
  mutation RunBulkQuery($query: String!) {
    bulkOperationRunQuery(query: $query) {
      bulkOperation { id status }
      userErrors { field message }
    }
  }`;

const RUN_MUTATION = `#graphql
  mutation RunBulkMutation($mutation: String!, $path: String!, $client: String) {
    bulkOperationRunMutation(mutation: $mutation, stagedUploadPath: $path, clientIdentifier: $client) {
      bulkOperation { id status }
      userErrors { field message }
    }
  }`;

const STATUS = `#graphql
  query BulkJob($id: ID!) {
    bulkOperation(id: $id) { ... on BulkOperation { id status errorCode objectCount rootObjectCount url partialDataUrl } }
  }`;

const STAGE = `#graphql
  mutation StageBulkVariables($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }`;

export async function startBulkQuery(graphql: AdminGraphql, query: string): Promise<string> {
  const r: any = (await graphql(RUN_QUERY, { query })).bulkOperationRunQuery;
  if (r.userErrors.length) throw new Error(`Bulk query refused: ${errors(r.userErrors)}`);
  return r.bulkOperation.id;
}

/**
 * One job's status. Shopify can briefly answer that it doesn't know a job it
 * has just accepted, so an empty answer is asked again, for up to about 15
 * seconds, before it counts as an error.
 */
export async function bulkJob(graphql: AdminGraphql, id: string, sleep = (ms: number): Promise<unknown> => new Promise((r) => setTimeout(r, ms))): Promise<BulkJob> {
  let op: any = null;
  for (let attempt = 1; ; attempt++) {
    op = (await graphql(STATUS, { id })).bulkOperation;
    if (op || attempt >= 6) break;
    await sleep(3000);
  }
  if (!op) throw new Error(`No bulk operation ${id}`);
  return {
    id: op.id,
    status: op.status,
    errorCode: op.errorCode ?? null,
    objectCount: Number(op.objectCount ?? 0),
    rootObjectCount: op.rootObjectCount == null ? null : Number(op.rootObjectCount),
    url: op.url ?? null,
    partialDataUrl: op.partialDataUrl ?? null,
  };
}

/** Parses a JSONL result file: one object per non-empty line. */
export function parseJsonl<T = Record<string, unknown>>(text: string): T[] {
  const out: T[] = [];
  text.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      throw new Error(`Bulk result line ${i + 1} is not JSON (file cut off?)`);
    }
  });
  return out;
}

export async function readBulkResult<T = Record<string, unknown>>(url: string, fetcher: TextFetcher = fetch as unknown as TextFetcher): Promise<T[]> {
  const res = await fetcher(url);
  if (!res.ok) throw new Error(`Could not download the bulk result: ${res.status}`);
  return parseJsonl<T>(await res.text());
}

export type StreamFetcher = (url: string) => Promise<{ ok: boolean; status: number; body: ReadableStream<Uint8Array> | null }>;

/** A bulk result's lines one at a time, without holding the whole file in memory. */
export async function* bulkLines(url: string, fetcher: StreamFetcher = fetch as never): AsyncGenerator<string> {
  const res = await fetcher(url);
  if (!res.ok || !res.body) throw new Error(`Could not download the bulk result: ${res.status}`);
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = rest.split("\n");
    rest = done ? "" : lines.pop()!;
    for (const line of lines) if (line.trim()) yield line;
    if (done) return;
  }
}

/**
 * Uploads one JSONL line of variables per mutation and starts the bulk
 * mutation. Returns the job's id. Lines past Shopify's file limit should be
 * sent as several jobs (see `chunk`).
 */
export async function startBulkMutation(
  graphql: AdminGraphql,
  mutation: string,
  lines: object[],
  opts: { clientIdentifier?: string; fetcher?: TextFetcher } = {},
): Promise<string> {
  if (!lines.length) throw new Error("A bulk mutation needs at least one line");
  const body = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  const staged: any = (
    await graphql(STAGE, {
      input: [{ resource: "BULK_MUTATION_VARIABLES", filename: "variables.jsonl", mimeType: "text/jsonl", httpMethod: "POST" }],
    })
  ).stagedUploadsCreate;
  if (staged.userErrors.length) throw new Error(`Staged upload refused: ${errors(staged.userErrors)}`);
  const target = staged.stagedTargets[0];
  const form = new FormData();
  for (const p of target.parameters as { name: string; value: string }[]) form.append(p.name, p.value);
  form.append("file", new Blob([body], { type: "text/jsonl" }), "variables.jsonl");
  const fetcher = opts.fetcher ?? (fetch as unknown as TextFetcher);
  const up = await fetcher(target.url, { method: "POST", body: form });
  if (!up.ok) throw new Error(`Upload of bulk variables failed: ${up.status} ${(await up.text()).slice(0, 200)}`);
  const key = (target.parameters as { name: string; value: string }[]).find((p) => p.name === "key")?.value;
  if (!key) throw new Error("Staged upload gave no key");
  const r: any = (await graphql(RUN_MUTATION, { mutation, path: key, client: opts.clientIdentifier ?? null })).bulkOperationRunMutation;
  if (r.userErrors.length) throw new Error(`Bulk mutation refused: ${errors(r.userErrors)}`);
  return r.bulkOperation.id;
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const bulkDone = (s: BulkStatus) => s === "COMPLETED";
export const bulkFailed = (s: BulkStatus) => s === "FAILED" || s === "CANCELED" || s === "EXPIRED";
