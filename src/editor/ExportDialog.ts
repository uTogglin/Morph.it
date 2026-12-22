// ── ExportDialog ──────────────────────────────────────────────────────────────
// Everything about an export in one popup after the other: format, size and quality, then the
// progress, then the saved file. Offers only what the browser can encode.

import type { Project } from './types.ts';
import type { ExportFormat, ExportOptions, ExportQuality, ExportResult } from './Exporter.ts';
import { triggerDownload } from '../app/files.ts';
import { choice, dropdown, escapeHtml, html, progressBar } from '../ui/kit.ts';
import { clock } from './ui/Dom.ts';
import { popup } from './ui/Menu.ts';

export type ExportSettings = Required<Pick<ExportOptions, 'format' | 'quality' | 'width' | 'height'>>;

export interface ExportHost {
  project(): Project;
  /** The preview, for a small picture beside the progress. */
  preview: HTMLCanvasElement;
  /** Called before and after the work itself. */
  busy(on: boolean): void;
  notify(message: string): void;
}

const FORMATS: [ExportFormat, string, string][] = [['mp4', 'MP4', 'Plays almost anywhere'], ['webm', 'WebM', 'Smaller file']];
const QUALITIES: [ExportQuality, string][] = [['high', 'High'], ['standard', 'Standard'], ['small', 'Small file']];
const SMALLER_SIZES = [2160, 1440, 1080, 720, 480];
const STORAGE_KEY = 'convert-editor-export';

/** The project's size, and smaller standard ones with the same proportions. */
function sizeOptions({ width, height }: Project): { width: number; height: number }[] {
  const short = Math.min(width, height);
  return [1, ...SMALLER_SIZES.filter(s => s < short).map(s => s / short)].map(scale => ({
    width:  Math.round(width  * scale / 2) * 2,
    height: Math.round(height * scale / 2) * 2,
  }));
}

function formatBytes(bytes: number): string {
  const mb = bytes / 1e6;
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

const field = (title: string, control: HTMLElement) => {
  const el = html(`<div class="st-it"><div class="st-lb"><h4>${title}</h4></div></div>`);
  el.append(control);
  return el;
};

/** Asks for format, size and quality. Null if it was closed. `error` says why the export before failed. */
async function ask(project: Project, error: string): Promise<ExportSettings | null> {
  let saved: Partial<Record<'format' | 'quality' | 'size', string>> = {};
  try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') ?? {}; } catch { /* use the defaults */ }
  const sizes = sizeOptions(project).map(s => [`${s.width}x${s.height}`, `${s.width} × ${s.height}`] as const);
  let size: string = sizes.find(([v]) => v === saved.size)?.[0] ?? sizes[0][0];
  let wanted: ExportFormat = saved.format === 'webm' ? 'webm' : 'mp4';
  let formatNow: ExportFormat | null = null;

  const format = choice({ label: 'Format', options: FORMATS, value: wanted, onChange: v => { wanted = v; void refresh(); } });
  const quality = choice({ label: 'Quality', options: QUALITIES, value: QUALITIES.find(([v]) => v === saved.quality)?.[0] ?? 'standard', onChange: () => { void refresh(); } });
  const box = html(`<form><h2>Export video</h2>${error ? `<p class="note bad" role="alert">${escapeHtml(error)}</p>` : ''}<div class="acts">
    <span class="v-size" id="editor-export-info" aria-live="polite"></span>
    <button type="button" class="st-b" data-close>Cancel</button><button type="submit" class="go" id="editor-export-start-btn">Export</button></div></form>`);
  const info = box.querySelector<HTMLElement>('.v-size')!, start = box.querySelector<HTMLButtonElement>('.go')!;
  box.querySelector('.acts')!.before(
    field('Format', format.el),
    field('Picture size', dropdown({ label: 'Picture size', options: sizes, value: size, onChange: v => { size = v; void refresh(); } }).el),
    field('Quality', quality.el),
  );

  const settings = (): ExportSettings => {
    const [width, height] = size.split('x').map(Number);
    return { format: formatNow!, quality: quality.value, width, height };
  };
  // Which formats work depends on the size
  let checks = 0;
  const refresh = async () => {
    const check = ++checks;
    start.disabled = true;
    try {
      const { getExportFormats, estimateSize } = await import('./Exporter.ts');
      const { width, height, quality: q } = settings();
      const formats = await getExportFormats(project, width, height, q);
      if (check !== checks) return;
      for (const b of format.el.querySelectorAll('button')) {
        b.disabled = !formats.includes(b.dataset.v as ExportFormat);
        b.title = b.disabled ? 'This browser can’t make it at this size' : '';
      }
      formatNow = formats.includes(wanted) ? wanted : formats[0] ?? null;
      if (formatNow) {
        format.set(formatNow);
        info.innerHTML = `About <b>${formatBytes(estimateSize(project, formatNow, q, width, height))}</b>`;
        start.disabled = false;
      } else info.textContent = 'This browser can’t make a video of this size.';
    } catch (e) {
      console.error('[editor] could not load the exporter:', e);
      if (check === checks) info.textContent = 'The exporter could not be loaded. Check your connection.';
    }
  };

  let result: ExportSettings | null = null;
  const shown = popup(box, { label: 'Export video' });
  box.addEventListener('submit', e => {
    e.preventDefault();
    if (start.disabled) return;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ format: wanted, quality: quality.value, size })); } catch { /* not remembered */ }
    result = settings();
    shown.close();
  });
  void refresh().then(() => { if (box.isConnected && !box.contains(document.activeElement)) start.focus({ preventScroll: true }); });
  await shown.closed;
  return result;
}

