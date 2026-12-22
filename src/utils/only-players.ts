/**
 * Whether markup shows nothing but audio or video players. These stay blank
 * in documents, and in SVG files that are drawn as an image.
 */
export function hasOnlyPlayers (markup: string): boolean {
  if (!/<(audio|video)\b/i.test(markup)) return false;
  const { body } = new DOMParser().parseFromString(markup, "text/html");
  body.querySelectorAll("script, style, template").forEach(e => e.remove());
  return !body.textContent?.trim()
    && !!body.querySelector("audio, video")
    && !body.querySelector("img, picture, table, input, math, canvas, image, path, rect, circle, ellipse, line, polyline, polygon, use");
}
