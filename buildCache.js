import puppeteer from "puppeteer";

// Without a limit, a page that never finishes loading hangs the build
const TIMEOUT_MS = 10 * 60 * 1000;

const minify = (process.argv[3] === "--minify");

const outputPath = process.argv[2] || "cache.json";
// delete previous cache.json so regeneration is forced to happen
const outputFile = Bun.file(outputPath);
if (await outputFile.exists()) {
  await outputFile.delete();
}

const server = Bun.serve({
  async fetch (req) {
    const path = new URL(req.url).pathname.replace("/", "") || "index.html";
    const file = Bun.file(`${__dirname}/dist/${path}`.replaceAll("..", ""));
    if (!(await file.exists())) return new Response("Not Found", { status: 404 });
    return new Response(file);
  },
  port: 0 // any free port
});

const browser = await puppeteer.launch({
  headless: "new",
  protocolTimeout: TIMEOUT_MS,
  args: ["--no-sandbox", "--disable-setuid-sandbox"]
});

const page = await browser.newPage();

try {
await Promise.race([Promise.all([
  new Promise(resolve => {
    page.on("console", msg => {
      const text = msg.text();
      if (text === "Built initial format list.") resolve();
    });
  }),
  page.goto(`http://localhost:${server.port}/index.html`)
]), new Promise((_, reject) => {
  page.on("pageerror", (error) => console.error(error));
  setTimeout(() => reject(new Error("The format list was not built in time.")), TIMEOUT_MS).unref();
})]);

const cacheJSON = await page.evaluate((minify) => {
  if (minify === true) {
    return JSON.stringify(
      JSON.parse(
        window.printSupportedFormatCache()
      )
    );
  }
  return window.printSupportedFormatCache();
}, minify);

await Bun.write(outputPath, cacheJSON);
} finally {
  await browser.close();
  server.stop();
}
