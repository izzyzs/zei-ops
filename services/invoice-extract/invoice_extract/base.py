"""The Extractor contract shared by every implementation.

Subclasses implement `_extract` and return the header and lines only. The base
class adds the extractor name, runs the shared checks (E3), turns any failure
into an empty result with an error (E1), and validates the shape against the
JSON Schema before returning.
"""

from __future__ import annotations

import json
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

import jsonschema

SCHEMA_PATH = Path(__file__).resolve().parent.parent / "schema" / "extraction-result.schema.json"
SCHEMA = json.loads(SCHEMA_PATH.read_text())
_VALIDATOR = jsonschema.Draft202012Validator(SCHEMA)

HEADER_KEYS = ("distributor", "invoice_number", "invoice_date", "subtotal", "freight", "invoice_total")
LINE_KEYS = (
    "vendor_item_id", "barcode", "description", "quantity", "backordered",
    "pack_size", "unit_cost", "line_total", "confidence", "source",
)
ADJUSTMENT_KEYS = ("description", "amount", "confidence", "source")
LOW_CONFIDENCE = 0.8
TOLERANCE = Decimal("0.01")


@dataclass
class Document:
    data: bytes
    filename: str = ""


@dataclass
class Hints:
    distributor: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)


def _money(value: Any) -> Decimal | None:
    if value is None:
        return None
    try:
        return Decimal(str(value))
    except InvalidOperation:
        return None


def _fmt(value: Decimal | None) -> str | None:
    return None if value is None else f"{value.quantize(Decimal('0.01'))}"


def compute_checks(header: dict[str, Any], lines: list[dict[str, Any]],
                   adjustments: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Shared by every extractor so a check means the same thing everywhere (E3).

    The lines plus any invoice-level adjustments are compared with the printed
    subtotal, or with the total minus freight when no subtotal is printed.
    """
    adjustments = adjustments or []
    totals = [_money(line.get("line_total")) for line in lines]
    lines_total = sum((t for t in totals if t is not None), Decimal("0")) if lines else None
    adj = [_money(a.get("amount")) for a in adjustments]
    adjustments_total = sum((a for a in adj if a is not None), Decimal("0"))

    expected = _money(header.get("subtotal"))
    if expected is None:
        total, freight = _money(header.get("invoice_total")), _money(header.get("freight"))
        if total is not None:
            expected = total - (freight or Decimal("0"))

    if lines_total is None or expected is None:
        matches, difference = None, None
    else:
        difference = lines_total + adjustments_total - expected
        matches = abs(difference) <= TOLERANCE and all(t is not None for t in totals + adj)

    return {
        "lines_total": _fmt(lines_total),
        "adjustments_total": _fmt(adjustments_total),
        "expected_lines_total": _fmt(expected),
        "total_matches": matches,
        "difference": _fmt(difference),
        "lines_missing_ids": [i for i, l in enumerate(lines) if not l.get("barcode") and not l.get("vendor_item_id")],
        "low_confidence_lines": [i for i, l in enumerate(lines) if l.get("confidence", 0) < LOW_CONFIDENCE],
    }


def empty_header() -> dict[str, Any]:
    return {k: None for k in HEADER_KEYS}


class Extractor(ABC):
    name: str = "extractor"
    version: str = "0"

    def cost_usd(self) -> float:
        return 0.0

    @abstractmethod
    def _extract(self, document: Document, hints: Hints) -> tuple:
        """Return (header, lines) or (header, lines, adjustments).

        May raise; `extract` turns that into an error result.
        """

    def extract(self, document: Document, hints: Hints | None = None) -> dict[str, Any]:
        hints = hints or Hints()
        errors: list[str] = []
        try:
            out = self._extract(document, hints)
            header, lines = out[0], out[1]
            adjustments = out[2] if len(out) > 2 else []
            header = {**empty_header(), **{k: header.get(k) for k in HEADER_KEYS if k in header}}
            lines = [{k: line.get(k) for k in LINE_KEYS} for line in lines]
            adjustments = [{k: a.get(k) for k in ADJUSTMENT_KEYS} for a in adjustments]
        except Exception as exc:  # E1: never crash, never a different shape
            header, lines, adjustments = empty_header(), [], []
            errors.append(f"{type(exc).__name__}: {exc}")
        if hints.distributor and not header["distributor"]:
            header["distributor"] = hints.distributor
        result = self.finalize(header, lines, errors, adjustments)
        problems = sorted(_VALIDATOR.iter_errors(result), key=str)
        if problems:
            result = self.finalize(empty_header(), [], errors + [f"Result failed the schema: {problems[0].message}"])
        return result

    def finalize(self, header: dict[str, Any], lines: list[dict[str, Any]], errors: list[str],
                 adjustments: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        adjustments = adjustments or []
        return {
            "schema_version": "1",
            "header": header,
            "lines": lines,
            "adjustments": adjustments,
            "checks": compute_checks(header, lines, adjustments),
            "extractor": {"name": self.name, "version": self.version, "cost_usd": self.cost_usd()},
            "errors": errors,
        }


def validate(result: dict[str, Any]) -> None:
    """Raise jsonschema.ValidationError if `result` is not a valid ExtractionResult."""
    _VALIDATOR.validate(result)
