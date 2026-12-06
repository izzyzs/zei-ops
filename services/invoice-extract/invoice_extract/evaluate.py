"""Score an extractor against a folder of hand-checked invoices.

    python -m invoice_extract.evaluate --templates path/to/templates path/to/cases

Each case is `<name>.pdf` (or an image) next to `<name>.expected.json`, which
holds the hand-checked `header` and `lines`. Real invoices stay in the
deployment repo; this repo only ships the scorer and synthetic samples.

A line counts as exact when its vendor item ID, quantity, unit cost and line
total all match. Lines are paired by item ID in order, so one missed line
doesn't push every later line out of step.
"""

from __future__ import annotations

import argparse
import difflib
import json
import sys
import time
from decimal import Decimal
from pathlib import Path
from typing import Any

from .base import Document, Extractor
from .template import TemplateExtractor, load_templates


def _key(line: dict[str, Any], cents: bool) -> tuple:
    cost = line.get("unit_cost")
    if cost is not None and cents:
        cost = str(Decimal(cost).quantize(Decimal("0.01")))
    elif cost is not None:
        cost = str(Decimal(cost).normalize())
    total = line.get("line_total")
    return (line.get("vendor_item_id"), line.get("quantity"), cost,
            None if total is None else str(Decimal(total).quantize(Decimal("0.01"))))


def score_case(result: dict[str, Any], expected: dict[str, Any], cents: bool = True) -> dict[str, Any]:
    got = [_key(l, cents) for l in result["lines"]]
    want = [_key(l, cents) for l in expected["lines"]]
    matcher = difflib.SequenceMatcher(a=[g[0] for g in got], b=[w[0] for w in want], autojunk=False)
    exact, problems = 0, []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            for g, w in zip(got[i1:i2], want[j1:j2]):
                if g == w:
                    exact += 1
                else:
                    problems.append({"got": g, "want": w})
        else:
            problems.append({"got": got[i1:i2], "want": want[j1:j2]})
    header_ok = all(
        result["header"].get(k) == expected["header"].get(k)
        for k in ("invoice_number", "invoice_date", "subtotal", "invoice_total")
        if k in expected["header"]
    )
    return {
        "lines_expected": len(want),
        "lines_found": len(got),
        "lines_exact": exact,
        "header_ok": header_ok,
        "total_check_passed": bool(result["checks"]["total_matches"]),
        "problems": problems,
    }


def evaluate(extractor: Extractor, cases: Path, cents: bool = True) -> dict[str, Any]:
    report: dict[str, Any] = {"extractor": None, "cases": {}}
    for expected_path in sorted(cases.glob("*.expected.json")):
        name = expected_path.name.removesuffix(".expected.json")
        doc = next((p for p in cases.iterdir() if p.stem == name and not p.name.endswith(".json")), None)
        if doc is None:
            continue
        expected = json.loads(expected_path.read_text())
        start = time.perf_counter()
        result = extractor.extract(Document(doc.read_bytes(), doc.name))
        case = score_case(result, expected, cents)
        case["seconds"] = round(time.perf_counter() - start, 2)
        case["cost_usd"] = result["extractor"]["cost_usd"]
        report["extractor"] = result["extractor"]
        report["cases"][name] = case
    cs = report["cases"].values()
    total = sum(c["lines_expected"] for c in cs)
    report["summary"] = {
        "invoices": len(report["cases"]),
        "line_accuracy": round(sum(c["lines_exact"] for c in cs) / total, 4) if total else None,
        "total_check_pass_rate": round(sum(c["total_check_passed"] for c in cs) / len(cs), 4) if cs else None,
        "header_accuracy": round(sum(c["header_ok"] for c in cs) / len(cs), 4) if cs else None,
        "seconds_per_invoice": round(sum(c["seconds"] for c in cs) / len(cs), 2) if cs else None,
        "cost_usd_per_invoice": round(sum(c["cost_usd"] for c in cs) / len(cs), 4) if cs else None,
    }
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("cases", type=Path, help="folder of <name>.pdf + <name>.expected.json")
    parser.add_argument("--templates", type=Path, required=True, help="folder of template YAML files")
    parser.add_argument("--exact-cost", action="store_true", help="compare unit cost to every printed decimal")
    parser.add_argument("--json", action="store_true", help="print the full report as JSON")
    args = parser.parse_args(argv)
    report = evaluate(TemplateExtractor(load_templates(args.templates)), args.cases, cents=not args.exact_cost)
    if args.json:
        print(json.dumps(report, indent=1, default=str))
    else:
        for name, c in report["cases"].items():
            print(f"{name}: {c['lines_exact']}/{c['lines_expected']} lines exact, "
                  f"total check {'passed' if c['total_check_passed'] else 'FAILED'}, {c['seconds']}s")
            for p in c["problems"]:
                print(f"    got {p['got']}  want {p['want']}")
        print("summary:", json.dumps(report["summary"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
