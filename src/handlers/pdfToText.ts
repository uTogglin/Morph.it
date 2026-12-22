import CommonFormats, { Category } from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { getBaseName } from "../utils/file-utils.ts";
import { FinalError } from "../utils/final-error.ts";
import { blocksToHtml, blocksToMarkdown, blocksToText, readPdfBlocks } from "../utils/pdf-text.ts";
import { openPdf } from "../utils/pdfjs.ts";

/** Takes the text out of a PDF. Pictures of the pages come from pdftoimg. */
class pdfToTextHandler implements FormatHandler {

  public name: string = "pdfToText";

  public supportedFormats: FileFormat[] = [
    CommonFormats.PDF.builder("pdf").allowFrom(),
    CommonFormats.TEXT.supported("text", false, true),
    CommonFormats.HTML.supported("html", false, true),
    CommonFormats.MD.supported("markdown", false, true)
  ];

  public ready: boolean = true;

  async init () {
    this.ready = true;
  }

  async doConvert (
    inputFiles: FileData[],
    _inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    const outputFiles: FileData[] = [];

    for (const inputFile of inputFiles) {
      const baseName = getBaseName(inputFile.name);
      const pdf = await openPdf(inputFile.bytes);
      try {
        const pages = await readPdfBlocks(pdf);
        if (!pages) {
          throw new FinalError(
            `"${inputFile.name}" has no readable text, it probably is a scan. Use the OCR tool to read it.`,
            [Category.TEXT, Category.DOCUMENT]
          );
        }
        const output = outputFormat.internal === "html" ? blocksToHtml(pages, baseName)
          : outputFormat.internal === "markdown" ? blocksToMarkdown(pages)
          : blocksToText(pages);
        outputFiles.push({
          name: `${baseName}.${outputFormat.internal === "markdown" ? "md" : outputFormat.extension}`,
          bytes: new TextEncoder().encode(output)
        });
      } finally {
        await pdf.loadingTask.destroy();
      }
    }

    return outputFiles;
  }

}

export default pdfToTextHandler;
