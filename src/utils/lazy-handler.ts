import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";

/**
 * Stands in for a handler whose file is only loaded when it is first used.
 * Only for handlers that fill in their formats in init(): the route search reads the
 * formats of the others before that.
 */
export class LazyHandler implements FormatHandler {
  public supportedFormats: FileFormat[] = [];
  public ready: boolean = false;
  public parallel: boolean = false;
  #handler?: FormatHandler;

  constructor (public name: string, private load: () => Promise<{ default: new () => FormatHandler }>) {}

  async init () {
    this.#handler ??= new (await this.load()).default();
    await this.#handler.init();
    this.supportedFormats = this.#handler.supportedFormats ?? [];
    this.parallel = this.#handler.parallel ?? false;
    this.ready = this.#handler.ready;
  }

  cancel (files?: FileData[]) {
    this.#handler?.cancel?.(files);
  }

  // Some handlers take more than the interface says, e.g. picture settings
  async doConvert (...args: Parameters<FormatHandler["doConvert"]>) {
    if (!this.#handler) throw new Error(`${this.name} is not loaded.`);
    return this.#handler.doConvert(...args);
  }
}

/** Lets calls to init() at the same time share one start. If that start fails, the others try again. */
export function shareInit (handler: FormatHandler) {
  const init = handler.init.bind(handler);
  let running: Promise<void> | null = null;
  const start = () => running ??= init().finally(() => { running = null; });
  handler.init = () => running ? running.catch(start) : start();
}
