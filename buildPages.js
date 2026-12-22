import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const INCLUDE = /^[ \t]*<!-- include (\S+) -->\r?\n/gm;

/** Puts the markup of each page (src/pages/<page>/<page>.html) into index.html, in the dev server and in the build. */
export default function pages() {
  let root = "";
  const files = new Set();
  return {
    name: "pages",
    configResolved(config) { root = config.root; },
    configureServer(server) {
      server.watcher.on("change", file => {
        if (files.has(resolve(file))) server.ws.send({ type: "full-reload" });
      });
    },
    transformIndexHtml: {
      order: "pre",
      handler: html => html.replace(INCLUDE, (_, name) => {
        const file = resolve(root, name);
        files.add(file);
        return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      }),
    },
  };
}
