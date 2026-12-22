import type { FormatHandler } from "../../FormatHandler.ts";
import { comicArchiveHandler, diskHandler, unpackHandler } from "./archives.ts";
import charsetHandler from "./charsets.ts";
import { calendarReader, calendarWriter, contactReader, contactWriter } from "./contacts.ts";
import drawingHandler from "./drawing.ts";
import { collectionReader, collectionWriter } from "./fontCollections.ts";
import { chessBoardHandler, flipnoteHandler, regionHandler, ticHandler, torrentHandler } from "./games.ts";
import keyHandler from "./keys.ts";
import mathHandler from "./mathml.ts";
import { lottieReader, packageReader, packageWriter, splitPackageReader } from "./packages.ts";
import { iworkHandler, openRasterHandler, retroPictureHandlers, vtfWriter } from "./pictures.ts";
import { ankiReader, ankiWriter } from "./anki.ts";
import djvuHandler from "./djvu.ts";
import { gimpHandler } from "./gimp.ts";
import { dlsHandler, moggHandler } from "./soundBanks.ts";
import embroideryHandler from "./embroidery.ts";
import { geoHandler, osmHandler } from "./geo.ts";
import { emlHandler, mailboxHandler } from "./mail.ts";
import { cadHandler, meshHandler } from "./mesh.ts";
import { metafileReader, metafileWriter } from "./metafile.ts";
import mhtmlHandler from "./mhtml.ts";
import noteBlockHandler from "./nbs.ts";
import playlistHandler from "./playlist.ts";
import { soundFontHandler, soundHandlers, wemHandler } from "./sounds.ts";
import subtitlesHandler from "./subtitles.ts";
import { clipHandler, hpkgHandler, rccHandler } from "./containers.ts";
import { firmwareHandler, uuHandler } from "./firmware.ts";
import { robloxHandlers } from "./roblox.ts";
import terminalHandler from "./terminal.ts";
import statementHandler, { statementWriter } from "./tables.ts";

/** Formats people asked for in p2r3/convert's issues. They come last, so existing routes keep their cost. */
const requestedHandlers: FormatHandler[] = [
  // First, so a board is drawn from the game and not from its text
  chessBoardHandler,
  subtitlesHandler, unpackHandler, comicArchiveHandler, diskHandler, emlHandler, mailboxHandler, mhtmlHandler,
  embroideryHandler, meshHandler, cadHandler, djvuHandler, geoHandler, osmHandler, ankiReader, ankiWriter,
  statementHandler, statementWriter, playlistHandler, noteBlockHandler, metafileReader, metafileWriter,
  ...soundHandlers, wemHandler, soundFontHandler, vtfWriter, ...retroPictureHandlers, openRasterHandler, iworkHandler,
  keyHandler, charsetHandler, contactReader, contactWriter, calendarReader, calendarWriter, collectionReader, collectionWriter,
  packageReader, splitPackageReader, packageWriter, lottieReader, regionHandler, ticHandler, flipnoteHandler,
  torrentHandler, drawingHandler, mathHandler, terminalHandler, firmwareHandler, uuHandler, rccHandler, hpkgHandler, clipHandler, ...robloxHandlers,
  gimpHandler, dlsHandler, moggHandler
];
export default requestedHandlers;
