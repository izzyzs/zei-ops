"""VisionModelExtractor without the network: a fake client stands in for the API."""

from __future__ import annotations

import json
from types import SimpleNamespace

from invoice_extract.base import Document, Hints, validate
from invoice_extract.config import build_extractor
from invoice_extract.vision import OUTPUT_SCHEMA, VisionModelExtractor, money

READING = {
    "header": {"distributor": "Acme Wholesale", "invoice_number": "A-1001", "invoice_date": "2026-03-02",
               "subtotal": "$1,036.00", "freight": "0", "invoice_total": "1036.00"},
    "lines": [
        {"vendor_item_id": "AC-12", "barcode": None, "description": "Wide tooth comb", "quantity": 24,
         "backordered": 0, "pack_size": 1, "unit_cost": "1.020", "line_total": "24.48", "page": 1, "confidence": 0.97},
        {"vendor_item_id": "AC-40", "barcode": "012345678905", "description": "Edge brush", "quantity": 0,
         "backordered": 6, "pack_size": None, "unit_cost": "2.5", "line_total": "0", "page": 2, "confidence": 1.3},
        {"vendor_item_id": "AC-77", "barcode": None, "description": "Clipper set", "quantity": 1000,
         "backordered": 0, "pack_size": 1, "unit_cost": "1.0115", "line_total": "1011.52", "page": 2, "confidence": 0.9},
    ],
    "adjustments": [],
}


class FakeStream:
    def __init__(self, message):
        self.message = message

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def get_final_message(self):
        return self.message


class FakeClient:
    def __init__(self, reading=READING, stop_reason="end_turn"):
        self.calls = []
        msg = SimpleNamespace(
            content=[SimpleNamespace(type="thinking", thinking="..."), SimpleNamespace(type="text", text=json.dumps(reading))],
            usage=SimpleNamespace(input_tokens=10_000, output_tokens=4_000),
            stop_reason=stop_reason,
        )
        self.messages = SimpleNamespace(stream=lambda **kw: (self.calls.append(kw), FakeStream(msg))[1])


def extractor(client, **kw):
    return VisionModelExtractor("claude-sonnet-5-5", price_per_mtok={"input": 2.0, "output": 10.0}, client=client, **kw)


def test_reading_becomes_a_valid_result_with_shared_checks():
    result = extractor(FakeClient()).extract(Document(b"%PDF-1.4", "a.pdf"))
    validate(result)
    assert result["errors"] == []
    assert result["header"]["subtotal"] == "1036.00"
    assert result["header"]["freight"] == "0.00"
    assert [l["unit_cost"] for l in result["lines"]] == ["1.020", "2.50", "1.0115"]
    assert result["lines"][1]["pack_size"] is None and result["lines"][1]["confidence"] == 1.0
    assert result["lines"][1]["source"] == {"page": 2, "bbox": [0.0, 0.0, 1.0, 1.0]}
    assert result["checks"]["total_matches"] is True


def test_cost_comes_from_usage_and_config_prices():
    result = extractor(FakeClient()).extract(Document(b"%PDF-1.4", "a.pdf"))
    assert result["extractor"]["cost_usd"] == 0.06  # 10k in x $2 + 4k out x $10, per million
    assert result["extractor"]["name"] == "vision:claude-sonnet-5-5"


def test_request_sends_the_pdf_schema_effort_and_notes():
    client = FakeClient()
    extractor(client, effort="low", instructions="Zeros may print slashed.").extract(
        Document(b"%PDF-1.4", "a.pdf"), Hints(distributor="Acme Wholesale"))
    call = client.calls[0]
    doc, text = call["messages"][0]["content"]
    assert doc["type"] == "document" and doc["source"]["media_type"] == "application/pdf"
    assert call["output_config"] == {"format": {"type": "json_schema", "schema": OUTPUT_SCHEMA}, "effort": "low"}
    assert "Acme Wholesale" in text["text"] and "Zeros may print slashed." in text["text"]


def test_images_are_sent_as_images():
    client = FakeClient()
    extractor(client).extract(Document(b"\x89PNG", "scan.png"))
    assert client.calls[0]["messages"][0]["content"][0]["type"] == "image"


def test_failures_become_error_results_not_crashes():  # E1
    for client in (FakeClient(stop_reason="max_tokens"), FakeClient(stop_reason="refusal")):
        result = extractor(client).extract(Document(b"%PDF-1.4", "a.pdf"))
        validate(result)
        assert result["lines"] == [] and result["errors"]
    result = extractor(FakeClient()).extract(Document(b"x", "a.docx"))
    assert "Unsupported file type" in result["errors"][0]


def test_config_builds_a_vision_extractor(tmp_path):
    (tmp_path / "notes.md").write_text("Item codes start with AC-.")
    ex = build_extractor({"extractors": {"sonnet": {"type": "vision", "model": "claude-sonnet-5-5",
                                                    "instructions": "notes.md"}}}, tmp_path)
    assert isinstance(ex, VisionModelExtractor) and ex.instructions == "Item codes start with AC-."


def test_money_keeps_printed_decimals_within_schema_limits():
    assert money("1.020") == "1.020"
    assert money("3") == "3.00"
    assert money("-242.55") == "-242.55"
    assert money("0.123456") == "0.1235"
    assert money("n/a") is None
