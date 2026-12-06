"""Contract tests run against every Extractor implementation (E1, E2, E3)."""

from __future__ import annotations

import pytest

from invoice_extract.base import Document, Extractor, Hints, compute_checks, validate
from invoice_extract.template import TemplateExtractor
from synthetic import ACME_TEMPLATE, blank_pdf, ruled_invoice_scan

needs_tesseract = pytest.mark.usefixtures("tesseract")


class FixedExtractor(Extractor):
    """Returns one fixed result, to check the shared post-processing (E3)."""

    name = "fixed"
    version = "test"

    def _extract(self, document, hints):
        return FIXED_HEADER, FIXED_LINES, FIXED_ADJUSTMENTS


class BrokenExtractor(Extractor):
    name = "broken"
    version = "test"

    def _extract(self, document, hints):
        raise RuntimeError("boom")


class WrongShapeExtractor(Extractor):
    name = "wrong-shape"
    version = "test"

    def _extract(self, document, hints):
        return {"invoice_total": 12.5}, [{"quantity": -3, "confidence": 2}]


SOURCE = {"page": 1, "bbox": [0.1, 0.2, 0.9, 0.25]}
FIXED_HEADER = {"distributor": "Acme Wholesale", "invoice_number": "1", "invoice_date": "2026-03-14",
                "subtotal": "27.00", "freight": "2.00", "invoice_total": "29.00"}
FIXED_LINES = [
    {"vendor_item_id": "AW1", "barcode": None, "description": "A", "quantity": 2, "backordered": 0,
     "pack_size": 1, "unit_cost": "5.00", "line_total": "10.00", "confidence": 1.0, "source": SOURCE},
    {"vendor_item_id": None, "barcode": None, "description": "B", "quantity": 4, "backordered": 0,
     "pack_size": 1, "unit_cost": "5.00", "line_total": "20.00", "confidence": 0.5, "source": SOURCE},
]
FIXED_ADJUSTMENTS = [{"description": "Discount", "amount": "-3.00", "confidence": 0.9, "source": SOURCE}]


def implementations():
    return [TemplateExtractor([ACME_TEMPLATE]), FixedExtractor(), BrokenExtractor(), WrongShapeExtractor()]


BAD_INPUTS = {
    "empty": b"",
    "corrupt pdf": b"%PDF-1.7\nthis is not really a pdf",
    "random bytes": bytes(range(256)) * 4,
    "blank pdf": None,  # built lazily
}


@needs_tesseract
@pytest.mark.parametrize("extractor", implementations(), ids=lambda e: e.name)
@pytest.mark.parametrize("label", list(BAD_INPUTS))
def test_e1_bad_input_gives_a_valid_result(extractor, label):
    data = blank_pdf() if label == "blank pdf" else BAD_INPUTS[label]
    result = extractor.extract(Document(data), Hints())
    validate(result)
    if not isinstance(extractor, FixedExtractor):
        assert result["lines"] == []
        assert result["errors"] or label == "blank pdf"


@needs_tesseract
@pytest.mark.parametrize("extractor", implementations(), ids=lambda e: e.name)
def test_e1_e2_good_input_is_valid_and_names_the_extractor(extractor):
    result = extractor.extract(Document(ruled_invoice_scan()), Hints())
    validate(result)
    assert result["extractor"]["name"] == extractor.name
    assert result["extractor"]["version"]
    assert result["extractor"]["cost_usd"] >= 0


def test_e1_wrong_shape_becomes_an_error_not_a_crash():
    result = WrongShapeExtractor().extract(Document(b"x"))
    validate(result)
    assert result["lines"] == []
    assert any("schema" in e for e in result["errors"])


def test_e3_checks_come_from_shared_code():
    result = FixedExtractor().extract(Document(b"anything"))
    assert result["checks"] == compute_checks(FIXED_HEADER, FIXED_LINES, FIXED_ADJUSTMENTS)
    assert result["checks"]["lines_total"] == "30.00"
    assert result["checks"]["adjustments_total"] == "-3.00"
    assert result["checks"]["total_matches"] is True
    assert result["checks"]["lines_missing_ids"] == [1]
    assert result["checks"]["low_confidence_lines"] == [1]


def test_e3_total_falls_back_to_total_minus_freight():
    header = {**FIXED_HEADER, "subtotal": None}
    checks = compute_checks(header, FIXED_LINES, FIXED_ADJUSTMENTS)
    assert checks["expected_lines_total"] == "27.00"
    assert checks["total_matches"] is True


def test_e3_a_line_without_an_amount_fails_the_total_check():
    lines = [FIXED_LINES[0], {**FIXED_LINES[1], "line_total": None}]
    assert compute_checks({**FIXED_HEADER, "subtotal": "10.00"}, lines)["total_matches"] is False
