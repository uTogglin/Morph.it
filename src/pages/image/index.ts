import "./legacy.css";
import type { Page } from "../../app/shell.ts";
import { qiLoadFile, qiResetState } from "./image.ts";

export const page: Page = {
  hide: qiResetState,
  addFiles: files => {
    const picture = files.find(f => f.type.startsWith("image/") || /\.(heic|heif|tiff?)$/i.test(f.name));
    if (picture) void qiLoadFile(picture);
  },
};
