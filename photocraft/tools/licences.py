#!/usr/bin/env python3
"""Write the editor's licence files into the built site.

Usage: licences.py <prepared sources> <site folder> <cargo metadata JSON>
"""
import html, json, os, re, shutil, sys

src, site, metadata = sys.argv[1:]
MODIFIED = """This editor is a modified build of PhotoCraft 0.24.6 (commit 3d66f4ef4448acd3ff969884df052d4b8cacf2f7),
https://github.com/storytold/photocraft. Changes made for Morph.it: product names, logos and links
removed; a message link to the surrounding page; an AI menu that uses Morph.it's tools; web fonts.
The complete changed source is in the photocraft folder of https://github.com/uTogglin/Morph.it.
Not affiliated with or endorsed by the PhotoCraft or ArtCraft projects.
"""


def read(path):
    with open(path, encoding="utf-8", errors="replace") as f:
        return f.read()


def block(title, text):
    return f"<details><summary>{html.escape(title)}</summary><pre>{html.escape(text.strip())}</pre></details>"


notice = MODIFIED + "\n" + read(f"{src}/photocraft/NOTICE")
for name in ("LICENSE-MIT", "LICENSE-APACHE", "ATTRIBUTION.md"):
    shutil.copyfile(f"{src}/photocraft/{name}", f"{site}/{name}")
with open(f"{site}/NOTICE", "w", encoding="utf-8", newline="\n") as f:
    f.write(notice)
parts = [block(n, notice if n == "NOTICE" else read(f"{site}/{n}")) for n in ("NOTICE", "LICENSE-MIT", "LICENSE-APACHE", "ATTRIBUTION.md")]
for tree in ("craft-libs", "craft-i18n"):
    for name in ("NOTICE", "ATTRIBUTION.md"):
        if os.path.exists(f"{src}/{tree}/{name}"):
            parts.append(block(f"{tree}: {name}", read(f"{src}/{tree}/{name}")))

wanted = re.compile(r"^(OFL.*\.txt|LICEN[CS]E.*|.*[-_]LICENSE.*|COPYING.*|NOTICE.*)$", re.I)
seen, assets = set(), []
for tree in ("photocraft", "craft-libs", "egui"):
    for folder, dirs, names in os.walk(f"{src}/{tree}"):
        dirs[:] = sorted(d for d in dirs if d not in ("target", "dist", "tests"))
        for name in sorted(names):
            path = os.path.join(folder, name)
            text = read(path) if wanted.match(name) and not name.endswith(".rs") else ""
            if text and text not in seen:
                seen.add(text)
                assets.append(block(os.path.relpath(path, src).replace("\\", "/"), text))

rows, crates = [], []
for p in sorted(json.loads(read(metadata))["packages"], key=lambda p: (p["name"], p["version"])):
    if not p["source"]:
        continue
    rows.append(f"<li>{html.escape(p['name'])} {html.escape(p['version'])}: {html.escape(p['license'] or 'see its licence file')}</li>")
    folder = os.path.dirname(p["manifest_path"])
    for name in sorted(os.listdir(folder)):
        path = os.path.join(folder, name)
        if wanted.match(name) and os.path.isfile(path):
            text = read(path)
            # The unchanged Apache text is above; the MIT files differ by copyright line.
            if text not in seen and not re.search(r"Apache License\s+Version 2\.0, January 2004", text):
                seen.add(text)
                crates.append(block(f"{p['name']} {p['version']}: {name}", text))

page = f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Open-source licences</title>
<style>body{{margin:2rem auto;max-width:60rem;padding:0 1rem;font:15px/1.5 system-ui,sans-serif;background:#262626;color:#ddd}}
pre{{white-space:pre-wrap;font-size:13px}}summary{{cursor:pointer;padding:.2rem 0}}a{{color:#9cf}}</style></head><body>
<h1>Open-source licences</h1><p>{html.escape(MODIFIED)}</p>
{"".join(parts)}<h2>Fonts, icons and data</h2>{"".join(assets)}
<h2>Rust libraries</h2><ul>{"".join(rows)}</ul>{"".join(crates)}</body></html>
"""
with open(f"{site}/licences.html", "w", encoding="utf-8", newline="\n") as f:
    f.write(page)
print(f"licences: {len(assets)} asset texts, {len(rows)} libraries, {len(crates)} library texts, {len(page)} bytes")
