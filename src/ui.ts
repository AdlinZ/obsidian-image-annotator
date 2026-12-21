import { getLanguage, Modal, App, setIcon } from "obsidian";

export function tr(zh: string, en: string): string { return getLanguage().toLowerCase().startsWith("zh") ? zh : en; }
export function iconButton(parent: HTMLElement, icon: string, title: string, action: () => void): HTMLButtonElement {
  const button = parent.createEl("button", { cls: "vf-ia-icon-button", attr: { type: "button", title, "aria-label": title } });
  setIcon(button, icon);
  button.addEventListener("click", action);
  return button;
}

// Lets a dialog be dragged by its title, so it can be moved off the part of the image it covers.
export function makeDraggable(modal: Modal): void {
  const handle = modal.titleEl, box = modal.modalEl;
  let x = 0, y = 0;
  box.addClass("vf-ia-draggable");
  handle.addClass("vf-ia-drag-handle");
  handle.addEventListener("pointerdown", event => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX - x, startY = event.clientY - y;
    const move = (moved: PointerEvent): void => {
      x = moved.clientX - startX; y = moved.clientY - startY;
      box.style.setProperty("--vf-ia-dx", `${x}px`); box.style.setProperty("--vf-ia-dy", `${y}px`);
    };
    const end = (): void => { handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", end); handle.removeEventListener("pointercancel", end); };
    handle.setPointerCapture(event.pointerId);
    handle.addEventListener("pointermove", move); handle.addEventListener("pointerup", end); handle.addEventListener("pointercancel", end);
  });
}

export interface Size { width: number; height: number }
export function size(value: unknown): Size | null {
  const v = value as Partial<Size> | null;
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 200 && n <= 20000;
  return v && ok(v.width) && ok(v.height) ? { width: Math.round(v.width), height: Math.round(v.height) } : null;
}

// Lets a dialog be resized by dragging any side or corner. The dialog stays centred, so the opposite side moves
// the same distance the other way. Double-clicking a side or corner goes back to the default size.
export function makeResizable(modal: Modal, initial: Size | null, changed: (value: Size | null) => void): void {
  const box = modal.modalEl;
  const apply = (value: Size | null): void => {
    if (value) { box.style.setProperty("--vf-ia-width", `${value.width}px`); box.style.setProperty("--vf-ia-height", `${value.height}px`); }
    else { box.style.removeProperty("--vf-ia-width"); box.style.removeProperty("--vf-ia-height"); }
  };
  apply(initial);
  box.addClass("vf-ia-resizable");
  const sides: [string, number, number][] = [["e", 1, 0], ["w", -1, 0], ["s", 0, 1], ["n", 0, -1], ["se", 1, 1], ["sw", -1, 1], ["ne", 1, -1], ["nw", -1, -1]];
  for (const [name, h, v] of sides) {
    const handle = box.createDiv({ cls: `vf-ia-resize vf-ia-resize-${name}` });
    handle.addEventListener("dblclick", () => { apply(null); changed(null); });
    handle.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      event.preventDefault(); event.stopPropagation();
      const rect = box.getBoundingClientRect(), view = box.ownerDocument.defaultView!;
      let value: Size | null = null;
      const fit = (wanted: number, limit: number): number => Math.round(Math.max(Math.min(280, limit), Math.min(limit, wanted)));
      const move = (moved: PointerEvent): void => {
        value = {
          width: fit(rect.width + 2 * h * (moved.clientX - event.clientX), view.innerWidth),
          height: fit(rect.height + 2 * v * (moved.clientY - event.clientY), view.innerHeight)
        };
        apply(value);
      };
      const end = (): void => {
        handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", end); handle.removeEventListener("pointercancel", end);
        if (value) changed(value);
      };
      handle.setPointerCapture(event.pointerId);
      handle.addEventListener("pointermove", move); handle.addEventListener("pointerup", end); handle.addEventListener("pointercancel", end);
    });
  }
}

export class ConfirmModal extends Modal {
  private settled = false;
  constructor(app: App, private titleText: string, private acceptText: string, private resolve: (result: boolean) => void) { super(app); }
  onOpen(): void {
    this.setTitle(this.titleText);
    const actions = this.contentEl.createDiv({ cls: "vf-ia-dialog-actions" });
    const cancel = actions.createEl("button", { text: tr("继续编辑", "Keep editing") });
    cancel.addEventListener("click", () => this.finish(false));
    actions.createEl("button", { text: this.acceptText, cls: "mod-warning" }).addEventListener("click", () => this.finish(true));
    cancel.focus();
  }
  onClose(): void { if (!this.settled) { this.settled = true; this.resolve(false); } this.contentEl.empty(); }
  private finish(value: boolean): void { this.settled = true; this.resolve(value); this.close(); }
}

