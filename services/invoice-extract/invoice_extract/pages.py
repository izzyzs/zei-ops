"""Turn a document into page images or page words, and read scanned pages with Tesseract.

Free tools only: PyMuPDF for PDFs, OpenCV for cleaning and finding the table's
printed rules, and the Tesseract command line for OCR.
"""

from __future__ import annotations

import csv
import io
import shutil
import subprocess
from dataclasses import dataclass

import cv2
import numpy as np
import pymupdf


@dataclass
class Word:
    text: str
    x0: float  # fractions of the page, top left origin
    y0: float
    x1: float
    y1: float
    conf: float = 1.0

    @property
    def yc(self) -> float:
        return (self.y0 + self.y1) / 2


@dataclass
class Page:
    number: int
    image: np.ndarray | None  # grayscale, white paper; None for a PDF page read from its text layer
    words: list[Word] | None  # text layer words, when the PDF has one


def load_pages(data: bytes) -> list[Page]:
    """Open a PDF or an image. Raises ValueError for anything unreadable."""
    if data[:5] == b"%PDF-":
        try:
            doc = pymupdf.open(stream=data, filetype="pdf")
        except Exception as exc:
            raise ValueError(f"Unreadable PDF: {exc}") from exc
        if doc.page_count == 0:
            raise ValueError("PDF has no pages")
        return [_pdf_page(doc, page, i + 1) for i, page in enumerate(doc)]
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_GRAYSCALE)
    if image is None:
        raise ValueError("Not a PDF or a readable image")
    return [Page(1, deskew(image), None)]


def _pdf_page(doc: pymupdf.Document, page: pymupdf.Page, number: int) -> Page:
    w, h = page.rect.width, page.rect.height
    words = [
        Word(t, x0 / w, y0 / h, x1 / w, y1 / h)
        for x0, y0, x1, y1, t, *_ in page.get_text("words")
        if t.strip()
    ]
    if len(words) >= 20:
        return Page(number, None, words)
    images = page.get_images(full=True)
    if len(images) == 1:
        # A scan: use the stored image as is, so nothing is resampled.
        pix = pymupdf.Pixmap(doc, images[0][0])
        if pix.n - pix.alpha > 1 or pix.alpha:
            pix = pymupdf.Pixmap(pymupdf.csGRAY, pix)
        img = np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width).copy()
        if img.mean() < 128:  # some scanners store 1-bit images inverted
            img = 255 - img
        return Page(number, deskew(img), None)
    pix = page.get_pixmap(dpi=300, colorspace=pymupdf.csGRAY)
    img = np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width).copy()
    return Page(number, deskew(img), None)


def deskew(img: np.ndarray, max_degrees: float = 3.0) -> np.ndarray:
    """Straighten a slightly rotated scan so table rules run level.

    Tries small angles on a reduced copy and keeps the one whose row sums are
    most uneven, which is when text lines and rules sit flat.
    """
    small = cv2.resize(img, None, fx=0.25, fy=0.25, interpolation=cv2.INTER_AREA)
    ink = binarize(small).astype(np.float32)
    h, w = ink.shape
    centre = (w / 2, h / 2)
    best, best_score = 0.0, -1.0
    for angle in np.arange(-max_degrees, max_degrees + 0.001, 0.1):
        m = cv2.getRotationMatrix2D(centre, float(angle), 1.0)
        rows = cv2.warpAffine(ink, m, (w, h)).sum(axis=1)
        score = float(np.var(rows))
        if score > best_score:
            best, best_score = float(angle), score
    if abs(best) < 0.05:
        return img
    H, W = img.shape
    m = cv2.getRotationMatrix2D((W / 2, H / 2), best, 1.0)
    return cv2.warpAffine(img, m, (W, H), flags=cv2.INTER_LINEAR, borderValue=255)


def binarize(img: np.ndarray) -> np.ndarray:
    """Ink as 255 on 0."""
    return cv2.threshold(img, 0, 255, cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU)[1]


def line_mask(ink: np.ndarray, length: int, vertical: bool) -> np.ndarray:
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (1, length) if vertical else (length, 1))
    return cv2.morphologyEx(ink, cv2.MORPH_OPEN, kernel)


def remove_rules(img: np.ndarray) -> np.ndarray:
    """White out long printed rules (and scanner streaks) so OCR sees only text."""
    ink = binarize(img)
    h, w = ink.shape
    rules = line_mask(ink, max(40, h // 12), True) | line_mask(ink, max(40, w // 8), False)
    out = img.copy()
    out[rules > 0] = 255
    return out


def tesseract_available() -> bool:
    return shutil.which("tesseract") is not None


def ocr_words(img: np.ndarray, *, offset: tuple[int, int], page_size: tuple[int, int],
              scale: float = 2.0, whitelist: str | None = None, psm: int = 6,
              smooth: bool = False) -> list[Word]:
    """OCR one region. Returns words in page fractions, grouped later by the caller.

    `smooth` enlarges pixel by pixel and then blurs, which reads thin 1-bit
    digits (and slashed zeros) better than a plain cubic resize.
    """
    pad = 20
    region = cv2.copyMakeBorder(img, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=255)
    if smooth:
        region = cv2.GaussianBlur(cv2.resize(region, None, fx=scale, fy=scale, interpolation=cv2.INTER_NEAREST), (5, 5), 0)
    elif scale != 1:
        region = cv2.resize(region, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    ok, buf = cv2.imencode(".png", region)
    if not ok:
        return []
    cmd = ["tesseract", "stdin", "stdout", "--psm", str(psm), "-c", "preserve_interword_spaces=1"]
    if whitelist:
        cmd += ["-c", f"tessedit_char_whitelist={whitelist}"]
    cmd += ["tsv"]
    proc = subprocess.run(cmd, input=buf.tobytes(), capture_output=True, timeout=120)
    if proc.returncode != 0:
        raise RuntimeError(f"tesseract failed: {proc.stderr.decode(errors='replace')[:200]}")
    ox, oy = offset
    pw, ph = page_size
    words = []
    for row in csv.DictReader(io.StringIO(proc.stdout.decode(errors="replace")), delimiter="\t", quoting=csv.QUOTE_NONE):
        text = (row.get("text") or "").strip()
        if not text or row.get("level") != "5":
            continue
        x = int(row["left"]) / scale - pad
        y = int(row["top"]) / scale - pad
        w = int(row["width"]) / scale
        h = int(row["height"]) / scale
        words.append(Word(text, (ox + x) / pw, (oy + y) / ph, (ox + x + w) / pw, (oy + y + h) / ph,
                          max(0.0, float(row.get("conf", 0))) / 100))
    return words


def ocr_page_text(img: np.ndarray) -> str:
    """Plain OCR text of a whole page, for header and totals patterns."""
    ok, buf = cv2.imencode(".png", remove_rules(img))
    proc = subprocess.run(["tesseract", "stdin", "stdout", "--psm", "6"], input=buf.tobytes(),
                          capture_output=True, timeout=120)
    if proc.returncode != 0:
        raise RuntimeError(f"tesseract failed: {proc.stderr.decode(errors='replace')[:200]}")
    return proc.stdout.decode(errors="replace")
