import "./app/log.ts"; // first, so that it sees the messages of all others
import "./load-errors.ts";
import "./ui/look.ts";
import { requestPersistentStorage } from "./cached-fetch.ts";
import { showCachePrompt } from "./app/cache-question.ts";
import "./app/popup.ts";
import "./app/shell.ts";
import "./pages/home/home.ts";
import "./settings/open.ts";

// Apply caching preference early — before any AI model is loaded.
requestPersistentStorage();

// On first visit, ask user if they want to cache models locally.
showCachePrompt();

// Most people come to convert something, so that page gets ready while they look for their file
const prepare = () => void import("./pages/convert/index.ts").catch(error => console.error("[convert] could not be prepared:", error));
if ("requestIdleCallback" in window) requestIdleCallback(prepare, { timeout: 1500 });
else setTimeout(prepare, 300);
