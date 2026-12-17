/**
 * Store setup (build step 2): the metaobject definitions and the two variant
 * metafield definitions from docs/architecture.md, Data model. The receiving
 * records (`receipt`, `receiving_count`) and the per-line lot fields were added
 * by the first receiving PR (Dec 15); runSetup adds them to existing stores.
 *
 * Merchant-owned (no `$app:` prefix), which Shopify makes read-write in Admin
 * by default (it refuses an explicit admin access setting), so the records
 * can be edited in Admin and stay in the store if the app is removed.
 * Reference fields name the type they point to; the runner swaps in the real
 * definition id, so definitions are created in the order listed here.
 * (`receiving_count.corrects` is a handle, not a reference, because a type
 * can't reference itself before it exists.)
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
    type: "receipt",
    name: "Receipt",
    displayNameKey: "label",
    fields: [
      { key: "label", name: "Label", type: "single_line_text_field", required: true },
      { key: "distributor", name: "Distributor", type: "metaobject_reference", ref: "distributor", required: true },
      { key: "invoice_number", name: "Invoice number", type: "single_line_text_field", required: true, adminFilterable: true },
      { key: "invoice_date", name: "Invoice date", type: "date" },
      { key: "invoice_total", name: "Invoice total", type: "money" },
      { key: "boxes", name: "Boxes", type: "number_integer", min: 0, description: "Delivery stamp: number of boxes" },
      { key: "delivery_service", name: "Delivery service", type: "single_line_text_field", description: "Delivery stamp: who delivered" },
      { key: "stamp_received_by", name: "Received at the door by", type: "single_line_text_field", description: "Delivery stamp" },
      { key: "stamp_date", name: "Stamp date", type: "date", description: "Delivery stamp" },
      { key: "started_by", name: "Started by", type: "single_line_text_field", required: true },
      { key: "started_at", name: "Started at", type: "date_time", required: true },
      { key: "first_scan", name: "First scan", type: "file_reference", description: "The invoice as it arrived (PDF)" },
      { key: "lines", name: "Invoice lines", type: "json", required: true, description: "The invoice lines as read and reviewed" },
      { key: "pages_done", name: "Pages done", type: "json", description: "Page, staff name and time for each page marked done" },
      { key: "status", name: "Status", type: "single_line_text_field", required: true, choices: ["open", "finished"], adminFilterable: true },
      { key: "finished_by", name: "Finished by", type: "single_line_text_field" },
      { key: "finished_at", name: "Finished at", type: "date_time" },
      { key: "received_record", name: "Received record", type: "file_reference", description: "Latest received record PDF" },
      { key: "corrections", name: "Corrections", type: "json", description: "Changes after Finish: what, old value, new value, who, when" },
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
      // Optional in Shopify because opening lots have none; the app requires it on receiving lots.
      { key: "offer", name: "Offer", type: "metaobject_reference", ref: "supplier_offer" },
      { key: "vendor_item_id", name: "Vendor item ID", type: "single_line_text_field" },
      { key: "quantity_received", name: "Quantity received", type: "number_integer", required: true, min: 0, description: "Sum of this lot's posted counts" },
      { key: "unit_cost_paid", name: "Unit cost paid", type: "money", description: "Empty only on an opening lot whose cost is pending" },
      { key: "date_received", name: "Date received", type: "date", required: true },
      { key: "invoice_number", name: "Invoice number", type: "single_line_text_field", adminFilterable: true },
      { key: "received_by", name: "Received by", type: "single_line_text_field", required: true },
      { key: "quantity_left", name: "Quantity left", type: "number_integer", min: 0, description: "Not used: the ledger tracks what is left. Removed with the ledger build" },
      {
        key: "status",
        name: "Status",
        type: "single_line_text_field",
        required: true,
        choices: ["open", "checked", "short", "over", "not_on_invoice"],
        adminFilterable: true,
      },
      { key: "source", name: "Source", type: "single_line_text_field", required: true, choices: ["receiving", "opening"] },
      {
        key: "cost_basis",
        name: "Cost basis",
        type: "single_line_text_field",
        required: true,
        choices: ["invoice", "shopify_cost", "offer", "first_delivery", "pending"],
      },
      { key: "shelf_count", name: "Shelf count", type: "number_integer", min: 0, description: "Counted on the shelf before this line's first count" },
      { key: "on_hand_before", name: "On hand before", type: "number_integer", description: "Shopify's on-hand when the shelf count was saved" },
      { key: "receipt", name: "Receipt", type: "metaobject_reference", ref: "receipt", adminFilterable: true },
      { key: "line_number", name: "Invoice line", type: "number_integer", min: 1 },
      { key: "page", name: "Invoice page", type: "number_integer", min: 1 },
      { key: "quantity_invoiced", name: "Quantity invoiced", type: "number_integer", min: 0 },
      { key: "invoice_price", name: "Invoice price", type: "money", description: "Per unit, as read from the invoice" },
      { key: "confirmed_price", name: "Confirmed price", type: "money", description: "Per unit, confirmed against the page" },
      { key: "price_confirmed_by", name: "Price confirmed by", type: "single_line_text_field" },
      { key: "price_confirmed_at", name: "Price confirmed at", type: "date_time" },
    ],
  },
  {
    type: "receiving_count",
    name: "Receiving count",
    displayNameKey: "label",
    fields: [
      { key: "label", name: "Label", type: "single_line_text_field", required: true },
      { key: "receipt", name: "Receipt", type: "metaobject_reference", ref: "receipt", required: true, adminFilterable: true },
      { key: "lot", name: "Lot", type: "metaobject_reference", ref: "receiving_lot", required: true, adminFilterable: true },
      { key: "kind", name: "Kind", type: "single_line_text_field", required: true, choices: ["count", "correction"] },
      { key: "quantity", name: "Quantity", type: "number_integer", required: true, description: "Negative only for a correction" },
      { key: "corrects", name: "Corrects", type: "single_line_text_field", description: "Handle of the count this corrects" },
      { key: "entered_by", name: "Entered by", type: "single_line_text_field", required: true },
      { key: "entered_at", name: "Entered at", type: "date_time", required: true },
      {
        key: "status",
        name: "Status",
        type: "single_line_text_field",
        required: true,
        choices: ["pending", "posted", "held"],
        adminFilterable: true,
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
