/**
 * Whether this browser can really decode a video this way. It has to be tried: Discord's desktop app says it decodes H.264
 * on the processor, but comes without the decoder, and fails only once the decoder starts.
 */
export async function decodes(config: VideoDecoderConfig, hardwareAcceleration: HardwareAcceleration): Promise<boolean> {
  let decoder: VideoDecoder | undefined;
  try {
    const asked = { ...config, hardwareAcceleration };
    if (!(await VideoDecoder.isConfigSupported(asked)).supported) return false;
    return await new Promise<boolean>(resolve => {
      decoder = new VideoDecoder({ output: frame => frame.close(), error: () => resolve(false) });
      decoder.configure(asked);
      decoder.flush().then(() => resolve(true), () => resolve(false));
      setTimeout(resolve, 3000, false);
    });
  } catch {
    return false;
  } finally {
    if (decoder && decoder.state !== "closed") decoder.close();
  }
}
