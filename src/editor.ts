import { App, Component, Modal, Notice, TFile, normalizePath } from "obsidian";
import { bounds, clamp, clone, defaults, DrawTool, drawItem, hitTest, Item, ItemType, moveItem, Point, Preferences, Tool } from "./model";
import { hash, imageData, Layer, PictureEdit, readDocument, SIDECAR, writeDocument } from "./storage";
import { chooseEmbeds, EmbedContext, refreshImages, replaceEmbeds } from "./embeds";
import { canCopyFiles, copyFileToClipboard, stageClipboardFile } from "./clipboard";
import { confirmDiscard, iconButton, makeResizable, PictureModal, promptValue, Size, tr } from "./ui";

export interface EditorHost {
  preferences: Preferences;
  remember(value: Preferences): void;
  tool: DrawTool;
  rememberTool(value: DrawTool): void;
  // The size the editor window was last dragged to, or null for the default.
  windowSize: Size | null;
  rememberWindowSize(value: Size | null): void;
  clipboardDir: string;
  savingPaths: Set<string>;
}

const MOVABLE: readonly ItemType[] = ["rect", "arrow", "line", "highlight", "text", "image"];
const EDITABLE: readonly ItemType[] = ["text", "number", "image"];
const CURSORS = ["move", "ew", "ns", "nwse", "nesw"] as const;
type DragKind = "draw" | "move" | "edge" | "resize" | "pan";
interface Edges { l: boolean; r: boolean; t: boolean; b: boolean }
type Grab = "move" | "resize" | Edges;
function decode(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Image decode failed"));
    image.src = src;
  });
}

// A pasted picture opened for annotating on its own: nothing is read from or written to a file, the result is handed back.
export interface NestedSource {
  title: string;
  baseImage: string;
  items: Item[];
  save(result: PictureEdit): void | Promise<void>;
  closed?(): void;
}

export class ImageAnnotatorModal extends Modal {
  private events = new Component();
  private canvas!: HTMLCanvasElement;
  private ctx!: CanvasRenderingContext2D;
  private stage!: HTMLElement;
  private wrap!: HTMLElement;
  private toolbar!: HTMLElement;
  private status!: HTMLElement;
  private zoomLabel!: HTMLElement;
  private colorInput!: HTMLInputElement;
  private widthInput!: HTMLInputElement;
  private sizeInput!: HTMLInputElement;
  private undoButton!: HTMLButtonElement;
  private redoButton!: HTMLButtonElement;
  private deleteButton!: HTMLButtonElement;
  private editButton!: HTMLButtonElement;
  private saveButton!: HTMLButtonElement;
  private copyButton!: HTMLButtonElement;
  private panButton!: HTMLButtonElement;
  private image!: HTMLImageElement;
  private baseImage = "";
  private sourcePath = "";
  private originalHash = "";
  private initialPath = "";
  private items: Item[] = [];
  // Pasted pictures as PNG data URLs by asset id, for the viewer and the saved document.
  private assetData = new Map<string, string>();
  // Editable sources of the pasted pictures that were annotated, by the asset id of the flattened result.
  private layers = new Map<string, Layer>();
  private past: Item[][] = [];
  private future: Item[][] = [];
  private savedState = "[]";
  private selected = -1;
  private tool: Tool = "rect";
  private prefs: Preferences = { ...defaults };
  private zoom = 1;
  private fitted = true;
  private ready = false;
  private busy = false;
  private closed = false;
  private closing = false;
  private prompting = false;
  private spaceDown = false;
  private panMode = false;
  private draft: Item | null = null;
  // Index of the object just made with the current tool. Picking a colour recolours it, and most kinds (not pen
  // strokes, redactions or numbers) can be dragged to a new place without switching to Select.
  // A rectangle or highlight can also have each side (or a corner) dragged on its own. Text just placed is also
  // selected, so its handle, the size field and the colours keep working on it.
  private recent = -1;
  private drag: { kind: DragKind; index: number; edges: Edges | null; start: Point; before: Item[]; scrollX: number; scrollY: number; pointer: number } | null = null;

  constructor(app: App, private file: TFile, private embedContext: EmbedContext | null, private host: EditorHost, private nested: NestedSource | null = null) {
    super(app);
    this.prefs = { ...host.preferences };
    this.tool = host.tool;
    this.initialPath = file.path;
  }

