/**
 * Store setup (build step 2): the metaobject definitions and the two variant
 * metafield definitions from docs/architecture.md, Data model. The receiving
 * records (`receipt`, `receiving_count`) were added Dec 15 and simplified
 * Dec 16 (receiving keeps the paper flow); runSetup brings existing stores up
 * to date, and deletes only the fields listed in `removedFields`.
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
  /**
   * Fields no longer in the data model. runSetup deletes these, and only
   * these, from an existing definition (with any values stored in them).
   */
  removedFields?: string[];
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
      { key: "days_to_pay", name: "Days to pay", type: "number_integer", min: 0, description: "From the invoice date until it is due. 0 when paid upfront or on delivery" },
      { key: "no_payback_target", name: "No payback target", type: "boolean", description: "Orders that fill gaps between larger ones" },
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
      { key: "invoice_date", name: "Invoice date", type: "date", required: true },
      { key: "started_by", name: "Opened by", type: "single_line_text_field", required: true },
      { key: "started_at", name: "Opened at", type: "date_time", required: true },
      { key: "first_scan", name: "First scan", type: "file_reference", description: "The invoice as it arrived (PDF), optional" },
      { key: "freight", name: "Freight", type: "money", description: "Typed at Close; spread into unit costs by value" },
      { key: "invoice_discount", name: "Invoice discount", type: "money", description: "Typed at Close, only for a discount printed for the whole invoice" },
      { key: "status", name: "Status", type: "single_line_text_field", required: true, choices: ["open", "closed"], adminFilterable: true },
      { key: "closed_by", name: "Closed by", type: "single_line_text_field", description: "Latest close" },
      { key: "closed_at", name: "Closed at", type: "date_time", description: "Latest close" },
      { key: "paid_at", name: "Paid at", type: "date_time", description: "When someone marked the bill paid. Empty while it is owed" },
      { key: "paid_by", name: "Marked paid by", type: "single_line_text_field" },
      { key: "history", name: "History", type: "json", description: "Closes, reopens and cost changes: what, old value, new value, who, when" },
    ],
    removedFields: [
      "invoice_total", "boxes", "delivery_service", "stamp_received_by", "stamp_date", "lines", "pages_done",
      "received_record", "finished_by", "finished_at", "corrections",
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
      { key: "unit_cost_paid", name: "Unit cost paid", type: "money", description: "Entered cost until the invoice is closed, then with freight and discount spread in. Empty only on an opening lot whose cost is pending" },
      { key: "date_received", name: "Date received", type: "date", required: true },
      { key: "invoice_number", name: "Invoice number", type: "single_line_text_field", adminFilterable: true },
      { key: "received_by", name: "Received by", type: "single_line_text_field", required: true },
      {
        key: "status",
        name: "Status",
        type: "single_line_text_field",
        required: true,
        choices: ["open", "closed"],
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
      { key: "shelf_count", name: "Shelf count", type: "number_integer", min: 0, description: "Counted on the shelf before this product's first count on the invoice" },
      { key: "on_hand_before", name: "On hand before", type: "number_integer", description: "Shopify's on-hand when the shelf count was saved" },
      { key: "receipt", name: "Receipt", type: "metaobject_reference", ref: "receipt", adminFilterable: true },
      { key: "entered_cost", name: "Entered cost", type: "money", description: "Cost per unit typed at receiving, from the invoice line" },
    ],
    removedFields: [
      "line_number", "page", "quantity_invoiced", "invoice_price", "confirmed_price", "price_confirmed_by",
      "price_confirmed_at", "quantity_left",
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
        choices: ["pending", "posted"],
        adminFilterable: true,
      },
    ],
  },
  {
    // The staff request form (build step 4a). Add-only from the form (Q1, Q3).
    type: "customer_request",
    name: "Customer request",
    displayNameKey: "free_text",
    fields: [
      { key: "variant", name: "Variant", type: "variant_reference", description: "Empty when the item isn't in the catalog" },
      { key: "barcode", name: "Barcode", type: "single_line_text_field", adminFilterable: true, description: "A scanned barcode that matched no product" },
      { key: "photo", name: "Photo", type: "file_reference", description: "A screenshot or a photo of the product" },
      { key: "link", name: "Link", type: "url", description: "The product's page" },
      { key: "free_text", name: "Description", type: "single_line_text_field", description: "A request with only this is unconfirmed" },
      { key: "quantity", name: "Quantity", type: "number_integer", required: true, min: 1 },
      { key: "customer_contact", name: "Customer contact", type: "single_line_text_field", description: "Never shown on the form after saving" },
      { key: "requested_by", name: "Requested by", type: "single_line_text_field", required: true },
      { key: "requested_at", name: "Requested at", type: "date_time", required: true },
      { key: "status", name: "Status", type: "single_line_text_field", required: true, choices: ["open", "ordered", "closed"], adminFilterable: true },
    ],
  },
  {
    type: "order_plan_line",
    name: "Order plan line",
    displayNameKey: "variant",
    fields: [
      // Optional in Shopify because a product typed on the order has none; the app then requires the typed name.
      { key: "variant", name: "Variant", type: "variant_reference", description: "Empty for a product that isn't in Shopify yet" },
      { key: "typed_name", name: "Typed name", type: "single_line_text_field", description: "A product that isn't in Shopify yet, as the buyer typed it" },
      { key: "typed_item_number", name: "Typed item number", type: "single_line_text_field" },
      { key: "offer", name: "Offer", type: "metaobject_reference", ref: "supplier_offer", description: "Empty when the item was listed by its Vendor or added by the buyer" },
      { key: "suggested_qty", name: "Suggested quantity", type: "number_integer", required: true, min: 0 },
      { key: "approved_qty", name: "Approved quantity", type: "number_integer", required: true, min: 0 },
      { key: "unit_cost", name: "Unit cost", type: "money", description: "At the time of the plan. Empty when unknown" },
      { key: "dozen_price", name: "Dozen price", type: "money", description: "Set when the price was typed per dozen" },
      { key: "below_moq", name: "Below MOQ", type: "boolean", required: true },
      { key: "pack_size", name: "Pack size", type: "number_integer", min: 1 },
      { key: "must_have", name: "Must-have", type: "boolean" },
      { key: "shelf_count", name: "Shelf count", type: "number_integer", min: 0, description: "Counted on the shelf, for this plan only" },
      { key: "requests", name: "Customer requests", type: "list.metaobject_reference", ref: "customer_request", description: "The requests this line covers" },
      { key: "received_qty", name: "Received quantity", type: "number_integer", min: 0, description: "Units that had arrived when the plan was marked received" },
      { key: "new_item", name: "New item", type: "boolean", description: "No sales in 12 months and no customer request, so it used the new-item share" },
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
        adminFilterable: true,
      },
      { key: "planned_date", name: "Planned date", type: "date", required: true },
      { key: "days_to_next_order", name: "Days to next order", type: "number_integer", required: true, min: 0 },
      { key: "recent_days", name: "Recent sales window", type: "number_integer", min: 1, description: "Days of recent sales the suggestions used" },
      { key: "sent_at", name: "Sent at", type: "date_time", description: "Units count as on order from then" },
      { key: "budget", name: "Budget", type: "money" },
      { key: "new_item_share", name: "New-item share (%)", type: "number_integer", min: 0, description: "Of the budget, or of the order total without one" },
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