function still(preview: HTMLCanvasElement): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 400;
  canvas.height = Math.round(400 * preview.height / Math.max(1, preview.width));
  canvas.getContext('2d')!.drawImage(preview, 0, 0, canvas.width, canvas.height);
  canvas.setAttribute('aria-hidden', 'true');
  return canvas;
}

const nameOf = ({ format, width, height }: ExportSettings) => `${FORMATS.find(([f]) => f === format)![1]}, ${width} × ${height}`;

function inWords(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/memory|allocation|array buffer|quota/i.test(text)) return 'The export stopped because the device ran out of memory. Try a smaller size.';
  return `The export stopped: ${text}`;
}

/** Makes the file while a popup shows how far it is. Null if it was cancelled. */
async function run(host: ExportHost, settings: ExportSettings, picture: HTMLCanvasElement): Promise<ExportResult | null> {
  const abort = new AbortController();
  const bar = progressBar('Export');
  const box = html(`<div id="editor-export-progress"><h2>Exporting your video</h2>
    <div class="v-ex"><div><div class="v-pct"><b id="editor-export-pct">0%</b><span>${nameOf(settings)}</span></div></div></div>
    <p class="q">Keep this page open until it’s done.</p>
    <div class="acts"><button type="button" class="st-b" id="editor-export-cancel-btn" autofocus>Cancel</button></div></div>`);
  const parts = box.querySelector('.v-ex')!, percent = box.querySelector('.v-pct b')!;
  parts.prepend(picture);
  parts.lastElementChild!.prepend(bar.el);
  const cancel = box.querySelector<HTMLButtonElement>('button')!;
  cancel.addEventListener('click', () => { cancel.disabled = true; cancel.textContent = 'Stopping…'; abort.abort(); });
  const shown = popup(box, { label: 'Exporting your video', locked: true });
  host.busy(true);
  try {
    const { Exporter } = await import('./Exporter.ts');
    return await Exporter.export(host.project(), {
      ...settings, signal: abort.signal, onWarning: host.notify,
      onProgress: p => { bar.set(p); percent.textContent = `${Math.round(p * 100)}%`; },
    });
  } catch (e) {
    if (abort.signal.aborted || e instanceof DOMException && e.name === 'AbortError') return null;
    throw e;
  } finally {
    host.busy(false);
    shown.close();
  }
}

export async function exportVideo(host: ExportHost): Promise<void> {
  let error = '';
  for (;;) {
    const settings = await ask(host.project(), error);
    if (!settings) return;
    const picture = still(host.preview);
    let result: ExportResult | null;
    try { result = await run(host, settings, picture); }
    catch (e) {
      console.error('[editor] export failed:', e);
      error = inWords(e);
      continue;
    }
    if (!result) return;
    const url = URL.createObjectURL(result.blob);
    triggerDownload(url, result.filename);
    setTimeout(() => URL.revokeObjectURL(url), 60_000); // Large downloads may start late
    const box = html(`<div id="editor-export-saved"><h2>Your video is saved</h2><div class="v-ex"><div><p class="v-file">${escapeHtml(result.filename)}</p>
      <p class="q">In your downloads<br>${clock(host.project().duration)}, ${settings.width} × ${settings.height}, ${formatBytes(result.blob.size)}</p></div></div>
      <div class="acts"><button type="button" class="go" data-close autofocus>Back to editing</button></div></div>`);
    box.querySelector('.v-ex')!.prepend(picture);
    await popup(box, { label: 'Your video is saved' }).closed;
    return;
  }
}
