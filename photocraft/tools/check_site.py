#!/usr/bin/env python3
"""Fail when the built editor still shows an upstream name or has a file that is too large.

Usage: check_site.py <site folder> <uncompressed app .wasm>
"""
import os, re, sys

site, wasm = sys.argv[1:]
LICENCE_FILES = {"licences.html", "NOTICE", "ATTRIBUTION.md", "LICENSE-MIT", "LICENSE-APACHE"}
LIMIT = 24 * 1024 * 1024
BRAND = re.compile(rb"PhotoCraft|ArtCraft|Storytold|getartcraft|discord\.gg|github\.com/storytold")
bad = 0


def show(name, data):
    found = sorted({data[max(0, m.start() - 60) : m.end() + 60] for m in BRAND.finditer(data)})
    for text in found:
        print(f"brand name in {name}: {re.sub(rb'[^ -~]+', b' ', text).decode()}")
    return len(found)


with open(wasm, "rb") as f:
    data = f.read()
bad += show("the app", data)
print(f"app: {len(data)} bytes uncompressed")
for host in sorted(set(re.findall(rb"https?://[a-z0-9.-]+\.[a-z]+", data))):
    print("address in the app:", host.decode())
total = 0
for folder, _, names in os.walk(site):
    for name in sorted(names):
        path = os.path.join(folder, name)
        size = os.path.getsize(path)
        total += size
        print(f"{size:>10}  {os.path.relpath(path, site)}")
        if size > LIMIT:
            print(f"too large: {name}")
            bad += 1
        if name not in LICENCE_FILES and ".part-" not in name:
            with open(path, "rb") as f:
                bad += show(name, f.read())
print(f"site: {total} bytes")
sys.exit(1 if bad else 0)
