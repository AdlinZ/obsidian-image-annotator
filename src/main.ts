import { Menu, MenuItem, Notice, Plugin, TFile, normalizePath } from "obsidian";
import { ImageAnnotatorModal } from "./editor";
import { EmbedContext } from "./embeds";
import { defaults, DrawTool, drawTool, hitTest, Item, Point, preferences, Preferences } from "./model";
import { parseDocument, replacePicture, SIDECAR } from "./storage";
import { PictureModal, size, Size, tr } from "./ui";

interface ImageConverterMenuOwner { addAnnotateImageMenuItem: (...args: unknown[]) => unknown }
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp"]);
function isImageFile(file: TFile): boolean { return IMAGE_EXTENSIONS.has(file.extension.toLowerCase()); }
// Menus opened from the file list and tab headers keep their usual order; the command goes first only on images in notes.
const LIST_MENUS = new Set(["file-explorer-context-menu", "more-options", "tab-header", "sidebar-context-menu"]);
interface Badge { index: number; item: Item }
interface Spot { file: TFile; p: Point; tolerance: number }
// Presses on a badge are kept from whatever else listens on the image (zoom on click, cursor placement).
const GUARDED = ["pointerover", "pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick"] as const;

export default class ImageAnnotatorPlugin extends Plugin {
  preferences: Preferences = { ...defaults };
  tool: DrawTool = "rect";
  windowSize: Size | null = null;
  savingPaths = new Set<string>();
  private preferenceWrite: Promise<void> = Promise.resolve();
  private imageConverterMenuOwner: ImageConverterMenuOwner | null = null;
  private originalImageConverterMenuMethod: ((...args: unknown[]) => unknown) | null = null;
  private patchedImageConverterMenuMethod: ((...args: unknown[]) => unknown) | null = null;
  // Where the button went down on an image in a note; that position is the one that counts for the click, because
  // the editor may move the image when the press puts the cursor on it.
  private press: (Spot & { time: number }) | null = null;
  private opening = false;
  private opened = 0;
  private measure: CanvasRenderingContext2D | null = null;
  // Badge positions per annotation file, read when the pointer first reaches the image so a press can be judged at once.
  private badges = new Map<string, { mtime: number; list: Badge[] }>();
  private loading = new Map<string, Promise<Badge[]>>();

