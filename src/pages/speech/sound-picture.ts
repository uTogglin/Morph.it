/** What a sound or video file looks like on its slide: a moment of the video, or its real wave */
import { peaksOf } from "../../speech-tool.ts";

export interface SoundPicture { video: boolean; frame?: string; peaks?: number[] }

const LIMIT_SECONDS = 20 * 60, LIMIT_BYTES = 80 * 2 ** 20;

const until = (el: HTMLMediaElement, event: string) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("took too long")), 8000);
  el.addEventListener(event, () => { clearTimeout(timer); resolve(); }, { once: true });
  el.addEventListener("error", () => { clearTimeout(timer); reject(new Error("not playable here")); }, { once: true });
});

/** Files the browser can't open get no picture, but can still be written down */
export async function pictureOf(file: File, looksLikeVideo: boolean): Promise<SoundPicture> {
  const url = URL.createObjectURL(file), player = document.createElement("video");
  try {
    player.muted = true;
    player.preload = "auto";
    player.src = url;
    await until(player, "loadeddata");
    if (player.videoWidth) {
      // The very first frame is often black
      const seeked = until(player, "seeked");
      player.currentTime = Math.min(1, (player.duration || 2) / 4);
      await seeked;
      const canvas = document.createElement("canvas"), scale = Math.min(1, 1280 / player.videoWidth);
      canvas.width = Math.round(player.videoWidth * scale);
      canvas.height = Math.round(player.videoHeight * scale);
      canvas.getContext("2d")!.drawImage(player, 0, 0, canvas.width, canvas.height);
      return { video: true, frame: canvas.toDataURL("image/jpeg", .85) };
    }
    // Decoding takes a lot of memory. A long recording gets its wave later, when it is listened to.
    if (!(player.duration <= LIMIT_SECONDS) || file.size > LIMIT_BYTES) return { video: false };
    const sound = await new OfflineAudioContext(1, 1, 8000).decodeAudioData(await file.arrayBuffer());
    return { video: false, peaks: peaksOf([sound.getChannelData(0)], 64) };
  } catch (err) {
    console.log("[Speech] No picture for this file:", err);
    return { video: looksLikeVideo };
  } finally {
    player.removeAttribute("src");
    player.load();
    URL.revokeObjectURL(url);
  }
}
