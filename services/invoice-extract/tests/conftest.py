import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))

from invoice_extract.pages import tesseract_available  # noqa: E402


@pytest.fixture(scope="session")
def tesseract():
    if not tesseract_available():
        pytest.fail("Tesseract is required for the extractor tests (apt-get install tesseract-ocr)")
