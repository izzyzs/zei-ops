"""Build synthetic invoices for tests. No real store, distributor or invoice data.

`ruled_invoice_scan` draws a ruled-table invoice for "Acme Wholesale" with
PyMuPDF, rasterises it to a 1-bit image like a fax scan, and wraps that image
in a PDF with no text layer, so the OCR path is what gets tested.
"""

from __future__ import annotations

import pymupdf

ACME_TEMPLATE = {
    "distributor": "Acme Wholesale",
    "detect": "ACME WHOLESALE",
    "table": {
        "columns": ["quantity", "backordered", "unit", "description", "unit_cost", "line_total"],
        "edges": [0.05, 0.15, 0.25, 0.30, 0.72, 0.83, 0.95],
        "code_pattern": "^[A-Z]{1,3}[0-9]{2,5}[A-Z]?$",
        "decimals": {"unit_cost": 3, "line_total": 2},
        "skip_lines": ["BACKORDER ETA"],
    },
    "header": {
        "invoice_number": r"Invoice No:?\s*([0-9]{5,})",
        "invoice_date": {"pattern": r"([0-9]{1,2}/[0-9]{2}/[0-9]{2})", "format": "%m/%d/%y"},
    },
    "totals": {
        "subtotal": r"Sales Amount\s+([0-9.,]+)",
        "freight": r"Freight\s+([0-9.,]+)",
        "invoice_total": r"\bTotal\s+([0-9.,]+)",
    },
}

LINES = [
    # code, description, shipped, backordered, unit price, amount
    ("AW101", "WIDE TOOTH COMB BLACK", 12, 0, "1.250", "15.00"),
    ("AW205", "SATIN BONNET LARGE", 6, 0, "2.970", "17.82"),
    ("AW310C", "SNAP CLIPS 12PK", 24, 0, "0.840", "20.16"),
    ("AW412", "BOAR BRISTLE BRUSH", 0, 6, "3.590", ".00"),
    ("AW518", "SPRAY BOTTLE 8OZ", 10, 2, "1.400", "14.00"),
]
LINES_TOTAL = "66.98"
SUBTOTAL = "60.18"  # printed after the off-invoice discount, as real invoices do
DISCOUNT = "6.80"
FREIGHT = "5.00"
TOTAL = "65.18"


def _draw(page: pymupdf.Page, lines, discount: str | None, subtotal: str, total: str) -> None:
    W, H = page.rect.width, page.rect.height
    page.insert_text((40, 60), "ACME WHOLESALE", fontsize=22, fontname="hebo")
    page.insert_text((400, 60), "INVOICE", fontsize=16, fontname="hebo")
    page.insert_text((380, 90), "Invoice No: 2045501", fontsize=11, fontname="helv")
    page.insert_text((40, 150), "Invoice Date", fontsize=8, fontname="helv")
    page.insert_text((40, 165), "3/14/26", fontsize=11, fontname="helv")
    edges = ACME_TEMPLATE["table"]["edges"]
    xs = [e * W for e in edges]
    top, band, bottom = 190, 214, 560
    page.draw_rect(pymupdf.Rect(xs[0], top, xs[-1], band), color=(0, 0, 0), fill=(0, 0, 0))
    for x, label in zip(xs, ["Shipped", "B/O", "UM", "Description", "Unit Price", "Amount"]):
        page.insert_text((x + 4, top + 15), label, fontsize=8, fontname="hebo", color=(1, 1, 1))
    page.draw_rect(pymupdf.Rect(xs[0], top, xs[-1], bottom), color=(0, 0, 0), width=1)
    for x in xs[1:-1]:
        page.draw_line((x, band), (x, bottom), color=(0, 0, 0), width=0.8)
    y = band + 18
    mono = "cour"
    for code, desc, q, bo, price, amount in lines:
        page.insert_text((xs[1] - 30, y), f"{q:>3}", fontsize=10, fontname=mono)
        page.insert_text((xs[2] - 30, y), f"{bo:>3}", fontsize=10, fontname=mono)
        page.insert_text((xs[2] + 4, y), "EA", fontsize=10, fontname="helv")
        page.insert_text((xs[3] + 4, y), f"{code} {desc}", fontsize=10, fontname="helv")
        page.insert_text((xs[5] - 6 - 6.0 * len(price), y), price, fontsize=10, fontname=mono)
        page.insert_text((xs[6] - 6 - 6.0 * len(amount), y), amount, fontsize=10, fontname=mono)
        y += 15
        if bo and not q:
            page.insert_text((xs[3] + 14, y), "BACKORDER ETA 4/01/26", fontsize=10, fontname="helv")
            y += 15
    if discount:
        page.insert_text((xs[3] + 14, y + 6), "Off Invoice Discount", fontsize=10, fontname="helv")
        text = f"{discount}-"
        page.insert_text((xs[6] - 6 - 6.0 * len(text), y + 6), text, fontsize=10, fontname=mono)
    page.insert_text((360, 600), "Sales Amount", fontsize=11, fontname="hebo")
    page.insert_text((480, 600), subtotal, fontsize=11, fontname=mono)
    page.insert_text((360, 620), "Freight", fontsize=11, fontname="hebo")
    page.insert_text((480, 620), FREIGHT, fontsize=11, fontname=mono)
    page.insert_text((360, 650), "Total", fontsize=14, fontname="hebo")
    page.insert_text((470, 650), total, fontsize=14, fontname="cobo")


def ruled_invoice_scan(lines=LINES, discount: str | None = DISCOUNT, subtotal: str = SUBTOTAL,
                       total: str = TOTAL, dpi: int = 200) -> bytes:
    """A one-page scanned invoice: a PDF holding only a 1-bit image."""
    src = pymupdf.open()
    _draw(src.new_page(width=612, height=792), lines, discount, subtotal, total)
    pix = src[0].get_pixmap(dpi=dpi, colorspace=pymupdf.csGRAY)
    # Threshold to pure black and white, like a fax scan.
    samples = bytes(0 if b < 160 else 255 for b in pix.samples)
    bw = pymupdf.Pixmap(pymupdf.csGRAY, pix.width, pix.height, samples, False)
    out = pymupdf.open()
    page = out.new_page(width=612, height=792)
    page.insert_image(page.rect, pixmap=bw)
    return out.tobytes()


def blank_pdf() -> bytes:
    doc = pymupdf.open()
    doc.new_page(width=612, height=792)
    return doc.tobytes()
