/** Signatures and other extensions of formats that would otherwise go unrecognised. */

const SIGNATURES: [string, string][] = [
  ["\x30\x26\xb2\x75\x8e\x66\xcf\x11", "video/x-ms-asf"], ["FRM8", "audio/x-dff"], ["DSD ", "video/dsf"], ["MThd", "audio/midi"], [".snd", "audio/basic"], ["caff", "audio/x-caf"], ["#!AMR", "audio/amr"], [".RMF", "application/vnd.rn-realmedia"], [".ra\xfd", "application/vnd.rn-realmedia"], ["YUV4MPEG2", "video/yuv4mpegpipe"],
  ["gimp xcf ", "image/x-xcf"], ["#?RADIANCE", "image/vnd.radiance"], ["#?RGBE", "image/vnd.radiance"], ["\x8aMNG", "image/x-mng"], ["\x8bJNG", "image/x-jng"], ["id=ImageMagick", "image/x-miff"], ["farbfeld", "image/x-farbfeld"], ["LBLSIZE=", "image/x-vicar"], ["\xab\x01", "image/x-viff"],
  ["SIMPLE  =", "image/fits"], ["\x59\xa6\x6a\x95", "image/x-cmu-raster"], ["\x80\x2a\x5f\xd7", "image/cineon"], ["\xb1\x68\xde\x3a", "image/x-dcx"], ["PH\n", "image/x-portable-half-float-map"], ["\xb6\xa6\xf2\x08", "image/x-vips"], ["\x08\xf2\xa6\xb6", "image/x-vips"], ["\x52\xcc", "image/x-utah-rle"], ["TIM2", "image/x-tim2"], ["MATLAB 5.0", "application/x-matlab-data"], ["srcdocid:", "image/x-cals"], ["version: MIL-STD", "image/x-cals"]
];
const RIFF: Record<string, string> = { "DLS ": "audio/x-dls", RMID: "audio/midi", sfbk: "audio/x-sf2" };

const EXTENSIONS: Record<string, string> = {
  mogg: "audio/x-mogg", mp1: "audio/mpeg", mp2: "audio/mpeg", mpga: "audio/mpeg", m2a: "audio/mpeg", awb: "audio/amr", thd: "video/truehd",
  mpeg: "video/mpeg", mpe: "video/mpeg", mpv: "video/mpeg", m1v: "video/mpeg", m2v: "video/mpeg", m2p: "video/mpeg", vob: "video/mpeg", evo: "video/mpeg",
  m2t: "video/mp2t", tp: "video/mp2t", trp: "video/mp2t", "264": "video/h264", avc: "video/h264", "265": "video/hevc", h265: "video/hevc", y4m: "video/yuv4mpegpipe", mjpeg: "video/x-mjpeg", dif: "video/dv",
  icb: "image/x-tga", vda: "image/x-tga", pict: "image/x-pict", pic: "image/x-pict", six: "image/x-sixel", xv: "image/x-viff", vic: "image/x-vicar", mif: "image/x-miff", cals: "image/x-cals", mil: "image/x-cals", pntg: "image/x-macpaint", pnt: "image/x-macpaint", ct: "image/x-sct", jpx: "image/jp2", jpf: "image/jp2"
};

export function detectMore(bytes: Uint8Array, extension: string): string | null {
  const start = String.fromCharCode(...bytes.subarray(0, 64));
  if (start.startsWith("RIFF") && Object.hasOwn(RIFF, start.slice(8, 12))) return RIFF[start.slice(8, 12)];
  if (start.startsWith("FORM") && /^AIF[FC]/.test(start.slice(8))) return "audio/aiff";
  // WordPerfect documents start the same way, but with another file type
  if (start.startsWith("\xffWPC") && start[9] === "\x16") return "image/x-wpg";
  if (/^(\x1bP|\x90)[\d;]*q/.test(start)) return "image/x-sixel";
  // Silicon Graphics pictures often end in .rgb, like raw pixels do
  if (/^\x01\xda[\0\x01][\x01\x02]/.test(start)) return "image/sgi";
  // Point clouds share the extension of Photo CDs, but start with text
  if (extension === "pcd") return /^(#|VERSION)/.test(start) ? "model/x-pcd" : "image/x-photo-cd";
  const found = SIGNATURES.find(([magic]) => start.startsWith(magic))?.[1] ?? null;
  if (found === "video/x-ms-asf" && extension === "wma") return "audio/x-ms-wma";
  return found ?? (Object.hasOwn(EXTENSIONS, extension) ? EXTENSIONS[extension] : null);
}
