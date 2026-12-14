"""VisionModelExtractor: reads an invoice with a Claude model.

The whole document (a PDF, or one image) is sent to the model, which returns
the header, lines and adjustments as JSON in a fixed shape. The base class then
runs the same checks as every other extractor (E3), so a template result and a
model result can be scored side by side with `evaluate.py`.

Chosen by config, like any other implementation:

    extractors:
      sonnet:
        type: vision
        model: claude-sonnet-5-5
        effort: medium                       # low | medium | high
        price_per_mtok: {input: 2.00, output: 10.00}
        instructions: extract-notes/acme.md  # optional, per deployment

Needs the `anthropic` package (`pip install -e '.[ai]'`) and ANTHROPIC_API_KEY.
The key is read by the SDK from the environment and never stored here.
"""

from __future__ import annotations

import base64
import json
import re
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

from .base import Document, Extractor, Hints

PROMPT = """You are reading one supplier invoice for a retail store. It may be a poor scan.

Return every product line exactly as printed, in the order printed, page by page.
- vendor_item_id: the distributor's item code as printed (no spaces added or removed). null if none.
- barcode: a UPC/EAN printed on the line, digits only. null if none.
- description: the printed description; join a description that wraps onto a second row.
- quantity: units SHIPPED on this invoice (not ordered). 0 if the line shipped nothing.
- backordered: units printed as backordered, 0 if none, null if the invoice has no such column.
- pack_size: units per pack if the line is priced per pack, else 1.
- unit_cost: the printed unit price, with every printed decimal (for example "1.020").
- line_total: the printed extended amount for the line, two decimals.
- page: the page number (1-based) the line is printed on.
- confidence: 0 to 1, how sure you are that every field on this line is read correctly.

Rows that are not products (ETA notes, backorder notes, comments, page totals) are not lines.
Invoice-level amounts that belong to no single line (an off-invoice discount, a handling
charge) go in adjustments, with discounts negative. Freight goes in the header only.

Header: the distributor's name, invoice number, invoice date (YYYY-MM-DD), the printed
merchandise subtotal, freight, and invoice total. Use null for anything not printed.

Money is a string with a dot for decimals and no currency sign or thousands separator.
Check your reading: quantity x unit_cost should equal line_total, and the lines plus
adjustments should equal the subtotal. Where they don't, look at the digits again; if the
print is still ambiguous, keep what is printed and lower that line's confidence.
"""

_MONEY = {"type": ["string", "null"]}
_COUNT = {"type": ["integer", "null"]}

OUTPUT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["header", "lines", "adjustments"],
    "properties": {
        "header": {
            "type": "object",
            "additionalProperties": False,
            "required": ["distributor", "invoice_number", "invoice_date", "subtotal", "freight", "invoice_total"],
            "properties": {
                "distributor": {"type": ["string", "null"]},
                "invoice_number": {"type": ["string", "null"]},
                "invoice_date": {"type": ["string", "null"]},
                "subtotal": _MONEY,
                "freight": _MONEY,
                "invoice_total": _MONEY,
            },
        },
        "lines": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["vendor_item_id", "barcode", "description", "quantity", "backordered",
                             "pack_size", "unit_cost", "line_total", "page", "confidence"],
                "properties": {
                    "vendor_item_id": {"type": ["string", "null"]},
                    "barcode": {"type": ["string", "null"]},
                    "description": {"type": ["string", "null"]},
                    "quantity": _COUNT,
                    "backordered": _COUNT,
                    "pack_size": _COUNT,
                    "unit_cost": _MONEY,
                    "line_total": _MONEY,
                    "page": {"type": "integer"},
                    "confidence": {"type": "number"},
                },
            },
        },
        "adjustments": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["description", "amount", "page", "confidence"],
                "properties": {
                    "description": {"type": ["string", "null"]},
                    "amount": _MONEY,
                    "page": {"type": "integer"},
                    "confidence": {"type": "number"},
                },
            },
        },
    },
}

_MEDIA = {".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg"}
WHOLE_PAGE = [0.0, 0.0, 1.0, 1.0]  # the model gives no position; the line is somewhere on its page


def money(value: Any, places: int | None = None) -> str | None:
    """Normalise a model's money string to the schema's form ("-12.50", 2 to 4 decimals)."""
    if value is None:
        return None
    text = re.sub(r"[^0-9.\-]", "", str(value))
    try:
        number = Decimal(text)
    except InvalidOperation:
        return None
    if places is None:
        decimals = len(text.split(".")[1]) if "." in text else 0
        places = min(max(decimals, 2), 4)
    return f"{number.quantize(Decimal(1).scaleb(-places))}"


def _count(value: Any, minimum: int = 0) -> int | None:
    if value is None:
        return None
    try:
        return max(int(value), minimum)
    except (TypeError, ValueError):
        return None


