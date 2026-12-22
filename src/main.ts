import "./app/log.ts"; // first, so that it sees the messages of all others
import "./load-errors.ts";
import { requestPersistentStorage, showCachePrompt } from "./cached-fetch.js";
import "./app/popup.ts";
import "./app/shell.ts";
import "./app/recent.ts";
import "./settings/old-modal.ts";
import "./pages/convert/formats.ts";
import "./pages/convert/files.ts";
import "./pages/convert/archive.ts";
import "./pages/convert/convert.ts";
import "./pages/compress/compress.ts";
import "./pages/image-editor/image-editor.ts";
import "./pages/image/image.ts";

// Apply caching preference early — before any AI model is loaded.
requestPersistentStorage();

// On first visit, ask user if they want to cache models locally.
showCachePrompt();
