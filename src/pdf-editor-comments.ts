/**
 * Comments in the PDF editor: numbered marks on the pages with a small box to write in, and the
 * comments a PDF already has, which can be read. How they are saved is in pdf-notes.ts.
 */
import { apply, invert, sceneMatrix, type Matrix } from "./pdf-editor-marks.ts";
import type { Sheet } from "./pdf-editor-doc.ts";
import type { Page } from "./pdf-editor-pages.ts";
import { esc, icon, phone } from "./pdf-editor-ui.ts";
import type { Note } from "./pdf-notes.ts";

export interface CommentHost {
  /** Holds the box beside a mark */
  middle: HTMLElement;
  pages: () => Page[];
  notes: () => Map<number, Note[]>;
  sheet: (id: number) => Sheet | undefined;
  /** CSS pixels per scene unit */
  unit: () => number;
  nextId: () => number;
  /** The comments of a page have changed: one undo step */
  change: (page: number, notes: Note[]) => void;
  show: (page: number, scene: { x: number; y: number }) => void;
  /** Another comment is open, or its text has changed */
  changed: () => void;
  canEdit: () => boolean;
}
export interface Listed { page: number; at: number; number: number; note: Note; }
interface Theirs { id: string; text: string; author: string; rect: number[]; }

export function initComments(host: CommentHost) {
  /** The open one. A new one belongs to the document only once something is written. */
  let open: { page: number; note: Note; fresh: boolean; text: string } | null = null;
  let reading: { page: number; note: Theirs } | null = null;
  let box: HTMLElement | null = null;
  /** Comments that the files brought, by source and page index */
  const theirs = new Map<string, Theirs[] | "asked">();

  const pageOf = (id: number) => host.pages().find(p => p.id === id);
  const matrixOf = (sheet: Sheet): Matrix | null => { const page = pageOf(sheet.id); return sheet.view && page ? sceneMatrix(sheet.view, page.rotate) : null; };
  const notesOf = (page: number): Note[] => [...host.notes().get(page) ?? [], ...(open?.fresh && open.page === page ? [open.note] : [])];

  function list(): Listed[] {
    let number = 0;
    return host.pages().flatMap((page, at) => notesOf(page.id).map(note => ({ page: page.id, at, number: ++number, note })));
  }

  // ── Marks ──
  function overlay(sheet: Sheet) {
    sheet.el.querySelectorAll(".cm").forEach(pin => pin.remove());
    const matrix = matrixOf(sheet), page = pageOf(sheet.id), unit = host.unit();
    if (!matrix || !page) return;
    const own = notesOf(sheet.id);
    if (own.length) {
      const numbers = new Map(list().map(l => [l.note.id, l.number]));
      for (const note of own) {
        const [x, y] = apply(matrix, note.x, note.y), pin = document.createElement("button");
        pin.type = "button";
        pin.className = `cm${open?.note.id === note.id ? " on" : ""}`;
        pin.dataset.note = String(note.id);
        pin.textContent = String(numbers.get(note.id));
        pin.setAttribute("aria-label", `Comment ${numbers.get(note.id)}: ${note.text || "new"}`);
        pin.style.left = `${x * unit}px`;
        pin.style.top = `${y * unit}px`;
        sheet.el.append(pin);
      }
    }
    const key = `${page.source}|${page.index}`, found = theirs.get(key);
    if (found === undefined) {
      theirs.set(key, "asked");
      void sheet.view.getAnnotations().then((all: any[]) => {
        const texts = all.filter(a => a.subtype === "Text" && !a.inReplyTo && (a.contentsObj?.str || a.contents)).map((a): Theirs => {
          const answers = all.filter(b => b.inReplyTo === a.id && b.contentsObj?.str).map(b => `\n\n${b.titleObj?.str || "Answer"}: ${b.contentsObj.str}`);
          return { id: a.id, text: (a.contentsObj?.str ?? a.contents) + answers.join(""), author: a.titleObj?.str ?? "", rect: a.rect };
        });
        theirs.set(key, texts);
        if (texts.length && sheet.view) overlay(sheet);
      }, () => {});
    } else if (found !== "asked") for (const note of found) {
      const [x0, y0] = apply(matrix, note.rect[0], note.rect[1]), [x1, y1] = apply(matrix, note.rect[2], note.rect[3]), pin = document.createElement("button");
      pin.type = "button";
      pin.className = `cm theirs${reading?.note.id === note.id ? " on" : ""}`;
      pin.dataset.theirs = note.id;
      pin.setAttribute("aria-label", `Comment in the PDF: ${note.text}`);
      Object.assign(pin.style, {
        left: `${Math.min(x0, x1) * unit}px`, top: `${Math.min(y0, y1) * unit}px`,
        width: `${Math.max(14, Math.abs(x1 - x0) * unit)}px`, height: `${Math.max(14, Math.abs(y1 - y0) * unit)}px`,
      });
      sheet.el.append(pin);
    }
    place();
  }
  const redraw = (page: number) => { const sheet = host.sheet(page); if (sheet) overlay(sheet); };
  function redrawAll() { for (const page of host.pages()) if (host.sheet(page.id)?.view) redraw(page.id); }

  // ── The box ──
  function boxHtml(): string {
    if (reading) return `<p>${reading.note.author ? `<b>${esc(reading.note.author)}</b>\n` : ""}${esc(reading.note.text)}</p><div><button type="button" class="st-b" data-comment="done">Done</button></div>`;
    if (!open) return "";
    const number = list().find(l => l.note.id === open!.note.id)?.number ?? "";
    return `<textarea data-comment-text rows="3" placeholder="Write a note" aria-label="Comment ${number}">${esc(open.text)}</textarea><div><button type="button" class="lk" data-comment="delete">Delete</button><button type="button" class="st-b" data-comment="done">Done</button></div>`;
  }

  function showBox() {
    box?.remove();
    box = null;
    if ((!open && !reading) || phone.matches) return;
    box = document.createElement("div");
    box.className = "nt";
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Comment");
    box.innerHTML = boxHtml();
    host.middle.append(box);
    box.addEventListener("input", typed);
    box.addEventListener("click", clicked);
    box.addEventListener("keydown", e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } });
    place();
    const field = box.querySelector("textarea");
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(field.value.length, field.value.length);
  }

  /** Beside its mark, wherever there is room */
  function place() {
    const page = open?.page ?? reading?.page;
    if (!box || page === undefined) return;
    const pin = host.sheet(page)?.el.querySelector<HTMLElement>(open ? `[data-note="${open.note.id}"]` : `[data-theirs="${CSS.escape(reading!.note.id)}"]`);
    const area = host.middle.getBoundingClientRect(), mark = pin?.getBoundingClientRect();
    box.style.visibility = !mark || mark.bottom < area.top || mark.top > area.bottom ? "hidden" : "";
    if (!mark) return;
    const w = box.offsetWidth, h = box.offsetHeight, right = mark.right + 12 + w < area.right - 10, low = mark.bottom + 10 + h < area.bottom - 76;
    box.style.left = `${(right ? mark.right + 12 : Math.max(area.left + 10, Math.min(mark.left - 20, area.right - w - 12))) - area.left}px`;
    box.style.top = `${Math.max(8, (right ? Math.min(mark.top - 8, area.bottom - 84 - h) : low ? mark.bottom + 10 : mark.top - 10 - h) - area.top)}px`;
  }

  function typed(e: Event) {
    if (!open || (e.target as HTMLElement).dataset.commentText === undefined) return;
    open.text = (e.target as HTMLTextAreaElement).value;
    const item = document.querySelector("#pdf-editor-page .cmts .on em");
    if (item) item.textContent = open.text || "New comment";
  }
  function clicked(e: Event) {
    const what = (e.target as HTMLElement).closest<HTMLElement>("[data-comment]")?.dataset.comment;
    if (what === "done") close();
    else if (what === "delete" && open) remove(open.page, open.note.id);
  }

  // ── Actions ──
  function add(sheet: Sheet, x: number, y: number) {
    close();
    const matrix = matrixOf(sheet);
    if (!matrix || !host.canEdit()) return;
    const [px, py] = apply(invert(matrix), x, y);
    open = { page: sheet.id, note: { id: host.nextId(), x: px, y: py, text: "" }, fresh: true, text: "" };
    redrawAll();
    showBox();
    host.changed();
  }

  function openNote(page: number, id: number, go = false) {
    if (open?.note.id === id) return;
    close();
    const note = host.notes().get(page)?.find(n => n.id === id);
    if (!note) return;
    open = { page, note, fresh: false, text: note.text };
    const sheet = host.sheet(page), matrix = sheet && matrixOf(sheet);
    if (go) { const [x, y] = matrix ? apply(matrix, note.x, note.y) : [0, 0]; host.show(page, { x, y }); }
    redraw(page);
    showBox();
    host.changed();
  }

  /** Close the box and keep what was written. True if one was open. */
  function close(): boolean {
    if (reading) { const { page } = reading; reading = null; showBox(); redraw(page); host.changed(); return true; }
    if (!open) return false;
    const { page, note, fresh, text } = open;
    open = null;
    box?.remove();
    box = null;
    const own = host.notes().get(page) ?? [], now = text.trim();
    if (fresh ? now : now !== note.text) {
      host.change(page, fresh ? [...own, { ...note, text: now }] : now ? own.map(n => n.id === note.id ? { ...n, text: now } : n) : own.filter(n => n.id !== note.id));
    }
    redrawAll();
    host.changed();
    return true;
  }

  function remove(page: number, id: number) {
    const was = open;
    if (open?.note.id === id) { open = null; box?.remove(); box = null; } else close();
    if (!was?.fresh || was.note.id !== id) host.change(page, (host.notes().get(page) ?? []).filter(n => n.id !== id));
    redrawAll();
    host.changed();
  }

  // ── Mouse and touch on the marks ──
  function pressed(e: PointerEvent, sheet: Sheet, pin: HTMLElement) {
    e.stopPropagation();
    const id = Number(pin.dataset.note), note = notesOf(sheet.id).find(n => n.id === id), matrix = matrixOf(sheet);
    if (pin.dataset.theirs || !note || !matrix || e.button) return;
    const from = { x: e.clientX, y: e.clientY }, start = apply(matrix, note.x, note.y), unit = host.unit();
    let moved = false, at = start;
    pin.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - from.x, ev.clientY - from.y) < 5) return;
      moved = true;
      const box = sheet.el.getBoundingClientRect(), inside = (n: number, most: number) => Math.max(0, Math.min(most / unit, n));
      at = [inside(start[0] + (ev.clientX - from.x) / unit, box.width - 20), inside(start[1] + (ev.clientY - from.y) / unit, box.height)];
      pin.style.left = `${at[0] * unit}px`;
      pin.style.top = `${at[1] * unit}px`;
      place();
    };
    const up = () => {
      pin.removeEventListener("pointermove", move);
      pin.removeEventListener("pointerup", up);
      pin.removeEventListener("pointercancel", up);
      if (!moved || !host.canEdit()) return;
      pin.dataset.moved = "1";
      const [x, y] = apply(invert(matrix), ...at);
      if (open?.note.id === id) open.note = { ...open.note, x, y };
      const own = host.notes().get(sheet.id) ?? [];
      if (own.some(n => n.id === id)) host.change(sheet.id, own.map(n => n.id === id ? { ...n, x, y } : n));
      redraw(sheet.id);
    };
    pin.addEventListener("pointermove", move);
    pin.addEventListener("pointerup", up);
    pin.addEventListener("pointercancel", up);
  }

  function pinClicked(sheet: Sheet, pin: HTMLElement) {
    if (pin.dataset.moved) { delete pin.dataset.moved; return; }
    if (!pin.dataset.theirs) { openNote(sheet.id, Number(pin.dataset.note)); return; }
    close();
    const page = pageOf(sheet.id)!, found = theirs.get(`${page.source}|${page.index}`);
    const note = Array.isArray(found) && found.find(n => n.id === pin.dataset.theirs);
    if (!note) return;
    reading = { page: sheet.id, note };
    showBox();
    redraw(sheet.id);
    host.changed();
  }

  /** The list for the side panel */
  function listHtml(): string {
    const all = list();
    return all.length ? `<ul class="cmts">${all.map(({ page, at, number, note }) => {
      const on = open?.note.id === note.id;
      return `<li class="${on ? "on" : ""}"><button type="button" data-goto="${note.id}" data-page="${page}" aria-current="${on}"><b>${number}</b><span><em>${esc((on ? open!.text : note.text) || "New comment")}</em><small>Page ${at + 1}</small></span></button>` +
        `<button type="button" class="ib" data-uncomment="${note.id}" data-page="${page}" aria-label="Delete comment ${number}">${icon("bin")}</button></li>`;
    }).join("")}</ul>` : "";
  }

  return {
    overlay, redrawAll, place, add, openNote, close, remove, list, listHtml, boxHtml, pressed, pinClicked, typed, clicked,
    isOpen: () => !!(open || reading),
    title: () => reading ? "Comment in the PDF" : open ? `Comment ${list().find(l => l.note.id === open!.note.id)?.number}` : "Comments",
    /** Leave what is open without keeping it, because the document has changed under it */
    drop() { open = null; reading = null; box?.remove(); box = null; },
    reset() { open = null; reading = null; box?.remove(); box = null; theirs.clear(); },
  };
}

/** Draw the marks on a thumbnail whose canvas has `scale` pixels per point. */
export function paintNotes(ctx: CanvasRenderingContext2D, notes: Note[], toCanvas: Matrix) {
  const size = Math.max(9, ctx.canvas.width * 0.055);
  for (const note of notes) {
    const [x, y] = apply(toCanvas, note.x, note.y);
    ctx.beginPath();
    ctx.roundRect(x, y - size, size, size, [size / 2, size / 2, size / 2, size / 9]);
    ctx.fillStyle = "#161618";
    ctx.fill();
    ctx.lineWidth = size / 9;
    ctx.strokeStyle = "#fff";
    ctx.stroke();
  }
}