def _confidence(value: Any) -> float:
    try:
        return min(max(float(value), 0.0), 1.0)
    except (TypeError, ValueError):
        return 0.0


def to_result_parts(data: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
    """Map the model's JSON onto the ExtractionResult header, lines and adjustments."""
    h = data.get("header") or {}
    header = {
        "distributor": h.get("distributor"),
        "invoice_number": h.get("invoice_number"),
        "invoice_date": h.get("invoice_date"),
        "subtotal": money(h.get("subtotal"), 2),
        "freight": money(h.get("freight"), 2),
        "invoice_total": money(h.get("invoice_total"), 2),
    }
    lines = []
    for line in data.get("lines") or []:
        lines.append({
            "vendor_item_id": line.get("vendor_item_id"),
            "barcode": line.get("barcode"),
            "description": line.get("description"),
            "quantity": _count(line.get("quantity")),
            "backordered": _count(line.get("backordered")),
            "pack_size": _count(line.get("pack_size"), 1),
            "unit_cost": money(line.get("unit_cost")),
            "line_total": money(line.get("line_total"), 2),
            "confidence": _confidence(line.get("confidence")),
            "source": {"page": max(int(line.get("page") or 1), 1), "bbox": WHOLE_PAGE},
        })
    adjustments = [{
        "description": a.get("description"),
        "amount": money(a.get("amount"), 2),
        "confidence": _confidence(a.get("confidence")),
        "source": {"page": max(int(a.get("page") or 1), 1), "bbox": WHOLE_PAGE},
    } for a in data.get("adjustments") or []]
    return header, lines, adjustments


class VisionModelExtractor(Extractor):
    name = "vision"
    version = "1"

    def __init__(self, model: str, effort: str | None = "medium", price_per_mtok: dict[str, float] | None = None,
                 instructions: str = "", max_tokens: int = 32000, client: Any = None):
        self.model = model
        self.effort = effort
        self.prices = price_per_mtok or {}
        self.instructions = instructions
        self.max_tokens = max_tokens
        self._client = client
        self._last_cost = 0.0
        self.last_usage: dict[str, int] = {}
        self.name = f"vision:{model}"

    @property
    def client(self) -> Any:
        if self._client is None:
            import anthropic  # optional dependency: pip install -e '.[ai]'

            self._client = anthropic.Anthropic()
        return self._client

    def cost_usd(self) -> float:
        return self._last_cost

    def _content(self, document: Document) -> dict[str, Any]:
        suffix = Path(document.filename).suffix.lower() or ".pdf"
        media = _MEDIA.get(suffix)
        if media is None:
            raise ValueError(f"Unsupported file type {suffix!r}")
        data = base64.standard_b64encode(document.data).decode("ascii")
        kind = "document" if media == "application/pdf" else "image"
        return {"type": kind, "source": {"type": "base64", "media_type": media, "data": data}}

    def _extract(self, document: Document, hints: Hints) -> tuple:
        self._last_cost, self.last_usage = 0.0, {}
        prompt = PROMPT
        if hints.distributor:
            prompt += f"\nThe distributor is expected to be {hints.distributor}.\n"
        if self.instructions:
            prompt += "\nNotes for this distributor's invoices:\n" + self.instructions.strip() + "\n"
        params: dict[str, Any] = {
            "model": self.model,
            "max_tokens": self.max_tokens,
            "messages": [{"role": "user", "content": [self._content(document), {"type": "text", "text": prompt}]}],
            "output_config": {"format": {"type": "json_schema", "schema": OUTPUT_SCHEMA}},
        }
        if self.effort:
            params["output_config"]["effort"] = self.effort
        with self.client.messages.stream(**params) as stream:
            response = stream.get_final_message()
        usage = response.usage
        self.last_usage = {"input_tokens": usage.input_tokens, "output_tokens": usage.output_tokens}
        self._last_cost = round(
            usage.input_tokens / 1e6 * self.prices.get("input", 0.0)
            + usage.output_tokens / 1e6 * self.prices.get("output", 0.0), 5)
        if response.stop_reason == "refusal":
            raise RuntimeError("The model declined to read this document")
        if response.stop_reason == "max_tokens":
            raise RuntimeError(f"The reading was cut off at max_tokens={self.max_tokens}")
        text = next(b.text for b in response.content if b.type == "text")
        return to_result_parts(json.loads(text))


def build(spec: dict[str, Any], base: Path) -> VisionModelExtractor:
    notes = spec.get("instructions") or ""
    if notes and (base / notes).is_file():
        notes = (base / notes).read_text()
    return VisionModelExtractor(
        model=spec["model"],
        effort=spec.get("effort", "medium"),
        price_per_mtok=spec.get("price_per_mtok"),
        instructions=notes,
        max_tokens=int(spec.get("max_tokens", 32000)),
    )
