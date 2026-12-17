import { METAOBJECTS, NAMESPACE, VARIANT_METAFIELDS, type FieldDef } from "./definitions";

/** Minimal Admin GraphQL caller: returns `data`, throws on top-level errors. */
export type AdminGraphql = (query: string, variables?: Record<string, unknown>) => Promise<any>;

export type SetupReport = {
  created: string[];
  /** Existing definitions brought up to date: fields added, changed or removed. */
  updated: string[];
  existing: string[];
};

const FIND_METAOBJECT = `#graphql
  query FindMetaobjectDefinition($type: String!) {
    metaobjectDefinitionByType(type: $type) {
      id
      type
      fieldDefinitions {
        key
        required
        type { name }
        validations { name value }
        capabilities { adminFilterable { enabled } }
      }
    }
  }`;

const UPDATE_METAOBJECT = `#graphql
  mutation UpdateMetaobjectDefinition($id: ID!, $definition: MetaobjectDefinitionUpdateInput!) {
    metaobjectDefinitionUpdate(id: $id, definition: $definition) {
      metaobjectDefinition { id type }
      userErrors { field message code }
    }
  }`;

const CREATE_METAOBJECT = `#graphql
  mutation CreateMetaobjectDefinition($definition: MetaobjectDefinitionCreateInput!) {
    metaobjectDefinitionCreate(definition: $definition) {
      metaobjectDefinition { id type }
      userErrors { field message code }
    }
  }`;

const FIND_METAFIELD = `#graphql
  query FindVariantMetafieldDefinition($namespace: String!, $key: String!) {
    metafieldDefinitions(first: 1, ownerType: PRODUCTVARIANT, namespace: $namespace, key: $key) {
      nodes { id namespace key }
    }
  }`;

const CREATE_METAFIELD = `#graphql
  mutation CreateVariantMetafieldDefinition($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) {
      createdDefinition { id namespace key }
      userErrors { field message code }
    }
  }`;

function fieldInput(f: FieldDef, ids: Map<string, string>) {
  const validations: { name: string; value: string }[] = [];
  if (f.ref) {
    const id = ids.get(f.ref);
    if (!id) throw new Error(`Definition for ${f.ref} must exist before ${f.key}`);
    validations.push({ name: "metaobject_definition_id", value: id });
  }
  if (f.choices) validations.push({ name: "choices", value: JSON.stringify(f.choices) });
  if (f.min !== undefined) validations.push({ name: "min", value: String(f.min) });
  return {
    key: f.key,
    name: f.name,
    type: f.type,
    required: f.required ?? false,
    ...(f.description ? { description: f.description } : {}),
    ...(validations.length ? { validations } : {}),
    ...(f.adminFilterable ? { capabilities: { adminFilterable: { enabled: true } } } : {}),
  };
}

type ExistingField = {
  key: string;
  required?: boolean;
  type?: { name: string };
  validations?: { name: string; value: string }[];
  capabilities?: { adminFilterable?: { enabled: boolean } };
};

/** Validation values compared by meaning: choices lists are parsed, so spacing doesn't matter. */
function normalizeValidations(vs: { name: string; value: string }[]): string {
  return vs
    .map((v) => {
      let value = v.value;
      try {
        value = JSON.stringify(JSON.parse(v.value));
      } catch {
        // plain value
      }
      return `${v.name}=${value}`;
    })
    .sort()
    .join("|");
}

/**
 * The field operations that bring an existing definition up to the spec:
 * create missing fields, update a field's required flag, validations or
 * admin filter, and delete the fields the data model lists as removed. Never
 * deletes any other field; a type difference stops setup, since Shopify
 * can't change a field's type.
 */
function upgradeOps(type: string, want: FieldDef[], have: ExistingField[], ids: Map<string, string>, removed: string[] = []) {
  const byKey = new Map(have.map((f) => [f.key, f]));
  const ops: Record<string, unknown>[] = [];
  // Only fields the data model has dropped, and only when they are there.
  for (const key of removed) if (byKey.has(key)) ops.push({ delete: { key } });
  for (const f of want) {
    const input = fieldInput(f, ids);
    const cur = byKey.get(f.key);
    if (!cur) {
      ops.push({ create: input });
      continue;
    }
    if (cur.type && cur.type.name !== f.type) {
      throw new Error(`Metaobject ${type} field ${f.key} is ${cur.type.name}, expected ${f.type}; fix it by hand`);
    }
    const wantValidations = normalizeValidations(input.validations ?? []);
    const haveValidations = normalizeValidations(cur.validations ?? []);
    const wantFilter = f.adminFilterable ?? false;
    const haveFilter = cur.capabilities?.adminFilterable?.enabled ?? false;
    if ((cur.required ?? false) !== input.required || wantValidations !== haveValidations || wantFilter !== haveFilter) {
      ops.push({
        update: {
          key: f.key,
          required: input.required,
          validations: input.validations ?? [],
          ...(wantFilter !== haveFilter ? { capabilities: { adminFilterable: { enabled: wantFilter } } } : {}),
        },
      });
    }
  }
  return ops;
}

