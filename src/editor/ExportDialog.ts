// ── ExportDialog ──────────────────────────────────────────────────────────────
// Asks for format, size and quality. Offers only what the browser can encode.

import type { Project } from './types.ts';
import type { ExportFormat, ExportOptions, ExportQuality } from './Exporter.ts';

export type ExportSettings = Required<Pick<ExportOptions, 'format' | 'quality' | 'width' | 'height'>>;

const FORMAT_LABELS: Record<ExportFormat, string> = {
  mp4:  'MP4 (H.264), works on most devices',
  webm: 'WebM (VP9), smaller file',
};
const QUALITY_LABELS: Record<ExportQuality, string> = {
  high:     'High',
  standard: 'Standard',
  small:    'Small file',
};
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

/**
 * Shows the dialog. Resolves with the chosen settings, or null if closed.
 * @param error Why the previous export failed, if it did.
 */
export function openExportDialog(parent: HTMLElement, project: Project, error = ''): Promise<ExportSettings | null> {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'editor-modal-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Export video');
    overlay.innerHTML = `
      <form class="editor-export-dialog">
        <div class="editor-export-title">Export video</div>
        <div id="editor-export-error" class="editor-export-error" role="alert"></div>
        <label class="editor-export-field">Format<select id="editor-export-format"></select></label>
        <label class="editor-export-field">Size<select id="editor-export-size"></select></label>
        <label class="editor-export-field">Quality<select id="editor-export-quality"></select></label>
        <div class="editor-export-footer">
          <span id="editor-export-info" aria-live="polite"></span>
          <span class="editor-export-actions">
            <button type="button" class="editor-btn">Cancel</button>
            <button type="submit" id="editor-export-start-btn" class="editor-btn editor-btn-primary">Export</button>
          </span>
        </div>
      </form>`;
    const find = <T extends HTMLElement>(selector: string) => overlay.querySelector<T>(selector)!;
    const form    = find<HTMLFormElement>('form');
    const format  = find<HTMLSelectElement>('#editor-export-format');
    const size    = find<HTMLSelectElement>('#editor-export-size');
    const quality = find<HTMLSelectElement>('#editor-export-quality');
    const info    = find('#editor-export-info');
    const start   = find<HTMLButtonElement>('#editor-export-start-btn');
    const errorEl = find('#editor-export-error');
    errorEl.textContent = error;
    errorEl.hidden = !error;

    let saved: Partial<Record<'format' | 'quality' | 'size', string>> = {};
    try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') ?? {}; } catch { /* use the defaults */ }

    for (const s of sizeOptions(project)) size.add(new Option(`${s.width} × ${s.height}`, `${s.width}x${s.height}`));
    for (const [value, label] of Object.entries(QUALITY_LABELS)) quality.add(new Option(label, value));
    if ([...size.options].some(o => o.value === saved.size)) size.value = saved.size!;
    quality.value = saved.quality && saved.quality in QUALITY_LABELS ? saved.quality : 'standard';
    let wantedFormat = saved.format;

    const settings = (): ExportSettings => {
      const [width, height] = size.value.split('x').map(Number);
      return { format: format.value as ExportFormat, quality: quality.value as ExportQuality, width, height };
    };

    let closed = false;
    const close = (result: ExportSettings | null) => {
      if (closed) return;
      closed = true;
      overlay.remove();
      resolve(result);
    };

    // Which formats work depends on the size
    let checks = 0;
    const refresh = async () => {
      const check = ++checks;
      start.disabled = true;
      info.textContent = 'Checking formats…';
      let message = 'This browser can\'t encode video at this size.';
      try {
        const { getExportFormats, estimateSize } = await import('./Exporter.ts');
        const { width, height, quality: q } = settings();
        const formats = await getExportFormats(project, width, height, q);
        if (closed || check !== checks) return;
        format.replaceChildren(...formats.map(f => new Option(FORMAT_LABELS[f], f)));
        if (formats.includes(wantedFormat as ExportFormat)) format.value = wantedFormat!;
        format.disabled = formats.length === 0;
        if (formats.length > 0) {
          message = `About ${formatBytes(estimateSize(project, settings().format, q, width, height))}`;
          start.disabled = false;
        }
      } catch (e) {
        console.error('[editor] could not load the exporter:', e);
        message = 'Could not load the exporter. Check your connection.';
      }
      if (check === checks) info.textContent = message;
    };

    format.addEventListener('change', () => { wantedFormat = format.value; void refresh(); });
    size.addEventListener('change', () => { void refresh(); });
    quality.addEventListener('change', () => { void refresh(); });
    find('button[type="button"]').addEventListener('click', () => close(null));
    overlay.addEventListener('pointerdown', e => { if (e.target === overlay) close(null); });
    // Keep the editor's shortcuts (space, delete, …) from acting behind the dialog
    overlay.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Escape') close(null);
    });
    form.addEventListener('submit', e => {
      e.preventDefault();
      if (start.disabled) return;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ format: format.value, quality: quality.value, size: size.value }));
      } catch { /* not remembered */ }
      close(settings());
    });

    parent.appendChild(overlay);
    format.focus();
    void refresh();
  });
}
