import { concat, Reader, startsWith, Writer } from "./util.ts";

/** Writes virtual disks from a raw disk image (upstream request #802). Empty blocks take no space. */

export function checkDiskSize(bytes: Uint8Array, kind: string): void {
  const magic: Record<string, [string, number]> = { qcow2: ["QFI\xfb", 0], vhdx: ["vhdxfile", 0], vdi: ["\x7f\x10\xda\xbe", 64] };
  const known = kind in magic ? startsWith(bytes, ...magic[kind])
    : kind === "vhd" ? startsWith(bytes, "conectix", Math.max(0, bytes.length - 512)) || startsWith(bytes, "conectix")
    : startsWith(bytes, "KDMV") || startsWith(bytes, "COWD") || startsWith(bytes, "# Disk DescriptorFile");
  if (!known) throw new Error(`This is not a ${kind.toUpperCase()} disk image.`);
  if (startsWith(bytes, "# Disk")) throw new Error("This VMDK only describes a disk; the data is in another file.");
  if (kind === "qcow2") {
    const r = new Reader(bytes, 8, false);
    if (r.u64()) throw new Error("This disk image depends on another one (backing file), so it can't be converted alone.");
    r.seek(32);
    if (r.u32()) throw new Error("The disk image is encrypted.");
  }
}

/** A raw disk, padded to whole sectors. */
export const readDisk = (bytes: Uint8Array): Uint8Array =>
  bytes.length % 512 ? concat(bytes, new Uint8Array(512 - bytes.length % 512)) : bytes;

function isEmpty(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) if (bytes[i]) return false;
  return true;
}
/** Block numbers that hold data. */
function usedBlocks(raw: Uint8Array, size: number): number[] {
  const used: number[] = [];
  for (let i = 0; i * size < raw.length; i++) if (!isEmpty(raw.subarray(i * size, (i + 1) * size))) used.push(i);
  return used;
}
const padded = (raw: Uint8Array, block: number, size: number) => {
  const data = raw.subarray(block * size, (block + 1) * size);
  return data.length === size ? data : concat(data, new Uint8Array(size - data.length));
};
const uuid = () => { const id = crypto.getRandomValues(new Uint8Array(16)); id[6] = id[6] & 15 | 64; id[8] = id[8] & 63 | 128; return id; };

function geometry(sectors: number): [number, number, number] {
  // The calculation from the VHD specification's appendix
  let total = Math.min(sectors, 65535 * 16 * 255), perTrack: number, heads: number, tracks: number;
  if (total >= 65535 * 16 * 63) { perTrack = 255; heads = 16; tracks = Math.floor(total / perTrack); }
  else {
    perTrack = 17; tracks = Math.floor(total / perTrack); heads = Math.max(4, Math.floor((tracks + 1023) / 1024));
    if (tracks >= heads * 1024 || heads > 16) { perTrack = 31; heads = 16; tracks = Math.floor(total / perTrack); }
    if (tracks >= heads * 1024) { perTrack = 63; heads = 16; tracks = Math.floor(total / perTrack); }
  }
  return [Math.floor(tracks / heads), heads, perTrack];
}

function writeVHD(raw: Uint8Array): Uint8Array {
  const [cylinders, heads, sectors] = geometry(raw.length / 512), time = Math.floor(Date.now() / 1000) - 946684800;
  const w = new Writer(false).add("conectix").u32(2).u32(0x10000).u32(0xffffffff).u32(0xffffffff).u32(time).add("conv").u32(0x10000).add("Wi2k")
    .u64(raw.length).u64(raw.length).u16(cylinders).u8(heads).u8(sectors).u32(2).u32(0).add(uuid()).zeros(428);
  const footer = w.done();
  new DataView(footer.buffer).setUint32(64, ~footer.reduce((a, b) => a + b, 0) >>> 0);
  return concat(raw, footer);
}

