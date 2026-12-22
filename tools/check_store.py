#!/usr/bin/env python3
"""Check that the store may open (exit 1 when not).

- every tier's beta price is exactly half its launch price, as the page says, and its id is one the Worker knows;
- terms_version is set;
- once worker_url is filled: nothing a buyer must be told is blank, and no placeholder is left in the terms.

    python3 tools/check_store.py            what is wrong now
    python3 tools/check_store.py --ready    also list what is still missing before sales can open
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MUST_FILL = ("seller", "expected_release", "retire_notice", "minimum_age", "governing_law", "terms_updated", "order_retention")


def value(text, key):
    found = re.search(rf'^\s*(?:- )?{key}:\s*(?:"([^"]*)"|([^\s#]*))', text, re.M)
    return (found.group(1) if found.group(1) is not None else found.group(2)) if found else ""


def main():
    data = (ROOT / "_data" / "store.yml").read_text(encoding="utf-8")
    worker = (ROOT / "tools" / "store" / "worker.js").read_text(encoding="utf-8")
    errors, missing = [], []
    known = set(re.findall(r"^  (\w+): \{ item:", worker, re.M))
    tiers = re.split(r"^  - ", data.split("\ntiers:")[1], flags=re.M)[1:]
    ids = set()
    for tier in tiers:
        tid = value(tier, "id")
        ids.add(tid)
        beta, launch = int(value(tier, "beta_cents") or 0), int(value(tier, "launch_cents") or 0)
        if not beta or beta * 2 != launch:
            errors.append(f"{tid}: the page says half the launch price, but {beta} is not half of {launch} cents")
    if ids != known:
        errors.append(f"tiers {sorted(ids)} differ from the Worker's {sorted(known)}")
    if not value(data, "terms_version"):
        errors.append("terms_version is blank: orders could not say which terms were agreed to")
    missing += [f"_data/store.yml: {key} is blank" for key in MUST_FILL if not value(data, key)]
    if "draft" in value(data, "terms_version"):
        missing.append("_data/store.yml: terms_version still says draft")
    for page in ("store/terms.html",):
        for note in re.findall(r'<span class="ph">([^<]*)</span>', (ROOT / page).read_text(encoding="utf-8")):
            missing.append(f"{page}: {note}")
    selling = bool(value(data, "worker_url"))
    if selling:
        errors += missing
    for e in errors:
        print("FAIL:", e)
    if "--ready" in sys.argv and not selling:
        for m in missing:
            print("before opening:", m)
    if not errors:
        print(f"ok: {len(tiers)} tiers, sales {'open' if selling else 'closed'}" + ("" if selling else f", {len(missing)} blanks to fill before opening"))
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
