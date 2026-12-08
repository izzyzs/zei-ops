from __future__ import annotations

import pytest
import yaml

from invoice_extract.base import Document, Extractor, Hints
from invoice_extract.config import build_extractor, load_extractor, register
from synthetic import ACME_TEMPLATE


class Canned(Extractor):
    """Stands in for another implementation, such as a vision model."""

    version = "1"

    def __init__(self, name: str, cost: float = 0.0):
        self.name = name
        self._cost = cost

    def cost_usd(self) -> float:
        return self._cost

    def _extract(self, document, hints):
        return {"invoice_number": self.name}, []


register("canned", lambda spec, base: Canned(spec["label"], spec.get("cost", 0.0)))


def test_one_extractor_needs_no_routing():
    ex = build_extractor({"extractors": {"a": {"type": "canned", "label": "a"}}})
    assert ex.extract(Document(b"x"))["extractor"]["name"] == "a"


def test_distributors_can_use_a_different_implementation_by_config_alone():
    ex = build_extractor({
        "default": "free",
        "extractors": {"free": {"type": "canned", "label": "free"}, "ai": {"type": "canned", "label": "ai", "cost": 0.04}},
        "distributors": {"Acme Wholesale": "ai"},
    })
    acme = ex.extract(Document(b"x"), Hints(distributor="acme wholesale"))
    other = ex.extract(Document(b"x"), Hints(distributor="Northside Distributors"))
    assert (acme["extractor"]["name"], acme["extractor"]["cost_usd"]) == ("ai", 0.04)
    assert other["extractor"]["name"] == "free"
    assert ex.extract(Document(b"x"))["extractor"]["name"] == "free"  # no hint: default


def test_every_route_still_returns_a_valid_result_shape():
    ex = build_extractor({"extractors": {"a": {"type": "canned", "label": "a"}}, "distributors": {"Acme": "a"}})
    result = ex.extract(Document(b"x"), Hints(distributor="Acme"))
    assert set(result) == {"schema_version", "header", "lines", "adjustments", "checks", "extractor", "errors"}


@pytest.mark.parametrize(
    "config, message",
    [
        ({}, "no extractors"),
        ({"extractors": {"a": {"type": "nope"}}}, "Unknown extractor type"),
        ({"default": "b", "extractors": {"a": {"type": "canned", "label": "a"}}}, "'b'"),
        ({"extractors": {"a": {"type": "canned", "label": "a"}}, "distributors": {"Acme": "zz"}}, "distributors.Acme"),
    ],
)
def test_bad_config_is_refused_with_a_clear_reason(config, message):
    with pytest.raises(ValueError, match=message):
        build_extractor(config)


def test_template_type_loads_templates_next_to_the_config(tmp_path):
    (tmp_path / "templates").mkdir()
    (tmp_path / "templates" / "acme.yaml").write_text(yaml.safe_dump(ACME_TEMPLATE))
    (tmp_path / "extract.yaml").write_text(yaml.safe_dump({"extractors": {"t": {"type": "template", "templates_dir": "templates"}}}))
    ex = load_extractor(tmp_path / "extract.yaml")
    assert ex.name == "template"
    assert ex.templates[0]["distributor"] == ACME_TEMPLATE["distributor"]
