import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { changeExt, decode, encode } from "../utils/file-utils.ts";

/** Double-quoted literal body, with every other control character written by `control` */
function escapeText(text: string, control: (code: number) => string, extra = ""): string {
  return Array.from(text, ch => {
    const code = ch.codePointAt(0)!;
    if (ch === "\\" || ch === '"' || extra.includes(ch)) return `\\${ch}`;
    if (ch === "\n") return "\\n";
    if (ch === "\r") return "\\r";
    if (ch === "\t") return "\\t";
    return code < 0x20 || code === 0x7f ? control(code) : ch;
  }).join("");
}

const octal = (code: number) => `\\${code.toString(8).padStart(3, "0")}`;
/** "?" is escaped because "??/" and the like are trigraphs */
const cText = (text: string) => escapeText(text, octal, "?");

/** Programs that print the input text. Go, Python, shell, batch and C# have their own handlers. */
class textToSourceHandler implements FormatHandler {
  static converters: [FileFormat, (text: string) => string][] = [
    [CommonFormats.JS.builder("js").allowTo(), text => `console.log(${JSON.stringify(text)});`],
    [CommonFormats.C.builder("c").allowTo(), text => `#include <stdio.h>\n\nint main() { printf("%s\\n", "${cText(text)}"); }\n`],
    [CommonFormats.CPP.builder("cpp").allowTo(), text => `#include <iostream>\n\nint main() { std::cout << "${cText(text)}" << std::endl; }\n`],
    [CommonFormats.RUST.builder("rs").allowTo(), text => `fn main() { println!("{}", "${escapeText(text, code => `\\u{${code.toString(16)}}`)}"); }\n`]
  ];

  public name = "textToSource";
  public supportedFormats: FileFormat[] = [
    CommonFormats.TEXT.builder("txt").allowFrom(),
    ...textToSourceHandler.converters.map(([format]) => format)
  ];
  public ready = false;

  async init() {
    this.ready = true;
  }

  async doConvert(
    inputFiles: FileData[],
    _inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    const convert = textToSourceHandler.converters.find(([format]) => format.internal === outputFormat.internal)?.[1];
    if (!convert) throw new Error("Invalid output format");
    return inputFiles.map(file => ({
      name: changeExt(file.name, outputFormat.extension),
      bytes: encode(convert(decode(file.bytes)))
    }));
  }
}

export default textToSourceHandler;
