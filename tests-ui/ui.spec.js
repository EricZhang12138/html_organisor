// Behavioral tests for the diagram editor and library UI, driving real clicks
// in headless Chrome. Each editor test creates its own .mmap via the API so
// tests never share mutable state.
const { test, expect } = require("@playwright/test");
const fs = require("fs");

// The doc every editor test starts from: a container holding one shape, one
// shape outside it, a shape-anchored labelled connector, and a free-floating
// connector (both ends + a bend) fully inside the container.
const SEED_DOC = {
  type: "mindmap", version: 2, title: "Test map",
  shapes: [
    { id: "z1", kind: "container", x: 80, y: 80, w: 400, h: 300, title: "Zone", fill: "#ffffff", stroke: "#94a3b8" },
    { id: "s1", kind: "rect", x: 140, y: 160, w: 150, h: 70, text: "Inside", fill: "#ffffff", stroke: "#334155" },
    { id: "s2", kind: "rect", x: 620, y: 160, w: 150, h: 70, text: "Outside", fill: "#ffffff", stroke: "#334155" },
  ],
  connectors: [
    { id: "c1", a: { shape: "s1", side: "right" }, b: { shape: "s2", side: "left" },
      waypoints: [], routing: "straight", start: false, end: true, dash: "none", label: "linksto" },
    { id: "c2", a: { x: 120, y: 320 }, b: { x: 420, y: 330 },
      waypoints: [{ x: 260, y: 350 }], routing: "straight", start: false, end: true, dash: "none" },
  ],
};

test("library shows seeded items", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".card-title", { hasText: "Seed note" })).toBeVisible();
  await expect(page.locator(".card-title", { hasText: "Seed map" })).toBeVisible();
});

