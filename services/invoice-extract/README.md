# invoice-extract

Reads supplier invoices into one `ExtractionResult` (see `schema/extraction-result.schema.json`), whichever extractor ran. The template reader uses free tools only: PyMuPDF opens PDFs, OpenCV straightens scans and finds the table's printed rules, and the Tesseract command line reads the text. The vision reader sends the invoice to a Claude model and is paid per page.

## Extractors

| Name | What it does |
| --- | --- |
| `TemplateExtractor` | For ruled-table invoices. A YAML template per distributor says where the columns are and how to find the header and totals. PDFs with a text layer are read directly; scans are read column by column with Tesseract. |
| `VisionModelExtractor` | Sends the whole PDF (or one image) to a Claude model and asks for the header, lines and adjustments in a fixed JSON shape. Model, effort, prices and optional per-distributor notes come from config. Lines carry their page but no position on it. Used to measure AI reading against the template reader, as an accuracy check on the app server's own AI reading. |

Every extractor subclasses `Extractor` and implements `_extract`. The base class adds the extractor name and cost, computes `checks` with shared code, turns any failure into an empty result with an error, and validates the result against the schema.

## Templates

Templates are deployment config and live in each store's private repo, never here. The keys are documented at the top of `invoice_extract/template.py`. The ones that matter most:

- `table.columns` and `table.edges`: the column roles and where each printed rule sits, as page-width fractions. Each scan's real rules are found and the template's are fitted to them, so a shifted or slightly scaled scan still lines up.
- `table.code_fixups`: regex fixes for item codes OCR gets wrong in a known way.
- `slashed_zero`: the distributor prints 0 with a slash, which OCR reads as 6, 8 or 9. Turns on repairs that use quantity × price = amount and the printed totals.

## Repairs

Each line is checked with quantity × unit cost = amount. A line that fails is repaired only when the other two numbers agree on one answer, or when the printed subtotal settles it. A repaired line gets confidence 0.85 and an unsettled one 0.5, so the review sheet highlights both. Nothing is written anywhere until a person reviews the sheet.

## Run

```sh
apt-get install tesseract-ocr        # or: brew install tesseract
pip install -e '.[test]'
pytest
python -m invoice_extract.evaluate --templates <deployment>/extract-templates <deployment>/extract-tests/<distributor>
```

To score a model, install the extra, set `ANTHROPIC_API_KEY` in the environment (never in a file in the repo), and name an extractor from the deployment's config. `--save` keeps each result so a paid run is never lost:

```sh
pip install -e '.[ai]'
python -m invoice_extract.evaluate --config <deployment>/extract.yaml --extractor haiku <deployment>/extract-tests/<distributor> --save runs/haiku
```

Each case's cost is computed from the token counts the API returns and the prices in config.

The tests use a synthetic "Acme Wholesale" scan drawn in `tests/synthetic.py`. Real invoices and their hand-checked results stay in the deployment repo.
