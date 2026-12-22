import { concat, decodeText, defineHandler, encodeText, format, fromLatin1, latin1, Reader, result, Writer } from "./util.ts";

/** SSH private keys: OpenSSH and PuTTY (upstream request #752). Locked keys are refused, not unlocked. */

const LOCKED = "This key is protected by a passphrase. Remove the passphrase first (ssh-keygen -p, or PuTTYgen), then convert it.";
interface Key { type: string; comment: string; publicBlob: Uint8Array; parts: Uint8Array[] }

const blob = (...parts: (Uint8Array | string)[]) => { const w = new Writer(false); for (const p of parts) { const b = typeof p === "string" ? encodeText(p) : p; w.u32(b.length).add(b); } return w.done(); };
const strings = (bytes: Uint8Array, count: number) => { const r = new Reader(bytes, 0, false); return Array.from({ length: count }, () => r.take(r.u32())); };
const base64 = (bytes: Uint8Array) => btoa(latin1(bytes));
const unbase64 = (text: string) => { try { return fromLatin1(atob(text.replace(/\s+/g, ""))); } catch { throw new Error("The key file is damaged."); } };
const lines = (text: string, size: number) => text.match(new RegExp(`.{1,${size}}`, "g")) ?? [];
const supported = (type: string) => type === "ssh-rsa" || type === "ssh-ed25519" || /^ecdsa-sha2-nistp(256|384|521)$/.test(type);