test.describe("diagram editor", () => {
  let mapPath;
  let n = 0;

  test.beforeEach(async ({ page, request }) => {
    const name = `t${Date.now()}-${n++}`;
    const created = await (await request.post("/api/mindmap", { data: { folder: "", name } })).json();
    mapPath = created.path;
    await request.post("/api/mindmap/save", { data: { path: mapPath, data: SEED_DOC } });
    await page.goto("/?map=" + encodeURIComponent(mapPath));
    await expect(page.locator("#mapEditor")).toBeVisible();
    await expect(page.locator(".shape")).toHaveCount(3);
  });

  const fetchDoc = async (request) =>
    await (await request.get("/library/" + mapPath)).json();
  const waitSaved = async (page) =>
    await expect(page.locator("#mapStatus")).toHaveText("Saved ✓", { timeout: 5000 });
  const svgOrigin = async (page) =>
    await page.evaluate(() => {
      const r = document.querySelector("#diagram").getBoundingClientRect();
      return { left: r.left, top: r.top };
    });

  test("palette click adds a shape and types into it", async ({ page }) => {
    await page.click('.swatch[title="Add Box"]');
    await expect(page.locator(".shape")).toHaveCount(4);
    await expect(page.locator("#richEditor")).toBeFocused();
    await page.keyboard.type("Hello box");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(page.locator(".shape-text").filter({ hasText: "Hello box" })).toBeVisible();
  });

  test("undo and redo", async ({ page }) => {
    await page.click('.swatch[title="Add Box"]');
    await expect(page.locator("#richEditor")).toBeFocused();
    await page.keyboard.press("Escape");             // cancel text edit; the add stays
    await expect(page.locator(".shape")).toHaveCount(4);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.locator(".shape")).toHaveCount(3);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(page.locator(".shape")).toHaveCount(4);
  });

  test("double-click edits a connector label", async ({ page, request }) => {
    const hit = page.locator('.conn-group[data-id="c1"] .conn-hit');
    const box = await hit.boundingBox();
    // off-centre: the exact midpoint is covered by the label pill / bend handle
    await hit.dblclick({ position: { x: Math.round(box.width * 0.25), y: Math.round(box.height / 2) }, force: true });
    await expect(page.locator("#textEditor")).toBeFocused();   // focus lands a tick after it shows
    await page.keyboard.type("renamed label");
    await page.keyboard.press("Enter");
    await expect(page.locator('.conn-group[data-id="c1"] .conn-label')).toHaveText("renamed label");
    await waitSaved(page);
    const doc = await fetchDoc(request);
    expect(doc.connectors.find((c) => c.id === "c1").label).toBe("renamed label");
  });

  test("drag-out from a port creates a connected shape", async ({ page }) => {
    await page.locator(".shape").filter({ hasText: "Outside" }).click();
    const right = page.locator(".cdot").nth(3);      // ports render top, bottom, left, right
    const box = await right.boundingBox();
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 180, cy, { steps: 5 });
    await page.mouse.up();
    await page.click('.ctx-item:has-text("(same)")'); // "＋ Box  (same)"
    await expect(page.locator(".shape")).toHaveCount(4);
    await expect(page.locator(".conn-group")).toHaveCount(3);
    await expect(page.locator("#richEditor")).toBeFocused();
    await page.keyboard.press("Escape");
  });

  test("dragging a container moves its contents and loose points", async ({ page, request }) => {
    const o = await svgOrigin(page);
    // grab the container by its title band (the body is click-through by design)
    await page.mouse.move(o.left + 300, o.top + 94);
    await page.mouse.down();
    await page.mouse.move(o.left + 300 + 63, o.top + 94 + 41, { steps: 6 });
    await page.mouse.up();
    await waitSaved(page);
    const doc = await fetchDoc(request);
    const byId = Object.fromEntries(doc.shapes.map((s) => [s.id, s]));
    expect(byId.z1.x).toBe(80 + 63);
    expect(byId.s1.x).toBe(140 + 63);                 // member shape followed
    expect(byId.s1.y).toBe(160 + 41);
    expect(byId.s2.x).toBe(620);                      // outside shape untouched
    const c2 = doc.connectors.find((c) => c.id === "c2");
    expect(c2.a.x).toBe(120 + 63);                    // free ends + bend followed
    expect(c2.waypoints[0].y).toBe(350 + 41);
  });

  test("Enter edits the selected shape's text", async ({ page }) => {
    await page.locator(".shape").filter({ hasText: "Outside" }).click();
    await page.keyboard.press("Enter");
    await expect(page.locator("#richEditor")).toBeFocused();
    await page.keyboard.press("Escape");
  });

  test("undo history survives a reload", async ({ page }) => {
    await page.click('.swatch[title="Add Box"]');
    await expect(page.locator("#richEditor")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator(".shape")).toHaveCount(4);
    await waitSaved(page);
    await page.reload();
    await expect(page.locator(".shape")).toHaveCount(4);
    await page.keyboard.press("ControlOrMeta+z");     // restored cross-session history
    await expect(page.locator(".shape")).toHaveCount(3);
  });

  test("trash page lists, restores and purges", async ({ page, request }) => {
    const name = `trashme-${Date.now()}.html`;
    await request.post("/api/upload", { data: { folder: "", filename: name,
      content: `<html><head><title>Trash Me</title></head><body>bye</body></html>` } });
    await request.delete("/api/note?path=" + encodeURIComponent(name));
    await page.goto("/?trash=1");
    const row = page.locator(".trash-row", { hasText: "trashme-" });
    await expect(row).toHaveCount(1);
    await row.getByRole("button", { name: "Restore" }).click();
    await expect(page.locator(".trash-row", { hasText: "trashme-" })).toHaveCount(0);
    const lib = await (await request.get("/api/library")).json();
    expect(lib.notes.some((note) => note.path === name)).toBe(true);   // it's back
    // delete again, then purge forever through the confirm dialog
    await request.delete("/api/note?path=" + encodeURIComponent(name));
    await page.reload();
    await page.locator(".trash-row", { hasText: "trashme-" })
      .getByRole("button", { name: "Delete forever" }).click();
    await page.locator(".modal").getByRole("button", { name: "Delete forever" }).click();
    await expect(page.locator(".trash-row", { hasText: "trashme-" })).toHaveCount(0);
    const trash = await (await request.get("/api/trash")).json();
    expect(trash.items.some((it) => it.name === name)).toBe(false);    // gone for good
  });

  test("export downloads an SVG of the diagram", async ({ page }) => {
    const downloadP = page.waitForEvent("download");
    await page.click("#exportBtn");
    await page.click('.ctx-item:has-text("SVG")');
    const download = await downloadP;
    expect(download.suggestedFilename()).toMatch(/\.svg$/);
    const content = fs.readFileSync(await download.path(), "utf-8");
    expect(content).toContain("<svg");
    expect(content).toContain("linksto");             // the connector label made it out
    expect(content).toContain("Zone");                // the container title too
  });
});
