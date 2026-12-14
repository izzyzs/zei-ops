"""Choosing an extractor is config, not code (docs/architecture.md).

A deployment's config names its extractors, the default, and any per-distributor
overrides:

    default: template
    extractors:
      template: {type: template, templates_dir: extract-templates}
      vision: {type: vision, model: claude-sonnet-5-5}   # see vision.py
    distributors:
      Acme Wholesale: template

Switching a distributor (or everyone) to another implementation is a change to
this file only. Callers get one `Extractor` back and never learn which ran,
except from `result["extractor"]`.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable

import yaml

from .base import Document, Extractor, Hints

Builder = Callable[[dict[str, Any], Path], Extractor]

_TYPES: dict[str, Builder] = {}


def register(type_name: str, builder: Builder) -> None:
    """Make an implementation available to config under `type_name`."""
    _TYPES[type_name] = builder


def _template(spec: dict[str, Any], base: Path) -> Extractor:
    from .template import TemplateExtractor, load_templates

    return TemplateExtractor(load_templates(base / spec.get("templates_dir", "extract-templates")))


register("template", _template)


def _vision(spec: dict[str, Any], base: Path) -> Extractor:
    from .vision import build

    return build(spec, base)


register("vision", _vision)


class RoutedExtractor(Extractor):
    """Sends each document to the extractor configured for its distributor."""

    name = "routed"

    def __init__(self, default: Extractor, by_distributor: dict[str, Extractor]):
        self.default = default
        self.by_distributor = {k.lower(): v for k, v in by_distributor.items()}

    def pick(self, hints: Hints | None) -> Extractor:
        if hints and hints.distributor:
            return self.by_distributor.get(hints.distributor.lower(), self.default)
        return self.default

    def extract(self, document: Document, hints: Hints | None = None) -> dict[str, Any]:
        return self.pick(hints).extract(document, hints)

    def _extract(self, document: Document, hints: Hints) -> tuple:  # pragma: no cover - extract is overridden
        raise NotImplementedError


def build_extractor(config: dict[str, Any], base_dir: str | Path = ".") -> Extractor:
    base = Path(base_dir)
    specs = config.get("extractors") or {}
    if not specs:
        raise ValueError("Config names no extractors")
    unknown = sorted({s.get("type") for s in specs.values()} - set(_TYPES))
    if unknown:
        raise ValueError(f"Unknown extractor type(s): {', '.join(map(str, unknown))}. Known: {', '.join(sorted(_TYPES))}")
    built = {name: _TYPES[spec["type"]](spec, base) for name, spec in specs.items()}

    def get(name: str, where: str) -> Extractor:
        if name not in built:
            raise ValueError(f"{where} names extractor {name!r}, which isn't defined")
        return built[name]

    default = get(config.get("default", next(iter(built))), "default")
    overrides = {d: get(n, f"distributors.{d}") for d, n in (config.get("distributors") or {}).items()}
    return RoutedExtractor(default, overrides) if overrides else default


def load_extractor(path: str | Path) -> Extractor:
    """Build the extractor from a deployment's YAML config; relative paths resolve next to it."""
    path = Path(path)
    return build_extractor(yaml.safe_load(path.read_text()) or {}, path.parent)