  onOpen(): void {
    this.events.load();
    this.modalEl.addClass("vf-image-annotator-modal");
    makeResizable(this, this.host.windowSize, value => this.host.rememberWindowSize(value));
    this.setTitle(this.nested ? `${this.file.name} › ${this.nested.title || tr("贴图", "Pasted picture")}` : this.file.name);
    const shell = this.contentEl.createDiv({ cls: "vf-ia-shell" });
    this.toolbar = shell.createDiv({ cls: "vf-ia-toolbar", attr: { "aria-label": tr("标注工具", "Annotation tools") } });
    this.buildToolbar();
    this.stage = shell.createDiv({ cls: "vf-ia-stage", attr: { tabindex: "0", "aria-label": tr("图片画布", "Image canvas") } });
    const surface = this.stage.createDiv({ cls: "vf-ia-surface" });
    this.wrap = surface.createDiv({ cls: "vf-ia-canvas-wrap" });
    this.canvas = this.wrap.createEl("canvas");
    this.canvas.setAttribute("aria-label", tr("标注画布", "Annotation canvas"));
    this.ctx = this.canvas.getContext("2d")!;
    const footer = shell.createDiv({ cls: "vf-ia-footer" });
    this.status = footer.createDiv({ cls: "vf-ia-status", attr: { role: "status" } });
    this.status.setText(tr("正在加载图片…", "Loading image…"));
    this.events.registerDomEvent(this.stage, "pointerdown", this.pointerDown);
    this.events.registerDomEvent(this.stage, "pointermove", this.pointerMove);
    this.events.registerDomEvent(this.stage, "pointerup", () => this.endDrag(false));
    this.events.registerDomEvent(this.stage, "pointercancel", () => this.endDrag(true));
    this.events.registerDomEvent(this.stage, "dblclick", this.doubleClick);
    this.events.registerDomEvent(this.modalEl, "keydown", this.keyDown);
    this.events.registerDomEvent(this.modalEl.ownerDocument, "paste", this.paste);
    this.events.registerDomEvent(this.modalEl.ownerDocument, "keyup", event => { if (event.code === "Space") this.setPan(false); });
    this.events.registerDomEvent(this.modalEl.ownerDocument.defaultView!, "blur", () => { this.setPan(false); this.endDrag(true); });
    this.events.registerDomEvent(this.stage, "wheel", event => {
      if (!(event.ctrlKey || event.metaKey) || !this.ready) return;
      event.preventDefault();
      this.setZoom(this.zoom * (event.deltaY < 0 ? 1.1 : 1 / 1.1), { x: event.clientX, y: event.clientY });
    }, { passive: false });
    const observer = new ResizeObserver(() => { if (this.ready && this.fitted) this.fit(); });
    observer.observe(this.stage);
    this.events.register(() => observer.disconnect());
    this.refresh();
    void this.load().catch(error => {
      if (this.closed) return;
      console.error("Image Annotator: load failed", error);
      new Notice(tr("无法打开标注数据：图片或标注文件已变化或损坏。原文件保持不变。", "Could not open annotations: the image or annotation file changed or is invalid. Original files are unchanged."));
      this.closed = true;
      super.close();
    });
  }

  close(): void {
    if (this.closed) return;
    if (this.busy || this.prompting || this.closing) return;
    this.endDrag(true);
    if (this.dirty()) {
      this.closing = true;
      void confirmDiscard(this.app).then(discard => {
        this.closing = false;
        if (discard) { this.closed = true; super.close(); }
      });
    } else { this.closed = true; super.close(); }
  }

  onClose(): void { this.closed = true; this.events.unload(); this.contentEl.empty(); this.nested?.closed?.(); }

  private async load(): Promise<void> {
    if (this.nested) {
      this.image = await decode(this.nested.baseImage);
      if (this.closed) return;
      this.canvas.width = this.image.naturalWidth; this.canvas.height = this.image.naturalHeight;
      this.baseImage = this.nested.baseImage;
      this.items = clone(this.nested.items);
      this.savedState = JSON.stringify(this.items);
      this.ready = true;
      this.fit(); this.refresh(); this.stage.focus();
      return;
    }
    const bytes = await this.app.vault.readBinary(this.file);
    this.originalHash = await hash(bytes);
    const document = await readDocument(this.app, this.file, bytes);
    if (this.closed) return;
    this.image = new Image();
    await new Promise<void>((resolve, reject) => {
      this.image.onload = () => resolve();
      this.image.onerror = () => reject(new Error("Image decode failed"));
      this.image.src = document?.baseImage ?? imageData(bytes, this.file.extension);
    });
    if (this.closed) return;
    if (!this.image.naturalWidth || !this.image.naturalHeight) throw new Error("Empty image");
    this.canvas.width = this.image.naturalWidth;
    this.canvas.height = this.image.naturalHeight;
    // Rasterize animated inputs once so every subsequent edit uses the same frame.
    this.ctx.drawImage(this.image, 0, 0);
    this.baseImage = document?.baseImage ?? this.canvas.toDataURL("image/png");
    if (!document) {
      await new Promise<void>((resolve, reject) => {
        this.image.onload = () => resolve();
        this.image.onerror = () => reject(new Error("Snapshot decode failed"));
        this.image.src = this.baseImage;
      });
    }
    for (const [id, data] of Object.entries(document?.assets ?? {})) this.assetData.set(id, data);
    for (const [id, layer] of Object.entries(document?.layers ?? {})) this.layers.set(id, layer);
    if (this.closed) return;
    this.sourcePath = document?.sourcePath ?? this.file.path;
    this.items = document ? clone(document.items) : [];
    this.savedState = JSON.stringify(this.items);
    this.ready = true;
    this.fit();
    this.refresh();
    this.stage.focus();
  }

