# Image editor sources

The image editor in `public/photocraft/` is a modified build of
[PhotoCraft](https://github.com/storytold/photocraft) 0.24.6 (commit
`3d66f4ef4448acd3ff969884df052d4b8cacf2f7`), MIT OR Apache-2.0. Morph.it is not affiliated with or
endorsed by the PhotoCraft or ArtCraft projects; their names and logos are trademarks and are not in
the build.

| Path | What it is |
| --- | --- |
| `vendor/source-snapshot.tar.xz` | The unmodified upstream sources needed for the browser build, with its own forks and translations. Trademarked artwork is left out. |
| `patches/`, `overlay/` | Our changes: patches to upstream files, and new files. |
| `Cargo.lock` | The crates.io versions the build uses. |
| `tools/prepare.py` | Unpacks, patches and removes product names. |
| `tools/package.sh` | Builds the site with trunk (GitHub Actions only: it needs about 8 GB of memory). |
| `tools/make_snapshot.py` | How the snapshot was packed. |

To change the editor, edit `patches/` or `overlay/` and push to `photocraft-build`, or start the
"Image editor" workflow by hand. It checks, tests and builds the editor and uploads the site as the
`photocraft-web` artifact. Copy the artifact's files over `public/photocraft/` and commit them. The
build downloads Rust, trunk and crates.io packages, and nothing from the upstream repositories.

The page talks to the editor with messages; `overlay/photocraft/apps/photocraft-web/src/bridge.rs`
lists them and `src/photocraft-editor.ts` is the other side.