function fail(what: string, errors: { message: string }[]) {
  throw new Error(`${what}: ${errors.map((e) => e.message).join("; ")}`);
}

/**
 * Creates whatever is missing and brings existing metaobject definitions up to
 * the spec (missing fields added; required flags, validations and admin
 * filters updated; fields listed as removed deleted). Running it twice changes
 * nothing. It never deletes a definition or an unlisted field, and it stops on
 * a field whose type differs. With `dryRun` it only reports what it would
 * create or update, and writes nothing.
 */
export async function runSetup(graphql: AdminGraphql, options: { dryRun?: boolean } = {}): Promise<SetupReport> {
  const dryRun = options.dryRun ?? false;
  const report: SetupReport = { created: [], updated: [], existing: [] };
  const ids = new Map<string, string>();

  for (const def of METAOBJECTS) {
    const found = (await graphql(FIND_METAOBJECT, { type: def.type })).metaobjectDefinitionByType;
    if (found) {
      ids.set(def.type, found.id);
      const ops = upgradeOps(def.type, def.fields, found.fieldDefinitions, ids, def.removedFields);
      if (!ops.length) {
        report.existing.push(`metaobject:${def.type}`);
        continue;
      }
      if (dryRun) {
        report.updated.push(`metaobject:${def.type}`);
        continue;
      }
      const res = (await graphql(UPDATE_METAOBJECT, { id: found.id, definition: { fieldDefinitions: ops } }))
        .metaobjectDefinitionUpdate;
      if (res.userErrors.length) fail(`Updating metaobject ${def.type}`, res.userErrors);
      report.updated.push(`metaobject:${def.type}`);
      continue;
    }
    if (dryRun) {
      // Stands in for the id Shopify would give it, so later definitions can refer to it.
      ids.set(def.type, `pending:${def.type}`);
      report.created.push(`metaobject:${def.type}`);
      continue;
    }
    const res = (
      await graphql(CREATE_METAOBJECT, {
        definition: {
          type: def.type,
          name: def.name,
          displayNameKey: def.displayNameKey,
          // Merchant-owned types are read-write in Admin by default; Shopify rejects
          // an explicit `admin` access setting unless the type is app-reserved.
          access: { storefront: "NONE" },
          fieldDefinitions: def.fields.map((f) => fieldInput(f, ids)),
        },
      })
    ).metaobjectDefinitionCreate;
    if (res.userErrors.length) fail(`Creating metaobject ${def.type}`, res.userErrors);
    ids.set(def.type, res.metaobjectDefinition.id);
    report.created.push(`metaobject:${def.type}`);
  }

  for (const mf of VARIANT_METAFIELDS) {
    const found = (await graphql(FIND_METAFIELD, { namespace: NAMESPACE, key: mf.key })).metafieldDefinitions
      .nodes[0];
    if (found) {
      report.existing.push(`variant:${NAMESPACE}.${mf.key}`);
      continue;
    }
    if (dryRun) {
      report.created.push(`variant:${NAMESPACE}.${mf.key}`);
      continue;
    }
    const refId = ids.get(mf.ref);
    if (!refId) throw new Error(`Definition for ${mf.ref} must exist before ${mf.key}`);
    const res = (
      await graphql(CREATE_METAFIELD, {
        definition: {
          namespace: NAMESPACE,
          key: mf.key,
          name: mf.name,
          description: mf.description,
          ownerType: "PRODUCTVARIANT",
          type: mf.type,
          pin: true,
          validations: [{ name: "metaobject_definition_id", value: refId }],
        },
      })
    ).metafieldDefinitionCreate;
    if (res.userErrors.length) fail(`Creating variant metafield ${mf.key}`, res.userErrors);
    report.created.push(`variant:${NAMESPACE}.${mf.key}`);
  }

  return report;
}
