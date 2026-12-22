#!/usr/bin/env python3
"""Lay out the image editor's sources for a build: unpack, patch, neutralise product names.

Usage: prepare.py <empty output folder>

1. Unpacks vendor/source-snapshot.tar.xz after checking its SHA-256.
2. Points every upstream git dependency at the unpacked copy, so Cargo never contacts the
   upstream repositories. crates.io packages still come from crates.io, pinned by Cargo.lock.
3. Applies patches/<tree>.patch and copies overlay/<tree>/ over the tree.
4. Replaces the upstream product names in everything the editor shows or writes into files.
   Comments, licences and copyright notices keep them.
"""
import hashlib, os, re, shutil, subprocess, sys, tarfile, tomllib

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GIT_DEP = re.compile(r'^(?P<key>[\w-]+)\s*=\s*\{(?P<body>[^}]*git\s*=\s*"https://github\.com/storytold/[^}]*)\}', re.M)
MEMBERS = ["crates/*", "apps/photocraft-web", "apps/photocraft-web-boot"]


def read(path):
    with open(path, encoding="utf-8", newline="") as f:
        return f.read()


def write(path, text):
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def walk(root, suffix):
    for folder, _, names in os.walk(root):
        for name in names:
            if name.endswith(suffix):
                yield os.path.join(folder, name)


def unpack(out):
    archive = f"{HERE}/vendor/source-snapshot.tar.xz"
    want = read(f"{HERE}/vendor/source-snapshot.sha256").split()[0]
    with open(archive, "rb") as f:
        got = hashlib.file_digest(f, "sha256").hexdigest()
    if got != want:
        sys.exit(f"source snapshot is damaged: SHA-256 {got}, expected {want}")
    with tarfile.open(archive) as tar:
        tar.extractall(out, filter="data")


def local_dependencies(out):
    where = {}
    for manifest in walk(out, "Cargo.toml"):
        name = tomllib.loads(read(manifest)).get("package", {}).get("name")
        if isinstance(name, str):
            where.setdefault(name, os.path.dirname(manifest))
    for manifest in list(walk(out, "Cargo.toml")):
        text = read(manifest)

        def swap(m):
            body = m["body"]
            package = re.search(r'package\s*=\s*"([^"]+)"', body)
            name = package[1] if package else m["key"]
            # Crates the browser build never reaches are not in the snapshot; Cargo does not
            # look at a workspace dependency nobody uses.
            target = where.get(name, f"{out}/not-in-snapshot/{name}")
            path = os.path.relpath(target, os.path.dirname(manifest)).replace("\\", "/")
            body = re.sub(r'\bgit\s*=\s*"[^"]*"', f'path = "{path}"', body)
            body = re.sub(r',?\s*\brev\s*=\s*"[^"]*"', "", body)
            return f'{m["key"]} = {{{body.rstrip()} }}'

        new = GIT_DEP.sub(swap, text)
        if manifest == os.path.join(out, "photocraft", "Cargo.toml"):
            new = re.sub(r"^members = .*$", f"members = {MEMBERS}".replace("'", '"'), new, count=1, flags=re.M)
            new = re.sub(r"^default-members = .*\n", "", new, count=1, flags=re.M)
        # Cargo does look at every entry of a [patch] section.
        new = re.sub(r"^\[patch\..*?(?=^\[|\Z)", lambda m: re.sub(r"^.*not-in-snapshot.*\n", "", m[0], flags=re.M), new, flags=re.M | re.S)
        if new != text:
            write(manifest, new)
    lock = f"{out}/photocraft/Cargo.lock"
    ours = f"{HERE}/Cargo.lock"
    if os.path.exists(ours):
        shutil.copyfile(ours, lock)
    else:
        text = re.sub(r'^source = "git\+https://github\.com/storytold/[^"]*"\n', "", read(lock), flags=re.M)
        write(lock, re.sub(r' \(git\+https://github\.com/storytold/[^)]*\)', "", text))


def customise(out):
    for patch in sorted(os.listdir(f"{HERE}/patches")):
        if patch.endswith(".patch"):
            tree = os.path.join(out, patch.split(".")[0])
            subprocess.run(["patch", "-p1", "--no-backup-if-mismatch", "-F0", "-i", f"{HERE}/patches/{patch}"], cwd=tree, check=True)
    if os.path.isdir(f"{HERE}/overlay"):
        shutil.copytree(f"{HERE}/overlay", out, dirs_exist_ok=True)
    # Readme files are not in the snapshot, but some crates include theirs as documentation.
    for path in walk(out, ".rs"):
        for name in re.findall(r'include_str!\("(\.\./README\.md)"\)', read(path)):
            readme = os.path.join(os.path.dirname(path), name)
            if not os.path.exists(readme):
                write(readme, "Left out of the source snapshot.\n")


# The desktop-only updater and the nightly launcher are not part of the browser build.
KEEP_NAMES = ("craft-libs/crates/update/", "craft-libs/crates/nightly/", "craft-libs/crates/control/", "winprint/", "winprint-gdi/", "winit/", "egui/")
# Catalog rows for commands and links that no longer exist.
DEAD_ROWS = re.compile(r"ArtCraft|PhotoCraft [Ww]ebsite|PhotoCraft on GitHub")


def neutral(text):
    text = text.replace("http://ns.getartcraft.com/photocraft/", "https://convert.utoggl.in/ns/")
    text = re.sub(r"(?:PhotoCraft|ArtCraft)(?=[A-Za-z0-9_])", "Morphit", text)
    return re.sub(r"PhotoCraft|ArtCraft", "Morph.it", text)


def neutral_names(out):
    for path in list(walk(out, ".rs")) + list(walk(out, ".html")):
        rel = os.path.relpath(path, out).replace("\\", "/")
        if rel.startswith(KEEP_NAMES):
            continue
        text = read(path)
        if "PhotoCraft" not in text and "ArtCraft" not in text and "getartcraft" not in text:
            continue
        lines = text.split("\n")
        write(path, "\n".join(l if l.lstrip().startswith("//") else neutral(l) for l in lines))
    # Shaders are embedded with their comments.
    for path in walk(f"{out}/photocraft", ".wgsl"):
        write(path, neutral(read(path)))
    for path in walk(f"{out}/craft-i18n/locales", ".tsv"):
        lines = [l for l in read(path).split("\n") if not DEAD_ROWS.search(l)]
        write(path, neutral("\n".join(lines)))


def main(out):
    out = os.path.abspath(out)
    if os.path.isdir(out) and os.listdir(out):
        sys.exit(f"{out} is not empty")
    os.makedirs(out, exist_ok=True)
    unpack(out)
    customise(out)
    local_dependencies(out)
    neutral_names(out)
    print(f"sources ready in {out}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
