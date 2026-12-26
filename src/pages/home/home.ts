/** The home page: drop a file, or pick a tool. The picture above comes when the page has nothing else to do. */
import "./home.css";
import { isEmbedded } from "../../app/embed-api.ts";
import { onHome, openTool } from "../../app/shell.ts";
import { initStart } from "../../ui/kit.ts";
import { drawLamp } from "../../ui/shapes.ts";
import { TOOLS } from "../../ui/tools.ts";

const page = document.getElementById("home-page")!;

initStart(document.getElementById("home-start")!, {
  input: document.getElementById("home-file-input") as HTMLInputElement,
  onFiles: files => void openTool("convert", { files }),
});

let drawn = false;
let picture: Promise<unknown> | undefined;
onHome(shown => {
  // Nobody sees it in a hidden frame
  if (!shown || isEmbedded) return;
  if (!drawn) {
    drawn = true;
    page.querySelectorAll<HTMLElement>(".wv i").forEach((el, i) => drawLamp(el, TOOLS[i].shape, TOOLS[i].colour));
  }
  const load = () => {
    if (page.classList.contains("hidden")) return;
    picture ??= import("./picture.ts").then(m => m.showPicture(document.getElementById("home-art") as HTMLCanvasElement))
      // Without it the page still works
      .catch(error => { console.warn("The picture of the home page could not be loaded:", error); picture = undefined; });
  };
  if ("requestIdleCallback" in window) requestIdleCallback(load, { timeout: 1000 });
  else setTimeout(load, 100);
});