  async onload(): Promise<void> {
    const data: unknown = await this.loadData();
    const stored = data as { preferences?: unknown; tool?: unknown; windowSize?: unknown } | null;
    this.windowSize = size(stored?.windowSize);
    this.preferences = preferences(stored?.preferences);
    this.tool = drawTool(stored?.tool);
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file, source) => {
      if (!(file instanceof TFile) || !isImageFile(file)) return;
      menu.addItem(item => {
        item.setTitle(tr("标注图片", "Annotate image")).setIcon("square-dashed").onClick(() => this.openAnnotator(file));
        if (!LIST_MENUS.has(source)) this.putFirst(menu, item);
      });
    }));
    // A picture badge on an annotated image opens from the note itself, on a click.
    for (const name of GUARDED) this.registerDomEvent(window, name, event => this.guardBadge(event), true);
    this.registerDomEvent(document, "contextmenu", event => {
      const image = this.resolveImageElement(event.target);
      if (!image) return;
      const file = this.resolveImageFile(image);
      if (!file) return;
      // Image Converter owns its own menu; its hook below appends our command.
      if (this.imageConverterMenuOwner) return;
      event.preventDefault();
      const menu = new Menu();
      menu.addItem(item => item.setTitle(tr("标注图片", "Annotate image")).setIcon("square-dashed").onClick(() => this.openAnnotator(file, image)));
      menu.showAtPosition({ x: event.clientX, y: event.clientY });
    });
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      if (!(file instanceof TFile) || !isImageFile(file)) return;
      const sidecar = this.app.vault.getAbstractFileByPath(oldPath + SIDECAR);
      if (!(sidecar instanceof TFile)) return;
      const destination = file.path + SIDECAR;
      if (this.app.vault.getAbstractFileByPath(destination)) { new Notice(tr("标注数据未移动：目标位置已有同名文件。", "Annotation data was not moved: destination already exists.")); return; }
      void this.app.vault.rename(sidecar, destination).catch(error => {
        console.error("Image Annotator: could not move annotation data", error);
        new Notice(tr("图片已移动，但标注数据移动失败。", "Image moved, but annotation data could not be moved."));
      });
    }));
    this.ensureImageConverterMenuIntegration();
    this.registerInterval(window.setInterval(() => this.ensureImageConverterMenuIntegration(), 2000));
    this.addCommand({
      id: "annotate-active-image", name: tr("标注当前图片", "Annotate active image"),
      checkCallback: checking => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !isImageFile(file)) return false;
        if (!checking) this.openAnnotator(file);
        return true;
      }
    });
  }

  remember(value: Preferences): void {
    this.preferences = preferences(value);
    this.persist();
  }

  rememberTool(value: DrawTool): void {
    if (value === this.tool) return;
    this.tool = value;
    this.persist();
  }

  rememberWindowSize(value: Size | null): void {
    this.windowSize = size(value);
    this.persist();
  }

  /** Flattened PNGs staged for "Copy file" live in the plugin's own folder, inside the vault. */
  get clipboardDir(): string {
    return normalizePath(`${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/clipboard`);
  }

  private persist(): void {
    const snapshot = { preferences: { ...this.preferences }, tool: this.tool, windowSize: this.windowSize };
    this.preferenceWrite = this.preferenceWrite.then(() => this.saveData(snapshot)).catch(error => {
      console.error("Image Annotator: could not save preferences", error);
      new Notice(tr("常用样式保存失败", "Could not save style preferences"));
    });
  }

  onunload(): void { this.restoreImageConverterMenuIntegration(); }

  private openAnnotator(file: TFile, image?: HTMLImageElement): ImageAnnotatorModal {
    const note = this.app.workspace.getActiveFile();
    const context: EmbedContext | null = note?.extension === "md" ? { note } : null;
    if (context && image) {
      const container = image.closest(".markdown-preview-view, .markdown-source-view");
      const images = container ? Array.from(container.querySelectorAll<HTMLImageElement>("img")).filter(candidate => this.resolveImageFile(candidate)?.path === file.path) : [];
      const embeds = (this.app.metadataCache.getFileCache(context.note)?.embeds ?? []).filter(embed => this.app.metadataCache.getFirstLinkpathDest(embed.link, context.note.path)?.path === file.path);
      const index = images.indexOf(image);
      if (index >= 0 && embeds.length === images.length) context.preferredIndex = index;
    }
    const modal = new ImageAnnotatorModal(this.app, file, context, this);
    modal.open();
    return modal;
  }

  // Moves an item to the top of a menu that other code fills and shows. Obsidian has no public way to order items,
  // so this reaches into the menu and does nothing if its shape is not the expected one. It runs again when the menu
  // is shown, because items added later, or sorting by section, would otherwise put other entries above it.
  private putFirst(menu: Menu, item: MenuItem): void {
    const promote = (): void => {
      const items = (menu as unknown as { items?: unknown }).items;
      if (!Array.isArray(items)) return;
      const list = items as Array<{ section?: unknown; dom?: unknown }>, index = list.indexOf(item as unknown as { section?: unknown });
      if (index < 0) return;
      const entry = list[index];
      list.splice(index, 1);
      const sections = (menu as unknown as { sections?: unknown }).sections;
      if (Array.isArray(sections) && list.length) {
        // Sections are shown in the order the menu lists them; join the earliest one in use.
        const rank = (other: { section?: unknown }): number => { const at = sections.indexOf(other.section); return at < 0 ? sections.length : at; };
        entry.section = list.reduce((best, other) => rank(other) < rank(best) ? other : best).section;
      }
      list.unshift(entry);
      if (entry.dom instanceof HTMLElement && entry.dom.parentElement) entry.dom.parentElement.prepend(entry.dom);
    };
    promote();
    const shown = menu as unknown as Record<string, unknown>;
    for (const name of ["showAtPosition", "showAtMouseEvent"]) {
      const original = shown[name];
      if (typeof original !== "function") continue;
      const show = original as (this: Menu, ...values: unknown[]) => unknown;
      shown[name] = (...args: unknown[]): unknown => {
        try { promote(); } catch (error) { console.error("Image Annotator: could not reorder the menu", error); }
        const result: unknown = show.call(menu, ...args);
        return result;
      };
    }
  }

  private spot(event: MouseEvent): Spot | null {
    const image = this.resolveImageElement(event.target);
    if (!image || image.src.startsWith("data:") || !image.naturalWidth) return null;
    const file = this.resolveImageFile(image), rect = image.getBoundingClientRect();
    if (!file || !rect.width || !rect.height) return null;
    const scale = image.naturalWidth / rect.width;
    return { file, p: { x: (event.clientX - rect.left) * scale, y: (event.clientY - rect.top) * image.naturalHeight / rect.height }, tolerance: 4 * scale };
  }

  // The badges of an annotated image: at once when they are known, otherwise after reading its annotation file.
  private badgesOf(file: TFile): Badge[] | Promise<Badge[]> {
    const sidecar = this.app.vault.getAbstractFileByPath(file.path + SIDECAR);
    if (!(sidecar instanceof TFile)) return [];
    const path = sidecar.path, mtime = (sidecar.stat as { mtime: number } | undefined)?.mtime ?? 0, known = this.badges.get(path);
    if (known?.mtime === mtime) return known.list;
    const pending = this.loading.get(path);
    if (pending) return pending;
    const task = this.app.vault.read(sidecar).then(text => {
      const list = parseDocument(text).items.flatMap((item, index) => item.type === "image" ? [{ index, item }] : []);
      if (this.badges.size > 100) this.badges.clear();
      this.badges.set(path, { mtime, list });
      return list;
    }).catch((): Badge[] => []).finally(() => { this.loading.delete(path); });
    this.loading.set(path, task);
    return task;
  }

  private badgeAt(list: Badge[], spot: Spot): Badge | undefined {
    this.measure ??= createEl("canvas").getContext("2d");
    const ctx = this.measure;
    return ctx ? [...list].reverse().find(badge => hitTest(badge.item, spot.p, ctx, spot.tolerance)) : undefined;
  }

  private guardBadge(event: MouseEvent): void {
    const spot = this.spot(event);
    if (event.type === "click") {
      const press = this.press;
      this.press = null;
      const from = press && Date.now() - press.time < 1000 && (!spot || spot.file === press.file) ? press : spot;
      if (!from || event.button !== 0) return;
      const list = this.badgesOf(from.file);
      if (Array.isArray(list)) {
        if (!this.badgeAt(list, from)) return;
        event.stopImmediatePropagation(); event.preventDefault();
      }
      // When the badges are not known yet the click goes on to the image as usual, and the picture still opens.
      // The second click of a habitual double-click does not open it again.
      if (this.opening || Date.now() - this.opened < 500) return;
      this.opening = true;
      void this.openBadge(from).finally(() => { this.opening = false; this.opened = Date.now(); });
      return;
    }
    if (!spot) { if (event.type === "mousedown") this.press = null; return; }
    const list = this.badgesOf(spot.file);
    if (event.type === "pointerover" || event.button !== 0) return;
    if (event.type === "mousedown") this.press = { ...spot, time: Date.now() };
    if (!Array.isArray(list) || !this.badgeAt(list, spot)) return;
    event.stopImmediatePropagation();
    // Cancelling a pointer event would also cancel the mouse events that follow it.
    if (event.type === "mousedown" || event.type === "dblclick") event.preventDefault();
  }

  private async openBadge(spot: Spot): Promise<void> {
    try {
      const badge = this.badgeAt(await this.badgesOf(spot.file), spot);
      const sidecar = this.app.vault.getAbstractFileByPath(spot.file.path + SIDECAR);
      if (!badge || !(sidecar instanceof TFile)) return;
      const saved = parseDocument(await this.app.vault.read(sidecar)), item = saved.items[badge.index], id = item?.image ?? "", data = saved.assets?.[id];
      if (item?.type !== "image" || !data) return;
      const title = item.text ?? "", layer = saved.layers?.[id] ?? { baseImage: data, items: [] };
      new PictureModal(this.app, title, data, () => undefined, () => {
        new ImageAnnotatorModal(this.app, spot.file, null, this, {
          title, baseImage: layer.baseImage, items: layer.items,
          // Only the annotation file changes: the image in the note still shows the same badge.
          save: async result => {
            if (result.id === id) return;
            await this.app.vault.process(sidecar, text => JSON.stringify(replacePicture(parseDocument(text), badge.index, id, result)));
            this.badges.delete(sidecar.path);
            new Notice(tr("贴图标注已保存", "Picture annotations saved"));
          }
        }).open();
      }).open();
    } catch (error) {
      console.error("Image Annotator: could not open the picture", error);
      new Notice(tr("无法打开这张贴图：标注文件已变化或损坏。", "Could not open this picture: the annotation file changed or is invalid."));
    }
  }

  private ensureImageConverterMenuIntegration(): void {
    const owner = this.findImageConverterMenuOwner();
    if (!owner) { this.restoreImageConverterMenuIntegration(); return; }
    if (owner === this.imageConverterMenuOwner && owner.addAnnotateImageMenuItem === this.patchedImageConverterMenuMethod) return;
    this.restoreImageConverterMenuIntegration();
    const original = owner.addAnnotateImageMenuItem;
    const patched = (...args: unknown[]): unknown => {
      const result: unknown = original.apply(owner, args);
      const [menu, image] = args;
      if (menu instanceof Menu && this.isImageElement(image)) {
        const file = this.resolveImageFile(image);
        if (file) menu.addItem(item => {
          item.setTitle(tr("标注图片", "Annotate image")).setIcon("square-dashed").onClick(() => this.openAnnotator(file, image));
          this.putFirst(menu, item);
        });
      }
      return result;
    };
    owner.addAnnotateImageMenuItem = patched;
    this.imageConverterMenuOwner = owner;
    this.originalImageConverterMenuMethod = original;
    this.patchedImageConverterMenuMethod = patched;
  }

  private restoreImageConverterMenuIntegration(): void {
    if (this.imageConverterMenuOwner && this.originalImageConverterMenuMethod && this.imageConverterMenuOwner.addAnnotateImageMenuItem === this.patchedImageConverterMenuMethod) {
      this.imageConverterMenuOwner.addAnnotateImageMenuItem = this.originalImageConverterMenuMethod;
    }
    this.imageConverterMenuOwner = null;
    this.originalImageConverterMenuMethod = null;
    this.patchedImageConverterMenuMethod = null;
  }

  private findImageConverterMenuOwner(): ImageConverterMenuOwner | null {
    const manager = (this.app as unknown as { plugins?: { getPlugin?: (id: string) => unknown } }).plugins;
    const plugin = manager?.getPlugin?.("image-converter");
    if (!plugin || typeof plugin !== "object" && typeof plugin !== "function") return null;
    const queue: Array<{ value: object; depth: number }> = [{ value: plugin, depth: 0 }];
    const seen = new Set<object>();
    while (queue.length && seen.size < 200) {
      const current = queue.shift();
      if (!current || seen.has(current.value)) continue;
      seen.add(current.value);
      if (typeof (current.value as Partial<ImageConverterMenuOwner>).addAnnotateImageMenuItem === "function") return current.value as ImageConverterMenuOwner;
      if (current.depth >= 2) continue;
      for (const [key, child] of Object.entries(current.value)) {
        if (["app", "manifest", "settings"].includes(key) || !child || typeof child !== "object" && typeof child !== "function" || Array.isArray(child) || child instanceof HTMLElement) continue;
        queue.push({ value: child as object, depth: current.depth + 1 });
      }
    }
    return null;
  }

  private isImageElement(value: unknown): value is HTMLImageElement { return Boolean(value && typeof value === "object" && (value as Element).tagName === "IMG"); }
  private resolveImageElement(target: EventTarget | null): HTMLImageElement | null {
    if (!target || typeof target !== "object") return null;
    if (this.isImageElement(target)) return target;
    const wrapper = (target as Element).closest?.(".image-wrapper, .image-embed");
    const image = wrapper?.querySelector(".image-resize-container img, img");
    return this.isImageElement(image) ? image : null;
  }

  private resolveImageFile(image: HTMLImageElement): TFile | null {
    const wrapper = image.closest(".image-wrapper, .image-embed, .internal-embed");
    const path = image.getAttribute("data-path") ?? image.getAttribute("data-src") ?? wrapper?.getAttribute("data-path") ?? wrapper?.getAttribute("data-src") ?? wrapper?.getAttribute("src");
    const notePath = this.app.workspace.getActiveFile()?.path ?? "";
    if (path) {
      const linked = this.app.metadataCache.getFirstLinkpathDest(path, notePath);
      if (linked && isImageFile(linked)) return linked;
      const direct = this.app.vault.getAbstractFileByPath(normalizePath(path));
      if (direct instanceof TFile && isImageFile(direct)) return direct;
    }
    let src = (image.currentSrc || image.src).split("?")[0].split("#")[0];
    try { src = decodeURIComponent(src); } catch { /* Keep literal source when URI decoding fails. */ }
    const linked = this.app.metadataCache.getFirstLinkpathDest(src.split("/").pop() ?? "", notePath);
    return linked && isImageFile(linked) ? linked : null;
  }
}
