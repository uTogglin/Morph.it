/** A real frame and the length of a video, for its slide. */

export interface Look {
  /** Address of the frame, or null when this browser can't show the video */
  picture: string | null;
  /** The same frame, cut to the shape of a picture on a film strip */
  small: string | null;
  tall: boolean;
  /** Length in seconds, 0 when it isn't known */
  seconds: number;
}

type Source = HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas | ImageBitmap;

async function draw(source: Source, width: number, height: number, toWidth: number, toHeight: number): Promise<string | null> {
  const canvas = document.createElement("canvas");
  canvas.width = toWidth;
  canvas.height = toHeight;
  // Fills the canvas; what sticks out is cut off
  const scale = Math.max(toWidth / width, toHeight / height), w = width * scale, h = height * scale;
  const context = canvas.getContext("2d")!;
  context.imageSmoothingQuality = "high";
  context.drawImage(source, (toWidth - w) / 2, (toHeight - h) / 2, w, h);
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", .86));
  return blob && URL.createObjectURL(blob);
}

async function toLook(source: Source, width: number, height: number, seconds: number): Promise<Look> {
  const scale = Math.min(1, 1200 / Math.max(width, height));
  return {
    picture: await draw(source, width, height, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))),
    small: await draw(source, width, height, 248, 160),
    tall: height > width,
    seconds,
  };
}

/** Not the very first frame, which is often black */
const goodMoment = (seconds: number) => Math.min(3, seconds * .1);

const next = (el: HTMLVideoElement, event: string) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no ${event}`)), 8000);
  el.addEventListener(event, () => { clearTimeout(timer); resolve(); }, { once: true });
  el.addEventListener("error", () => { clearTimeout(timer); reject(el.error ?? new Error("not playable")); }, { once: true });
});

async function withPlayer(file: File): Promise<Look> {
  const url = URL.createObjectURL(file), video = document.createElement("video");
  try {
    video.muted = true;
    video.preload = "auto";
    const ready = next(video, "loadeddata");
    video.src = url;
    await ready;
    if (!video.videoWidth || !Number.isFinite(video.duration)) throw new Error("no picture or length");
    const moved = next(video, "seeked");
    video.currentTime = goodMoment(video.duration);
    await moved;
    return await toLook(video, video.videoWidth, video.videoHeight, video.duration);
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

/** For kinds of files that the player doesn't open, and recordings that don't say how long they are */
async function withDecoder(file: File): Promise<Look> {
  const { Input, BlobSource, CanvasSink, ALL_FORMATS } = await import("mediabunny");
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const seconds = await input.computeDuration(), track = await input.getPrimaryVideoTrack();
    const nothing: Look = { picture: null, small: null, tall: false, seconds };
    if (!track || !await track.canDecode()) return nothing;
    const frame = await new CanvasSink(track).getCanvas(await track.getFirstTimestamp() + goodMoment(seconds));
    return frame ? await toLook(frame.canvas, frame.canvas.width, frame.canvas.height, seconds) : nothing;
  } finally {
    input.dispose();
  }
}

/** The length of a GIF: the sum of how long its pictures are shown */
export function gifSeconds(bytes: Uint8Array): number {
  let at = 13 + (bytes[10] & 0x80 ? 3 << ((bytes[10] & 7) + 1) : 0), hundredths = 0;
  const skipBlocks = () => { while (at < bytes.length && bytes[at]) at += bytes[at] + 1; at++; };
  while (at < bytes.length) {
    const kind = bytes[at++];
    if (kind === 0x21) { // extension; 0xF9 holds the time of the next picture
      if (bytes[at++] === 0xF9) {
        const delay = bytes[at + 2] | bytes[at + 3] << 8;
        hundredths += delay < 2 ? 10 : delay; // browsers do the same
      }
      skipBlocks();
    } else if (kind === 0x2C) { // picture
      const flags = bytes[at + 8];
      at += 10 + (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
      skipBlocks();
    } else break;
  }
  return hundredths / 100;
}

async function ofGif(file: File): Promise<Look> {
  const picture = await createImageBitmap(file);
  try {
    return await toLook(picture, picture.width, picture.height, gifSeconds(new Uint8Array(await file.arrayBuffer())));
  } finally {
    picture.close();
  }
}

/** Never fails: a file that can't be shown gets a slide without a picture */
export async function lookAt(file: File): Promise<Look> {
  const ways = /\.gif$/i.test(file.name) || file.type === "image/gif" ? [ofGif] : [withPlayer, withDecoder];
  for (const way of ways) {
    try { return await way(file); } catch { /* the next way */ }
  }
  return { picture: null, small: null, tall: false, seconds: 0 };
}

export function forget(look: Look | undefined) {
  for (const url of [look?.picture, look?.small]) if (url) URL.revokeObjectURL(url);
}
