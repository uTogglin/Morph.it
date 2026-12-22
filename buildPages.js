import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { transformWithEsbuild } from "vite";

const INCLUDE = /^[ \t]*<!-- include (\S+) -->\r?\n/gm;
const read = file => readFileSync(file, "utf8").replace(/^\uFEFF/, "");

/**
 * Fills index.html, in the dev server and in the build:
 *   <!-- include src/pages/ocr/ocr.html -->   the markup of a page
 *   {icon:search}                             a picture, from icons.ts beside that page or from src/ui/icons.ts
 *   <!-- look -->                             src/ui/look.ts, so that the colours are there before the first paint
 *   <!-- menu -->, <!-- tools -->             the menu, and the tools below the home page (src/ui/tools.ts)
 */
export default function pages() {
  let root = "";
  /** Files whose text ends up in the page */
  const files = new Set();

  async function compile(name, options) {
    const file = resolve(root, name);
    files.add(file);
    return (await transformWithEsbuild(read(file), file, { sourcemap: false, ...options })).code;
  }
  /** What a small module without imports exports. icons.ts of a page may import the shared icons. */
  async function load(name, sharedIcons) {
    const module = { exports: {} };
    new Function("module", "exports", "require", await compile(name, { format: "cjs" }))(module, module.exports, () => sharedIcons);
    return module.exports;
  }
  async function fill(html) {
    const sharedIcons = await load("src/ui/icons.ts"), shared = sharedIcons.icon;
    const { TOOLS } = await load("src/ui/tools.ts");

    const withIcons = (text, icon) => text.replace(/\{icon:([\w-]+)\}/g, (_, name) => icon(name));
    const includes = new Map();
    for (const [, name] of html.matchAll(INCLUDE)) {
      const file = resolve(root, name);
      files.add(file);
      const own = resolve(dirname(file), "icons.ts");
      const { icon } = existsSync(own) ? await load(own, sharedIcons) : sharedIcons;
      includes.set(name, withIcons(read(file), icon));
    }

    const menu = `<header class="top" id="top-bar">
    <a class="word" href="./">Morph.it</a>
    <nav aria-label="Tools">
      <div class="nv">
        <svg class="bk" aria-hidden="true"><path/></svg>
        <button id="nvb" aria-expanded="false" aria-controls="nvp"><span class="nvi">${shared("all")}</span><span class="nvn">All tools</span>${shared("chev")}</button>
        <div id="nvp" inert>${TOOLS.map(t => `<a href="#${t.hash}">${shared(t.icon)}<b>${t.name}</b><span>${t.text}</span></a>`).join("")}</div>
      </div>
      <div class="qt">${TOOLS.map(t => `<a href="#${t.hash}">${t.name}</a>`).join("")}</div>
    </nav>
    <div class="ut">
      <button class="th" aria-label="Turn the lights on or off">${shared("theme")}<span>Lights on</span></button>
      <button class="setb" aria-label="Settings" aria-haspopup="dialog" aria-expanded="false">${shared("gear")}<span>Settings</span></button>
    </div>
    <div class="dim"></div>
  </header>`;
    const tools = TOOLS.map(t => `<a href="#${t.hash}"><i>${shared(t.icon)}</i><b>${t.name}</b><small>${t.text}</small></a>`).join("");
    const look = await compile("src/ui/look.ts", { format: "iife", minify: true });

    html = html.replace(INCLUDE, (_, name) => includes.get(name))
      .replace("<!-- look -->", () => `<script>${look.trim()}</script>`)
      .replace("<!-- menu -->", () => menu)
      .replace("<!-- tools -->", () => tools);
    return withIcons(html, shared);
  }

  return [{
    name: "pages",
    configResolved(config) { root = config.root; },
    configureServer(server) {
      server.watcher.on("change", file => {
        if (files.has(resolve(file))) server.ws.send({ type: "full-reload" });
      });
    },
    transformIndexHtml: { order: "pre", handler: fill },
  }, {
    // Cloudflare's Rocket Loader holds scripts back until the page is drawn, which flashes the wrong colours
    name: "scripts-at-once",
    transformIndexHtml: { order: "post", handler: html => html.replace(/<script(?=[ >])/g, '<script data-cfasync="false"') },
  }];
}
