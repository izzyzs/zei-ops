"""TemplateExtractor: reads invoices whose lines sit in a ruled table.

A template (YAML, kept in each deployment repo) says where the columns are,
what each one holds, and how to find the header and totals. This module holds
no distributor knowledge of its own.

Template keys:

    distributor: Acme Wholesale
    detect: 'ACME WHOLESALE'              # regex on page 1 text, used when no hint is given
    table:
      columns: [quantity, backordered, unit, description, unit_cost, line_total]
      edges: [0.02, 0.13, 0.23, 0.27, 0.72, 0.83, 0.96]   # expected x of each rule, page fractions
      code_pattern: '^[A-Z0-9][A-Z0-9-]{1,11}$'           # first word of the description column
      code_fixups: [{pattern: '^0(?=[0-9])', replace: 'D'}]
      decimals: {unit_cost: 3, line_total: 2}
      skip_lines: ['^ITEM WILL BE AVAILABLE']
    header:
      invoice_number: 'Invoice No:?\\s*([0-9]{5,})'
      invoice_date: {pattern: '([0-9]{1,2}/[0-9]{1,2}/[0-9]{2})', format: '%m/%d/%y'}
    totals:                                # searched from the last page back
      subtotal: 'Sales Amount\\s+([0-9.,]+)'
      freight: 'Freight\\s+([0-9.,]+)'
      invoice_total: '\\bTotal\\s+([0-9.,]+)'
"""

from __future__ import annotations

import re
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

import numpy as np
import yaml

from .base import Document, Extractor, Hints
from .pages import Page, Word, binarize, line_mask, load_pages, ocr_page_text, ocr_words, remove_rules

ROLES = {"quantity", "backordered", "unit", "description", "unit_cost", "line_total", "barcode", "pack_size", "ignore"}
NUMERIC = {"quantity", "backordered", "unit_cost", "line_total", "pack_size", "barcode"}


def load_templates(directory: str | Path) -> list[dict[str, Any]]:
    templates = []
    for path in sorted(Path(directory).glob("*.y*ml")):
        t = yaml.safe_load(path.read_text())
        check_template(t, path.name)
        templates.append(t)
    return templates


def check_template(t: dict[str, Any], where: str = "template") -> None:
    table = t.get("table") or {}
    cols, edges = table.get("columns") or [], table.get("edges") or []
    if not t.get("distributor"):
        raise ValueError(f"{where}: distributor is required")
    if "description" not in cols:
        raise ValueError(f"{where}: table.columns needs a description column")
    if unknown := set(cols) - ROLES:
        raise ValueError(f"{where}: unknown column roles {sorted(unknown)}")
    if len(edges) != len(cols) + 1 or edges != sorted(edges):
        raise ValueError(f"{where}: table.edges must be {len(cols) + 1} increasing page fractions")


class TemplateExtractor(Extractor):
    name = "template"
    version = "1.0.0"

    def __init__(self, templates: list[dict[str, Any]]):
        for t in templates:
            check_template(t)
        self.templates = templates

    def _pick(self, hints: Hints, first_page_text: str) -> dict[str, Any]:
        if hints.distributor:
            for t in self.templates:
                if t["distributor"].lower() == hints.distributor.lower():
                    return t
            raise LookupError(f"No template for distributor {hints.distributor!r}")
        for t in self.templates:
            if t.get("detect") and re.search(t["detect"], first_page_text, re.I):
                return t
        raise LookupError("No template matched this invoice; pass the distributor as a hint")

    def _extract(self, document: Document, hints: Hints):
        pages = load_pages(document.data)
        texts = [_page_text(p) for p in pages]
        t = self._pick(hints, texts[0])
        header = {"distributor": t["distributor"], **_header(t, texts)}
        lines: list[dict[str, Any]] = []
        adjustments: list[dict[str, Any]] = []
        for page in pages:
            page_lines, page_adj = _table_lines(t, page)
            lines.extend(page_lines)
            adjustments.extend(page_adj)
        return header, _settle_with_total(header, lines, adjustments), adjustments


# ---------------------------------------------------------------- header and totals

def _page_text(page: Page) -> str:
    if page.words is not None:
        rows: dict[int, list[Word]] = {}
        for w in page.words:
            rows.setdefault(round(w.yc * 200), []).append(w)
        return "\n".join(" ".join(w.text for w in sorted(r, key=lambda w: w.x0)) for _, r in sorted(rows.items()))
    return ocr_page_text(page.image)


def _search(pattern: str, texts: list[str]) -> str | None:
    for text in texts:
        if m := re.search(pattern, text, re.I | re.S):
            return m.group(1)
    return None


