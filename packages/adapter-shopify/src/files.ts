/**
 * Uploading a file to Shopify Files (first scans at receiving, request-form
 * photos): a staged upload, then `fileCreate`. Needs `write_files`.
 */

import type { AdminGraphql } from "./setup/runSetup";

export interface UploadInput {
  filename: string;
  mimeType: string;
  data: Blob;
  /** IMAGE for photos, so Shopify shows them as images (request photos); FILE otherwise. */
  kind?: "FILE" | "IMAGE";
}

export type Fetcher = (url: string, init: { method: string; body: FormData }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const STAGE = `#graphql
  mutation StageUpload($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }`;

const CREATE = `#graphql
  mutation CreateFile($files: [FileCreateInput!]!) {
    fileCreate(files: $files) {
      files { id }
      userErrors { field message }
    }
  }`;

const errors = (list: { message: string }[]) => list.map((e) => e.message).join("; ");

/** Uploads one file and returns its Shopify Files id. */
export async function uploadFile(graphql: AdminGraphql, file: UploadInput, fetcher: Fetcher = fetch as unknown as Fetcher): Promise<string> {
  const staged: any = (
    await graphql(STAGE, {
      input: [{ filename: file.filename, mimeType: file.mimeType, resource: file.kind ?? "FILE", httpMethod: "POST", fileSize: String(file.data.size) }],
    })
  ).stagedUploadsCreate;
  if (staged.userErrors.length) throw new Error(`Upload refused: ${errors(staged.userErrors)}`);
  const target = staged.stagedTargets[0];

  const body = new FormData();
  for (const p of target.parameters) body.append(p.name, p.value);
  body.append("file", file.data, file.filename);
  const res = await fetcher(target.url, { method: "POST", body });
  if (!res.ok) throw new Error(`Upload failed (${res.status}): ${(await res.text()).slice(0, 200)}`);

  const created: any = (
    await graphql(CREATE, { files: [{ originalSource: target.resourceUrl, contentType: file.kind ?? "FILE", filename: file.filename }] })
  ).fileCreate;
  if (created.userErrors.length) throw new Error(`File not saved: ${errors(created.userErrors)}`);
  return created.files[0].id;
}
