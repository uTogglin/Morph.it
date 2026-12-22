export type CanvasBundle = {
  canvas: OffscreenCanvas;
  canvasCtx: OffscreenCanvasRenderingContext2D;
};

export function createCanvas(width = 0, height = 0): CanvasBundle {
  const canvas = new OffscreenCanvas(width, height);
  const canvasCtx = canvas.getContext("2d", { willReadFrequently: true });
  if (!canvasCtx) throw new Error("Could not create canvas context.");
  return { canvas, canvasCtx };
}

export async function canvasToBlob(bundle: CanvasBundle, mime: string): Promise<Uint8Array<ArrayBuffer>> {
  const blob = await bundle.canvas.convertToBlob({ type: mime });
  return new Uint8Array(await blob.arrayBuffer());
}

export async function blobToCanvas(bundle: CanvasBundle, bytes: Uint8Array, mime: string) {
  const image = await createImageBitmap(new Blob([bytes as BlobPart], { type: mime }));
  bundle.canvas.width = image.width;
  bundle.canvas.height = image.height;
  bundle.canvasCtx.drawImage(image, 0, 0);
  image.close();
}