  private buildToolbar(): void {
    const tools: Array<[Tool, string, string]> = [
      ["select", "mouse-pointer-2", tr("选择", "Select")], ["rect", "square", tr("矩形", "Rectangle")],
      ["arrow", "arrow-up-right", tr("箭头", "Arrow")], ["pen", "pencil", tr("画笔", "Pen")], ["line", "slash", tr("直线", "Line")],
      ["text", "type", tr("文字", "Text")], ["number", "list-ordered", tr("编号", "Number")],
      ["redact", "square-dashed-bottom-code", tr("实心遮挡", "Solid redaction")], ["highlight", "highlighter", tr("高亮", "Highlight")]
    ];
    const group = this.toolbar.createDiv({ cls: "vf-ia-tool-group" });
    for (const [tool, icon, title] of tools) {
      const button = iconButton(group, icon, title, () => {
        if (!this.ready || this.busy) return;
        this.endDrag(true); this.panMode = false; this.setPan(false); this.tool = tool; this.selected = -1; this.recent = -1; this.refresh(); this.stage.focus();
        // The next session starts with the last drawing tool; selecting an object is not something to resume.
        if (tool !== "select") this.host.rememberTool(tool);
      });
      button.dataset.tool = tool;
    }
    if (!this.nested) iconButton(group, "image-plus", tr("粘贴图片", "Paste image"), () => void this.pasteFromClipboard());
    const settings = this.toolbar.createDiv({ cls: "vf-ia-settings-group" });
    for (const color of ["#e11d48", "#facc15", "#16a34a", "#2563eb", "#111111", "#ffffff"]) {
      const swatch = settings.createEl("button", { cls: "vf-ia-swatch", attr: { type: "button", title: color, "aria-label": color } });
      swatch.style.setProperty("--swatch", color);
      swatch.dataset.color = color;
      swatch.addEventListener("click", () => this.changeStyle({ color }));
    }
    this.colorInput = settings.createEl("input", { type: "color", attr: { title: tr("自定义颜色", "Custom color"), "aria-label": tr("自定义颜色", "Custom color") } });
    this.colorInput.addEventListener("change", () => this.changeStyle({ color: this.colorInput.value }));
    const numeric = (title: string, min: number, max: number, key: "width" | "size"): HTMLInputElement => {
      const label = settings.createEl("label", { cls: "vf-ia-field" });
      label.createSpan({ text: title });
      const input = label.createEl("input", { type: "number", attr: { min: String(min), max: String(max), step: "1", "aria-label": title } });
      input.addEventListener("change", () => this.changeStyle({ [key]: clamp(Number(input.value) || this.prefs[key], min, max) }));
      return input;
    };
    this.widthInput = numeric(tr("线宽", "Width"), 1, 30, "width");
    this.sizeInput = numeric(tr("字号", "Size"), 10, 160, "size");
    const actions = this.toolbar.createDiv({ cls: "vf-ia-actions" });
    this.editButton = iconButton(actions, "file-pen-line", tr("编辑内容", "Edit content"), () => void this.editSelected());
    this.deleteButton = iconButton(actions, "trash-2", tr("删除标注", "Delete annotation"), () => this.removeSelected());
    this.undoButton = iconButton(actions, "undo-2", tr("撤销", "Undo"), () => this.undo());
    this.redoButton = iconButton(actions, "redo-2", tr("重做", "Redo"), () => this.redo());
    const zoomControls = this.toolbar.createDiv({ cls: "vf-ia-zoom-controls" });
    iconButton(zoomControls, "zoom-out", tr("缩小", "Zoom out"), () => this.setZoom(this.zoom / 1.25));
    this.zoomLabel = zoomControls.createSpan({ cls: "vf-ia-zoom-label" });
    iconButton(zoomControls, "zoom-in", tr("放大", "Zoom in"), () => this.setZoom(this.zoom * 1.25));
    iconButton(zoomControls, "scan", tr("适应窗口", "Fit to window"), () => this.fit());
    iconButton(zoomControls, "scan-search", tr("原始大小", "Actual size"), () => this.setZoom(1));
    this.panButton = iconButton(zoomControls, "hand", tr("拖动画布", "Pan canvas"), () => {
      if (!this.ready || this.busy || this.drag) return;
      this.panMode = !this.panMode; this.setPan(false); this.stage.focus();
    });
    const output = this.toolbar.createDiv({ cls: "vf-ia-output" });
    this.copyButton = iconButton(output, "copy", tr("复制图片", "Copy image"), () => this.copy());
    if (!this.nested && canCopyFiles(this.app)) iconButton(output, "files", tr("复制文件", "Copy file"), () => void this.copyFile());
    this.saveButton = iconButton(output, "save", tr("保存 PNG", "Save PNG"), () => void this.save());
    this.saveButton.addClass("mod-cta");
  }

  private changeStyle(value: Partial<Preferences>): void {
    if (!this.ready || this.busy || this.drag) return;
    this.prefs = { ...this.prefs, ...value };
    // A selected object takes every style; one that was only just drawn takes the colour.
    const index = this.selected >= 0 ? this.selected : value.color !== undefined ? this.recent : -1, item = this.items[index];
    if (item) {
      const before = clone(this.items);
      this.items[index] = { ...item, ...(this.selected >= 0 ? value : { color: value.color }) };
      this.commit(before);
    }
    this.host.remember({ ...this.prefs });
    this.refresh();
  }

  private fit(): void {
    if (!this.ready) return;
    this.setZoom(Math.min(1, (this.stage.clientWidth - 32) / this.canvas.width, (this.stage.clientHeight - 32) / this.canvas.height));
    this.fitted = true;
  }

  private setZoom(value: number, anchor?: Point): void {
    if (!this.ready || this.drag) return;
    const rect = this.canvas.getBoundingClientRect();
    const stageRect = this.stage.getBoundingClientRect();
    const center = anchor ?? { x: stageRect.left + this.stage.clientWidth / 2, y: stageRect.top + this.stage.clientHeight / 2 };
    const pixel = { x: (center.x - rect.left) / this.zoom, y: (center.y - rect.top) / this.zoom };
    this.zoom = clamp(value, 0.01, 8);
    this.fitted = false;
    this.wrap.style.setProperty("--canvas-width", `${this.canvas.width * this.zoom}px`);
    this.wrap.style.setProperty("--canvas-height", `${this.canvas.height * this.zoom}px`);
    this.zoomLabel.setText(`${Math.round(this.zoom * 100)}%`);
    const after = this.canvas.getBoundingClientRect();
    this.stage.scrollLeft += after.left + pixel.x * this.zoom - center.x;
    this.stage.scrollTop += after.top + pixel.y * this.zoom - center.y;
    this.draw();
  }

