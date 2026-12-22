#!/usr/bin/env python3
"""Pack the pinned upstream sources the image editor is built from into one archive.

Only needed to move to another upstream version. Normal builds unpack the committed archive
(tools/prepare.py) and never contact the upstream repositories.

Usage: make_snapshot.py <folder with the checkouts> <output .tar.xz>

The folder holds one checkout per entry of SOURCES, each at the commit listed there. Files are
packed as upstream has them; what a browser build does not need, and all trademarked artwork, is
left out. The archive is reproducible: same checkouts, same bytes.
"""
import glob, io, lzma, os, re, subprocess, sys, tarfile, tomllib

SOURCES = {
    # name in the archive: (checkout folder, repository, commit)
    "photocraft": ("photocraft-src", "storytold/photocraft", "3d66f4ef4448acd3ff969884df052d4b8cacf2f7"),
    "craft-libs": ("craft-libs-src", "storytold/craft-libs", "5645472602bd6021c93542c3706c83d58ee1795d"),
    "craft-i18n": ("craft-i18n-src", "storytold/craft-i18n", "e56d26244bbac099bfd42e23fb12f78a4be418a7"),
    "egui": ("up-egui", "storytold/egui", "c4550042e06a4bb43b2c453464b21e247e295dff"),
    "winit": ("up-winit", "storytold/winit", "3fd7ae64762f82a73b78bd24f453f82c4291067d"),
    "craft-ai-integrations": ("up-ai", "storytold/craft-ai-integrations", "d94a3593adcff504eaaad9e5aee4c84fd2f07a72"),
    "winprint": ("up-wp2", "storytold/winprint.rs", "96e4a323c54622a05e907c27cb90feb36fb380c7"),
    "winprint-gdi": ("up-wp1", "storytold/winprint.rs", "64e7afd4d1483512385012c340ecaaaf0f3beb7f"),
}
LICENCE = re.compile(r"(?i)^(licen[cs]e|notice|attribution|copying|ofl|authors|third.?party)")
# Folders and files a browser build never reads.
SKIP_DIRS = {".git", ".github", "benches", "examples", "docs", "target", "node_modules"}
SKIP_EXT = {".md", ".snap", ".psd", ".psb", ".mp4", ".mov", ".wav", ".flac", ".mp3", ".docx", ".pptx"}


def tracked(root):
    out = subprocess.run(["git", "-C", root, "ls-files", "-z"], check=True, capture_output=True).stdout
    return [p for p in out.decode().split("\0") if p]


def crate_dirs(root):
    dirs = {}
    for f in glob.glob(root + "/**/Cargo.toml", recursive=True):
        with open(f, "rb") as h:
            name = tomllib.load(h).get("package", {}).get("name")
        if name:
            dirs[name] = os.path.relpath(os.path.dirname(f), root).replace("\\", "/")
    return dirs


def wanted_crates(lock, repo):
    return [p["name"] for p in lock["package"] if f"github.com/{repo}" in p.get("source", "").replace(".git?", "?")]


def main(base, output):
    with open(f"{base}/photocraft-src/Cargo.lock", "rb") as h:
        lock = tomllib.load(h)
    files = []
    for name, (folder, repo, commit) in SOURCES.items():
        root = f"{base}/{folder}"
        head = subprocess.run(["git", "-C", root, "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
        if head != commit:
            sys.exit(f"{folder} is at {head}, expected {commit}")
        all_files = tracked(root)
        if name == "photocraft":
            keep = ("crates/", "apps/photocraft-web/", "apps/photocraft-web-boot/", "assets/dict/", "assets/fonts/", "assets/icons/", "licenses/")
        elif name == "craft-i18n":
            keep = ("locales/",)
        else:
            dirs = crate_dirs(root)
            keep = tuple("" if dirs[c] == "." else dirs[c] + "/" for c in wanted_crates(lock, repo) if c in dirs)
            if name.startswith("winprint"):
                keep = ("",) if name == "winprint" else ("crates/gdi/",)
            keep += ("licenses/",)
        # Test folders go too, unless a manifest names its test files (Cargo then insists on them).
        explicit = set()
        for f in all_files:
            if f.endswith("Cargo.toml") and re.search(r"^\[\[(test|bench|example)\]\]", open(f"{root}/{f}", encoding="utf-8").read(), re.M):
                explicit.add(os.path.dirname(f))
        for f in all_files:
            parts, leaf = f.split("/"), f.rsplit("/", 1)[-1]
            top = "/" not in f
            legal = bool(LICENCE.match(leaf))
            if name == "craft-i18n" and not top and leaf not in ("common.tsv", "photocraft.tsv"):
                continue
            if not (legal and top) and not f.startswith(keep) and f not in ("Cargo.toml", "Cargo.lock", "rust-toolchain.toml"):
                continue
            if leaf in ("AGENTS.md", "CLAUDE.md"):
                continue
            owner = next((d for d in ("/".join(parts[:i]) for i in range(len(parts) - 1, -1, -1)) if d in explicit), None)
            if not legal:
                skip = SKIP_DIRS & set(parts[:-1])
                if skip and owner is None:
                    continue
                if "tests" in parts[:-1] and "src" not in parts[: parts.index("tests")] and owner is None:
                    continue
                if os.path.splitext(leaf)[1].lower() in SKIP_EXT and "src" not in parts:
                    continue
            files.append((f"{name}/{f}", f"{root}/{f}"))
    files.sort()
    pins = "".join(f"{n} {r} {c}\n" for n, (_, r, c) in SOURCES.items()).encode()
    total = 0
    with lzma.open(output, "wb", preset=9 | lzma.PRESET_EXTREME) as xz, tarfile.open(fileobj=xz, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for arc, path in [("PINS", None)] + files:
            data = pins if path is None else open(path, "rb").read()
            info = tarfile.TarInfo(arc)
            info.size, info.mode = len(data), 0o644
            total += len(data)
            tar.addfile(info, io.BytesIO(data))
    print(f"{len(files)} files, {total / 1048576:.1f} MiB, packed {os.path.getsize(output) / 1048576:.1f} MiB")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
