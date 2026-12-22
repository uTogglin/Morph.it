import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat } from "../../FormatHandler.ts";
import { osmFeatures, readOSM, readPBF, writeOSM } from "./osm.ts";
import { children, childText, decodeText, defineHandler, descendants, encodeText, escapeXML, format, parseXML, result, toCSV, unzip, zip } from "./util.ts";

/** Maps, routes and places (upstream requests #781, #746, #455, #146). */

export type Position = number[];
export type Geometry =
  | { type: "Point"; coordinates: Position }
  | { type: "MultiPoint" | "LineString"; coordinates: Position[] }
  | { type: "MultiLineString" | "Polygon"; coordinates: Position[][] }
  | { type: "MultiPolygon"; coordinates: Position[][][] };
export interface Feature { id?: string; geometry: Geometry; properties: Record<string, unknown> }

const lines = (g: Geometry): Position[][] => g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : [];
const points = (g: Geometry): Position[] => g.type === "Point" ? [g.coordinates] : g.type === "MultiPoint" ? g.coordinates : [];
const polygons = (g: Geometry): Position[][][] => g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];

function readGeoJSON(bytes: Uint8Array): Feature[] {
  let data: any;
  try { data = JSON.parse(decodeText(bytes)); } catch { throw new Error("This is not a valid GeoJSON file (broken JSON)."); }
  const out: Feature[] = [], depth: Record<string, number> = { Point: 0, MultiPoint: 1, LineString: 1, Polygon: 2, MultiLineString: 2, MultiPolygon: 3 };
  const check = (value: any, level: number): boolean => Array.isArray(value) && (level ? value.every(v => check(v, level - 1)) : value.length >= 2 && value.every(Number.isFinite));
  const add = (geometry: any, properties: any, id: any, level = 0) => {
    if (!geometry || level > 20) return;
    if (geometry.type === "GeometryCollection") { for (const g of geometry.geometries ?? []) add(g, properties, id, level + 1); return; }
    if (!(geometry.type in depth) || !check(geometry.coordinates, depth[geometry.type])) throw new Error("The GeoJSON file has a damaged shape in it.");
    out.push({ geometry: { type: geometry.type, coordinates: geometry.coordinates }, properties: properties && typeof properties === "object" ? properties : {}, ...(id !== undefined && { id: String(id) }) });
  };
  if (data?.type === "FeatureCollection" && Array.isArray(data.features)) for (const f of data.features) add(f?.geometry, f?.properties, f?.id);
  else if (data?.type === "Feature") add(data.geometry, data.properties, data.id);
  else if (data?.type in depth || data?.type === "GeometryCollection") add(data, {}, undefined);
  else throw new Error("This JSON file is not GeoJSON.");
  return out;
}

function readGPX(bytes: Uint8Array): Feature[] {
  const doc = parseXML(decodeText(bytes), "GPX"), root = doc.documentElement, out: Feature[] = [];
  if (root.localName !== "gpx") throw new Error("This is not a GPX file.");
  const at = (e: Element): Position => {
    const p = [+(e.getAttribute("lon") || NaN), +(e.getAttribute("lat") || NaN)], ele = childText(e, "ele");
    if (!p.every(Number.isFinite)) throw new Error("The GPX file has a point without a position.");
    return ele && Number.isFinite(+ele) ? [...p, +ele] : p;
  };
  const info = (e: Element) => Object.fromEntries(["name", "desc", "cmt", "time", "sym", "type"].flatMap(k => { const v = childText(e, k); return v ? [[k, v]] : []; }));
  for (const w of children(root, "wpt")) out.push({ geometry: { type: "Point", coordinates: at(w) }, properties: info(w) });
  for (const r of children(root, "rte")) { const c = children(r, "rtept").map(at); if (c.length > 1) out.push({ geometry: { type: "LineString", coordinates: c }, properties: info(r) }); }
  for (const t of children(root, "trk")) {
    const segments = children(t, "trkseg").map(s => children(s, "trkpt")).filter(s => s.length > 1), coordinates = segments.map(s => s.map(at));
    if (!segments.length) continue;
    const times = segments.map(s => s.map(p => childText(p, "time") ?? null)), properties: Record<string, unknown> = info(t);
    if (times.flat().some(Boolean)) properties.coordTimes = times.length > 1 ? times : times[0];
    out.push({ geometry: coordinates.length > 1 ? { type: "MultiLineString", coordinates } : { type: "LineString", coordinates: coordinates[0] }, properties });
  }
  return out;
}

