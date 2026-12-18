import { METAOBJECTS } from "./setup/definitions";
import type { AdminGraphql } from "./setup/runSetup";

/**
 * The nightly metaobject export (step 5b): every entry of every metaobject
 * type the app defines, as Shopify stores it (handle, fields as key/value,
 * last update), so a faulty bulk write can be seen and undone. Read-only.
 */

/**
 * Fields left out of the export: customer contacts stay only in Shopify, so
 * they never reach a backups repo (Q3's intent). Everything else is kept.
 */
export const EXPORT_REDACTED: Record<string, string[]> = { customer_request: ["customer_contact"] };

export type ExportedEntry = { id: string; handle: string; updatedAt: string; fields: Record<string, string | null> };
export type MetaobjectExport = Record<string, ExportedEntry[]>;

const PAGE = `#graphql
  query ExportMetaobjects($type: String!, $after: String) {
    metaobjects(type: $type, first: 250, after: $after) {
      nodes { id handle updatedAt fields { key value } }
      pageInfo { hasNextPage endCursor }
    }
  }`;

/** The types the app defines (the setup script's list), in a stable order. */
export const EXPORT_TYPES: string[] = METAOBJECTS.map((d) => d.type);

export async function exportMetaobjects(graphql: AdminGraphql, types: string[] = EXPORT_TYPES): Promise<MetaobjectExport> {
  const out: MetaobjectExport = {};
  for (const type of types) {
    const entries: ExportedEntry[] = [];
    let after: string | null = null;
    do {
      const page: any = (await graphql(PAGE, { type, after })).metaobjects;
      for (const n of page.nodes as { id: string; handle: string; updatedAt: string; fields: { key: string; value: string | null }[] }[]) {
        const fields: Record<string, string | null> = {};
        const redacted = EXPORT_REDACTED[type] ?? [];
        for (const f of [...n.fields].sort((a, b) => a.key.localeCompare(b.key))) if (!redacted.includes(f.key)) fields[f.key] = f.value;
        entries.push({ id: n.id, handle: n.handle, updatedAt: n.updatedAt, fields });
      }
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
    // Sorted by handle, so a night with no changes gives an identical file.
    out[type] = entries.sort((a, b) => a.handle.localeCompare(b.handle));
  }
  return out;
}
