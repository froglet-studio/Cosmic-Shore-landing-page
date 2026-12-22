#!/usr/bin/env python3
"""Check that the site's visit counter and what the analytics server reads agree (exit 1 when not).

- _data/froglet_analytics.yml's key equals _analytics/ingest_key.public (the page sends one, the server accepts the other);
- every event js/traffic.js, js/store.js and the store Worker (tools/store/worker.js) send is in
  _analytics/EVENT_SCHEMA.json, and every schema event is sent;
- js/traffic.js's SCHEMA_VERSION equals the schema's schema_version.

    python3 tools/check_analytics.py
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    errors = []
    key = (ROOT / "_analytics" / "ingest_key.public").read_text(encoding="utf-8").strip()
    data = (ROOT / "_data" / "froglet_analytics.yml").read_text(encoding="utf-8")
    found = re.search(r"^key:\s*(\S+)", data, re.M)
    if not found or found.group(1) != key:
        errors.append("_data/froglet_analytics.yml key differs from _analytics/ingest_key.public")
    if not key.startswith("fa_in_public_website_"):
        errors.append("the ingest key should start fa_in_public_website_")
    schema = json.loads((ROOT / "_analytics" / "EVENT_SCHEMA.json").read_text(encoding="utf-8"))
    js = (ROOT / "js" / "traffic.js").read_text(encoding="utf-8")
    store = (ROOT / "js" / "store.js").read_text(encoding="utf-8")
    worker = (ROOT / "tools" / "store" / "worker.js").read_text(encoding="utf-8")
    sent = set(re.findall(r"track\('([a-z_]+)'", js + store)) | set(re.findall(r"sale\('([a-z_]+)'", worker))
    named = set(schema["events"])
    if sent - named:
        errors.append(f"sent but not in the schema: {sorted(sent - named)}")
    if named - sent:
        errors.append(f"in the schema but never sent: {sorted(named - sent)}")
    version = re.search(r"SCHEMA_VERSION = (\d+)", js)
    if not version or int(version.group(1)) != schema["schema_version"]:
        errors.append("js/traffic.js SCHEMA_VERSION differs from the schema's schema_version")
    for e in errors:
        print("FAIL:", e)
    if not errors:
        print(f"ok: {len(named)} events, key and version agree")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