function readOpenSSH(text: string): Key {
  const pem = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]+?)-----END \1-----/.exec(text);
  if (!pem) throw new Error(/^(ssh-|ecdsa-)/.test(text.trim()) ? "This is a public key. Only a private key can be converted." : "This is not an OpenSSH private key.");
  if (/ENCRYPTED/.test(pem[0])) throw new Error(LOCKED);
  const data = unbase64(pem[2]);
  if (pem[1] === "RSA PRIVATE KEY") {
    // The older form is a list of numbers in DER
    const r = new Reader(data, 0, false), item = (tag: number) => { if (r.u8() !== tag) throw new Error("The key file is damaged."); let n = r.u8(); if (n > 128) { let k = n & 127; for (n = 0; k--;) n = n * 256 + r.u8(); } return n; };
    item(0x30);
    const [, n, e, d, p, q, , , iqmp] = Array.from({ length: 9 }, () => r.take(item(2)));
    return { type: "ssh-rsa", comment: "", publicBlob: blob("ssh-rsa", e, n), parts: [n, e, d, iqmp, p, q] };
  }
  if (pem[1] !== "OPENSSH PRIVATE KEY") throw new Error(`"${pem[1].toLowerCase()}" files can't be converted. Use an OpenSSH private key.`);
  if (latin1(data.subarray(0, 15)) !== "openssh-key-v1\0") throw new Error("The key file is damaged.");
  const r = new Reader(data, 15, false), cipher = latin1(r.take(r.u32()));
  r.skip(r.u32()); r.skip(r.u32());
  if (cipher !== "none") throw new Error(LOCKED);
  if (r.u32() !== 1) throw new Error("This file holds more than one key.");
  const publicBlob = r.take(r.u32()), inner = new Reader(r.take(r.u32()), 0, false);
  if (inner.u32() !== inner.u32()) throw new Error("The key file is damaged.");
  const next = () => inner.take(inner.u32()), type = latin1(next());
  if (!supported(type)) throw new Error(`Keys of type "${type}" can't be converted.`);
  const parts = Array.from({ length: type === "ssh-rsa" ? 6 : type === "ssh-ed25519" ? 2 : 3 }, next);
  return { type, comment: decodeText(next()), publicBlob, parts };
}
function writeOpenSSH({ type, comment, publicBlob, parts }: Key): string {
  const check = crypto.getRandomValues(new Uint8Array(4)), inner = concat(check, check, blob(type, ...parts, comment)), pad = Uint8Array.from({ length: (8 - inner.length % 8) % 8 }, (_, i) => i + 1);
  const all = concat(fromLatin1("openssh-key-v1\0"), blob("none", "none", ""), Uint8Array.of(0, 0, 0, 1), blob(publicBlob, concat(inner, pad)));
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines(base64(all), 70).join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

async function mac(version: number, type: string, comment: string, open: Uint8Array, secret: Uint8Array): Promise<string> {
  const hash = version === 3 ? "SHA-256" : "SHA-1";
  // Without a passphrase, version 3 has an empty key; HMAC pads keys with zeros, and browsers refuse an empty one
  const raw = version === 3 ? new Uint8Array(1) : new Uint8Array(await crypto.subtle.digest("SHA-1", encodeText("putty-private-key-file-mac-key") as BufferSource));
  const key = await crypto.subtle.importKey("raw", raw as BufferSource, { name: "HMAC", hash }, false, ["sign"]);
  const sum = new Uint8Array(await crypto.subtle.sign("HMAC", key, blob(type, "none", comment, open, secret) as BufferSource));
  return Array.from(sum, v => v.toString(16).padStart(2, "0")).join("");
}
async function readPPK(text: string): Promise<Key> {
  const rows = text.split(/\r\n?|\n/), head = /^PuTTY-User-Key-File-([23]): (.+)$/.exec(rows[0]);
  if (!head) throw new Error(/^PuTTY-User-Key-File-/.test(rows[0]) ? "This version of PuTTY key files is not supported. Save the key again with a current PuTTYgen." : "This is not a PuTTY private key.");
  const type = head[2], fields = new Map<string, string>();
  for (let i = 1; i < rows.length; i++) {
    const m = /^([\w-]+): (.*)$/.exec(rows[i]);
    if (!m) continue;
    if (m[1].endsWith("-Lines")) { const n = Number(m[2]); fields.set(m[1], rows.slice(i + 1, i + 1 + n).join("")); i += n; } else fields.set(m[1], m[2]);
  }
  if (fields.get("Encryption") !== "none") throw new Error(LOCKED);
  if (!supported(type)) throw new Error(`Keys of type "${type}" can't be converted.`);
  const publicBlob = unbase64(fields.get("Public-Lines") ?? ""), secret = unbase64(fields.get("Private-Lines") ?? ""), comment = fields.get("Comment") ?? "";
  if (await mac(Number(head[1]), type, comment, publicBlob, secret) !== fields.get("Private-MAC")?.toLowerCase()) throw new Error("The key file is damaged (its checksum is wrong).");
  const rsa = type === "ssh-rsa", open = strings(publicBlob, type === "ssh-ed25519" ? 2 : 3), hidden = strings(secret, rsa ? 4 : 1);
  if (rsa) { const [, e, n] = open, [d, p, q, iqmp] = hidden; return { type, comment, publicBlob, parts: [n, e, d, iqmp, p, q] }; }
  if (type === "ssh-ed25519") { const seed = new Uint8Array(32); seed.set(hidden[0].subarray(0, 32)); return { type, comment, publicBlob, parts: [open[1], concat(seed, open[1])] }; }
  return { type, comment, publicBlob, parts: [open[1], open[2], hidden[0]] };
}
async function writePPK({ type, comment, publicBlob, parts }: Key): Promise<string> {
  const secret = type === "ssh-rsa" ? blob(parts[2], parts[4], parts[5], parts[3]) : type === "ssh-ed25519" ? blob(parts[1].subarray(0, 32)) : blob(parts[2]);
  const name = comment.replace(/[\r\n]+/g, " ") || "imported-openssh-key", a = lines(base64(publicBlob), 64), b = lines(base64(secret), 64);
  // Version 2 opens in every PuTTY, WinSCP and FileZilla
  return [`PuTTY-User-Key-File-2: ${type}`, "Encryption: none", `Comment: ${name}`, `Public-Lines: ${a.length}`, ...a, `Private-Lines: ${b.length}`, ...b, `Private-MAC: ${await mac(2, type, name, publicBlob, secret)}`, ""].join("\r\n");
}

export default defineHandler("sshkeys", [
  format("OpenSSH Private Key", "openssh", "pem", "application/x-openssh-key", "data", "both", true),
  format("PuTTY Private Key", "ppk", "ppk", "application/x-putty-private-key", "data", "both", true),
  format("SSH Public Key", "pub", "pub", "application/x-ssh-public-key", "data", "to")
], async (file, input, output) => {
  if (input.internal === output.internal) return file;
  const text = decodeText(file.bytes).trimStart(), key = input.internal === "ppk" ? await readPPK(text) : readOpenSSH(text);
  return result(file, output, output.internal === "ppk" ? await writePPK(key) : output.internal === "pub" ? `${key.type} ${base64(key.publicBlob)}${key.comment ? ` ${key.comment}` : ""}\n` : writeOpenSSH(key));
}, { maxBytes: 1024 * 1024 });
