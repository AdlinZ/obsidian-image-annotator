import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { fromMarkdown } from "mdast-util-from-markdown";

const qa = resolve("work/qa");
await mkdir(qa, { recursive: true });
await build({ entryPoints: ["tests/browser.js"], bundle: true, platform: "browser", format: "iife", outfile: `${qa}/browser.js`, alias: { obsidian: resolve("tests/obsidian.js") }, logLevel: "silent" });
const server = createServer(async (req, res) => {
  const paths = { "/": "tests/fixture.html", "/browser.js": `${qa}/browser.js`, "/styles.css": "styles.css" };
  if (!paths[req.url]) { res.writeHead(404).end(); return; }
  res.setHeader("Content-Type", req.url.endsWith(".js") ? "text/javascript" : req.url.endsWith(".css") ? "text/css" : "text/html");
  res.end(await readFile(paths[req.url]));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const candidates = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].filter(Boolean);
const browser = await chromium.launch({ executablePath: candidates.find(path => existsSync(path)), headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ["clipboard-read", "clipboard-write"] });
const page = await context.newPage();
const errors = [];
page.on("pageerror", error => errors.push(error.message));
let count = 0;
async function test(name, run) { await run(); count++; console.log(`PASS ${name}`); }
const waitReady = () => page.waitForFunction(() => window.editor?.ready);
async function open(path = "sample.png", refs = false) { await page.evaluate(({ path, refs }) => window.openEditor(path, refs), { path, refs }); await waitReady(); }
async function draw(tool, start, end) {
  await page.locator(`[data-tool="${tool}"]`).click();
  const box = await page.locator("canvas").boundingBox();
  await page.mouse.move(box.x + start[0] * box.width / 1200, box.y + start[1] * box.height / 720);
  if (!end) { await page.mouse.down(); await page.mouse.up(); return; }
  await page.mouse.down();
  await page.mouse.move(box.x + end[0] * box.width / 1200, box.y + end[1] * box.height / 720, { steps: 8 });
  await page.mouse.up();
}
const items = () => page.evaluate(() => window.editor.items);
try {
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => window.source);
  await open("sample.png", true);
  await test("All nine tools render and canvas contains source pixels", async () => {
    assert.equal(await page.locator("button[data-tool]").count(), 9);
    assert.equal(await page.evaluate(() => window.editor.ctx.getImageData(1, 1, 1, 1).data[3]), 255);
    assert.equal(await page.locator(".vf-ia-toolbar svg").count(), 22);
    assert.equal(await page.evaluate(() => editor.tool), "rect");
  });
  await test("Rectangle, arrow, pen, redaction and highlight gestures", async () => {
    await draw("rect", [40, 100], [360, 155]);
    await draw("arrow", [600, 230], [760, 170]);
    await draw("pen", [70, 590], [450, 650]);
    // A colour picked right after drawing would recolour that drawing, so the next tool is chosen first.
    await page.locator('[data-tool="redact"]').click(); await page.locator('[data-color="#111111"]').click();
    await draw("redact", [145, 175], [340, 215]);
    await page.locator('[data-tool="highlight"]').click(); await page.locator('[data-color="#facc15"]').click();
    await draw("highlight", [725, 115], [1045, 195]);
    await draw("line", [820, 600], [1040, 660]);
    const all = await items();
    assert.deepEqual(all.map(item => item.type), ["rect", "arrow", "pen", "redact", "highlight", "line"]);
    assert.equal(all.at(-1).points.length, 2);
    // Later checks index the objects above, so the line is taken back out.
    await page.getByRole("button", { name: "撤销", exact: true }).click(); assert.equal((await items()).length, 5);
    const pixels = await page.evaluate(() => [Array.from(editor.ctx.getImageData(200, 190, 1, 1).data), Array.from(editor.ctx.getImageData(740, 125, 1, 1).data)]);
    assert.deepEqual(pixels[0], [17, 17, 17, 255]);
    assert.equal(pixels[1][3], 255); assert.notDeepEqual(pixels[1].slice(0, 3), [250, 204, 21]);
  });
  await test("A shape just drawn can be dragged with its own tool still active", async () => {
    const box = await page.locator("canvas").boundingBox();
    const pos = (x, y) => [box.x + x * box.width / 1200, box.y + y * box.height / 720];
    const drag = async (from, to) => { await page.mouse.move(...pos(...from)); await page.mouse.down(); await page.mouse.move(...pos(...to), { steps: 5 }); await page.mouse.up(); };
    const near = (point, x, y) => Math.abs(point.x - x) < 2 && Math.abs(point.y - y) < 2;
    const undo = () => page.getByRole("button", { name: "撤销", exact: true }).click();
    for (const [tool, grab] of [["rect", [550, 430]], ["arrow", [550, 430]], ["line", [550, 430]], ["highlight", [550, 430]]]) {
      await draw(tool, [500, 400], [600, 460]);
      await page.mouse.move(...pos(...grab));
      assert.equal(await page.locator("canvas").evaluate(el => getComputedStyle(el).cursor), "move", tool);
      await drag(grab, [grab[0] + 40, grab[1] + 30]);
      let all = await items();
      assert.equal(all.length, 6, tool); assert.equal(all[5].type, tool);
      assert.ok(near(all[5].points[0], 540, 430) && near(all[5].points[1], 640, 490), tool);
      // The move is one undo step; after it the shape is no longer grabbed and the same gesture draws.
      await undo();
      all = await items(); assert.equal(all.length, 6, tool); assert.ok(near(all[5].points[0], 500, 400), tool);
      await drag(grab, [grab[0] + 40, grab[1] + 30]);
      assert.equal((await items()).length, 7, tool);
      await undo(); await undo();
      assert.equal((await items()).length, 5, tool);
    }
    for (const tool of ["rect", "highlight"]) {
      await draw(tool, [500, 400], [600, 460]);
      const cursor = async (x, y) => { await page.mouse.move(...pos(x, y)); return page.locator("canvas").evaluate(el => getComputedStyle(el).cursor); };
      assert.deepEqual([await cursor(550, 400), await cursor(600, 430), await cursor(500, 460), await cursor(600, 460), await cursor(550, 430), await cursor(700, 430)],
        ["ns-resize", "ew-resize", "nesw-resize", "nwse-resize", "move", "crosshair"], tool);
      const shape = async () => (await items())[5].points.flatMap(point => [Math.round(point.x), Math.round(point.y)]);
      const close = (actual, expected) => actual.every((value, i) => Math.abs(value - expected[i]) < 2);
      await drag([550, 400], [560, 380]); assert.ok(close(await shape(), [500, 380, 600, 460]), `${tool} top`);
      await drag([600, 420], [640, 450]); assert.ok(close(await shape(), [500, 380, 640, 460]), `${tool} right`);
      await drag([500, 460], [480, 480]); assert.ok(close(await shape(), [480, 380, 640, 480]), `${tool} corner`);
      // Dragging the left side past the right one flips the shape instead of collapsing it.
      await drag([480, 430], [700, 430]); assert.ok(close(await shape(), [640, 380, 700, 480]), `${tool} flip`);
      assert.equal((await items()).length, 6, tool);
      for (let i = 0; i < 5; i++) await undo();
      assert.equal((await items()).length, 5, tool);
    }
    // Picking a colour right after drawing recolours what was just drawn, as one undo step, and stays the default.
    for (const [tool, end] of [["rect", [600, 460]], ["line", [600, 460]], ["highlight", [600, 460]], ["pen", [600, 460]], ["redact", [600, 460]], ["number", null]]) {
      await draw(tool, [500, 400], end ?? undefined);
      const drawn = (await items())[5];
      assert.equal(drawn.type, tool); assert.equal(drawn.color, "#facc15", tool);
      await page.locator('[data-color="#16a34a"]').click();
      assert.equal((await items())[5].color, "#16a34a", tool); assert.equal(await page.evaluate(() => editor.prefs.color), "#16a34a");
      // Other styles only apply to what is drawn next.
      await page.getByLabel("线宽", { exact: true }).fill("9"); await page.getByLabel("线宽", { exact: true }).press("Enter");
      assert.equal((await items())[5].width, 4, tool); assert.equal(await page.evaluate(() => editor.prefs.width), 9);
      await page.getByLabel("线宽", { exact: true }).fill("4"); await page.getByLabel("线宽", { exact: true }).press("Enter");
      await undo();
      assert.equal((await items())[5].color, "#facc15", tool);
      // After an undo nothing counts as just drawn, so this only sets the default back.
      await page.locator('[data-color="#facc15"]').click();
      assert.equal((await items())[5].color, "#facc15", tool);
      await undo();
      assert.equal((await items()).length, 5, tool);
    }
    // An earlier highlight is resized with Select: its sides react without it being selected first.
    await draw("highlight", [500, 400], [600, 460]); await draw("highlight", [500, 500], [600, 560]);
    await page.locator('[data-tool="select"]').click();
    const hover = async (x, y) => { await page.mouse.move(...pos(x, y)); return page.locator("canvas").evaluate(el => getComputedStyle(el).cursor); };
    assert.deepEqual([await hover(550, 458), await hover(502, 430), await hover(550, 430), await hover(550, 480)], ["ns-resize", "ew-resize", "move", "auto"]);
    await drag([550, 458], [550, 478]);
    let earlier = (await items())[5];
    assert.ok(near(earlier.points[0], 500, 400) && near(earlier.points[1], 600, 480)); assert.equal(await page.evaluate(() => editor.selected), 5);
    await drag([550, 430], [560, 440]);
    earlier = (await items())[5];
    assert.ok(near(earlier.points[0], 510, 410) && near(earlier.points[1], 610, 490));
    for (let i = 0; i < 4; i++) await undo();
    assert.equal((await items()).length, 5);
    // A pen stroke is not movable this way: dragging across it draws another stroke.
    await draw("pen", [500, 400], [600, 460]); await drag([550, 430], [590, 460]);
    assert.deepEqual((await items()).slice(5).map(item => item.type), ["pen", "pen"]);
    await undo(); await undo();
    assert.equal((await items()).length, 5);
  });
  await test("Sequential numbered markers and editable multi-line text", async () => {
    await page.locator('[data-color="#e11d48"]').click();
    await draw("number", [390, 130]); await draw("number", [1080, 160]);
    await draw("text", [580, 300]);
    await page.locator("textarea").fill("检查导出结果\n确认编号与说明一致");
    await page.getByRole("button", { name: "确定", exact: true }).click();
    assert.deepEqual((await items()).filter(item => item.type === "number").map(item => item.number), [1, 2]);
    assert.match((await items()).at(-1).text, /\n/);
  });
  await test("Text just placed can be moved and resized with the text tool still active", async () => {
    const box = await page.locator("canvas").boundingBox();
    const pos = (x, y) => [box.x + x * box.width / 1200, box.y + y * box.height / 720];
    const drag = async (from, to) => { await page.mouse.move(...pos(...from)); await page.mouse.down(); await page.mouse.move(...pos(...to), { steps: 5 }); await page.mouse.up(); };
    const text = async () => (await items())[7];
    assert.equal(await page.evaluate(() => editor.tool), "text");
    await page.mouse.move(...pos(600, 320));
    assert.equal(await page.locator("canvas").evaluate(el => getComputedStyle(el).cursor), "move");
    await drag([600, 320], [630, 340]);
    assert.equal((await items()).length, 8); assert.equal(await page.locator("textarea").count(), 0);
    assert.ok(Math.abs((await text()).points[0].x - 610) < 2 && Math.abs((await text()).points[0].y - 320) < 2);
    await page.getByLabel("字号", { exact: true }).fill("48"); await page.getByLabel("字号", { exact: true }).press("Enter");
    assert.equal((await text()).size, 48);
    const b = await page.evaluate(() => api.model.bounds(editor.items[7], editor.ctx));
    await page.mouse.move(...pos(b.x + b.w, b.y + b.h));
    assert.equal(await page.locator("canvas").evaluate(el => getComputedStyle(el).cursor), "nwse-resize");
    await drag([b.x + b.w, b.y + b.h], [b.x + b.w * 1.25, b.y + b.h * 1.25]);
    assert.ok(Math.abs((await text()).size - 60) < 2); assert.ok(Math.abs((await text()).points[0].x - 610) < 2);
    assert.equal((await items()).length, 8);
    // Pressing away from the text asks for a new one; cancelling leaves the first as it was.
    await page.mouse.move(...pos(200, 450)); await page.mouse.down(); await page.mouse.up();
    await page.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal((await items()).length, 8); assert.equal(await page.evaluate(() => editor.selected), -1);
  });
  await test("Selection moves a rectangle without adding annotations", async () => {
    await page.locator('[data-tool="select"]').click();
    const box = await page.locator("canvas").boundingBox();
    const pos = (x, y) => [box.x + x * box.width / 1200, box.y + y * box.height / 720];
    await page.mouse.move(...pos(80, 100)); await page.mouse.down(); await page.mouse.move(...pos(100, 115), { steps: 5 }); await page.mouse.up();
    const list = await items(); assert.equal(list.length, 8); assert.ok(Math.abs(list[0].points[0].x - 60) < 2); assert.ok(Math.abs(list[0].points[0].y - 115) < 2);
    // Once selected, its sides resize it and its inside moves it.
    const drag = async (from, to) => { await page.mouse.move(...pos(...from)); await page.mouse.down(); await page.mouse.move(...pos(...to), { steps: 5 }); await page.mouse.up(); };
    const first = async () => (await items())[0].points.flatMap(point => [Math.round(point.x), Math.round(point.y)]);
    const [x1, y1, x2, y2] = await first();
    await drag([x1, (y1 + y2) / 2], [x1 - 20, (y1 + y2) / 2]);
    assert.deepEqual(await first(), [x1 - 20, y1, x2, y2]); assert.equal(await page.evaluate(() => editor.selected), 0);
    await drag([x1 - 20, (y1 + y2) / 2], [x1, (y1 + y2) / 2]);
    assert.deepEqual(await first(), [x1, y1, x2, y2]);
  });
  await test("Selected styles, undo and redo preserve object state", async () => {
    await page.locator('[data-color="#2563eb"]').click();
    assert.equal((await items())[0].color, "#2563eb");
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    assert.equal((await items())[0].color, "#e11d48");
    await page.getByRole("button", { name: "重做", exact: true }).click();
    assert.equal((await items())[0].color, "#2563eb");
  });
  await test("Selection resize handle and single-object deletion", async () => {
    await page.evaluate(() => { editor.selected = 0; editor.refresh(); });
    const box = await page.locator("canvas").boundingBox();
    const b = await page.evaluate(() => api.model.bounds(editor.items[0], editor.ctx));
    await page.mouse.move(box.x + (b.x + b.w) * box.width / 1200, box.y + (b.y + b.h) * box.height / 720);
    await page.mouse.down(); await page.mouse.move(box.x + (b.x + b.w + 50) * box.width / 1200, box.y + (b.y + b.h + 20) * box.height / 720); await page.mouse.up();
    assert.ok((await items())[0].points[1].x > 410);
    await page.getByRole("button", { name: "删除标注", exact: true }).click(); assert.equal((await items()).length, 7);
    await page.getByRole("button", { name: "撤销", exact: true }).click(); assert.equal((await items()).length, 8);
  });
  await test("Number and existing text content can be changed", async () => {
    await page.evaluate(() => { editor.selected = 5; editor.refresh(); });
    await page.getByRole("button", { name: "编辑内容", exact: true }).click();
    await page.locator("input.vf-ia-text-input").fill("7"); await page.getByRole("button", { name: "确定", exact: true }).click();
    assert.equal((await items())[5].number, 7);
    await page.evaluate(() => { editor.selected = 7; editor.refresh(); });
    await page.getByRole("button", { name: "编辑内容", exact: true }).click();
    await page.locator("textarea").fill("确认导出结果\n逐项检查"); await page.getByRole("button", { name: "确定", exact: true }).click();
    assert.equal((await items())[7].text, "确认导出结果\n逐项检查");
  });
  await test("Export and clipboard contain flattened pixels without selection UI", async () => {
    await page.getByRole("button", { name: "复制图片", exact: true }).click();
    await page.waitForFunction(() => notices.includes("图片已复制"));
    const result = await page.evaluate(async () => {
      const data = await navigator.clipboard.read(), blob = await data[0].getType("image/png"), bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas"); canvas.width = bitmap.width; canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      const copied = canvas.getContext("2d").getImageData(0, 0, bitmap.width, bitmap.height).data.buffer;
      canvas.getContext("2d").clearRect(0, 0, bitmap.width, bitmap.height);
      canvas.getContext("2d").drawImage(await createImageBitmap(await editor.png()), 0, 0);
      const exported = canvas.getContext("2d").getImageData(0, 0, bitmap.width, bitmap.height).data.buffer;
      return { width: bitmap.width, height: bitmap.height, pixel: Array.from(canvas.getContext("2d").getImageData(200, 190, 1, 1).data), hash: await api.storage.hash(copied), exportHash: await api.storage.hash(exported) };
    });
    assert.equal(result.width, 1200); assert.equal(result.height, 720); assert.deepEqual(result.pixel, [17,17,17,255]); assert.equal(result.hash, result.exportHash);
  });
  await test("Copy file with unsaved annotations stages a flattened PNG outside the note folders", async () => {
    await page.getByRole("button", { name: "复制文件", exact: true }).click();
    await page.waitForFunction(() => notices.some(notice => notice.startsWith("已复制为文件")));
    const result = await page.evaluate(async () => {
      const staged = ".obsidian/plugins/image-annotator/clipboard/sample-annotated.png";
      return { calls: shellCalls, staged: [...app.vault.adapter.files.keys()], vault: app.vault.getFiles().map(file => file.path),
        same: await api.storage.hash(app.vault.adapter.files.get(staged)) === await api.storage.hash(await (await editor.png()).arrayBuffer()), dirty: editor.dirty() };
    });
    assert.equal(result.calls.length, 1);
    assert.match(result.calls[0].file, /powershell\.exe$/);
    assert.equal(result.calls[0].args.at(-1), "Set-Clipboard -LiteralPath $env:VF_IA_COPY_FILE");
    assert.equal(result.calls[0].path, "C:\\vault\\.obsidian\\plugins\\image-annotator\\clipboard\\sample-annotated.png");
    assert.deepEqual(result.staged, [".obsidian/plugins/image-annotator/clipboard/sample-annotated.png"]);
    assert.deepEqual(result.vault, ["sample.png", "note.md"]);
    assert.equal(result.same, true); assert.equal(result.dirty, true);
  });
  await page.screenshot({ path: `${qa}/desktop.png` });
  const savedItems = await items();
  await test("Duplicate save guarded; only the chosen occurrence is replaced", async () => {
    await page.evaluate(() => { void editor.save(); void editor.save(); });
    await page.getByRole("button", { name: "仅替换此处", exact: true }).click();
    await page.waitForFunction(() => editor.closed);
    const result = await page.evaluate(async () => ({ note: await app.vault.read(note), outputs: app.vault.getFiles().map(file => file.path), document: JSON.parse(await app.vault.read(app.vault.getAbstractFileByPath("sample-annotated.png.annotator.json"))) }));
    assert.equal(result.note, "First\n![[sample.png|640]]\nSecond\n![[sample-annotated.png]]\n");
    assert.equal(result.outputs.filter(path => path.endsWith("-annotated.png")).length, 1);
    assert.deepEqual(result.document.items, savedItems);
    assert.match(result.document.baseImage, /^data:image\/png/);
  });
  await test("Reopening restores all editable objects and saved preferences", async () => {
    await open("sample-annotated.png"); assert.deepEqual(await items(), savedItems);
    assert.equal(await page.evaluate(() => editor.dirty()), false);
    assert.equal(await page.evaluate(() => editor.prefs.color), "#2563eb");
  });
  await test("Last drawing tool is the default next time, across plugin reloads", async () => {
    // Text was the last drawing tool before the save; the select tool used afterwards is not remembered.
    assert.equal(await page.evaluate(() => editor.tool), "text");
    assert.equal(await page.locator('[data-tool="text"]').getAttribute("aria-pressed"), "true");
    await page.waitForFunction(() => window.pluginData?.tool === "text");
    const reloaded = await page.evaluate(async () => {
      const fresh = new plugin.constructor(app); await fresh.onload(); const state = { tool: fresh.tool, color: fresh.preferences.color }; fresh.unload();
      const saved = pluginData; pluginData = { preferences: saved.preferences, tool: "select" };
      const invalid = new plugin.constructor(app); await invalid.onload(); state.invalid = invalid.tool; invalid.unload();
      pluginData = saved; return state;
    });
    assert.deepEqual(reloaded, { tool: "text", color: "#2563eb", invalid: "rect" });
  });
  await test("Copy file without unsaved changes copies the vault file itself", async () => {
    await page.getByRole("button", { name: "复制文件", exact: true }).click();
    await page.waitForFunction(() => notices.includes("文件已复制: sample-annotated.png"));
    const calls = await page.evaluate(() => shellCalls);
    assert.equal(calls.length, 2); assert.equal(calls[1].path, "C:\\vault\\sample-annotated.png");
  });
  await test("Unsaved close confirmation preserves work when cancelled", async () => {
    await page.evaluate(() => { editor.selected = 5; editor.refresh(); });
    await page.getByRole("button", { name: "删除标注", exact: true }).click();
    await page.evaluate(() => editor.close());
    await page.getByRole("button", { name: "继续编辑", exact: true }).click();
    assert.equal(await page.evaluate(() => editor.closed), false); assert.equal((await items()).length, 7);
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await page.evaluate(() => editor.close());
    assert.equal(await page.locator(".modal-container").count(), 0);
  });
  await test("Obsidian rename moves sidecar; original changes do not alter snapshot", async () => {
    await page.evaluate(async () => {
      await app.vault.rename(app.vault.getAbstractFileByPath("sample-annotated.png"), "renamed.png");
      await app.vault.modifyBinary(source, new Uint8Array([1, 2, 3]).buffer);
    });
    await open("renamed.png"); assert.deepEqual(await items(), savedItems);
    await page.evaluate(() => editor.close());
  });
  await test("Save failure rolls back both files; stale edits cannot overwrite", async () => {
    const result = await page.evaluate(async () => {
      const file = app.vault.getAbstractFileByPath("renamed.png"), json = app.vault.getAbstractFileByPath(file.path + api.storage.SIDECAR);
      const before = await app.vault.readBinary(file), sidecar = await app.vault.read(json), document = JSON.parse(sidecar);
      app.vault.fail = "modifyBinary";
      let failed = false; try { await api.storage.writeDocument(app, file.path, new Uint8Array([8,9]).buffer, { ...document, items: [] }, await api.storage.hash(before)); } catch { failed = true; }
      const restored = await api.storage.hash(before) === await api.storage.hash(await app.vault.readBinary(file)) && sidecar === await app.vault.read(json);
      let stale = false; try { await api.storage.writeDocument(app, file.path, before, document, "0".repeat(64)); } catch { stale = true; }
      app.vault.fail = "createBinary";
      try { await api.storage.writeDocument(app, "failure.png", before, document, null); } catch {}
      return { failed, restored, stale, orphan: !!app.vault.getAbstractFileByPath("failure.png.annotator.json") };
    });
    assert.deepEqual(result, { failed: true, restored: true, stale: true, orphan: false });
  });
  await test("Corrupt documents and externally modified PNGs are rejected", async () => {
    const result = await page.evaluate(async () => {
      let invalid = false, mismatch = false;
      try { api.storage.parseDocument('{"version":1,"items":[]}'); } catch { invalid = true; }
      const sticker = { type: "image", color: "#111111", width: 4, size: 32, points: [{ x: 0, y: 0 }, { x: 5, y: 5 }], image: "a".repeat(64) };
      const body = { version: 1, sourcePath: "a.png", baseImage: "data:image/png;base64,AAAA", outputHash: "0".repeat(64), items: [sticker] };
      let orphan = false; try { api.storage.parseDocument(JSON.stringify(body)); } catch { orphan = true; }
      api.storage.parseDocument(JSON.stringify({ ...body, assets: { [sticker.image]: "data:image/png;base64,AAAA" } }));
      if (!orphan) invalid = false;
      const file = app.vault.getAbstractFileByPath("renamed.png");
      try { await api.storage.readDocument(app, file, new Uint8Array([7]).buffer); } catch { mismatch = true; }
      return { invalid, mismatch };
    }); assert.deepEqual(result, { invalid: true, mismatch: true });
  });
  await test("Saving over an annotated image refreshes the copies already on screen", async () => {
    await page.evaluate(() => {
      for (const [id, src] of [["same", "app://local/C:/vault/renamed.png?1"], ["other", "app://local/C:/vault/sample.png?1"]]) document.body.createEl("img", { attr: { id, src } });
    });
    await open("renamed.png");
    await draw("line", [820, 600], [1040, 660]);
    await page.evaluate(() => { void editor.save(); });
    await page.waitForFunction(() => editor.closed);
    const shown = await page.evaluate(() => ["same", "other"].map(id => { const image = document.getElementById(id), src = image.src; image.remove(); return src; }));
    assert.match(shown[0], /^app:\/\/local\/C:\/vault\/renamed\.png\?\d{10,}$/);
    assert.equal(shown[1], "app://local/C:/vault/sample.png?1");
  });
  await test("Markdown parser preserves alt text, title, spaces and wiki dimensions", async () => {
    const result = await page.evaluate(() => [api.embeds.replaceReference('![a [nested] label](<old file.png> "A title")', 'new file(2).png'), api.embeds.replaceReference('![[old.png|640x400]]', 'new.png')]);
    const parsed = fromMarkdown(result[0]).children[0].children[0];
    assert.equal(parsed.alt, "a [nested] label"); assert.equal(parsed.url, "new file(2).png"); assert.equal(parsed.title, "A title");
    assert.equal(result[1], '![[new.png|640x400]]');
  });
  await test("All-occurrence replacement and stale-note guard", async () => {
    const result = await page.evaluate(async () => {
      const a = await app.vault.create("all.md", "![[renamed.png|100]]\n![[renamed.png]]");
      const target = app.vault.getAbstractFileByPath("renamed.png"), refs = await api.embeds.references(app, a, target);
      await api.embeds.replaceEmbeds(app, a, { path: "new.png" }, refs);
      const replaced = await app.vault.read(a);
      await app.vault.modify(a, "Other edits\n" + replaced);
      let blocked = false; try { await api.embeds.replaceEmbeds(app, a, target, refs); } catch { blocked = true; }
      return { replaced, blocked };
    }); assert.equal(result.replaced, "![[new.png|100]]\n![[new.png]]"); assert.equal(result.blocked, true);
  });
  await test("A pasted picture becomes a titled badge that opens the full picture", async () => {
    await open("renamed.png");
    const copy = (width, height, color) => page.evaluate(async ({ width, height, color }) => {
      const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext("2d"); ctx.fillStyle = color; ctx.fillRect(0, 0, width, height);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": new Promise(resolve => canvas.toBlob(resolve, "image/png")) })]);
    }, { width, height, color });
    const pixel = (x, y) => page.evaluate(({ x, y }) => Array.from(editor.ctx.getImageData(x, y, 1, 1).data), { x, y });
    const bounds = index => page.evaluate(index => api.model.bounds(editor.items[index], editor.ctx), index);
    const box = await page.locator("canvas").boundingBox();
    const pos = (x, y) => [box.x + x * box.width / 1200, box.y + y * box.height / 720];
    const drag = async (from, to) => { await page.mouse.move(...pos(...from)); await page.mouse.down(); await page.mouse.move(...pos(...to), { steps: 5 }); await page.mouse.up(); };
    const viewer = () => page.locator(".vf-ia-viewer img").evaluate(async image => { await image.decode(); return [image.naturalWidth, image.naturalHeight]; });
    const count = (await items()).length;
    await copy(2000, 1000, "#dc2626");
    await page.getByRole("button", { name: "粘贴图片", exact: true }).click();
    // The title dialog can be dragged aside by its title.
    await page.locator("input.vf-ia-text-input").waitFor();
    const dialog = page.locator(".modal").last(), placed = await dialog.boundingBox(), grip = await dialog.locator(".modal-title").boundingBox();
    await page.mouse.move(grip.x + 20, grip.y + grip.height / 2); await page.mouse.down();
    await page.mouse.move(grip.x + 140, grip.y + grip.height / 2 + 60, { steps: 4 }); await page.mouse.up();
    const dragged = await dialog.boundingBox();
    assert.ok(Math.abs(dragged.x - placed.x - 120) < 2 && Math.abs(dragged.y - placed.y - 60) < 2, JSON.stringify([placed, dragged]));
    await page.locator("input.vf-ia-text-input").fill("登录页截图"); await page.getByRole("button", { name: "确定", exact: true }).click();
    await page.waitForFunction(length => editor.items.length === length + 1 && !editor.busy, count);
    let badge = (await items())[count];
    assert.equal(badge.type, "image"); assert.equal(badge.text, "登录页截图"); assert.equal(badge.points.length, 1); assert.match(badge.image, /^[a-f0-9]{64}$/);
    let b = await bounds(count);
    assert.ok(b.w > b.h * 2 && b.h < 80, JSON.stringify(b));
    assert.ok(Math.abs(b.x + b.h / 2 - 600) < 3 && Math.abs(b.y + b.h / 2 - 360) < 3, JSON.stringify(b));
    assert.deepEqual(await pixel(Math.round(b.x + 3), Math.round(b.y + b.h / 2)), [...badge.color.slice(1).match(/../g).map(value => parseInt(value, 16)), 255]);
    // It is selected straight away, whatever tool is active: drag to move, change Size or drag the handle to resize.
    assert.equal(await page.evaluate(() => editor.selected), count);
    await drag([b.x + b.h / 2, b.y + b.h / 2], [b.x + b.h / 2 + 50, b.y + b.h / 2 + 30]);
    badge = (await items())[count];
    assert.ok(Math.abs(badge.points[0].x - b.x - 50) < 2 && Math.abs(badge.points[0].y - b.y - 30) < 2);
    await page.getByLabel("字号", { exact: true }).fill("48"); await page.getByLabel("字号", { exact: true }).press("Enter");
    assert.equal((await items())[count].size, 48);
    b = await bounds(count);
    await drag([b.x + b.w, b.y + b.h], [b.x + b.w * 1.25, b.y + b.h * 1.25]);
    assert.ok(Math.abs((await items())[count].size - 60) < 2);
    // Double-click shows the picture itself, at the resolution it was pasted with.
    b = await bounds(count);
    await page.mouse.dblclick(...pos(b.x + 10, b.y + b.h / 2));
    assert.deepEqual(await viewer(), [2000, 1000]);
    assert.equal(await page.locator(".vf-ia-viewer .modal-title").textContent(), "登录页截图");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".vf-ia-viewer").count(), 0); assert.equal(await page.evaluate(() => editor.closed), false);
    await page.getByRole("button", { name: "编辑内容", exact: true }).click();
    await page.locator("input.vf-ia-text-input").fill("登录页"); await page.getByRole("button", { name: "确定", exact: true }).click();
    assert.equal((await items())[count].text, "登录页"); assert.equal((await items()).length, count + 1);
    // Pasting with the keyboard works too, the title may stay empty, and cancelling the title adds nothing.
    await copy(300, 200, "#2563eb");
    await page.locator(".vf-ia-stage").focus(); await page.keyboard.press("Control+V");
    await page.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal((await items()).length, count + 1);
    await page.locator(".vf-ia-stage").focus(); await page.keyboard.press("Control+V");
    await page.getByRole("button", { name: "确定", exact: true }).click();
    await page.waitForFunction(length => editor.items.length === length + 2 && !editor.busy, count);
    const plain = await bounds(count + 1);
    assert.ok(Math.abs(plain.w - plain.h) < 1, JSON.stringify(plain));
    const before = await items();
    assert.notEqual(before[count].image, before[count + 1].image);
    await page.getByRole("button", { name: "撤销", exact: true }).click(); assert.equal((await items()).length, count + 1);
    await page.getByRole("button", { name: "重做", exact: true }).click(); assert.deepEqual(await items(), before);
    await page.evaluate(() => { void editor.save(); });
    await page.waitForFunction(() => editor.closed);
    const saved = await page.evaluate(async () => {
      const saved = JSON.parse(await app.vault.read(app.vault.getAbstractFileByPath("renamed.png.annotator.json")));
      return { assets: Object.entries(saved.assets).map(([id, data]) => [id, data.slice(0, 22)]), items: JSON.stringify(saved.items).length };
    });
    assert.deepEqual(saved.assets.map(asset => asset[0]).sort(), [before[count].image, before[count + 1].image].sort());
    assert.ok(saved.assets.every(asset => asset[1] === "data:image/png;base64,"));
    assert.ok(saved.items < 20000);
    // After reopening, with a drawing tool active and nothing selected, the badge still opens and nothing is drawn.
    await open("renamed.png");
    assert.deepEqual(await items(), before);
    assert.equal(await page.evaluate(() => editor.tool), "line");
    b = await bounds(count);
    await page.mouse.dblclick(...pos(b.x + 10, b.y + b.h / 2));
    assert.deepEqual(await viewer(), [2000, 1000]);
    // The picture can be annotated in an editor of its own; saving there swaps the badge's picture as one undo step.
    await page.getByRole("button", { name: "标注这张图片", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll("canvas").length === 2 && document.querySelectorAll(".vf-ia-status")[1].textContent.startsWith("2000 × 1000 · 0 "));
    assert.equal(await page.locator(".modal-container").last().getByRole("button", { name: "粘贴图片", exact: true }).count(), 0);
    const inner = await page.locator("canvas").last().boundingBox();
    await page.mouse.move(inner.x + inner.width * 0.3, inner.y + inner.height * 0.3); await page.mouse.down();
    await page.mouse.move(inner.x + inner.width * 0.6, inner.y + inner.height * 0.6, { steps: 5 }); await page.mouse.up();
    await page.getByRole("button", { name: "保存 PNG", exact: true }).last().click();
    await page.waitForFunction(() => document.querySelectorAll("canvas").length === 1);
    const edited = await page.evaluate(index => ({ id: editor.items[index].image, layer: editor.layers.get(editor.items[index].image), dirty: editor.dirty(), prompting: editor.prompting }), count);
    assert.notEqual(edited.id, before[count].image); assert.equal(edited.layer.items.length, 1); assert.equal(edited.layer.items[0].type, "line");
    assert.deepEqual([edited.dirty, edited.prompting], [true, false]);
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    assert.deepEqual(await items(), before);
    await page.evaluate(() => editor.close());
    assert.equal(await page.locator(".modal-container").count(), 0);
  });
  await test("A picture badge opens from the image shown in a note", async () => {
    const badge = await page.evaluate(async () => {
      const file = app.vault.getAbstractFileByPath("renamed.png");
      const saved = JSON.parse(await app.vault.read(app.vault.getAbstractFileByPath("renamed.png.annotator.json")));
      const item = saved.items.find(candidate => candidate.type === "image" && candidate.text);
      const image = document.body.createEl("img", { attr: { id: "shown", "data-path": "renamed.png", style: "position:fixed;left:20px;top:30px;width:600px;z-index:99" } });
      image.src = URL.createObjectURL(new Blob([await app.vault.readBinary(file)], { type: "image/png" }));
      await image.decode();
      return { ...api.model.bounds(item, document.createElement("canvas").getContext("2d")), title: item.text, natural: image.naturalWidth };
    });
    assert.equal(badge.natural, 1200);
    // Stands in for whatever zooms the image when it is clicked.
    await page.evaluate(() => { window.zooms = []; for (const name of ["mousedown", "click", "dblclick"]) document.getElementById("shown").addEventListener(name, () => zooms.push(name)); });
    // The image is shown at half size, so positions in it are halved.
    const spot = [20 + (badge.x + badge.w * 0.7) / 2, 30 + (badge.y + badge.h * 0.7) / 2];
    await page.mouse.move(...spot); await page.waitForTimeout(200);
    await page.mouse.click(...spot);
    await page.waitForSelector(".vf-ia-viewer img");
    assert.deepEqual(await page.locator(".vf-ia-viewer img").evaluate(async image => { await image.decode(); return [image.naturalWidth, image.naturalHeight]; }), [2000, 1000]);
    assert.equal(await page.locator(".vf-ia-viewer .modal-title").textContent(), badge.title);
    assert.deepEqual(await page.evaluate(() => zooms), []);
    // From the viewer the picture is annotated in its own editor; only the annotation file changes.
    const read = () => page.evaluate(async () => {
      const saved = JSON.parse(await app.vault.read(app.vault.getAbstractFileByPath("renamed.png.annotator.json")));
      const item = saved.items.find(candidate => candidate.type === "image" && candidate.text);
      return { id: item.image, assets: Object.keys(saved.assets).length, data: saved.assets[item.image], layer: saved.layers?.[item.image], layers: Object.keys(saved.layers ?? {}).length, hash: saved.outputHash, items: saved.items.length };
    });
    const original = await read();
    const annotate = async expected => {
      await page.getByRole("button", { name: "标注这张图片", exact: true }).click();
      await page.waitForFunction(text => document.querySelector(".vf-ia-status")?.textContent.startsWith(text), `2000 × 1000 · ${expected} `);
      const inner = await page.locator("canvas").boundingBox();
      await page.mouse.move(inner.x + inner.width * (0.2 + expected * 0.1), inner.y + inner.height * 0.3); await page.mouse.down();
      await page.mouse.move(inner.x + inner.width * 0.7, inner.y + inner.height * 0.6, { steps: 5 }); await page.mouse.up();
      await page.getByRole("button", { name: "保存 PNG", exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll(".modal-container").length === 0);
    };
    await annotate(0);
    const first = await read();
    assert.notEqual(first.id, original.id); assert.notEqual(first.data, original.data);
    assert.equal(first.layer.baseImage, original.data); assert.equal(first.layer.items.length, 1);
    assert.deepEqual([first.assets, first.layers, first.hash, first.items], [original.assets, 1, original.hash, original.items]);
    // Opening it again shows the annotated picture and continues from the saved annotations. A double-click out of
    // habit still leaves the viewer open and at its fitted size. (Repeat clicks within half a second are ignored.)
    await page.waitForTimeout(600);
    await page.mouse.dblclick(...spot);
    await page.waitForSelector(".vf-ia-viewer img");
    await page.waitForTimeout(450);
    assert.equal(await page.locator(".modal-container").count(), 1); assert.equal(await page.locator(".vf-ia-viewer-frame.is-actual").count(), 0);
    assert.equal(await page.locator(".vf-ia-viewer img").getAttribute("src"), first.data);
    await annotate(1);
    const second = await read();
    assert.equal(second.layer.baseImage, original.data); assert.equal(second.layer.items.length, 2);
    assert.deepEqual([second.assets, second.layers, second.hash], [original.assets, 1, original.hash]);
    assert.deepEqual(await page.evaluate(() => zooms), []);
    // Anywhere else on the image the usual handlers still run and nothing opens.
    await page.mouse.dblclick(30, 40);
    assert.deepEqual(await page.evaluate(() => zooms), ["mousedown", "click", "mousedown", "click", "dblclick"]);
    await page.waitForTimeout(300);
    assert.equal(await page.locator(".modal-container").count(), 0);
    await page.evaluate(() => document.getElementById("shown").remove());
  });
  await test("Annotate image is listed first in the menu of an image in a note", async () => {
    const result = await page.evaluate(() => {
      const { Menu } = api.obsidian, file = app.vault.getAbstractFileByPath("renamed.png");
      const fill = source => {
        const menu = new Menu();
        menu.addItem(item => item.setTitle("Open"));
        app.workspace.trigger("file-menu", menu, file, source);
        menu.addItem(item => { item.setTitle("Early"); item.section = "open"; });
        menu.showAtPosition({ x: 0, y: 0 });
        return { titles: menu.shown, section: menu.items.find(item => item.title === "标注图片").section };
      };
      return { note: fill("link-context-menu"), list: fill("file-explorer-context-menu") };
    });
    assert.deepEqual(result.note, { titles: ["标注图片", "Open", "Early"], section: "open" });
    assert.deepEqual(result.list.titles, ["Open", "标注图片", "Early"]);
  });
  await open("renamed.png");
  await test("Zoom and space-drag pan move the scrollable canvas", async () => {
    await page.getByRole("button", { name: "放大", exact: true }).click();
    await page.getByRole("button", { name: "放大", exact: true }).click();
    const stage = await page.locator(".vf-ia-stage").boundingBox();
    const before = await page.locator(".vf-ia-stage").evaluate(el => el.scrollLeft);
    await page.locator(".vf-ia-stage").focus(); await page.keyboard.down("Space");
    await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2); await page.mouse.down();
    await page.mouse.move(stage.x + stage.width / 2 - 90, stage.y + stage.height / 2 - 50); await page.mouse.up(); await page.keyboard.up("Space");
    assert.ok(await page.locator(".vf-ia-stage").evaluate(el => el.scrollLeft) > before);
  });
  await test("Hand tool pans without a keyboard and does not draw", async () => {
    const before = await items();
    await page.getByRole("button", { name: "拖动画布", exact: true }).click();
    const stage = await page.locator(".vf-ia-stage").boundingBox();
    const start = await page.locator(".vf-ia-stage").evaluate(el => el.scrollLeft);
    await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2); await page.mouse.down();
    await page.mouse.move(stage.x + stage.width / 2 + 60, stage.y + stage.height / 2); await page.mouse.up();
    assert.ok(await page.locator(".vf-ia-stage").evaluate(el => el.scrollLeft) < start);
    assert.deepEqual(await items(), before);
    await page.getByRole("button", { name: "拖动画布", exact: true }).click();
  });
  await test("The editor window resizes from its sides and corners and remembers the size", async () => {
    const modal = page.locator(".vf-image-annotator-modal");
    const pull = async (name, dx, dy) => {
      const b = await page.locator(`.vf-ia-resize-${name}`).boundingBox(), x = b.x + b.width / 2, y = b.y + b.height / 2;
      await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + dx, y + dy, { steps: 3 }); await page.mouse.up();
      return modal.boundingBox();
    };
    await page.getByRole("button", { name: "适应窗口", exact: true }).click();
    const start = await modal.boundingBox();
    // The window stays centred, so a side dragged in by 100 makes it 200 narrower.
    let box = await pull("e", -100, 0);
    assert.equal(Math.round(box.width), Math.round(start.width) - 200); assert.equal(Math.round(box.height), Math.round(start.height));
    box = await pull("n", 0, 50);
    assert.equal(Math.round(box.height), Math.round(start.height) - 100);
    box = await pull("sw", -40, 20);
    assert.equal(Math.round(box.width), Math.round(start.width) - 120); assert.equal(Math.round(box.height), Math.round(start.height) - 60);
    assert.deepEqual(await page.evaluate(() => plugin.windowSize), { width: Math.round(box.width), height: Math.round(box.height) });
    // The fitted image follows the window, and nothing was drawn by the drags.
    await page.waitForTimeout(100);
    const stage = await page.locator(".vf-ia-stage").boundingBox(), canvas = await page.locator(".vf-ia-stage canvas").boundingBox();
    assert.ok(canvas.width <= stage.width && canvas.height <= stage.height);
    // It cannot grow past the screen, and the next editor opens at the remembered size.
    box = await pull("se", 2000, 2000);
    assert.equal(Math.round(box.width), 1440); assert.equal(Math.round(box.height), 1000);
    box = await pull("w", 150, 0);
    assert.equal(Math.round(box.width), 1140);
    await page.keyboard.press("Escape"); await page.waitForTimeout(100);
    if (await page.locator(".vf-ia-dialog-actions .mod-warning").count()) await page.locator(".vf-ia-dialog-actions .mod-warning").click();
    await page.waitForFunction(() => editor.closed);
    await open("renamed.png");
    box = await modal.boundingBox();
    assert.equal(Math.round(box.width), 1140); assert.equal(Math.round(box.height), 1000);
    // A double-click on a side goes back to the default size.
    await page.locator(".vf-ia-resize-e").dblclick();
    box = await modal.boundingBox();
    assert.equal(Math.round(box.width), Math.round(start.width)); assert.equal(Math.round(box.height), Math.round(start.height));
    assert.equal(await page.evaluate(() => plugin.windowSize), null);
  });
  await test("Desktop and mobile controls fit without page overflow", async () => {
    for (const viewport of [{ width: 390, height: 844 }, { width: 320, height: 568 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(viewport); await page.getByRole("button", { name: "适应窗口", exact: true }).click();
      await page.waitForTimeout(100);
      const overflow = await page.evaluate(() => {
        const root = document.querySelector(".vf-image-annotator-modal").getBoundingClientRect();
        return [...document.querySelectorAll(".vf-ia-toolbar button, .vf-ia-toolbar input")].filter(el => { const b = el.getBoundingClientRect(); return b.right > root.right + 1 || b.left < root.left - 1; }).length;
      }); assert.equal(overflow, 0, JSON.stringify(viewport));
      if (viewport.width === 390) await page.screenshot({ path: `${qa}/mobile.png` });
    }
  });
  assert.deepEqual(errors, []);
  console.log(`PASS ${count} checks; screenshots: work/qa/desktop.png and work/qa/mobile.png`);
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
