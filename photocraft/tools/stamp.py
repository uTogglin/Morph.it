#!/usr/bin/env python3
"""Give unchanged sources an old timestamp, so Cargo reuses a cached target folder.

Usage: stamp.py <sources folder> <hash list inside the cached target folder>

Cargo decides by timestamp, and prepare.py writes every file anew on each run.
"""
import hashlib, json, os, sys

OLD = 1577836800
root, listing = sys.argv[1:]
try:
    with open(listing, encoding="utf-8") as f:
        before = json.load(f)
except FileNotFoundError:
    before = {}
now = {}
for folder, dirs, names in os.walk(root):
    dirs[:] = [d for d in dirs if d not in ("target", "dist")]
    for name in names:
        path = os.path.join(folder, name)
        with open(path, "rb") as f:
            digest = hashlib.file_digest(f, "sha256").hexdigest()
        key = os.path.relpath(path, root)
        now[key] = digest
        if before.get(key) == digest:
            os.utime(path, (OLD, OLD))
os.makedirs(os.path.dirname(listing), exist_ok=True)
with open(listing, "w", encoding="utf-8") as f:
    json.dump(now, f)
print(f"{sum(before.get(k) != v for k, v in now.items())} of {len(now)} files changed since the cached build")
