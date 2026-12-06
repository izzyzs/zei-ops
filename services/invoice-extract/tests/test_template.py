"""TemplateExtractor on a synthetic scanned invoice, plus its repair rules."""

from __future__ import annotations

import re
from decimal import Decimal

import pytest

from invoice_extract.base import Document, Hints
from invoice_extract.template import (
    TemplateExtractor, _fit_edges, _fixed, _reconcile, _repair_totals, _settle_with_total, check_template,
)
from synthetic import ACME_TEMPLATE, DISCOUNT, LINES, LINES_TOTAL, SUBTOTAL, TOTAL, ruled_invoice_scan


@pytest.fixture(scope="module")
def result(tesseract):
    return TemplateExtractor([ACME_TEMPLATE]).extract(Document(ruled_invoice_scan()))


def test_reads_every_line_of_a_scanned_invoice(result):
    got = [(l["vendor_item_id"], l["quantity"], l["backordered"], l["unit_cost"], l["line_total"]) for l in result["lines"]]
    want = [(c, q, bo, str(Decimal(p)), str(Decimal(a).quantize(Decimal("0.01")))) for c, _, q, bo, p, a in LINES]
    assert got == want
    assert result["errors"] == []


def test_reads_header_totals_and_the_discount(result):
    h = result["header"]
    assert (h["distributor"], h["invoice_number"], h["invoice_date"]) == ("Acme Wholesale", "2045501", "2026-03-14")
    assert (h["subtotal"], h["invoice_total"]) == (SUBTOTAL, TOTAL)
    assert [a["amount"] for a in result["adjustments"]] == [f"-{DISCOUNT}"]
    assert result["checks"]["lines_total"] == LINES_TOTAL
    assert result["checks"]["total_matches"] is True


def test_skip_lines_are_not_added_to_descriptions(result):
    assert all("BACKORDER" not in (l["description"] or "") for l in result["lines"])


def test_lines_point_back_to_the_page(result):
    for line in result["lines"]:
        assert line["source"]["page"] == 1
        x0, y0, x1, y1 = line["source"]["bbox"]
        assert 0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1


def test_picks_the_template_by_hint_or_by_detect_text(tesseract):
    ex = TemplateExtractor([ACME_TEMPLATE])
    assert ex.extract(Document(ruled_invoice_scan()), Hints("acme wholesale"))["lines"]
    unknown = ex.extract(Document(ruled_invoice_scan()), Hints("Northside Distributors"))
    assert unknown["lines"] == [] and "No template" in unknown["errors"][0]


def test_bad_templates_are_refused():
    with pytest.raises(ValueError):
        check_template({**ACME_TEMPLATE, "table": {**ACME_TEMPLATE["table"], "edges": [0.1, 0.2]}})
    with pytest.raises(ValueError):
        check_template({**ACME_TEMPLATE, "table": {**ACME_TEMPLATE["table"], "columns": ["quantity", "price"]}})


# ---------------------------------------------------------------- repair rules (no OCR needed)

def test_fixed_decimals_trust_digits_not_punctuation():
    assert _fixed("1,180", 3) == "1.180"
    assert _fixed(".990)", 3) == "0.990"
    assert _fixed(".00", 2) == "0.00"
    assert _fixed("141.10", 2) == "141.10"
    assert _fixed(None, 2) is None


def test_reconcile_confirms_or_repairs_a_line():
    assert _reconcile(24, "1.02", "24.48") == (24, "1.02", "24.48", 1.0)
    # quantity misread: amount / price is a whole number
    assert _reconcile(16, "1.50", "15.00")[:3] == (10, "1.50", "15.00")
    # slashed zero read as 9 in the price, only when the template says so
    assert _reconcile(24, "1.92", "24.48", slashed_zero=True)[:3] == (24, "1.02", "24.48")
    assert _reconcile(24, "1.92", "24.48")[3] < 0.8
    # nothing shipped: amount is 0.00 whatever OCR made of it
    assert _reconcile(0, "5.60", "0.90")[:3] == (0, "5.60", "0.00")
    # stray leading digit in the amount
    assert _reconcile(6, "4.46", "226.76")[:3] == (6, "4.46", "26.76")
    # price unreadable: quantity and amount give it
    assert _reconcile(10, None, "59.00")[:3] == (10, "5.90", "59.00")


def test_a_clean_price_is_never_replaced_from_a_misread_amount():
    qty, price, total, conf = _reconcile(24, "0.74", "47.76")
    assert price == "0.74" and conf < 0.8


def test_settle_uses_the_invoice_subtotal():
    header = {"subtotal": "41.52"}
    line = {"quantity": 24, "unit_cost": "0.74", "line_total": "47.76", "confidence": 0.5}
    other = {"quantity": 24, "unit_cost": "0.99", "line_total": "23.76", "confidence": 1.0}
    settled = _settle_with_total(header, [line, other])
    assert settled[0]["line_total"] == "17.76"


def test_repair_totals_finds_the_reading_that_adds_up():
    assert _repair_totals("51.08", "0.60", "51.00") == {"subtotal": "51.00", "freight": "0.00", "invoice_total": "51.00"}
    assert _repair_totals("10.00", "1.00", "99.00") == {}


def test_fit_edges_follows_a_shifted_scan_and_ignores_a_streak():
    expected = [0.05, 0.15, 0.25, 0.95]
    found = [0.06, 0.16, 0.26, 0.45, 0.96]  # shifted right by 0.01, streak at 0.45
    fitted = _fit_edges(expected, found)
    assert [round(x, 3) for x in fitted] == [0.06, 0.16, 0.26, 0.96]


def test_specks_around_the_code_are_dropped():
    from invoice_extract.template import _split_code
    code_re = re.compile(r"^[A-Z0-9]{2,8}$")
    assert _split_code("/AW101 WIDE TOOTH COMB", code_re, []) == ("AW101", "WIDE TOOTH COMB")
    assert _split_code("(AW205. SATIN BONNET", code_re, []) == ("AW205", "SATIN BONNET")
    assert _split_code("3-IN-1 COMB", code_re, []) == (None, "3-IN-1 COMB")
