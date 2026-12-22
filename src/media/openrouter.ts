import { settings } from "../settings/store.ts";
import { stripImageMetadata } from "./metadata.ts";

// ── AI Image Generation via OpenRouter ──────────────────────────────────────

export async function generateImageViaOpenRouter(
  prompt: string,
  model: string,
  size: string,
  imageOnly: boolean,
  canvasWidth: number,
  canvasHeight: number,
  inputImage?: ArrayBuffer,
): Promise<Uint8Array> {
  if (!settings.openrouterKey) throw new Error("No OpenRouter API key. Add your key in Settings \u2192 Image Tools.");

  // Pick aspect ratio from canvas dimensions
  let aspect = "1:1";
  if (canvasWidth > 0 && canvasHeight > 0) {
    const r = canvasWidth / canvasHeight;
    if (r > 1.3) aspect = "3:2";
    else if (r < 0.77) aspect = "2:3";
  }

  // Determine image resolution tier from explicit size choice
  let resTier = "1K"; // default
  const isGemini = model.startsWith("google/");
  if (size === "auto" || size === "1024x1024") {
    // Use 0.5K on Gemini 3.1 Flash for cost savings (roughly half the tokens)
    resTier = model === "google/gemini-3.1-flash-image-preview" ? "0.5K" : "1K";
  } else if (size === "1024x1536" || size === "1536x1024") {
    resTier = "1K";
  } else if (size === "hd") {
    resTier = "2K";
  }

  // Build message content — multimodal if editing an existing image
  let userContent: any = prompt;
  if (inputImage) {
    let bytes: Uint8Array = new Uint8Array(inputImage);
    // Privacy mode: strip metadata before the image leaves the device
    if (settings.privacy) {
      try { bytes = await stripImageMetadata(bytes, "png"); } catch {}
    }
    let b64 = "";
    // Convert to base64 in chunks to avoid call stack overflow
    const chunk = 8192;
    for (let i = 0; i < bytes.length; i += chunk) {
      b64 += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
    }
    b64 = btoa(b64);
    userContent = [
      { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
      { type: "text", text: prompt },
    ];
  }

  const body: any = {
    model,
    messages: [{ role: "user", content: userContent }],
    modalities: imageOnly ? ["image"] : ["image", "text"],
  };

  if (isGemini) {
    // Gemini models use image_config for size/aspect control
    body.image_config = { image_size: resTier, aspect_ratio: aspect };
  } else if (size && size !== "auto") {
    body.image_size = size;
  }

  const resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    referrerPolicy: "no-referrer",
    headers: {
      "Authorization": `Bearer ${settings.openrouterKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`OpenRouter API error ${resp.status}: ${text || resp.statusText}`);
  }

  const json = await resp.json();
  const choice = json.choices?.[0]?.message;
  if (!choice) throw new Error("No response from model.");

  // Find image URL — check both content array (OpenAI-style) and images array
  let dataUrl: string | null = null;

  // 1) content as array with image_url parts
  if (Array.isArray(choice.content)) {
    const imgPart = choice.content.find((p: any) => p.type === "image_url" && p.image_url?.url);
    if (imgPart) dataUrl = imgPart.image_url.url;
  }

  // 2) images array on the message
  if (!dataUrl && Array.isArray(choice.images)) {
    const imgPart = choice.images.find((p: any) => p.type === "image_url" && p.image_url?.url);
    if (imgPart) dataUrl = imgPart.image_url.url;
  }

  if (!dataUrl) throw new Error("Model did not return an image. Try a different model or prompt.");

  // Handle both data URLs and regular URLs
  let bytes: Uint8Array;
  if (dataUrl.startsWith("data:")) {
    const base64 = dataUrl.split(",")[1];
    if (!base64) throw new Error("Invalid image data URL.");
    const bin = atob(base64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } else {
    const imgResp = await fetch(dataUrl, { referrerPolicy: "no-referrer" });
    if (!imgResp.ok) throw new Error("Failed to fetch generated image.");
    bytes = new Uint8Array(await imgResp.arrayBuffer());
  }

  return bytes;
}