export function confirmDiscard(app: App): Promise<boolean> {
  return new Promise(resolve => new ConfirmModal(app, tr("放弃未保存的标注？", "Discard unsaved annotations?"), tr("放弃更改", "Discard changes"), resolve).open());
}

type ValueMode = "text" | "number" | "title";
class ValueModal extends Modal {
  private settled = false;
  constructor(app: App, private initial: string, private mode: ValueMode, private resolve: (value: string | null) => void) { super(app); }
  onOpen(): void {
    const numeric = this.mode === "number";
    const label = numeric ? tr("编号", "Number") : this.mode === "title" ? tr("图片标题（可留空）", "Picture title (optional)") : tr("标注文字", "Annotation text");
    this.setTitle(label);
    makeDraggable(this);
    const input = this.mode === "text" ? this.contentEl.createEl("textarea") : this.contentEl.createEl("input", { type: numeric ? "number" : "text" });
    input.addClass("vf-ia-text-input");
    input.value = this.initial;
    input.setAttribute("aria-label", label);
    if (input instanceof HTMLInputElement) { if (numeric) { input.min = "1"; input.max = "9999"; input.step = "1"; } else input.maxLength = 200; }
    const actions = this.contentEl.createDiv({ cls: "vf-ia-dialog-actions" });
    actions.createEl("button", { text: tr("取消", "Cancel") }).addEventListener("click", () => this.finish(null));
    const submit = actions.createEl("button", { text: tr("确定", "Apply"), cls: "mod-cta" });
    const valid = (): boolean => numeric ? /^\d+$/.test(input.value) && Number(input.value) > 0 && Number(input.value) <= 9999
      : this.mode === "title" ? input.value.length <= 200 : !!input.value.trim() && input.value.length <= 10000;
    const update = (): void => { submit.disabled = !valid(); };
    input.addEventListener("input", update);
    input.addEventListener("keydown", rawEvent => {
      const event = rawEvent as KeyboardEvent;
      if (event.key === "Enter" && (this.mode !== "text" || event.ctrlKey || event.metaKey) && valid()) { event.preventDefault(); this.finish(input.value.trim()); }
    });
    submit.addEventListener("click", () => { if (valid()) this.finish(input.value.trim()); });
    update();
    input.focus();
    input.select();
  }
  onClose(): void { if (!this.settled) { this.settled = true; this.resolve(null); } this.contentEl.empty(); }
  private finish(value: string | null): void { this.settled = true; this.resolve(value); this.close(); }
}
export function promptValue(app: App, initial = "", mode: ValueMode = "text"): Promise<string | null> {
  return new Promise(resolve => new ValueModal(app, initial, mode, resolve).open());
}

// Shows a pasted picture at a readable size; clicking it switches between fitting the window and its real size.
export class PictureModal extends Modal {
  constructor(app: App, private titleText: string, private src: string, private closed: () => void, private annotate?: () => void) { super(app); }
  onOpen(): void {
    this.modalEl.addClass("vf-ia-viewer");
    // A badge opens on one click; the second click of a habitual double-click must not close or zoom the viewer.
    const opened = Date.now();
    for (const name of ["pointerdown", "mousedown", "click"]) this.containerEl.addEventListener(name, event => {
      if (Date.now() - opened < 400 && !(event.target as Element | null)?.closest?.("button")) { event.stopImmediatePropagation(); event.preventDefault(); }
    }, true);
    this.setTitle(this.titleText || tr("贴图", "Pasted picture"));
    makeDraggable(this);
    const frame = this.contentEl.createDiv({ cls: "vf-ia-viewer-frame" });
    const picture = frame.createEl("img", { attr: { src: this.src, alt: this.titleText } });
    picture.addEventListener("click", () => frame.toggleClass("is-actual", !frame.classList.contains("is-actual")));
    const annotate = this.annotate;
    if (!annotate) return;
    const actions = this.contentEl.createDiv({ cls: "vf-ia-dialog-actions" });
    actions.createEl("button", { text: tr("标注这张图片", "Annotate this picture"), cls: "mod-cta" }).addEventListener("click", () => { this.close(); annotate(); });
  }
  onClose(): void { this.contentEl.empty(); this.closed(); }
}