  private point(event: MouseEvent): Point {
    const rect = this.canvas.getBoundingClientRect();
    return { x: clamp((event.clientX - rect.left) / this.zoom, 0, this.canvas.width), y: clamp((event.clientY - rect.top) / this.zoom, 0, this.canvas.height) };
  }

  private pointerDown = (event: PointerEvent): void => {
    if (!this.ready || this.busy || this.prompting || this.drag || event.button !== 0 && event.button !== 1) return;
    if (event.target !== this.canvas && !this.spaceDown && !this.panMode && event.button !== 1) return;
    event.preventDefault();
    this.stage.focus();
    const p = this.point(event), before = clone(this.items);
    const begin = (kind: DragKind, index = this.selected, edges: Edges | null = null): void => {
      this.drag = { kind, index, edges, start: kind === "pan" ? { x: event.clientX, y: event.clientY } : p, before, scrollX: this.stage.scrollLeft, scrollY: this.stage.scrollTop, pointer: event.pointerId };
      this.stage.setPointerCapture(event.pointerId);
    };
    if (this.spaceDown || this.panMode || event.button === 1) { begin("pan"); return; }
    if (this.tool === "select") {
      const selected = this.items[this.selected];
      if (selected) {
        const b = bounds(selected, this.ctx);
        if (Math.hypot(p.x - b.x - b.w, p.y - b.y - b.h) < 12 / this.zoom) { begin("resize"); return; }
      }
      const hit = this.selectGrab(p);
      this.selected = hit ? hit.index : -1;
      if (hit) begin(hit.edges ? "edge" : "move", hit.index, hit.edges);
      this.refresh();
      return;
    }
    const grab = this.recentGrab(p);
    if (grab) { begin(typeof grab === "string" ? grab : "edge", this.recent, typeof grab === "string" ? null : grab); return; }
    this.selected = -1; this.recent = -1;
    if (this.tool === "text") { this.refresh(); void this.addText(p); return; }
    const item: Item = { type: this.tool, ...this.prefs, points: [p, { ...p }] };
    if (this.tool === "number") {
      item.points = [p];
      item.number = Math.min(9999, Math.max(0, ...this.items.filter(i => i.type === "number").map(i => i.number ?? 0)) + 1);
      this.items.push(item); this.recent = this.items.length - 1; this.commit(before); this.refresh(); return;
    }
    if (this.tool === "pen") item.points = [p];
    this.draft = item;
    begin("draw");
    this.draw();
  };

