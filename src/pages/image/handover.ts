/** What the quick tools and the full editor give each other. Both pages import it, so it has to stay small. */
export const handover: {
  /** The picture on the table that is open in the full editor */
  from: { id: number; name: string } | null;
  /** The tool the editor should open with */
  tool: "crop" | "adjust" | null;
  /** The changed picture on its way back */
  back: { id: number; file: Blob } | null;
} = { from: null, tool: null, back: null };

/** Whether this browser can run the full editor at all. */
export function supported(): boolean {
  if (typeof WebAssembly === "undefined") return false;
  if ((navigator as Navigator & { gpu?: unknown }).gpu) return true;
  return !!document.createElement("canvas").getContext("webgl2");
}

/** A phone: the full editor's desktop panels leave no room for the picture there. */
export function tooSmall(): boolean {
  return matchMedia("(pointer: coarse)").matches && Math.min(screen.width, screen.height) < 700;
}