def _header(t: dict[str, Any], texts: list[str]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    spec = t.get("header") or {}
    if p := spec.get("invoice_number"):
        out["invoice_number"] = _search(p, texts[:1])
    if d := spec.get("invoice_date"):
        raw = _search(d["pattern"], texts[:1])
        try:
            out["invoice_date"] = datetime.strptime(raw, d.get("format", "%m/%d/%Y")).date().isoformat() if raw else None
        except ValueError:
            out["invoice_date"] = None
    for key, pattern in (t.get("totals") or {}).items():
        out[key] = _fixed(_search(pattern, list(reversed(texts))), 2)
    if t.get("slashed_zero"):
        out.update(_repair_totals(out.get("subtotal"), out.get("freight"), out.get("invoice_total")))
    return out


def _zero_variants(value: str | None) -> list[Decimal]:
    """The value plus every reading where a 6, 8 or 9 was really a slashed 0."""
    if value is None:
        return []
    spots = [i for i, ch in enumerate(value) if ch in "689"]
    out = []
    for mask in range(1 << min(len(spots), 6)):
        chars = list(value)
        for bit, i in enumerate(spots[:6]):
            if mask >> bit & 1:
                chars[i] = "0"
        out.append((bin(mask).count("1"), Decimal("".join(chars))))
    return [v for _, v in sorted(out, key=lambda x: x[0])]


def _repair_totals(sub: str | None, freight: str | None, total: str | None) -> dict[str, str]:
    """Pick the reading where subtotal + freight = total, changing as few digits as possible."""
    if sub is None or total is None:
        return {}
    best = None
    for s in _zero_variants(sub):
        for f in _zero_variants(freight or "0.00"):
            for tt in _zero_variants(total):
                if s + f == tt:
                    changes = (s != Decimal(sub)) + (f != Decimal(freight or "0")) + (tt != Decimal(total))
                    if best is None or changes < best[0]:
                        best = (changes, s, f, tt)
    if best is None:
        return {}
    _, s, f, tt = best
    return {"subtotal": f"{s:.2f}", "freight": f"{f:.2f}", "invoice_total": f"{tt:.2f}"}


# ---------------------------------------------------------------- numbers

def _fixed(raw: str | None, decimals: int) -> str | None:
    """Read a printed amount with a known number of decimals.

    OCR often swaps '.' and ',' or drops the point, so only the digits are
    trusted and the point is put back where the template says it belongs.
    """
    if raw is None:
        return None
    digits = re.sub(r"[^0-9]", "", raw.translate(str.maketrans({"O": "0", "o": "0", "Ø": "0", "ø": "0", "@": "0", "©": "0"})))
    if not digits:
        return None
    if not decimals:
        return str(Decimal(digits))
    digits = digits.rjust(decimals + 1, "0")
    return str(Decimal(f"{digits[:-decimals]}.{digits[-decimals:]}"))


def _count(raw: str | None) -> int | None:
    if raw is None:
        return None
    raw = raw.translate(str.maketrans({"O": "0", "o": "0", "Q": "0", "@": "0", "©": "0", "®": "0", "Ø": "0", "ø": "0", "l": "1", "I": "1", "|": "1"}))
    digits = re.sub(r"[^0-9]", "", raw)
    return int(digits) if digits else None


def _reconcile(qty: int | None, unit_cost: str | None, line_total: str | None,
               slashed_zero: bool = False) -> tuple[int | None, str | None, str | None, float]:
    """Use quantity x unit cost = line total to confirm a line, or repair one of the three.

    Returns (quantity, unit_cost, line_total, confidence). A repaired line gets
    0.85, so the review sheet still shows it was not read cleanly.
    """
    cent = Decimal("0.01")

    def variants(value: str | None) -> list[Decimal]:
        if value is None:
            return []
        return _zero_variants(value) if slashed_zero else [Decimal(value)]

    qtys = [Decimal(qty)] + ([d for d in _zero_variants(str(qty))[1:]] if slashed_zero and qty is not None else []) if qty is not None else []
    best = None
    for qi, q in enumerate(qtys):
        for ui, u in enumerate(variants(unit_cost)):
            for ti, tt in enumerate(variants(line_total)):
                if abs(q * u - tt) <= cent:
                    changes = (qi > 0) + (ui > 0) + (ti > 0)
                    if best is None or changes < best[0]:
                        best = (changes, q, u, tt)
    if best is not None:
        changes, q, u, tt = best
        return int(q), f"{u}", f"{tt.quantize(cent)}", 1.0 if changes == 0 else 0.85

    total = Decimal(line_total) if line_total is not None else None
    if qty is not None and unit_cost is not None and line_total is not None:
        expected = f"{(qty * Decimal(unit_cost)).quantize(cent)}"
        if expected != "0.00" and line_total.endswith(expected):
            # A stray mark read as an extra leading digit (226.76 for 26.76).
            return qty, unit_cost, expected, 0.85
    if slashed_zero and qty is None and total is not None and total < 1 and Decimal(0) in variants(line_total):
        # Nothing shipped: a lone slashed 0 in the quantity column often reads as nothing.
        return 0, unit_cost, "0.00", 0.85
    if qty == 0 and (total is None or total < 1):
        # Nothing shipped, so the amount is 0.00; OCR often reads .00 as .80 or .90.
        return 0, unit_cost, "0.00", 0.85
    if unit_cost is not None and total is not None and Decimal(unit_cost) > 0:
        u = Decimal(unit_cost)
        nearest = (total / u).to_integral_value()
        if nearest >= 0 and abs(nearest * u - total) <= cent:
            return int(nearest), unit_cost, line_total, 0.85
    if qty and total is not None and (unit_cost is None or Decimal(unit_cost) == 0):
        for tt in variants(line_total):
            price = tt / qty
            if price > 0 and price == price.quantize(cent):
                # No readable price: quantity and amount agree on a whole-cent price.
                return qty, f"{price.quantize(cent)}", f"{tt.quantize(cent)}", 0.85
    if qty and unit_cost is not None and Decimal(unit_cost) > 0 and total is not None:
        # Quantity and price disagree with the amount and nothing repairs it.
        # Keep what was read and flag it; the invoice total check shows which is wrong.
        return qty, unit_cost, line_total, 0.5
    if qty is not None and unit_cost is not None and total is None:
        return qty, unit_cost, f"{(qty * Decimal(unit_cost)).quantize(cent)}", 0.6
    return qty, unit_cost, line_total, 0.5


def _settle_with_total(header: dict[str, Any], lines: list[dict[str, Any]],
                       adjustments: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Use the printed subtotal to settle lines whose quantity x price and amount disagree.

    - If the amounts already add up to the subtotal, the amounts are right, so a
      disagreeing line's price is amount / quantity.
    - If they don't, but using quantity x price for the disagreeing lines makes
      them add up, those amounts were misread.
    Otherwise nothing changes and the lines stay flagged for review.
    """
    if header.get("subtotal") is None:
        return lines
    cent = Decimal("0.01")
    subtotal = Decimal(header["subtotal"]) - sum(
        (Decimal(a["amount"]) for a in adjustments or [] if a.get("amount")), Decimal(0))

    def total(ls):
        return sum((Decimal(l["line_total"]) for l in ls if l["line_total"] is not None), Decimal(0))

    bad = [i for i, l in enumerate(lines)
           if l["quantity"] and l["unit_cost"] and l["line_total"]
           and abs(l["quantity"] * Decimal(l["unit_cost"]) - Decimal(l["line_total"])) > cent]
    if not bad or any(l["line_total"] is None for l in lines):
        return lines
    if abs(total(lines) - subtotal) <= cent:
        out = [dict(l) for l in lines]
        for i in bad:
            price = Decimal(out[i]["line_total"]) / out[i]["quantity"]
            if price == price.quantize(cent):
                out[i].update(unit_cost=f"{price.quantize(cent)}", confidence=0.85)
        return out
    trial = [dict(l) for l in lines]
    for i in bad:
        trial[i]["line_total"] = f"{(trial[i]['quantity'] * Decimal(trial[i]['unit_cost'])).quantize(cent)}"
        trial[i]["confidence"] = 0.85
    return trial if abs(total(trial) - subtotal) <= cent else lines


# ---------------------------------------------------------------- finding the table

def _split_code(text: str, code_re: re.Pattern, fixups: list) -> tuple[str | None, str]:
    """Split the vendor item code off the front of a description cell."""
    first, _, rest = text.partition(" ")
    # Scan specks and rule fragments next to the code read as "/", "(", "!" and so on.
    first = re.sub(r"^[^A-Za-z0-9]+|[^A-Za-z0-9]+$", "", first)
    for pattern, repl in fixups:
        first = pattern.sub(repl, first)
    if code_re.match(first):
        return first, rest.strip()
    return None, text


def _peaks(xs: list[float], gap: float = 0.004) -> list[float]:
    """Merge neighbouring pixel columns of one thick rule into a single x."""
    groups: list[list[float]] = []
    for x in xs:
        if groups and x - groups[-1][-1] <= gap:
            groups[-1].append(x)
        else:
            groups.append([x])
    return [sum(g) / len(g) for g in groups]


def _fit_edges(expected: list[float], found: list[float]) -> list[float]:
    """Map the template's rules onto this page's printed rules.

    The outer rules fix any shift or scale of the scan, then each inner rule
    snaps to a printed one close by. A scanner streak far from every expected
    rule is ignored.
    """
    def near(e: float, tol: float) -> float | None:
        close = [f for f in found if abs(f - e) < tol]
        return min(close, key=lambda f: abs(f - e)) if close else None

    left, right = near(expected[0], 0.03), near(expected[-1], 0.03)
    if left is not None and right is not None:
        a = (right - left) / (expected[-1] - expected[0])
        expected = [left + (e - expected[0]) * a for e in expected]
    elif left is not None or right is not None:
        shift = (left - expected[0]) if left is not None else (right - expected[-1])
        expected = [e + shift for e in expected]
    return [near(e, 0.01) or e for e in expected]


def _table_box(t: dict[str, Any], page: Page) -> tuple[float, float, list[float]]:
    """Top and bottom of the table body, and the column rules, in page fractions."""
    expected = [float(e) for e in t["table"]["edges"]]
    top, bottom = t["table"].get("body", [0.0, 1.0])
    if page.image is None:
        return top, bottom, expected
    ink = binarize(page.image)
    h, w = ink.shape
    fill = ink.mean(axis=1) / 255
    # Thin rules are dark too, so the heading band is the first dark run at
    # least 1% of the page tall. The body starts under it.
    band_end, run = None, 0
    for y in range(h):
        run = run + 1 if fill[y] > 0.45 else 0
        if run >= max(8, h // 100):
            band_end = y
            while band_end + 1 < h and fill[band_end + 1] > 0.45:
                band_end += 1
            break
    if band_end is not None:
        top = (band_end + 2) / h
        rules = line_mask(ink, w // 3, False).mean(axis=1) / 255
        below = np.where((rules > 0.3) & (np.arange(h) > band_end + 10))[0]
        if len(below):
            bottom = below[0] / h
    y0, y1 = int(top * h), int(bottom * h)
    if y1 - y0 > 50:
        vert = line_mask(ink[y0:y1], max(20, (y1 - y0) // 12), True).mean(axis=0) / 255
        expected = _fit_edges(expected, _peaks([x / w for x in np.where(vert > 0.2)[0]]))
    return top, bottom, expected


def _column_words(page: Page, role: str, x0: float, x1: float, top: float, bottom: float) -> list[Word]:
    if page.words is not None:
        return [w for w in page.words if x0 <= (w.x0 + w.x1) / 2 < x1 and top <= w.yc < bottom]
    h, w = page.image.shape
    # Stay a few pixels inside the rules: a digit touching a rule is otherwise lost.
    inset = max(2, w // 600)
    X0, X1, Y0, Y1 = int(x0 * w) + inset, int(x1 * w) - inset, int(top * h), int(bottom * h)
    if X1 - X0 < 5 or Y1 - Y0 < 5:
        return []
    crop = remove_rules(page.image[Y0:Y1, X0:X1])
    # No character whitelist: it makes Tesseract drop digits it is unsure of.
    # Numbers are cleaned when parsed.
    if role in ("quantity", "backordered", "pack_size"):
        return ocr_words(crop, offset=(X0, Y0), page_size=(w, h), scale=3.0, smooth=True)
    return ocr_words(crop, offset=(X0, Y0), page_size=(w, h), scale=2.0)


def _rows(words: list[Word]) -> list[list[Word]]:
    """Group words into text rows.

    Leftover bits of ruling (tall '|' marks) would bridge two rows, so words
    with no letter or digit, or much taller than the text, are dropped first.
    """
    words = [w for w in words if re.search(r"[A-Za-z0-9]", w.text)]
    if not words:
        return []
    heights = sorted(w.y1 - w.y0 for w in words)
    line_h = heights[len(heights) // 2]
    words = [w for w in words if (w.y1 - w.y0) <= 2.2 * line_h]
    rows: list[list[Word]] = []
    for word in sorted(words, key=lambda w: (w.yc, w.x0)):
        if rows and abs(word.yc - sum(x.yc for x in rows[-1]) / len(rows[-1])) <= 0.55 * line_h:
            rows[-1].append(word)
        else:
            rows.append([word])
    return [sorted(r, key=lambda w: w.x0) for r in rows]


def _table_lines(t: dict[str, Any], page: Page) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    table = t["table"]
    top, bottom, edges = _table_box(t, page)
    columns = {role: (edges[i], edges[i + 1]) for i, role in enumerate(table["columns"])}
    desc_rows = _rows(_column_words(page, "description", *columns["description"], top, bottom))
    other_rows: dict[str, list[list[Word]]] = {}
    for role, (x0, x1) in columns.items():
        if role not in ("description", "ignore", "unit"):
            words = _column_words(page, role, x0, x1, top, bottom)
            other_rows[role] = _rows([w for w in words if re.search(r"[0-9OoQ@©®Øø]", w.text)])

    code_re = re.compile(table.get("code_pattern", r"^[A-Z0-9][A-Z0-9-]{1,11}$"))
    fixups = [(re.compile(f["pattern"]), f["replace"]) for f in table.get("code_fixups", [])]
    skips = [re.compile(p, re.I) for p in table.get("skip_lines", [])]
    decimals = table.get("decimals", {})

    def cell(role: str, row: list[Word]) -> tuple[str | None, list[Word]]:
        """The text in another column on the same line as `row`."""
        if role not in columns:
            return None, []
        y0, y1 = min(w.y0 for w in row), max(w.y1 for w in row)
        mid, half = (y0 + y1) / 2, (y1 - y0) / 2
        hits = [r for r in other_rows.get(role, []) if abs(sum(w.yc for w in r) / len(r) - mid) <= half]
        if not hits:
            return None, []
        best = min(hits, key=lambda r: abs(sum(w.yc for w in r) / len(r) - mid))
        return "".join(w.text for w in best), best

    lines: list[dict[str, Any]] = []
    adjustments: list[dict[str, Any]] = []
    for row in desc_rows:
        row = [w for w in row if re.search(r"[A-Za-z0-9]", w.text)]
        if not row:
            continue
        text = " ".join(w.text for w in row).strip()
        if any(s.search(text) for s in skips):
            continue
        qty_raw, qty_words = cell("quantity", row)
        price_raw, price_words = cell("unit_cost", row)
        if not (qty_raw or price_raw):
            amount_raw, amount_words = cell("line_total", row)
            if amount_raw and re.search(r"[0-9]\s*-$", amount_raw.strip()):
                # An amount with a trailing minus and no quantity: an invoice-level
                # discount such as "Off Inv - Discretionary 242.55-".
                amount = _fixed(amount_raw, decimals.get("line_total", 2))
                boxes = row + amount_words
                adjustments.append({
                    "description": text,
                    "amount": f"-{amount}" if amount else None,
                    "confidence": 0.9 if amount else 0.3,
                    "source": {"page": page.number, "bbox": _bbox(boxes)},
                })
                continue
            if lines and text:
                lines[-1]["description"] = f"{lines[-1]['description']} {text}".strip()
            continue
        code, description = _split_code(text, code_re, fixups)

        total_raw, total_words = cell("line_total", row)
        bo_raw, _ = cell("backordered", row)
        barcode_raw, _ = cell("barcode", row)
        pack_raw, _ = cell("pack_size", row)

        unit_cost = _fixed(price_raw, decimals.get("unit_cost", 2))
        if unit_cost is not None and (keep := table.get("unit_cost_precision")) is not None:
            # Prices printed with more decimals than they really have: drop the
            # extra digits, which OCR misreads most (a slashed 0 read as 6, 8 or 9).
            unit_cost = str(Decimal(unit_cost).quantize(Decimal(1).scaleb(-keep), rounding="ROUND_DOWN"))
        line_total = _fixed(total_raw, decimals.get("line_total", 2))
        qty, unit_cost, line_total, confidence = _reconcile(_count(qty_raw), unit_cost, line_total, bool(t.get("slashed_zero")))
        if not code:
            confidence = min(confidence, 0.5)
        pack = _count(pack_raw)
        barcode = re.sub(r"[^0-9]", "", barcode_raw or "") or None

        boxes = row + qty_words + price_words + total_words
        lines.append({
            "vendor_item_id": code,
            "barcode": barcode,
            "description": description,
            "quantity": qty,
            "backordered": _count(bo_raw),
            "pack_size": pack if pack and pack >= 1 else table.get("pack_size_default", 1),
            "unit_cost": unit_cost,
            "line_total": line_total,
            "confidence": confidence,
            "source": {"page": page.number, "bbox": _bbox(boxes)},
        })
    return lines, adjustments


def _bbox(words: list[Word]) -> list[float]:
    return [round(max(0.0, min(w.x0 for w in words)), 4), round(max(0.0, min(w.y0 for w in words)), 4),
            round(min(1.0, max(w.x1 for w in words)), 4), round(min(1.0, max(w.y1 for w in words)), 4)]
