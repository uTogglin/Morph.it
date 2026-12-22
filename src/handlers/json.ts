import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { getBaseName } from "../utils/file-utils.ts";
import parseXML from "./envelope/parseXML.js";

// Loaded for the first file that needs them
let yaml: typeof import("yaml");
let papa: typeof import("papaparse");

async function loadParsers(mime: string) {
  if(mime === "application/yaml") yaml = await import("yaml");
  if(mime === "text/csv" || mime === "text/tab-separated-values") papa = (await import("papaparse")).default;
}

/// Converts things to JSON
export class toJsonHandler implements FormatHandler {
  public name: string = "tojson";
  public ready: boolean = true;

  public supportedFormats: FileFormat[] = [
    CommonFormats.CSV.builder("csv").allowFrom(),
    CommonFormats.XML.builder("xml").allowFrom(),
    CommonFormats.YML.builder("yaml").allowFrom(),
    CommonFormats.JSONL.builder("jsonl").allowFrom(),
    CommonFormats.TSV.builder("tsv").allowFrom(),
    CommonFormats.JSON.supported("json", false, true, true)
  ];

  async init() {
    this.ready = true;
  }

  async doConvert (
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    await loadParsers(inputFormat.mime);
    return inputFiles.map(file => {
      const name = getBaseName(file.name)+".json";
      const text = new TextDecoder().decode(file.bytes);
      let object: any;
      switch(inputFormat.mime) {
        case "text/csv":
        case "text/tab-separated-values":
          object = papa.parse<Record<string, string>>(text, {
            header: true,
            // Undefined lets the parser tell commas, semicolons and tabs apart
            delimiter: inputFormat.internal === "tsv" ? "\t" : undefined,
            skipEmptyLines: true
          }).data;
          // Cells past the header row
          for(const row of object) {
            const extra = row.__parsed_extra as unknown as string[] | undefined;
            if(!extra) continue;
            delete row.__parsed_extra;
            const width = Object.keys(row).length;
            extra.forEach((cell, i) => row[`column${width+i+1}`] = cell);
          }
          break;
        case "application/jsonl":
          object = text.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
          break;
        case "application/xml":
          object = parseXML(text);
          break;
        case "application/yaml":
          object = yaml.parse(text);
          break;
        default:
          throw new Error("Unreachable");
      }
      return {
        name: name,
        bytes: new TextEncoder().encode(JSON.stringify(object))
      };
    });
  }
}

/// Converts to things from JSON
export class fromJsonHandler {
  public name: string = "fromjson";
  public ready: boolean = true;

  public supportedFormats: FileFormat[] = [
    CommonFormats.CSV.builder("csv").allowTo(),
    CommonFormats.XML.builder("xml").allowTo(),
    CommonFormats.YML.builder("yaml").allowTo(),
    CommonFormats.JSONL.builder("jsonl").allowTo(),
    CommonFormats.TSV.builder("tsv").allowTo(),
    CommonFormats.JSON.supported("json", true, false)
  ];

  async init() {
    this.ready = true;
  }

  async doConvert (
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    await loadParsers(outputFormat.mime);
    return inputFiles.map(file => {
      const name = getBaseName(file.name)+"."+outputFormat.extension;
      let object = JSON.parse(new TextDecoder().decode(file.bytes));
      let text = "";
      switch(outputFormat.mime) {
        case "text/csv":
        case "text/tab-separated-values": {
          if(!Array.isArray(object)) {
            object = object === null || typeof object != "object" ? [object] :
              Object.entries(object).map(([key, value]) => ({
                _key: key,
                ...(value && typeof value == "object" && !Array.isArray(value) ? value : { _value: value })
              }));
          }
          const rows: Record<string, unknown>[] = object.map((row: any) => {
            const cells = row && typeof row == "object" && !Array.isArray(row) ? row : { _value: row };
            return Object.fromEntries(Object.entries(cells).map(([key, value]) =>
              [key, value && typeof value == "object" ? JSON.stringify(value) : value]));
          });
          const columns = [...new Set(rows.flatMap(row => Object.keys(row)))];
          if(columns.length) {
            text = papa.unparse(rows, {
              columns,
              delimiter: outputFormat.internal === "tsv" ? "\t" : ",",
              newline: "\n"
            }) + "\n";
          }
          break;
        }
        case "application/jsonl":
          text = (Array.isArray(object) ? object : [object]).map(row => JSON.stringify(row) + "\n").join("");
          break;
        case "application/xml": {
          function xmlEscape(str: string): string {
            return str
              .replaceAll("&", "&amp;")
              .replaceAll("<", "&lt;")
              .replaceAll(">", "&gt;")
              .replaceAll("\"", "&quot;")
              .replaceAll("'", "&apos;");
          }
          // Keys that aren't valid XML names become <Item key="...">
          function xmlTags(name: string): [string, string] {
            if(/^[\p{L}_][\p{L}\p{N}_.-]*$/u.test(name)) return [`<${name}>`, `</${name}>`];
            return [`<Item key="${xmlEscape(name)}">`, "</Item>"];
          }
          function write(value: any, tagName: string | null = null) {
            if(value === null || typeof value != "object") {
              const str = xmlEscape(typeof value == "string" ? value : JSON.stringify(value));
              const [open, close] = tagName != null ? xmlTags(tagName) : ["", ""];
              text += open + str + close;
              return;
            }
            if(Array.isArray(value)) {
              const [open, close] = xmlTags(tagName ?? "Array");
              text += open;
              for(const item of value) {
                write(item, "Item");
              }
              text += close;
              return;
            }
            const isXMLTag = typeof value._tag == "string" && Array.isArray(value._children); // is serialized XML tag
            if(isXMLTag)
              tagName ??= value._tag;
            const [open, close] = xmlTags(tagName ?? "Object");
            text += open;
            for(const [k, v] of Object.entries(value)) {
              if(isXMLTag && (k == "_tag" || k == "_children"))
                continue;
              write(v, k);
            }
            if(isXMLTag) {
              for(const child of value._children) {
                write(child);
              }
            }
            text += close;
          }
          write(object);
          break;
        }
        case "application/yaml":
          text = yaml.stringify(object);
          break;
        default:
          throw new Error("Unreachable");
      }
      return {
        name: name,
        bytes: new TextEncoder().encode(text)
      };
    });
  }

}