function readKML(bytes: Uint8Array): Feature[] {
  const doc = parseXML(decodeText(bytes), "KML"), out: Feature[] = [];
  if (!descendants(doc, "Placemark").length && doc.documentElement.localName !== "kml") throw new Error("This is not a KML file.");
  const list = (e?: Element) => (e?.textContent ?? "").trim().split(/\s+/).filter(Boolean).map(t => t.split(",").map(Number)).filter(p => p.length >= 2 && p.every(Number.isFinite));
  // KML colours are written as alpha, blue, green, red
  const css = (e?: Element) => { const m = e?.textContent?.trim().match(/^([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i); return m ? `#${m[4]}${m[3]}${m[2]}`.toLowerCase() : undefined; };
  const styles = new Map(descendants(doc, "Style").filter(s => s.id).map(s => [s.id, s]));
  for (const m of descendants(doc, "StyleMap")) { const url = descendants(m, "styleUrl")[0]?.textContent?.trim().replace(/^#/, ""); if (m.id && url && styles.has(url)) styles.set(m.id, styles.get(url)!); }
  for (const mark of descendants(doc, "Placemark")) {
    const properties: Record<string, unknown> = {};
    for (const k of ["name", "description", "address"]) { const v = childText(mark, k); if (v) properties[k] = v; }
    for (const d of descendants(mark, "Data")) properties[d.getAttribute("name") ?? ""] = childText(d, "value") ?? "";
    for (const d of descendants(mark, "SimpleData")) properties[d.getAttribute("name") ?? ""] = d.textContent?.trim() ?? "";
    const time = descendants(mark, "when")[0]?.textContent?.trim();
    if (time && !descendants(mark, "Track").length) properties.time = time;
    const style = children(mark, "Style")[0] ?? styles.get(childText(mark, "styleUrl")?.replace(/^.*#/, "") ?? "");
    const stroke = style && css(descendants(style, "LineStyle")[0]?.getElementsByTagNameNS("*", "color")[0]), fill = style && css(descendants(style, "PolyStyle")[0]?.getElementsByTagNameNS("*", "color")[0]);
    if (stroke) properties.stroke = stroke;
    if (fill) properties.fill = fill;
    const geometries: Geometry[] = [];
    for (const p of descendants(mark, "Point")) { const [c] = list(descendants(p, "coordinates")[0]); if (c) geometries.push({ type: "Point", coordinates: c }); }
    for (const l of descendants(mark, "LineString")) { const c = list(descendants(l, "coordinates")[0]); if (c.length > 1) geometries.push({ type: "LineString", coordinates: c }); }
    for (const t of descendants(mark, "Track")) { const c = children(t, "coord").map(e => (e.textContent ?? "").trim().split(/\s+/).map(Number)).filter(p => p.length >= 2 && p.every(Number.isFinite)); if (c.length > 1) geometries.push({ type: "LineString", coordinates: c }); }
    for (const p of descendants(mark, "Polygon")) {
      const c = ["outerBoundaryIs", "innerBoundaryIs"].flatMap(k => children(p, k)).flatMap(b => descendants(b, "coordinates")).map(list).filter(r => r.length > 2);
      if (c.length) geometries.push({ type: "Polygon", coordinates: c });
    }
    for (const geometry of geometries) out.push({ geometry, properties });
  }
  return out;
}
async function readKMZ(bytes: Uint8Array): Promise<Feature[]> {
  const archive = await unzip(bytes, "KMZ"), name = archive.names.find(n => /^doc\.kml$/i.test(n)) ?? archive.names.find(n => /\.kml$/i.test(n));
  if (!name) throw new Error("There is no map in this KMZ file.");
  return readKML(await archive.read(name));
}

const text = (value: unknown) => typeof value === "object" ? JSON.stringify(value) : String(value);
const title = (f: Feature) => { const v = f.properties.name ?? f.properties.title ?? f.properties.NAME; return v === undefined || v === null ? "" : text(v); };

function writeGPX(features: Feature[]): string {
  const at = (tag: string, p: Position, inner = "") => `<${tag} lat="${p[1]}" lon="${p[0]}">${p[2] !== undefined ? `<ele>${p[2]}</ele>` : ""}${inner}</${tag}>`;
  const info = (f: Feature) => (title(f) ? `<name>${escapeXML(title(f))}</name>` : "") + (f.properties.desc ?? f.properties.description ? `<desc>${escapeXML(text(f.properties.desc ?? f.properties.description))}</desc>` : "");
  const stamp = (v: unknown) => typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? `<time>${escapeXML(v)}</time>` : "";
  const marks: string[] = [], tracks: string[] = [];
  for (const f of features) {
    // Element order is fixed by the GPX schema: ele, time, name, desc
    for (const p of points(f.geometry)) marks.push(at("wpt", p, stamp(f.properties.time) + info(f)));
    const segments = [...lines(f.geometry), ...polygons(f.geometry).flat()];
    if (!segments.length) continue;
    const times = f.properties.coordTimes as any, time = (s: number, i: number) => Array.isArray(times?.[0]) ? times[s]?.[i] : s === 0 ? times?.[i] : undefined;
    tracks.push(`<trk>${info(f)}${segments.map((s, k) => `<trkseg>\n${s.map((p, i) => at("trkpt", p, stamp(time(k, i)))).join("\n")}\n</trkseg>`).join("")}</trk>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Morph.it" xmlns="http://www.topografix.com/GPX/1/1">\n${[...marks, ...tracks].join("\n")}\n</gpx>\n`;
}

function writeKML(features: Feature[], name: string): string {
  const list = (ps: Position[]) => `<coordinates>${ps.map(p => p.slice(0, 3).join(",")).join(" ")}</coordinates>`;
  const shape = (g: Geometry) => {
    const parts = [
      ...points(g).map(p => `<Point>${list([p])}</Point>`), ...lines(g).map(l => `<LineString><tessellate>1</tessellate>${list(l)}</LineString>`),
      ...polygons(g).map(([outer, ...holes]) => `<Polygon><outerBoundaryIs><LinearRing>${list(outer)}</LinearRing></outerBoundaryIs>${holes.map(h => `<innerBoundaryIs><LinearRing>${list(h)}</LinearRing></innerBoundaryIs>`).join("")}</Polygon>`)
    ];
    return parts.length > 1 ? `<MultiGeometry>${parts.join("")}</MultiGeometry>` : parts.join("");
  };
  const color = (v: unknown, alpha: string) => { const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(v)); return m && `${alpha}${m[3]}${m[2]}${m[1]}`.toLowerCase(); };
  const marks = features.map(f => {
    const stroke = color(f.properties.stroke, "ff"), fill = color(f.properties.fill, "99"), description = f.properties.description ?? f.properties.desc;
    const data = Object.entries(f.properties).filter(([k, v]) => !/^(name|title|description|desc|stroke|fill)$/.test(k) && v !== null && v !== undefined);
    return `<Placemark>${title(f) ? `<name>${escapeXML(title(f))}</name>` : ""}${description ? `<description>${escapeXML(text(description))}</description>` : ""}${
      stroke || fill ? `<Style>${stroke ? `<LineStyle><color>${stroke}</color><width>2</width></LineStyle>` : ""}${fill ? `<PolyStyle><color>${fill}</color></PolyStyle>` : ""}</Style>` : ""}${
      data.length ? `<ExtendedData>${data.map(([k, v]) => `<Data name="${escapeXML(k)}"><value>${escapeXML(text(v))}</value></Data>`).join("")}</ExtendedData>` : ""}${shape(f.geometry)}</Placemark>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n<Document>\n<name>${escapeXML(name)}</name>\n${marks.join("\n")}\n</Document>\n</kml>\n`;
}

/** Draws the shapes on a Web Mercator map. */
function writeSVG(features: Feature[]): string {
  const project = ([lon, lat]: Position): [number, number] => [lon, -Math.log(Math.tan(Math.PI / 4 + Math.max(-85, Math.min(85, lat)) * Math.PI / 360)) * 180 / Math.PI];
  const every = features.flatMap(f => [...points(f.geometry), ...lines(f.geometry).flat(), ...polygons(f.geometry).flat(2)]).map(project);
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const [x, y] of every) { left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y); }
  const span = Math.max(right - left, bottom - top) || 0.01, scale = 1160 / span, margin = 20;
  const width = Math.max(200, Math.round((right - left) * scale) + margin * 2), height = Math.max(200, Math.round((bottom - top) * scale) + margin * 2);
  const ox = (width - (right - left) * scale) / 2, oy = (height - (bottom - top) * scale) / 2;
  const place = (p: Position) => { const [x, y] = project(p); return [+((x - left) * scale + ox).toFixed(2), +((y - top) * scale + oy).toFixed(2)]; };
  const path = (ps: Position[], close: boolean) => {
    let last = "";
    const parts: string[] = [];
    for (const p of ps) { const s = place(p).join(" "); if (s !== last) parts.push(s); last = s; }
    return parts.length ? `M${parts.join("L")}${close ? "Z" : ""}` : "";
  };
  const color = (v: unknown, fallback: string) => typeof v === "string" && /^#[0-9a-f]{3,6}$/i.test(v) ? v : fallback;
  const p = (f: Feature) => f.properties;
  const ground = (f: Feature) => p(f).natural === "water" || p(f).water || p(f).waterway ? "#a9d3ee" : p(f).building ? "#d5c8bb" : /^(forest|grass|meadow|park|garden|wood|scrub|orchard)$/.test(String(p(f).landuse ?? p(f).natural ?? p(f).leisure)) ? "#c5e0b4" : "#dfe6ee";
  const layers: string[][] = [[], [], [], []];
  for (const f of features) {
    const tip = title(f) ? `<title>${escapeXML(title(f))}</title>` : "", road = /^(motorway|trunk|primary|secondary|tertiary)/.test(String(p(f).highway));
    for (const polygon of polygons(f.geometry)) layers[0].push(`<path d="${polygon.map(r => path(r, true)).join("")}" fill="${color(p(f).fill, ground(f))}" fill-rule="evenodd" stroke="${color(p(f).stroke, "#7a8794")}" stroke-width="0.8">${tip}</path>`);
    for (const line of lines(f.geometry)) layers[1].push(`<path d="${path(line, false)}" fill="none" stroke="${color(p(f).stroke, p(f).waterway ? "#6db3dd" : road ? "#e08a3c" : p(f).highway || p(f).building ? "#9aa3ab" : "#d6453d")}" stroke-width="${road ? 3 : p(f).highway ? 1.5 : 2}" stroke-linejoin="round" stroke-linecap="round">${tip}</path>`);
    for (const point of points(f.geometry)) {
      const [x, y] = place(point);
      layers[2].push(`<circle cx="${x}" cy="${y}" r="4" fill="${color(p(f)["marker-color"], "#1f6fd1")}" stroke="#fff">${tip}</circle>`);
      if (title(f) && features.length <= 300) layers[3].push(`<text x="${x + 7}" y="${y + 4}">${escapeXML(title(f))}</text>`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n<rect width="100%" height="100%" fill="#f7f5f0"/>\n${layers.slice(0, 3).flat().join("\n")}\n<g font-family="sans-serif" font-size="12" fill="#222" stroke="#fff" stroke-width="3" paint-order="stroke">${layers[3].join("")}</g>\n</svg>\n`;
}

async function write(features: Feature[], file: FileData, output: FileFormat) {
  if (!features.length) throw new Error("There are no places or shapes in this file.");
  const name = file.name.replace(/\.[^.]*$/, "");
  switch (output.internal) {
    case "geojson": return result(file, output, JSON.stringify({ type: "FeatureCollection", features: features.map(({ id, geometry, properties }) => ({ type: "Feature", ...(id && { id }), properties, geometry })) }));
    case "gpx": return result(file, output, writeGPX(features));
    case "kml": return result(file, output, writeKML(features, name));
    case "kmz": return result(file, output, await zip([{ name: "doc.kml", bytes: encodeText(writeKML(features, name)) }]));
    case "svg": return result(file, output, writeSVG(features));
  }
  // CSV: one row per feature, with the position of points or the centre of anything larger
  return result(file, output, toCSV(features.map(f => {
    const all = [...points(f.geometry), ...lines(f.geometry).flat(), ...polygons(f.geometry).flat(2)], middle = (i: number) => { let low = Infinity, high = -Infinity; for (const p of all) { low = Math.min(low, p[i]); high = Math.max(high, p[i]); } return +((low + high) / 2).toFixed(7); };
    return { type: f.geometry.type, latitude: middle(1), longitude: middle(0), ...f.properties };
  })));
}

const both = "both" as const, map = ["data", "vector"];
const GEO: FileFormat[] = [
  format("GeoJSON Map Data", "geojson", "geojson", "application/geo+json", map, both),
  format("GPS Exchange Format", "gpx", "gpx", "application/gpx+xml", map, both),
  format("Keyhole Markup Language", "kml", "kml", "application/vnd.google-earth.kml+xml", map, both),
  format("Zipped Keyhole Markup Language", "kmz", "kmz", "application/vnd.google-earth.kmz", map, both)
];
const PICTURES = [CommonFormats.SVG.builder("svg").allowTo(), CommonFormats.CSV.builder("csv").allowTo()];

export const geoHandler = defineHandler("geo", [...GEO, ...PICTURES], async (file, input, output) => {
  const read: Record<string, (b: Uint8Array) => Feature[] | Promise<Feature[]>> = { geojson: readGeoJSON, gpx: readGPX, kml: readKML, kmz: readKMZ };
  return write(await read[input.internal](file.bytes), file, output);
}, { maxBytes: 200 * 1024 * 1024 });

export const osmHandler = defineHandler("openstreetmap", [
  format("OpenStreetMap PBF Extract", "osm.pbf", "pbf", "application/vnd.openstreetmap.data+pbf", map, "from"),
  format("OpenStreetMap XML", "osm", "osm", "application/vnd.openstreetmap.data+xml", map, both, true),
  ...GEO.map(f => ({ ...f, from: false })), ...PICTURES
], async (file, input, output) => {
  const osm = input.internal === "osm.pbf" ? await readPBF(file.bytes) : readOSM(file.bytes);
  return output.internal === "osm" ? result(file, output, writeOSM(osm)) : write(osmFeatures(osm), file, output);
}, { maxBytes: 100 * 1024 * 1024 });