function writeQCOW2(raw: Uint8Array): Uint8Array {
  const size = 65536, perL2 = size / 8, l2Count = Math.max(1, Math.ceil(raw.length / (size * perL2))), used = usedBlocks(raw, size);
  const l1Clusters = Math.ceil(l2Count * 8 / size), l2Used = [...new Set(used.map(b => Math.floor(b / perL2)))];
  // Header, refcount table, refcount blocks, L1 table, L2 tables, data
  const base = 2 + l1Clusters + l2Used.length + used.length;
  let refBlocks = 1;
  while (refBlocks * (size / 2) < base + refBlocks) refBlocks++;
  const total = base + refBlocks, l1At = 2 + refBlocks, l2At = l1At + l1Clusters, dataAt = l2At + l2Used.length, COPIED = 2 ** 63;
  const out = new Uint8Array(total * size), view = new DataView(out.buffer);
  const w = new Writer(false).add("QFI\xfb").u32(3).u64(0).u32(0).u32(16).u64(raw.length).u32(0).u32(l2Count).u64(l1At * size).u64(size).u32(1).u32(0).u64(0)
    .u64(0).u64(0).u64(0).u32(4).u32(104);
  out.set(w.done());
  for (let i = 0; i < refBlocks; i++) view.setBigUint64(size + i * 8, BigInt((2 + i) * size));
  for (let i = 0; i < total; i++) view.setUint16(2 * size + i * 2, 1);
  l2Used.forEach((l2, i) => view.setBigUint64(l1At * size + l2 * 8, BigInt(COPIED) + BigInt((l2At + i) * size)));
  const place = new Map(l2Used.map((l2, i) => [l2, i]));
  used.forEach((block, i) => {
    view.setBigUint64((l2At + place.get(Math.floor(block / perL2))!) * size + block % perL2 * 8, BigInt(COPIED) + BigInt((dataAt + i) * size));
    out.set(raw.subarray(block * size, (block + 1) * size), (dataAt + i) * size);
  });
  return out;
}

function writeVDI(raw: Uint8Array): Uint8Array {
  const size = 1048576, blocks = Math.ceil(raw.length / size), used = usedBlocks(raw, size), dataAt = Math.ceil((512 + blocks * 4) / size) * size;
  const w = new Writer().add("<<< Oracle VM VirtualBox Disk Image >>>\n".padEnd(64, "\0")).u32(0xbeda107f).u32(0x10001).u32(400).u32(1).u32(0).zeros(256)
    .u32(512).u32(dataAt).u32(0).u32(0).u32(0).u32(512).u32(0).u64(raw.length).u32(size).u32(0).u32(blocks).u32(used.length).add(uuid()).add(uuid()).zeros(32).zeros(16);
  w.zeros(512 - w.length);
  const map = new Uint32Array(blocks).fill(0xffffffff);
  used.forEach((block, i) => { map[block] = i; });
  w.add(new Uint8Array(map.buffer)).zeros(dataAt - w.length);
  for (const block of used) w.add(padded(raw, block, size));
  return w.done();
}

/** Monolithic sparse extent, as in VMware's Virtual Disk Format 1.1. */
function writeVMDK(raw: Uint8Array): Uint8Array {
  const grain = 65536, grains = Math.ceil(raw.length / grain), capacity = grains * 128, tables = Math.max(1, Math.ceil(grains / 512)), used = usedBlocks(raw, grain);
  const [cylinders, heads, sectors] = [Math.min(65535, Math.floor(capacity / (16 * 63))), 16, 63], name = "disk.vmdk", id = Math.floor(Math.random() * 0xfffffffe);
  const descriptor = `# Disk DescriptorFile\nversion=1\nCID=${id.toString(16).padStart(8, "0")}\nparentCID=ffffffff\ncreateType="monolithicSparse"\n\n# Extent description\nRW ${capacity} SPARSE "${name}"\n\n# The Disk Data Base\n#DDB\n\nddb.virtualHWVersion = "4"\nddb.geometry.cylinders = "${cylinders}"\nddb.geometry.heads = "${heads}"\nddb.geometry.sectors = "${sectors}"\nddb.adapterType = "ide"\n`;
  const directorySectors = Math.ceil(tables * 4 / 512), copy = directorySectors + tables * 4, redundantAt = 21, mainAt = redundantAt + copy;
  const dataAt = Math.ceil((mainAt + copy) / 128) * 128;
  const w = new Writer().add("KDMV").u32(1).u32(3).u64(capacity).u64(128).u64(1).u64(20).u32(512).u64(redundantAt).u64(mainAt).u64(dataAt).u8(0).add("\n \r\n").u16(0).zeros(433);
  w.add(descriptor).zeros(redundantAt * 512 - w.length);
  const entries = new Uint32Array(tables * 512);
  used.forEach((block, i) => { entries[block] = dataAt + i * 128; });
  for (const at of [redundantAt, mainAt]) {
    for (let i = 0; i < tables; i++) w.u32(at + directorySectors + i * 4);
    w.zeros((at + directorySectors) * 512 - w.length).add(new Uint8Array(entries.buffer));
  }
  w.zeros(dataAt * 512 - w.length);
  for (const block of used) w.add(padded(raw, block, grain));
  return w.done();
}

export function writeDisk(raw: Uint8Array, kind: string): Uint8Array {
  switch (kind) {
    case "img": return raw;
    case "vhd": return writeVHD(raw);
    case "qcow2": return writeQCOW2(raw);
    case "vdi": return writeVDI(raw);
    case "vmdk": return writeVMDK(raw);
  }
  throw new Error("This kind of disk image can't be written.");
}