  private pointerMove = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag) { this.setCursor(event.target === this.canvas ? this.hoverGrab(this.point(event)) : null); return; }
    if (drag.pointer !== event.pointerId) return;
    const p = this.point(event);
    if (drag.kind === "pan") {
      this.stage.scrollLeft = drag.scrollX - event.clientX + drag.start.x;
      this.stage.scrollTop = drag.scrollY - event.clientY + drag.start.y;
    } else if (drag.kind === "draw" && this.draft) {
      if (this.draft.type === "pen") {
        const previous = this.draft.points[this.draft.points.length - 1];
        if (Math.hypot(p.x - previous.x, p.y - previous.y) > 0.7 / this.zoom && this.draft.points.length < 100000) this.draft.points.push(p);
      } else this.draft.points[1] = p;
    } else if (drag.kind === "move") {
      this.items[drag.index] = moveItem(drag.before[drag.index], p.x - drag.start.x, p.y - drag.start.y);
    } else if (drag.kind === "edge" && drag.edges) {
      const item = drag.before[drag.index], b = bounds(item, this.ctx), e = drag.edges, dx = p.x - drag.start.x, dy = p.y - drag.start.y;
      const x1 = b.x + (e.l ? dx : 0), x2 = b.x + b.w + (e.r ? dx : 0), y1 = b.y + (e.t ? dy : 0), y2 = b.y + b.h + (e.b ? dy : 0);
      // A side dragged past the opposite one flips the shape; a collapsed shape is not accepted.
      if (Math.abs(x2 - x1) >= 1 && Math.abs(y2 - y1) >= 1) this.items[drag.index] = { ...item, points: [{ x: Math.min(x1, x2), y: Math.min(y1, y2) }, { x: Math.max(x1, x2), y: Math.max(y1, y2) }] };
    } else if (drag.kind === "resize") {
      const item = drag.before[drag.index], b = bounds(item, this.ctx);
      const sx = Math.max(0.1, (p.x - b.x) / Math.max(1, b.w)), sy = Math.max(0.1, (p.y - b.y) / Math.max(1, b.h));
      if (item.type === "text" || item.type === "number" || item.type === "image") {
        const size = clamp(item.size * Math.max(sx, sy), 10, 160), ratio = size / item.size;
        this.items[drag.index] = { ...item, size, points: item.points.map(point => ({ x: b.x + (point.x - b.x) * ratio, y: b.y + (point.y - b.y) * ratio })) };
      } else this.items[drag.index] = { ...item, points: item.points.map(point => ({ x: b.x + (point.x - b.x) * sx, y: b.y + (point.y - b.y) * sy })) };
    }
    this.draw();
  };

  private endDrag(cancel: boolean): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    if (this.stage.hasPointerCapture(drag.pointer)) this.stage.releasePointerCapture(drag.pointer);
    if (cancel) this.items = drag.before;
    else if (this.draft) {
      const first = this.draft.points[0], last = this.draft.points[this.draft.points.length - 1];
      const valid = this.draft.type === "pen" ? this.draft.points.length > 1 : this.draft.type === "arrow" || this.draft.type === "line" ? Math.hypot(last.x - first.x, last.y - first.y) > 2 : Math.abs(last.x - first.x) > 2 && Math.abs(last.y - first.y) > 2;
      if (valid) this.items.push(this.draft);
      this.recent = valid ? this.items.length - 1 : -1;
    }
    this.draft = null;
    if (!cancel && drag.kind !== "pan") this.commit(drag.before);
    this.refresh();
  }

  // What pressing at p does to the shape just drawn: move it, drag some of its sides, or nothing (draw a new shape).
  private recentGrab(p: Point): Grab | null { return this.grabAt(this.recent, p); }

  // With Select, the object a press at p takes hold of: the topmost one there, as a whole or (edges) by a side of
  // a rectangle or highlight. A rectangle is picked up by its outline, so only once it is selected do its sides
  // resize it and its inside move it; the selected object's sides come first, so a thin one can still be caught.
  private selectGrab(p: Point): { index: number; edges: Edges | null } | null {
    const grab = (index: number): Grab | null => { const found = this.grabAt(index, p); return found === "resize" ? null : found; };
    const sides = (found: Grab | null): Edges | null => found && typeof found !== "string" ? found : null;
    const own = grab(this.selected);
    if (sides(own)) return { index: this.selected, edges: sides(own) };
    for (let i = this.items.length - 1; i >= 0; i--) if (hitTest(this.items[i], p, this.ctx, 7 / this.zoom)) return { index: i, edges: this.items[i].type === "highlight" ? sides(grab(i)) : null };
    return own ? { index: this.selected, edges: null } : null;
  }

  // What the cursor should show at p while nothing is being dragged.
  private hoverGrab(p: Point): Grab | null {
    if (this.tool !== "select") return this.recentGrab(p);
    if (this.spaceDown || this.panMode) return null;
    const selected = this.items[this.selected];
    if (selected) {
      const b = bounds(selected, this.ctx);
      if (Math.hypot(p.x - b.x - b.w, p.y - b.y - b.h) < 12 / this.zoom) return "resize";
    }
    const hit = this.selectGrab(p);
    return hit ? hit.edges ?? "move" : null;
  }

  private grabAt(index: number, p: Point): Grab | null {
    const item = this.items[index];
    if (!item || this.spaceDown || this.panMode || !MOVABLE.includes(item.type)) return null;
    const tolerance = 7 / this.zoom;
    if (item.type === "text" || item.type === "image") {
      const box = bounds(item, this.ctx);
      if (Math.hypot(p.x - box.x - box.w, p.y - box.y - box.h) < 12 / this.zoom) return "resize";
    }
    if (item.type !== "rect" && item.type !== "highlight") return hitTest(item, p, this.ctx, tolerance) ? "move" : null;
    // The sides are grabbed from inside the shape and nothing outside it reacts (beyond a rectangle's own stroke),
    // so that the next shape can be started right beside this one (a highlight on the following line of text, say).
    // Only a shape too thin to hold that band inside gets the rest of it outside, so its sides can still be caught.
    const b = bounds(item, this.ctx), stroke = item.type === "rect" ? item.width / 2 : 0, reach = stroke + 5 / this.zoom;
    // The middle third always moves, so a small shape cannot become all border.
    const inX = Math.min(reach, b.w / 3), inY = Math.min(reach, b.h / 3), outX = stroke + reach - inX, outY = stroke + reach - inY;
    if (p.x < b.x - outX || p.x > b.x + b.w + outX || p.y < b.y - outY || p.y > b.y + b.h + outY) return null;
    const edges = { l: p.x - b.x <= inX, r: b.x + b.w - p.x <= inX, t: p.y - b.y <= inY, b: b.y + b.h - p.y <= inY };
    return edges.l || edges.r || edges.t || edges.b ? edges : "move";
  }

  private setCursor(grab: Grab | null): void {
    const cursor = !grab ? "" : grab === "move" ? "move" : grab === "resize" ? "nwse" : (grab.l || grab.r) && (grab.t || grab.b) ? (grab.l === grab.t ? "nwse" : "nesw") : grab.l || grab.r ? "ew" : "ns";
    for (const name of CURSORS) this.canvas?.toggleClass(`vf-ia-${name}`, name === cursor);
    this.canvas?.toggleClass("vf-ia-grab", !!cursor);
  }

  private async addText(p: Point): Promise<void> {
    this.prompting = true;
    const value = await promptValue(this.app);
    this.prompting = false;
    if (this.closed || value === null) return;
    const before = clone(this.items);
    this.items.push({ type: "text", ...this.prefs, points: [p], text: value });
    if (this.tool === "text") this.selected = this.recent = this.items.length - 1;
    this.commit(before); this.refresh();
  }

  private paste = (event: ClipboardEvent): void => {
    if ((event.target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable=true]")) return;
    const file = Array.from(event.clipboardData?.files ?? []).find(candidate => candidate.type.startsWith("image/"));
    if (!file || !this.canPaste()) return;
    event.preventDefault();
    void this.addSticker(file);
  };

  private canPaste(): boolean { return !this.nested && this.ready && !this.busy && !this.drag && !this.prompting && !this.closing && !this.closed; }

  private async pasteFromClipboard(): Promise<void> {
    if (!this.canPaste()) return;
    let picture: Blob | null = null;
    try {
      for (const entry of await navigator.clipboard.read()) {
        const type = entry.types.find(candidate => candidate.startsWith("image/"));
        if (type) { picture = await entry.getType(type); break; }
      }
    } catch (error) {
      console.error("Image Annotator: clipboard read failed", error);
      new Notice(tr("无法读取剪贴板，请改用 Ctrl+V 粘贴", "Could not read the clipboard; paste with Ctrl+V instead")); return;
    }
    if (!picture) { new Notice(tr("剪贴板中没有图片", "The clipboard has no image")); return; }
    if (this.canPaste()) await this.addSticker(picture);
  }

  // Keeps the picture at a readable resolution and leaves only a small titled badge on the image, on top of
  // everything else and selected so it can be placed at once. The picture is opened from the badge.
  private async addSticker(blob: Blob): Promise<void> {
    this.busy = true; this.refresh();
    let id = "";
    try {
      const url = URL.createObjectURL(blob);
      let source: HTMLImageElement;
      try { source = await decode(url); } finally { URL.revokeObjectURL(url); }
      if (!source.naturalWidth || !source.naturalHeight) throw new Error("Empty image");
      const shrink = Math.min(1, 4096 / Math.max(source.naturalWidth, source.naturalHeight));
      const picture = this.canvas.cloneNode(false) as HTMLCanvasElement;
      picture.width = Math.max(1, Math.round(source.naturalWidth * shrink)); picture.height = Math.max(1, Math.round(source.naturalHeight * shrink));
      picture.getContext("2d")!.drawImage(source, 0, 0, picture.width, picture.height);
      const data = picture.toDataURL("image/png");
      id = await hash(new TextEncoder().encode(data).buffer);
      this.assetData.set(id, data);
    } catch (error) {
      console.error("Image Annotator: paste failed", error);
      new Notice(tr("无法粘贴这张图片", "Could not paste this image"));
      return;
    } finally { this.busy = false; if (!this.closed) this.refresh(); }
    if (this.closed) return;
    this.prompting = true;
    const title = await promptValue(this.app, "", "title");
    this.prompting = false;
    if (this.closed || title === null) return;
    const h = this.prefs.size * 1.25, stage = this.stage.getBoundingClientRect(), rect = this.canvas.getBoundingClientRect();
    const x = clamp((stage.left + this.stage.clientWidth / 2 - rect.left) / this.zoom - h / 2, 0, Math.max(0, this.canvas.width - h));
    const y = clamp((stage.top + this.stage.clientHeight / 2 - rect.top) / this.zoom - h / 2, 0, Math.max(0, this.canvas.height - h));
    const before = clone(this.items);
    this.items.push({ type: "image", ...this.prefs, points: [{ x, y }], text: title, image: id });
    this.selected = this.items.length - 1; this.recent = this.tool === "select" ? -1 : this.selected;
    this.commit(before); this.refresh(); this.stage.focus();
  }

  // Double-click opens a picture badge, or edits text and numbers that are selected.
  private doubleClick = (event: MouseEvent): void => {
    if (!this.ready || this.busy || this.prompting || this.drag) return;
    // A drag captures the pointer, so the event may arrive on the stage instead of the canvas; the position decides.
    const p = this.point(event), within = (candidate: Item): boolean => hitTest(candidate, p, this.ctx, 7 / this.zoom);
    let item: Item | undefined = this.tool === "select" || this.recent >= 0 && this.selected === this.recent ? this.items[this.selected] : undefined;
    if (item && !within(item)) item = undefined;
    if (!item && this.tool !== "select" && this.tool !== "text" && this.tool !== "number") {
      // With a drawing tool active a badge still opens, so a saved image can be read without switching tools.
      item = [...this.items].reverse().find(candidate => candidate.type === "image" && within(candidate));
    }
    if (item?.type === "image") this.openPicture(item);
    else if (item) void this.editSelected();
  };

  private openPicture(item: Item): void {
    const data = this.assetData.get(item.image ?? ""), index = this.items.indexOf(item);
    if (!data) return;
    this.prompting = true;
    new PictureModal(this.app, item.text ?? "", data, () => { this.prompting = false; }, () => this.annotatePicture(index)).open();
  }

  // Opens the pasted picture in an editor of its own. Saving there swaps the badge to the annotated picture, as one undo step.
  private annotatePicture(index: number): void {
    const badge = this.items[index], id = badge?.image ?? "", data = this.assetData.get(id);
    if (!badge || !data || this.closed) return;
    const layer = this.layers.get(id) ?? { baseImage: data, items: [] };
    this.prompting = true;
    new ImageAnnotatorModal(this.app, this.file, null, this.host, {
      title: badge.text ?? "", baseImage: layer.baseImage, items: layer.items,
      save: result => {
        if (result.id === id || this.items[index]?.image !== id) return;
        this.assetData.set(result.id, result.data);
        if (result.items.length) this.layers.set(result.id, { baseImage: result.baseImage, items: result.items });
        const before = clone(this.items);
        this.items[index] = { ...this.items[index], image: result.id };
        this.commit(before);
      },
      closed: () => { this.prompting = false; if (!this.closed) this.refresh(); }
    }).open();
  }

  private async editSelected(): Promise<void> {
    const item = this.items[this.selected];
    if (!item || this.busy || this.drag || this.prompting || !EDITABLE.includes(item.type)) return;
    this.prompting = true;
    const value = await promptValue(this.app, item.type === "number" ? String(item.number) : item.text, item.type === "number" ? "number" : item.type === "image" ? "title" : "text");
    this.prompting = false;
    if (this.closed || value === null) return;
    const before = clone(this.items);
    if (item.type === "number") item.number = Number(value);
    else item.text = value;
    this.commit(before); this.refresh();
  }

  private removeSelected(): void {
    if (this.selected < 0 || this.busy || this.drag) return;
    const before = clone(this.items);
    this.items.splice(this.selected, 1); this.selected = -1; this.recent = -1; this.commit(before); this.refresh();
  }
  private commit(before: Item[]): void {
    if (JSON.stringify(before) === JSON.stringify(this.items)) return;
    this.past.push(before); if (this.past.length > 100) this.past.shift(); this.future = [];
  }
  private undo(): void {
    if (!this.past.length || this.busy || this.drag) return;
    this.future.push(clone(this.items)); this.items = this.past.pop()!; this.selected = -1; this.recent = -1; this.refresh();
  }
  private redo(): void {
    if (!this.future.length || this.busy || this.drag) return;
    this.past.push(clone(this.items)); this.items = this.future.pop()!; this.selected = -1; this.recent = -1; this.refresh();
  }
  private dirty(): boolean { return JSON.stringify(this.items) !== this.savedState; }
  private setPan(value: boolean): void {
    this.spaceDown = value; this.stage.toggleClass("is-panning", value || this.panMode);
    this.panButton.setAttribute("aria-pressed", String(this.panMode)); this.panButton.toggleClass("is-active", this.panMode);
  }

  private keyDown = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, select, [contenteditable=true]")) return;
    if (event.code === "Space") { event.preventDefault(); this.setPan(true); return; }
    if (this.busy || this.prompting) return;
    const mod = event.ctrlKey || event.metaKey, key = event.key.toLowerCase();
    if (mod && key === "z") { event.preventDefault(); event.stopPropagation(); if (event.shiftKey) this.redo(); else this.undo(); }
    else if (mod && key === "y") { event.preventDefault(); this.redo(); }
    else if (mod && key === "s") { event.preventDefault(); void this.save(); }
    else if (key === "delete" || key === "backspace") { event.preventDefault(); this.removeSelected(); }
  };

  private draw(): void {
    if (!this.ready) return;
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.drawImage(this.image, 0, 0);
    for (const item of this.items) drawItem(this.ctx, item);
    if (this.draft) drawItem(this.ctx, this.draft);
    const selected = this.items[this.selected];
    if (selected) {
      const b = bounds(selected, this.ctx), handle = 8 / this.zoom;
      this.ctx.save(); this.ctx.strokeStyle = "#0891b2"; this.ctx.lineWidth = 1.5 / this.zoom;
      this.ctx.setLineDash([5 / this.zoom, 3 / this.zoom]); this.ctx.strokeRect(b.x, b.y, b.w, b.h);
      this.ctx.setLineDash([]); this.ctx.fillStyle = "#ffffff";
      this.ctx.fillRect(b.x + b.w - handle / 2, b.y + b.h - handle / 2, handle, handle);
      this.ctx.strokeRect(b.x + b.w - handle / 2, b.y + b.h - handle / 2, handle, handle); this.ctx.restore();
    }
  }

  private refresh(): void {
    const item = this.items[this.selected], style = item ?? this.prefs;
    this.toolbar.querySelectorAll<HTMLButtonElement>("button[data-tool]").forEach(button => {
      button.toggleClass("is-active", button.dataset.tool === this.tool);
      button.setAttribute("aria-pressed", String(button.dataset.tool === this.tool));
    });
    this.toolbar.querySelectorAll<HTMLButtonElement>("button[data-color]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.color === style.color)));
    this.colorInput.value = style.color; this.widthInput.value = String(style.width); this.sizeInput.value = String(Math.round(style.size));
    this.toolbar.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input").forEach(control => { control.disabled = !this.ready || this.busy; });
    this.undoButton.disabled ||= !this.past.length; this.redoButton.disabled ||= !this.future.length;
    this.deleteButton.disabled ||= !item; this.editButton.disabled ||= !item || !EDITABLE.includes(item.type);
    this.copyButton.disabled ||= !navigator.clipboard?.write || typeof ClipboardItem === "undefined";
    this.canvas?.toggleClass("vf-ia-crosshair", this.tool !== "select");
    if (this.recent < 0) this.setCursor(null);
    if (this.ready) this.status.setText(`${this.canvas.width} × ${this.canvas.height} · ${this.items.length} ${tr("个标注", "annotations")}${this.dirty() ? tr(" · 未保存", " · Unsaved") : ""}${this.busy ? tr(" · 正在处理…", " · Working…") : ""}`);
    this.draw();
  }

  private flatten(): HTMLCanvasElement {
    const canvas = this.canvas.cloneNode(false) as HTMLCanvasElement;
    canvas.width = this.canvas.width; canvas.height = this.canvas.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(this.image, 0, 0); this.items.forEach(item => drawItem(ctx, item));
    return canvas;
  }

  private png(): Promise<Blob> {
    const canvas = this.flatten();
    return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG encoding failed")), "image/png"));
  }

  private copy(): void {
    if (!this.ready || this.busy || this.drag || this.prompting) return;
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") { new Notice(tr("当前环境不支持复制图片", "Image clipboard is unavailable")); return; }
    this.busy = true; this.refresh();
    try {
      const writing = navigator.clipboard.write([new ClipboardItem({ "image/png": this.png() })]);
      void writing.then(() => new Notice(tr("图片已复制", "Image copied"))).catch(error => {
        console.error("Image Annotator: clipboard failed", error); new Notice(tr("复制失败，请检查剪贴板权限", "Copy failed; check clipboard permissions"));
      }).finally(() => { this.busy = false; this.refresh(); });
    } catch (error) { console.error(error); this.busy = false; this.refresh(); new Notice(tr("复制图片失败", "Could not copy image")); }
  }

  // Copies the image as a file. Unsaved annotations are flattened into a staged PNG so the pasted file matches the canvas.
  private async copyFile(): Promise<void> {
    if (this.nested || !this.ready || this.busy || this.drag || this.prompting) return;
    this.busy = true; this.refresh();
    try {
      const unsaved = this.dirty();
      const path = unsaved
        ? await stageClipboardFile(this.app, this.host.clipboardDir, this.outputPath().split("/").pop()!, await (await this.png()).arrayBuffer())
        : this.file.path;
      await copyFileToClipboard(this.app, path);
      const name = path.split("/").pop()!;
      new Notice(unsaved ? `${tr("已复制为文件（含未保存的标注）", "Copied as a file, including unsaved annotations")}: ${name}` : `${tr("文件已复制", "File copied")}: ${name}`);
    } catch (error) {
      console.error("Image Annotator: file clipboard failed", error);
      new Notice(tr("复制文件失败", "Could not copy the file"));
    } finally { this.busy = false; if (!this.closed) this.refresh(); }
  }

  private outputPath(): string {
    if (this.file.extension.toLowerCase() === "png" && (this.app.vault.getAbstractFileByPath(this.file.path + SIDECAR) || /(?:-annotated|-标注)(?:-\d+)?$/u.test(this.file.basename))) return this.file.path;
    const dir = this.file.parent?.path && this.file.parent.path !== "/" ? `${this.file.parent.path}/` : "";
    const base = `${dir}${this.file.basename}-annotated`;
    let index = 1, path = `${base}.png`;
    while (this.app.vault.getAbstractFileByPath(path) || this.app.vault.getAbstractFileByPath(path + SIDECAR) || this.host.savingPaths.has(path)) path = `${base}-${++index}.png`;
    return normalizePath(path);
  }

  private async save(): Promise<void> {
    if (!this.ready || this.busy || this.drag || this.prompting) return;
    this.busy = true; this.refresh();
    if (this.nested) {
      try {
        const data = this.flatten().toDataURL("image/png");
        await this.nested.save({ id: await hash(new TextEncoder().encode(data).buffer), data, baseImage: this.baseImage, items: clone(this.items) });
        this.savedState = JSON.stringify(this.items);
        this.closed = true; super.close();
      } catch (error) {
        console.error("Image Annotator: picture save failed", error);
        new Notice(tr("保存失败。标注文件可能已变化，请重新打开后再试。", "Save failed. The annotation file may have changed; reopen it and retry."));
      } finally { this.busy = false; if (!this.closed) this.refresh(); }
      return;
    }
    let lockedPath = "";
    try {
      if (this.file.path !== this.initialPath) throw new Error("Image moved while editing; reopen it before saving");
      const targetPath = this.outputPath();
      if (this.host.savingPaths.has(targetPath)) throw new Error("Another editor is saving this image");
      this.host.savingPaths.add(targetPath); lockedPath = targetPath;
      const refs = targetPath !== this.file.path ? await chooseEmbeds(this.app, this.embedContext, this.file) : [];
      const bytes = await (await this.png()).arrayBuffer();
      const outputHash = await hash(bytes);
      // Only pictures still on the canvas are written; ones removed or undone stay in memory for redo.
      const used = this.items.flatMap(item => item.type === "image" && item.image ? [[item.image, this.assetData.get(item.image)!] as const] : []);
      const layers = used.flatMap(([id]) => this.layers.has(id) ? [[id, this.layers.get(id)!] as const] : []);
      const target = await writeDocument(this.app, targetPath, bytes, { version: 1, baseImage: this.baseImage, sourcePath: this.sourcePath, outputHash, items: clone(this.items), ...(used.length ? { assets: Object.fromEntries(used) } : {}), ...(layers.length ? { layers: Object.fromEntries(layers) } : {}) }, targetPath === this.file.path ? this.originalHash : null);
      this.savedState = JSON.stringify(this.items);
      this.file = target; this.initialPath = target.path; this.originalHash = outputHash;
      if (refs.length && this.embedContext) {
        try { await replaceEmbeds(this.app, this.embedContext.note, target, refs); }
        catch (error) { console.error("Image Annotator: reference replacement failed", error); new Notice(tr("图片已保存，但引用未替换：笔记已变化或引用格式不支持。", "Image saved, but embeds were not replaced: the note changed or its syntax is unsupported.")); }
      }
      try { refreshImages(this.app, target); } catch (error) { console.error("Image Annotator: could not refresh displayed images", error); }
      new Notice(`${tr("已保存", "Saved")}: ${target.path}`);
      this.closed = true; super.close();
    } catch (error) {
      console.error("Image Annotator: save failed", error);
      new Notice(tr("保存失败。请检查文件是否被移动、修改或占用，然后重试。", "Save failed. Check whether files were moved, modified, or locked, then retry."));
    } finally { if (lockedPath) this.host.savingPaths.delete(lockedPath); this.busy = false; if (!this.closed) this.refresh(); }
  }
}
