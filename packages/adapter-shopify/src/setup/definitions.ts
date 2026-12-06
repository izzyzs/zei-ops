/**
 * Store setup (build step 2): the five metaobject definitions and the two
 * variant metafield definitions from docs/architecture.md, Data model.
 *
 * Merchant-owned (no `$app:` prefix), which Shopify makes read-write in Admin
 * by default (it refuses an explicit admin access setting), so the records
 * can be edited in Admin and stay in the store if the app is removed.
 * Reference fields name the type they point to; the runner swaps in the real
 * definition id, so definitions are created in the order listed here.
 */

export const NAMESPACE = "zei_ops";

export type FieldDef = {
  key: string;
  name: string;
  type: string;
  required?: boolean;
  /** Metaobject type this reference field points to. */
  ref?: string;
  choices?: string[];
  min?: number;
  adminFilterable?: boolean;
  description?: string;
};

export type MetaobjectDef = {
  type: string;
  name: string;
  displayNameKey: string;
  fields: FieldDef[];
};

export type VariantMetafieldDef = {
  key: string;
  name: string;
  type: string;
  ref: string;
  description: string;
};

export const METAOBJECTS: MetaobjectDef[] = [
  {
    type: "distributor",
    name: "Distributor",
    displayNameKey: "name",
    fields: [
      { key: "name", name: "Name", type: "single_line_text_field", required: true },
      { key: "order_minimum", name: "Order minimum", type: "money" },
      {
        key: "ordering_pattern",
        name: "Ordering pattern",
        type: "single_line_text_field",
        choices: ["weekly", "every 2 weeks", "monthly", "every 2 months", "rep visit", "as needed"],
      },
      { key: "order_interval_days", name: "Order interval (days)", type: "number_integer", min: 1 },
      { key: "website", name: "Website", type: "url" },
      { key: "notes", name: "Notes", type: "multi_line_text_field" },
    ],
  },
  {
    type: "supplier_offer",
    name: "Supplier offer",
    displayNameKey: "label",
    fields: [
      { key: "label", name: "Label", type: "single_line_text_field", required: true },
      { key: "variant", name: "Variant", type: "variant_reference", required: true },
      { key: "distributor", name: "Distributor", type: "metaobject_reference", ref: "distributor", required: true },
      { key: "vendor_item_id", name: "Vendor item ID", type: "single_line_text_field", adminFilterable: true },
      { key: "unit_cost", name: "Unit cost", type: "money", required: true, description: "Per single sellable unit, including shipping and invoice discounts" },
      { key: "pack_size", name: "Pack size", type: "number_integer", min: 1 },
      { key: "moq", name: "MOQ", type: "number_integer", min: 1, description: "Only flags lines; never changes suggestions" },
      {
        key: "price_source",
        name: "Price source",
        type: "single_line_text_field",
        required: true,
        choices: ["invoice", "website", "printed catalog", "sales rep"],
      },
      { key: "price_date", name: "Price date", type: "date", required: true },
      {
        key: "status",
        name: "Status",
        type: "single_line_text_field",
        required: true,
        choices: ["active", "discontinued"],
        adminFilterable: true,
      },
    ],
  },
  {
    type: "receiving_lot",
    name: "Receiving lot",
    displayNameKey: "label",
    fields: [
      { key: "label", name: "Label", type: "single_line_text_field", required: true },
      { key: "variant", name: "Variant", type: "variant_reference", required: true },
      { key: "distributor", name: "Distributor", type: "metaobject_reference", ref: "distributor", required: true },
      { key: "offer", name: "Offer", type: "metaobject_reference", ref: "supplier_offer", required: true },
      { key: "vendor_item_id", name: "Vendor item ID", type: "single_line_text_field" },
      { key: "quantity_received", name: "Quantity received", type: "number_integer", required: true, min: 1 },
      { key: "unit_cost_paid", name: "Unit cost paid", type: "money", required: true },
      { key: "date_received", name: "Date received", type: "date", required: true },
      { key: "invoice_number", name: "Invoice number", type: "single_line_text_field", adminFilterable: true },
      { key: "received_by", name: "Received by", type: "single_line_text_field", required: true },
      { key: "quantity_left", name: "Quantity left", type: "number_integer", required: true, min: 0 },
      {
        key: "status",
        name: "Status",
        type: "single_line_text_field",
        required: true,
        choices: ["pending", "posted"],
      },
    ],
  },
  {
    type: "order_plan_line",
    name: "Order plan line",
    displayNameKey: "variant",
    fields: [
      { key: "variant", name: "Variant", type: "variant_reference", required: true },
      { key: "offer", name: "Offer", type: "metaobject_reference", ref: "supplier_offer", required: true },
      { key: "suggested_qty", name: "Suggested quantity", type: "number_integer", required: true, min: 0 },
      { key: "approved_qty", name: "Approved quantity", type: "number_integer", required: true, min: 0 },
      { key: "unit_cost", name: "Unit cost", type: "money", required: true },
      { key: "below_moq", name: "Below MOQ", type: "boolean", required: true },
    ],
  },
  {
    type: "order_plan",
    name: "Order plan",
    displayNameKey: "label",
    fields: [
      { key: "label", name: "Label", type: "single_line_text_field", required: true },
      { key: "distributor", name: "Distributor", type: "metaobject_reference", ref: "distributor", required: true },
      {
        key: "status",
        name: "Status",
        type: "single_line_text_field",
        required: true,
        choices: ["draft", "sent", "received", "cancelled"],
      },
      { key: "planned_date", name: "Planned date", type: "date", required: true },
      { key: "days_to_next_order", name: "Days to next order", type: "number_integer", required: true, min: 0 },
      { key: "budget", name: "Budget", type: "money" },
      { key: "lines", name: "Lines", type: "list.metaobject_reference", ref: "order_plan_line", required: true },
      { key: "notes", name: "Notes", type: "multi_line_text_field" },
    ],
  },
];

export const VARIANT_METAFIELDS: VariantMetafieldDef[] = [
  {
    key: "supplier_offers",
    name: "Supplier offers",
    type: "list.metaobject_reference",
    ref: "supplier_offer",
    description: "Every distributor's offer for this item",
  },
  {
    key: "receiving_lots",
    name: "Receiving lots",
    type: "list.metaobject_reference",
    ref: "receiving_lot",
    description: "Lots received for this item, newest first",
  },
];
