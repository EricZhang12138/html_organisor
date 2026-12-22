"use strict";

/* ----------------------------- state ----------------------------------- */
const state = {
  folders: [],          // ["", "cpp", "cpp/types", ...]
  notes: [],            // [{path, folder, filename, title, snippet, size}]
  order: {},            // saved drag order: { "<folder>": { folders:[paths], notes:[paths] } }
  current: "",          // current folder ("" = root)
  expanded: new Set([""]),
  q: "",
  mode: "title",        // "title" | "content"
  scope: "current",     // "current" | "all"
  searchResults: null,  // array when a search is active, else null
  trashItems: null,     // array when the Trash page is open, else null
};

const $ = (s) => document.querySelector(s);
const el = (tag, cls, txt) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (txt != null) e.textContent = txt;
  return e;
};
const parentOf = (f) => f.split("/").slice(0, -1).join("/");
const baseName = (f) => f.split("/").pop();
// Encode each path segment so '#', '+', spaces, unicode, etc. survive in the URL.
const noteUrl = (p) => "/library/" + p.split("/").map(encodeURIComponent).join("/");

/* ----------------------------- icons ------------------------------------ */
// Lucide-style stroke icons (no emoji). `iconSvg` → markup for innerHTML,
// `icon()` → a live <svg> element. Colour/size follow CSS (stroke: currentColor).
const ICONS = {
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M16 13H8"/><path d="M16 17H8"/><path d="M10 9H8"/>',
  diagram: '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  library: '<path d="m16 6 4 14"/><path d="M12 6v14"/><path d="M8 8v12"/><path d="M4 4v16"/>',
};
const iconSvg = (name, cls) =>
  `<svg class="icon${cls ? " " + cls : ""}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ""}</svg>`;
function icon(name, cls) {
  const tpl = document.createElement("template");
  tpl.innerHTML = iconSvg(name, cls);
  return tpl.content.firstChild;
}

/* ----------------------------- api -------------------------------------- */
async function loadLibrary() {
  const data = await fetch("/api/library").then((r) => r.json());
  state.folders = data.folders || [];
  state.notes = data.notes || [];
  state.order = data.order || {};
}

/* ----------------------------- derived ---------------------------------- */
// A saved drag order for one section of a folder, e.g. orderFor("", "folders").
const orderFor = (f, kind) => (state.order[f] || {})[kind] || null;

// Reorder `paths` to follow `saved` (saved items first, in saved order); anything not in the
// saved list keeps its original (alphabetical / title) order at the end. Tolerant of stale paths.
function orderedBy(saved, paths) {
  if (!saved || !saved.length) return paths;
  const have = new Set(paths), seen = new Set(), out = [];
  for (const p of saved) if (have.has(p) && !seen.has(p)) { out.push(p); seen.add(p); }
  for (const p of paths) if (!seen.has(p)) out.push(p);
  return out;
}

const childFolders = (f) =>
  orderedBy(orderFor(f, "folders"), state.folders.filter((x) => x !== "" && parentOf(x) === f).sort());

const notesInFolder = (f) => {
  const list = state.notes.filter((n) => n.folder === f);
  const saved = orderFor(f, "notes");
  if (!saved) return list;
  const byPath = new Map(list.map((n) => [n.path, n]));
  return orderedBy(saved, list.map((n) => n.path)).map((p) => byPath.get(p));
};

const notesUnder = (f) =>
  f === "" ? state.notes : state.notes.filter((n) => n.folder === f || n.folder.startsWith(f + "/"));

/* ----------------------------- drag to move ----------------------------- */
// Drag a note or folder onto a folder card / sidebar folder / breadcrumb to move it there.
let dragItem = null;   // { kind: "note" | "folder", path } being dragged, else null

function makeDraggable(node, item) {
  node.draggable = true;
  node.addEventListener("dragstart", (e) => {
    dragItem = item;
    node.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    // Custom (non-"Files") type so the file-upload overlay, which keys off "Files", stays hidden.
    try { e.dataTransfer.setData("application/x-htmlorg-move", item.path); } catch {}
    e.stopPropagation();
  });
  node.addEventListener("dragend", () => {
    node.classList.remove("dragging");
    dragItem = null;
    reorderTarget = null;
    document.querySelectorAll(".drop-target").forEach((n) => n.classList.remove("drop-target"));
    clearReorderMarks();
  });
}

// Can the item currently being dragged land in `folder`? No onto-itself, no folder-into-its-own
// descendant, and no drop back where it already lives.
function canDropInto(folder) {
  if (!dragItem) return false;
  if (dragItem.kind === "folder" && (folder === dragItem.path || folder.startsWith(dragItem.path + "/"))) return false;
  return parentOf(dragItem.path) !== folder;
}

function makeDropTarget(node, folder) {
  node.addEventListener("dragover", (e) => {
    if (!canDropInto(folder)) return;
    e.preventDefault(); e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    node.classList.add("drop-target");
  });
  node.addEventListener("dragleave", (e) => {
    if (!node.contains(e.relatedTarget)) node.classList.remove("drop-target");
  });
  node.addEventListener("drop", (e) => {
    node.classList.remove("drop-target");
    if (!canDropInto(folder)) return;
    e.preventDefault(); e.stopPropagation();
    const src = dragItem.path;
    dragItem = null;
    moveItem(src, folder);
  });
}

async function moveItem(src, destFolder, opts = {}) {
  if (parentOf(src) === destFolder) return;                            // already there
  if (destFolder === src || destFolder.startsWith(src + "/")) return;  // into itself / descendant
  const res = await fetch("/api/move", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ src, dest: destFolder }),
  }).then((r) => r.json()).catch(() => null);
  if (!res || res.error) return void uiAlert((res && res.error) || "Could not move item");
  const fromFolder = parentOf(src);
  // If we moved the folder we're currently in (or an ancestor of it), follow it to its new home.
  if (state.current === src || state.current.startsWith(src + "/")) {
    state.current = res.path + state.current.slice(src.length);
  }
  await loadLibrary();
  state.q ? runSearch() : render();
  if (!opts.silent && !res.noop) {
    const name = baseName(res.path).replace(/\.(mmap|html?)$/i, "");
    showToast(`Moved “${name}” → ${destFolder ? baseName(destFolder) : "All notes"}`,
      "Undo", () => moveItem(res.path, fromFolder, { silent: true }));
  }
}

/* -- reorder: drag a card past its same-kind siblings to change its position -- */
let reorderTarget = null;   // { kind, path, after } — where the drop would insert

function clearReorderMarks() {
  document.querySelectorAll(".insert-before, .insert-after")
    .forEach((n) => n.classList.remove("insert-before", "insert-after"));
}
// Show an insertion bar on `card`: left half of the card ⇒ before it, right half ⇒ after it.
function markReorder(card, e, kind, path) {
  const r = card.getBoundingClientRect();
  const after = (e.clientX - r.left) > r.width / 2;
  clearReorderMarks();
  card.classList.add(after ? "insert-after" : "insert-before");
  reorderTarget = { kind, path, after };
}
// Commit a reorder: splice the moved path to its new spot in this section, save + re-render.
function applyReorder(kind, movedPath, target) {
  if (state.searchResults || !target || target.path === movedPath) return;
  const folder = state.current;
  let list = (kind === "folders" ? childFolders(folder) : notesInFolder(folder).map((n) => n.path))
    .filter((p) => p !== movedPath);
  let idx = list.indexOf(target.path);
  if (idx < 0) return;
  if (target.after) idx += 1;
  list.splice(idx, 0, movedPath);
  state.order[folder] = state.order[folder] || {};
  state.order[folder][kind] = list;
  render();
  fetch("/api/order", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder, kind, order: list }),
  }).catch(() => {});
}

// Wire a grid folder card: a note dropped on it files into the folder; a folder dropped on it
// reorders among the folder cards. (Folder→folder nesting lives on the sidebar/breadcrumb.)
function wireFolderCardDnD(card, folder) {
  makeDraggable(card, { kind: "folder", path: folder });
  card.addEventListener("dragover", (e) => {
    if (!dragItem) return;
    if (dragItem.kind === "note") {                               // file this note into the folder
      if (parentOf(dragItem.path) === folder) return;
      e.preventDefault(); e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      clearReorderMarks();
      card.classList.add("drop-target");
    } else if (dragItem.kind === "folder" && dragItem.path !== folder && !state.searchResults) {
      e.preventDefault(); e.stopPropagation();                    // reorder among folders
      e.dataTransfer.dropEffect = "move";
      card.classList.remove("drop-target");
      markReorder(card, e, "folders", folder);
    }
  });
  card.addEventListener("dragleave", (e) => {
    if (!card.contains(e.relatedTarget)) card.classList.remove("drop-target", "insert-before", "insert-after");
  });
  card.addEventListener("drop", (e) => {
    if (!dragItem) return;
    e.preventDefault(); e.stopPropagation();
    const it = dragItem, tgt = reorderTarget;
    card.classList.remove("drop-target", "insert-before", "insert-after");
    dragItem = null; reorderTarget = null;
    if (it.kind === "note") { if (parentOf(it.path) !== folder) moveItem(it.path, folder); }
    else if (it.kind === "folder" && it.path !== folder) applyReorder("folders", it.path, tgt);
  });
}

// Wire a grid note/diagram card: dragging another note over it reorders among the notes.
function wireNoteCardDnD(card, path) {
  makeDraggable(card, { kind: "note", path });
  const sameKind = () => dragItem && dragItem.kind === "note" && dragItem.path !== path && !state.searchResults;
  card.addEventListener("dragover", (e) => {
    if (!sameKind()) return;
    e.preventDefault(); e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    markReorder(card, e, "notes", path);
  });
  card.addEventListener("dragleave", (e) => {
    if (!card.contains(e.relatedTarget)) card.classList.remove("insert-before", "insert-after");
  });
  card.addEventListener("drop", (e) => {
    if (!sameKind()) return;
    e.preventDefault(); e.stopPropagation();
    const moved = dragItem.path, tgt = reorderTarget;
    card.classList.remove("insert-before", "insert-after");
    dragItem = null; reorderTarget = null;
    applyReorder("notes", moved, tgt);
  });
}

/* ----------------------------- sidebar tree ----------------------------- */
function renderTree() {
  const root = $("#tree");
  root.innerHTML = "";

  const addNode = (folder, depth) => {
    const kids = childFolders(folder);
    const row = el("div", "tree-row");
    if (folder === state.current && !state.searchResults) row.classList.add("active");
    row.style.paddingLeft = 8 + depth * 14 + "px";

    const caret = el("span", "tree-caret" + (kids.length ? "" : " leaf"), "▸");
    if (state.expanded.has(folder)) caret.classList.add("open");
    caret.onclick = (e) => {
      e.stopPropagation();
      if (!kids.length) return;
      state.expanded.has(folder) ? state.expanded.delete(folder) : state.expanded.add(folder);
      renderTree();
    };

    const label = el("span", "tree-label", folder === "" ? "All notes" : baseName(folder));
    const count = el("span", "tree-count", String(notesUnder(folder).length));

    row.append(caret, label, count);
    row.onclick = () => navigate(folder);
    makeDropTarget(row, folder);          // drop a note/folder here to move it into this folder
    if (folder !== "") {
      makeDraggable(row, { kind: "folder", path: folder });
      row.oncontextmenu = (e) => {
        e.preventDefault();
        showMenu(e.clientX, e.clientY, [
          { label: "Rename…", action: () => renameFolder(folder) },
          { label: "Delete folder", danger: true, action: () => deleteFolder(folder) },
        ]);
      };
    }
    root.append(row);

    if (state.expanded.has(folder)) kids.forEach((k) => addNode(k, depth + 1));
  };

  addNode("", 0);
}

/* ----------------------------- breadcrumb ------------------------------- */
function renderCrumb() {
  const c = $("#crumb");
  c.innerHTML = "";

  if (state.trashItems) {
    const back = el("a", null, "All notes");
    back.onclick = () => navigate("");
    const trashCrumb = el("span");
    trashCrumb.style.cssText = "display:inline-flex;align-items:center;gap:5px;";
    trashCrumb.append(icon("trash"), document.createTextNode("Trash"));
    c.append(back, el("span", "sep", "/"), trashCrumb);
    const n = state.trashItems.length;
    if (n) {
      const emptyBtn = el("button", "btn danger trash-empty-btn", "Empty trash");
      emptyBtn.onclick = emptyTrash;
      c.append(emptyBtn);
    }
    const hint = el("span", "hint", `${n} item${n === 1 ? "" : "s"}`);
    c.append(hint);
    return;
  }

  if (state.searchResults) {
    const n = state.searchResults.length;
    c.append(el("span", null, `${n} result${n === 1 ? "" : "s"} for “${state.q}” `));
    const where = el("span", null,
      `· ${state.mode === "title" ? "titles" : "content"} · ` +
      (state.scope === "current" ? `in ${state.current || "All notes"} + nested` : "everywhere"));
    where.style.color = "#9aa1ac";
    c.append(where);
    const clear = el("a", null, "  Clear");
    clear.onclick = () => { $("#search").value = ""; state.q = ""; runSearch(); };
    c.append(clear);
    return;
  }

  const parts = state.current === "" ? [] : state.current.split("/");
  const rootLink = el("a", null, "All notes");
  rootLink.onclick = () => navigate("");
  makeDropTarget(rootLink, "");            // drop here to move an item back to the root
  c.append(rootLink);
  let acc = "";
  parts.forEach((p) => {
    acc = acc ? acc + "/" + p : p;
    c.append(el("span", "sep", "/"));
    const a = el("a", null, p);
    const target = acc;
    a.onclick = () => navigate(target);
    makeDropTarget(a, target);             // drop here to move an item into this ancestor folder
    c.append(a);
  });

  const hint = el("span", "hint", `${notesInFolder(state.current).length} here · ${notesUnder(state.current).length} nested`);
  c.append(hint);
}

/* ----------------------------- main grid -------------------------------- */
let thumbObserver;
function ensureObserver() {
  if (thumbObserver) return;
  thumbObserver = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (en.isIntersecting) {
        const f = en.target;
        if (f.dataset.src) { f.src = f.dataset.src; delete f.dataset.src; }
        thumbObserver.unobserve(f);
      }
    }
  }, { rootMargin: "200px" });
}

function noteCard(n, showPath) {
  const card = el("div", "card");
  wireNoteCardDnD(card, n.path);
  card.onclick = () => openViewer(n);
  card.oncontextmenu = (e) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [
      { label: "Rename…", action: () => renameNote(n) },
      { label: "Delete", danger: true, action: () => deleteNote(n) },
    ]);
  };

  const thumb = el("div", "thumb");
  const frame = el("iframe");
  frame.setAttribute("scrolling", "no");
  frame.setAttribute("tabindex", "-1");
  frame.setAttribute("aria-hidden", "true");
  frame.loading = "lazy";
  frame.dataset.src = noteUrl(n.path);
  thumb.append(frame);
  ensureObserver();
  thumbObserver.observe(frame);

  const body = el("div", "card-body");
  body.append(el("div", "card-title", n.title));
  if (n.snippet) body.append(el("div", "card-snippet", n.snippet));
  if (showPath && n.folder) body.append(folderPath(n.folder));

  card.append(thumb, body);
  return card;
}

// "<folder icon> some/path" shown on cards surfaced outside their home folder.
function folderPath(folder) {
  const p = el("div", "card-path");
  p.append(icon("folder"), el("span", null, folder));
  return p;
}

function folderCard(folder) {
  const card = el("div", "card folder");
  wireFolderCardDnD(card, folder);        // reorder among folders; a dropped note files inside
  const inner = el("div", "folder-inner");
  const ficon = el("div", "ficon"); ficon.append(icon("folder"));
  inner.append(ficon);
  const meta = el("div");
  meta.append(el("div", "fname", baseName(folder)));
  meta.append(el("div", "fcount", `${notesUnder(folder).length} notes`));
  inner.append(meta);
  card.append(inner);
  card.onclick = () => navigate(folder);
  card.oncontextmenu = (e) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [
      { label: "Rename…", action: () => renameFolder(folder) },
      { label: "Delete folder", danger: true, action: () => deleteFolder(folder) },
    ]);
  };
  return card;
}

function itemCard(it, showPath) {
  return it.type === "mindmap" ? mindmapCard(it, showPath) : noteCard(it, showPath);
}

function mindmapCard(item, showPath) {
  const card = el("div", "card");
  wireNoteCardDnD(card, item.path);
  card.onclick = () => openMindmap(item);
  card.oncontextmenu = (e) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [
      { label: "Rename…", action: () => renameMindmap(item) },
      { label: "Delete", danger: true, action: () => deleteNote(item) },
    ]);
  };
  // Live preview of the diagram, fit-to-content, loaded lazily (same pattern as HTML cards).
  const thumb = el("div", "thumb");
  const ph = el("div", "placeholder"); ph.append(icon("diagram"));
  thumb.append(ph);   // shown until the preview loads
  const frame = el("iframe");
  frame.setAttribute("scrolling", "no");
  frame.setAttribute("tabindex", "-1");
  frame.setAttribute("aria-hidden", "true");
  frame.loading = "lazy";
  frame.dataset.src = "/#thumb=" + encodeURIComponent(item.path);
  thumb.append(frame);
  ensureObserver();
  thumbObserver.observe(frame);
  const body = el("div", "card-body");
  const title = el("div", "card-title");
  title.append(el("span", "mm-tag", "DIAGRAM"), document.createTextNode(" " + item.title));
  body.append(title);
  body.append(el("div", "card-snippet", item.snippet || "Mind map"));
  if (showPath && item.folder) body.append(folderPath(item.folder));
  card.append(thumb, body);
  return card;
}

function renderGrid() {
  const grid = $("#grid");
  const empty = $("#empty");
  grid.innerHTML = "";
  empty.hidden = true;

  if (state.trashItems) {
    renderTrashPage(grid, empty);
    return;
  }

  if (state.searchResults) {
    if (!state.searchResults.length) {
      empty.hidden = false;
      empty.innerHTML = `<div class="big">${iconSvg("search")}</div>No matches for “${escapeHtml(state.q)}”.`;
      return;
    }
    state.searchResults.forEach((n) => grid.append(itemCard(n, true)));
    return;
  }

  const subs = childFolders(state.current);
  const here = notesInFolder(state.current);

  if (!subs.length && !here.length) {
    empty.hidden = false;
    empty.innerHTML = state.current === ""
      ? `<div class="big">${iconSvg("library")}</div>Your library is empty.<br>Drag <b>.html</b> files anywhere, or use <b>+ Add HTML</b>.`
      : `<div class="big">${iconSvg("inbox")}</div>This folder is empty.<br>Drop .html files here or use <b>+ Add HTML</b>.`;
    return;
  }

  if (subs.length) {
    grid.append(el("div", "section-label", "Folders"));
    subs.forEach((f) => grid.append(folderCard(f)));
  }
  if (here.length) {
    grid.append(el("div", "section-label", "Notes"));
    renderNotes(grid, here);
  }
}

// Lay out the notes in a folder. Diagrams that drill into child diagrams (shape.nested)
// are shown as parents with their children in a slightly indented row beneath them; a flat
// grid is kept when nothing in this folder nests anything (the common case).
function renderNotes(grid, here) {
  const byPath = new Map(here.map((n) => [n.path, n]));
  const byBase = new Map(here.map((n) => [n.path.split("/").pop(), n]));
  // Resolve a nested path to a note here, tolerating a stale folder prefix left by a rename/move
  // (the pointer still says old/Foo.mmap but the file now lives at new/Foo.mmap).
  const resolve = (cp) => byPath.get(cp) || byBase.get(cp.split("/").pop());
  const childrenOf = (p) => ((byPath.get(p) || {}).nests || []).map(resolve).filter((c) => c && c.path !== p);
  const isChild = new Set();
  here.forEach((n) => (n.nests || []).forEach((cp) => { const c = resolve(cp); if (c && c.path !== n.path) isChild.add(c.path); }));

  if (!isChild.size) { here.forEach((n) => grid.append(itemCard(n, false))); return; }

  const tree = el("div", "notes-tree");
  const seen = new Set();
  const renderGroup = (n) => {
    const group = el("div", "note-group");
    group.append(itemCard(n, false));
    const kids = childrenOf(n.path).filter((k) => !seen.has(k.path));
    kids.forEach((k) => seen.add(k.path));
    if (kids.length) {
      const kidsEl = el("div", "note-children");
      kids.forEach((k) => kidsEl.append(renderGroup(k)));
      group.append(kidsEl);
    }
    return group;
  };
  // Roots = notes nobody here nests; then any left over (parent lives outside this folder).
  here.filter((n) => !isChild.has(n.path)).forEach((n) => { seen.add(n.path); tree.append(renderGroup(n)); });
  here.filter((n) => !seen.has(n.path)).forEach((n) => { seen.add(n.path); tree.append(renderGroup(n)); });
  grid.append(tree);
}

/* ----------------------------- navigation ------------------------------- */
function navigate(folder) {
  state.current = folder;
  state.searchResults = null;
  state.trashItems = null;
  $("#search").value = "";
  state.q = "";
  // auto-expand ancestors
  let acc = "";
  state.expanded.add("");
  folder.split("/").forEach((p) => { if (!p) return; acc = acc ? acc + "/" + p : p; state.expanded.add(acc); });
  render();
  pushView({ view: "library", folder });
}

function render() {
  renderTree();
  renderCrumb();
  renderGrid();
  $("#trashBtn").classList.toggle("active", !!state.trashItems);
}

/* ---- browser history: make ← / → move between views ---- */
let navApplying = false;   // true while restoring a view from popstate (suppresses re-push)
function viewUrl(st) {
  if (st.view === "map") return "?map=" + encodeURIComponent(st.path);
  if (st.view === "viewer") return "?note=" + encodeURIComponent(st.path);
  if (st.view === "trash") return "?trash=1";
  return st.folder ? "?folder=" + encodeURIComponent(st.folder) : location.pathname;
}
function pushView(st) {
  if (navApplying || PANEL_MODE) return;   // not during restore, and never in the nested iframe
  history.pushState(st, "", viewUrl(st));
}
function stateFromLocation() {
  const p = new URLSearchParams(location.search);
  if (p.get("map")) return { view: "map", path: p.get("map") };
  if (p.get("note")) return { view: "viewer", path: p.get("note") };
  if (p.get("trash")) return { view: "trash" };
  return { view: "library", folder: p.get("folder") || "" };
}
// Bring the UI to match a view descriptor without pushing a new history entry.
async function applyView(st) {
  if (PANEL_MODE) return;
  st = st || { view: "library", folder: "" };
  navApplying = true;
  try {
    if (st.view === "map") {
      if (!$("#viewer").hidden) closeViewer();
      if (!mmap || mmap.path !== st.path) {
        const item = state.notes.find((n) => n.path === st.path) || { path: st.path, title: baseName(st.path) };
        await openMindmap(item);
      }
    } else if (st.view === "viewer") {
      if (mmap) await closeMindmap();
      const n = state.notes.find((x) => x.path === st.path);
      if (n) openViewer(n);
    } else if (st.view === "trash") {
      if (mmap) await closeMindmap();
      if (!$("#viewer").hidden) closeViewer();
      await openTrashView(false);
    } else {
      if (mmap) await closeMindmap();
      if (!$("#viewer").hidden) closeViewer();
      state.current = st.folder || "";
      state.trashItems = null;
      render();
    }
  } finally { navApplying = false; }
}

/* ----------------------------- search ----------------------------------- */
let searchTimer;
function onSearchInput() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 180);
}

let searchSeq = 0;   // guards against a slow response overwriting a newer search
async function runSearch() {
  const q = $("#search").value.trim();
  const seq = ++searchSeq;
  state.q = q;
  if (q) state.trashItems = null;   // typing a query leaves the Trash page
  if (!q) { state.searchResults = null; render(); return; }

  if (state.mode === "title") {
    const terms = q.toLowerCase().split(/\s+/);
    const pool = state.scope === "current" ? notesUnder(state.current) : state.notes;
    state.searchResults = pool.filter((n) =>
      terms.every((t) => n.title.toLowerCase().includes(t)));
  } else {
    const params = new URLSearchParams({ q, folder: state.current, scope: state.scope });
    const data = await fetch("/api/search?" + params).then((r) => r.json()).catch(() => null);
    if (seq !== searchSeq) return;   // superseded by a newer search (or a cleared box)
    state.searchResults = (data && data.notes) || [];
  }
  render();
}

/* ----------------------------- viewer ----------------------------------- */
let viewing = null;
function openViewer(n) {
  viewing = n;
  const url = noteUrl(n.path);
  $("#viewerTitle").textContent = n.title;
  $("#viewerOpen").href = url;
  $("#viewerFrame").src = url;
  $("#viewer").hidden = false;
  pushView({ view: "viewer", path: n.path });
}
function closeViewer() {
  $("#viewer").hidden = true;
  $("#viewerFrame").src = "about:blank";
  viewing = null;
  pushView({ view: "library", folder: state.current });
}
async function deleteViewing() {
  if (!viewing) return;
  if (!(await uiConfirm(`Delete “${viewing.title}”?\n\nIt goes to Trash — you can restore it.`, { okLabel: "Delete", danger: true }))) return;
  const title = viewing.title;
  const res = await fetch("/api/note?path=" + encodeURIComponent(viewing.path), { method: "DELETE" }).then((r) => r.json()).catch(() => null);
  closeViewer();
  await loadLibrary();
  render();
  if (res && res.trashId) undoDeleteToast(`Deleted “${title}”`, res.trashId);
}

/* ----------------------------- add / upload ----------------------------- */
async function uploadFiles(fileList) {
  const files = [...fileList].filter((f) => /\.html?$/i.test(f.name));
  if (!files.length) return;
  for (const file of files) {
    const content = await file.text();
    await fetch("/api/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder: state.current, filename: file.name, content }),
    });
  }
  await loadLibrary();
  render();
}

async function newFolder() {
  const name = await uiPrompt(`New folder inside “${state.current || "All notes"}”:`);
  if (!name) return;
  await fetch("/api/mkdir", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ parent: state.current, name }),
  });
  await loadLibrary();
  state.expanded.add(state.current);
  render();
}

/* ----------------------------- context menu ----------------------------- */
// A menu item may carry `submenu: [items]` — hovering/clicking it opens a nested menu to the
// right instead of running an action. All open menu levels are tracked so one click closes them.
let menuEls = [];
function closeMenu() {
  for (const m of menuEls) m.remove();
  menuEls = [];
  document.removeEventListener("click", closeMenu);
  window.removeEventListener("blur", closeMenu);
}
function buildMenu(items, x, y) {
  const menu = el("div", "ctxmenu");
  let openSub = null;
  const closeSub = () => {   // close this level's child (and anything deeper) when leaving it
    if (!openSub) return;
    const i = menuEls.indexOf(openSub);
    if (i >= 0) menuEls.splice(i).forEach((m) => m.remove());
    openSub = null;
  };
  for (const it of items) {
    const hasSub = Array.isArray(it.submenu) && it.submenu.length;
    const mi = el("div", "ctx-item" + (it.danger ? " danger" : "") + (hasSub ? " has-sub" : ""), it.label);
    if (hasSub) {
      mi.append(el("span", "ctx-caret", "›"));
      const openThis = () => {
        if (openSub && openSub._owner === it) return;
        closeSub();
        const r = mi.getBoundingClientRect();
        openSub = buildMenu(it.submenu, r.right - 4, r.top - 5);
        openSub._owner = it;
      };
      mi.addEventListener("mouseenter", openThis);
      mi.onclick = (e) => { e.stopPropagation(); openThis(); };
    } else {
      mi.addEventListener("mouseenter", closeSub);
      mi.onclick = (e) => { e.stopPropagation(); closeMenu(); it.action(); };
    }
    menu.append(mi);
  }
  document.body.append(menu);
  menuEls.push(menu);
  const r = menu.getBoundingClientRect();
  // Flip a submenu to the left of its parent if it would run off the right edge.
  let left = x;
  if (left + r.width > window.innerWidth - 8) left = Math.max(8, x - r.width - 8);
  menu.style.left = left + "px";
  menu.style.top = Math.min(Math.max(8, y), window.innerHeight - r.height - 8) + "px";
  return menu;
}
function showMenu(x, y, items) {
  closeMenu();
  buildMenu(items, x, y);
  setTimeout(() => {
    document.addEventListener("click", closeMenu);
    window.addEventListener("blur", closeMenu);
  }, 0);
}

/* ---- custom modal dialogs (replace native prompt/confirm/alert) ---- */
function uiDialog({ message, input, textarea, defaultValue, okLabel, cancelLabel, danger }) {
  return new Promise((resolve) => {
    const hasField = input || textarea;
    const mask = el("div", "modal-mask");
    const card = el("div", "modal");
    if (message) card.append(el("div", "modal-msg", message));
    let field = null;
    if (hasField) {
      field = el(textarea ? "textarea" : "input", "modal-input" + (textarea ? " modal-textarea" : ""));
      if (!textarea) field.type = "text";
      if (textarea) field.rows = 5;
      field.value = defaultValue || ""; field.autocomplete = "off";
      card.append(field);
    }
    const row = el("div", "modal-actions");
    const done = (val) => { document.removeEventListener("keydown", onKey, true); mask.remove(); resolve(val); };
    const cancelVal = hasField ? null : false;
    if (cancelLabel !== null) {
      const cancel = el("button", "btn", cancelLabel || "Cancel");
      cancel.onclick = () => done(cancelVal);
      row.append(cancel);
    }
    const ok = el("button", "btn " + (danger ? "danger" : "primary"), okLabel || "OK");
    ok.onclick = () => done(hasField ? field.value.trim() : true);
    row.append(ok);
    card.append(row);
    mask.append(card);
    document.body.append(mask);
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(cancelVal); }
      // In a textarea Enter makes a newline; commit with ⌘/Ctrl+Enter (or the Save button).
      else if (e.key === "Enter" && (!textarea || e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); ok.click(); }
    };
    document.addEventListener("keydown", onKey, true);
    mask.addEventListener("pointerdown", (e) => { if (e.target === mask) done(cancelVal); });
    if (field) { setTimeout(() => { field.focus(); field.select(); }, 0); } else ok.focus();
  });
}
const uiPrompt = (message, defaultValue) => uiDialog({ message, input: true, defaultValue });
const uiConfirm = (message, opts = {}) => uiDialog({ message, okLabel: opts.okLabel, cancelLabel: opts.cancelLabel, danger: opts.danger });
const uiAlert = (message) => uiDialog({ message, okLabel: "OK", cancelLabel: null });
const uiInfo = (defaultValue) => uiDialog({ message: "Additional info (⌘/Ctrl+Enter to save):", textarea: true, defaultValue, okLabel: "Save" });

/* ---- toast + trash: deletes go to a .trash folder and can be restored ---- */
let toastTimer = null;
function showToast(message, actionLabel, onAction) {
  const old = $("#toast"); if (old) old.remove();
  clearTimeout(toastTimer);
  const t = el("div", "toast"); t.id = "toast";
  t.append(el("span", "toast-msg", message));
  if (actionLabel) {
    const btn = el("button", "toast-action", actionLabel);
    btn.onclick = () => { clearTimeout(toastTimer); t.remove(); onAction(); };
    t.append(btn);
  }
  const close = el("button", "toast-close", "✕");
  close.onclick = () => { clearTimeout(toastTimer); t.remove(); };
  t.append(close);
  document.body.append(t);
  toastTimer = setTimeout(() => t.remove(), 9000);
}
async function restoreTrash(ids) {
  for (const id of (Array.isArray(ids) ? ids : [ids]).filter(Boolean)) {
    await fetch("/api/restore", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) }).catch(() => {});
  }
  await loadLibrary();
  state.q ? runSearch() : render();
}
// After a file delete, offer an immediate one-click Undo (restores from trash).
function undoDeleteToast(label, trashIds) {
  const ids = (Array.isArray(trashIds) ? trashIds : [trashIds]).filter(Boolean);
  if (!ids.length) return;
  showToast(label, "Undo", () => restoreTrash(ids));
}
/* ---- the Trash page: a dedicated view listing everything restorable ---- */
const trashIcon = (it) => it.folder ? "folder" : (/\.mmap$/i.test(it.name) ? "diagram" : "file");
const trashLabel = (it) => it.name.replace(/\.(mmap|html?)$/i, "");
async function openTrashView(push = true) {
  const res = await fetch("/api/trash").then((r) => r.json()).catch(() => null);
  state.trashItems = (res && res.items) || [];
  state.searchResults = null;
  state.q = "";
  $("#search").value = "";
  render();
  if (push) pushView({ view: "trash" });
}
async function restoreFromTrashPage(it) {
  await fetch("/api/restore", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: it.id }) }).catch(() => {});
  await loadLibrary();
  await openTrashView(false);
  showToast(`Restored “${trashLabel(it)}”`);
}
async function purgeTrashItem(it) {
  const what = it.folder ? "folder (and everything in it)" : "file";
  if (!(await uiConfirm(`Permanently delete the ${what} “${trashLabel(it)}”?\n\nThis can't be undone.`,
    { okLabel: "Delete forever", danger: true }))) return;
  await fetch("/api/trash?id=" + encodeURIComponent(it.id), { method: "DELETE" }).catch(() => {});
  openTrashView(false);
}
async function emptyTrash() {
  const n = (state.trashItems || []).length;
  if (!n) return;
  if (!(await uiConfirm(`Permanently delete all ${n} item${n === 1 ? "" : "s"} in the trash?\n\nThis can't be undone.`,
    { okLabel: "Empty trash", danger: true }))) return;
  await fetch("/api/trash?all=1", { method: "DELETE" }).catch(() => {});
  openTrashView(false);
}
function renderTrashPage(grid, empty) {
  const items = state.trashItems;
  if (!items.length) {
    empty.hidden = false;
    empty.innerHTML = `<div class="big">${iconSvg("trash")}</div>Trash is empty.`;
    return;
  }
  const list = el("div", "trash-list");
  for (const it of items) {
    const row = el("div", "trash-row");
    const ico = el("div", "trash-ico"); ico.append(icon(trashIcon(it)));
    row.append(ico);
    const main = el("div", "trash-main");
    main.append(el("div", "trash-name", trashLabel(it)));
    let when = "";
    try { when = new Date(it.deletedAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); } catch {}
    main.append(el("div", "trash-meta",
      `from ${it.orig.includes("/") ? parentOf(it.orig) : "All notes"}${when ? " · deleted " + when : ""}`));
    row.append(main);
    const restore = el("button", "btn", "↩ Restore");
    restore.onclick = () => restoreFromTrashPage(it);
    const purge = el("button", "btn danger", "Delete forever");
    purge.onclick = () => purgeTrashItem(it);
    row.append(restore, purge);
    list.append(row);
  }
  grid.append(list);
}

async function renameNote(n) {
  const name = await uiPrompt("Rename note:", n.title);
  if (name == null || !name.trim()) return;
  const res = await fetch("/api/rename", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "note", path: n.path, name: name.trim() }),
  }).then((r) => r.json());
  if (res.error) return void uiAlert(res.error);
  await loadLibrary();
  state.q ? runSearch() : render();
}

async function renameFolder(folder) {
  const current = baseName(folder);
  const name = await uiPrompt("Rename folder:", current);
  if (name == null || !name.trim() || name.trim() === current) return;
  const res = await fetch("/api/rename", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "folder", path: folder, name: name.trim() }),
  }).then((r) => r.json());
  if (res.error) return void uiAlert(res.error);
  // if we were inside the renamed folder, hop to the server-reported new path
  if (state.current === folder || state.current.startsWith(folder + "/")) {
    state.current = res.path + state.current.slice(folder.length);
  }
  await loadLibrary();
  render();
}

async function deleteNote(n) {
  if (!(await uiConfirm(`Delete “${n.title}”?\n\nIt goes to Trash — you can restore it.`, { okLabel: "Delete", danger: true }))) return;
  const res = await fetch("/api/note?path=" + encodeURIComponent(n.path), { method: "DELETE" }).then((r) => r.json()).catch(() => null);
  await loadLibrary();
  state.q ? runSearch() : render();
  if (res && res.trashId) undoDeleteToast(`Deleted “${n.title}”`, res.trashId);
}

async function deleteFolder(folder) {
  const count = notesUnder(folder).length;
  const msg = count
    ? `Delete folder “${baseName(folder)}” and the ${count} note${count === 1 ? "" : "s"} inside it?\n\nIt goes to Trash — you can restore it.`
    : `Delete empty folder “${baseName(folder)}”?`;
  if (!(await uiConfirm(msg, { okLabel: "Delete", danger: true }))) return;
  const res = await fetch("/api/folder?path=" + encodeURIComponent(folder), { method: "DELETE" }).then((r) => r.json());
  if (res.error) return void uiAlert(res.error);
  if (state.current === folder || state.current.startsWith(folder + "/")) state.current = parentOf(folder);
  await loadLibrary();
  render();
  if (res.trashId) undoDeleteToast(`Deleted folder “${baseName(folder)}”`, res.trashId);
}

/* ----------------------------- diagram editor --------------------------- */
const SVGNS = "http://www.w3.org/2000/svg";
let mmap = null;        // { path, doc:{title,shapes,connectors} }
let mapSaveTimer = null;
let selShapes = new Set();   // selected shape ids (multi-select)
let selConns = new Set();    // selected connector ids
let lastShapeClick = null;   // for manual double-click detection
let lastConnClick = null;    // same, for connectors (double-click edits the label)
let arrowStyle = { start: false, end: true, dash: "none", routing: "curved", head: 7 };   // style applied to new arrows

/* ---- undo / redo (diagram-only snapshot history) -----------------------
   mmap.doc is pure JSON and renderDiagram() rebuilds everything from it, so
   history is just a stack of deep-cloned docs. Each committed mutation records
   the doc as it was BEFORE the change; continuous gestures (drag/resize/bend/
   colour) snapshot once at the start so they collapse to a single entry. */
const HISTORY_CAP = 100;
let undoStack = [];
let redoStack = [];
let colorPre = null;        // snapshot taken at the start of a colour-picker session
let nudgePre = null, nudgeTimer = null;   // snapshot for a run of coalesced keyboard nudges

const cloneDoc = () => JSON.parse(JSON.stringify(mmap.doc));
const clone = (o) => JSON.parse(JSON.stringify(o));
function resetHistory() { undoStack = []; redoStack = []; colorPre = null; nudgePre = null; updateHistoryButtons(); }
function pushUndo(snap) {
  undoStack.push(snap);
  if (undoStack.length > HISTORY_CAP) undoStack.shift();
  redoStack = [];
  updateHistoryButtons();
}
// Commit a pending run of keyboard nudges as a single undo entry, before any other action.
function flushNudge() {
  if (!nudgePre) return;
  const p = nudgePre; nudgePre = null; clearTimeout(nudgeTimer);
  if (JSON.stringify(p) !== JSON.stringify(mmap.doc)) pushUndo(p);
}
function recordHistory(pre) {
  flushNudge();
  // Ignore no-ops (e.g. a select-click with no drag) so they don't fill history.
  if (!pre || JSON.stringify(pre) === JSON.stringify(mmap.doc)) return;
  pushUndo(pre);
}
function applyHistoryDoc(doc) {
  mmap.doc = doc;
  const sids = new Set(mmap.doc.shapes.map((s) => s.id));
  const cids = new Set(mmap.doc.connectors.map((c) => c.id));
  selShapes.forEach((id) => { if (!sids.has(id)) selShapes.delete(id); });
  selConns.forEach((id) => { if (!cids.has(id)) selConns.delete(id); });
  $("#mapTitle").textContent = mmap.doc.title || baseName(mmap.path);
  renderDiagram();
  scheduleMapSave();
}
function undo() {
  flushNudge();
  if (!undoStack.length) return;
  redoStack.push(cloneDoc());
  applyHistoryDoc(undoStack.pop());
  updateHistoryButtons();
}
function redo() {
  flushNudge();
  if (!redoStack.length) return;
  undoStack.push(cloneDoc());
  applyHistoryDoc(redoStack.pop());
  updateHistoryButtons();
}
function updateHistoryButtons() {
  const u = $("#mapUndo"), r = $("#mapRedo");
  if (u) u.disabled = !undoStack.length;
  if (r) r.disabled = !redoStack.length;
}

/* ---- cross-session undo: history survives closing the editor ----------- */
const HIST_KEY = (p) => "htmlorg.hist." + p;
function persistHistory() {
  if (!mmap || mmap.loadFailed) return;
  try {
    const payload = JSON.stringify({ doc: mmap.doc, undo: undoStack.slice(-30), redo: redoStack.slice(-30) });
    if (payload.length > 1500000) return void localStorage.removeItem(HIST_KEY(mmap.path));
    localStorage.setItem(HIST_KEY(mmap.path), payload);
  } catch {}   // quota/serialisation problems just mean no persisted history
}
function restoreHistory() {
  if (!mmap || mmap.loadFailed) return;
  try {
    const raw = localStorage.getItem(HIST_KEY(mmap.path));
    if (!raw) return;
    const h = JSON.parse(raw);
    // Only restore when the file is exactly as this history left it — an edit made
    // outside this browser (or a stale snapshot) must not resurrect old stacks.
    if (JSON.stringify(h.doc) !== JSON.stringify(mmap.doc)) return void localStorage.removeItem(HIST_KEY(mmap.path));
    undoStack = Array.isArray(h.undo) ? h.undo : [];
    redoStack = Array.isArray(h.redo) ? h.redo : [];
    updateHistoryButtons();
  } catch {}
}

const shapeById = (id) => mmap.doc.shapes.find((s) => s.id === id);
const rid = (p) => p + Math.random().toString(36).slice(2, 9);
const svgEl = (tag, attrs) => {
  const e = document.createElementNS(SVGNS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  return e;
};

function normalizeDoc(doc, fallbackTitle) {
  doc = doc && typeof doc === "object" ? doc : {};
  let shapes = Array.isArray(doc.shapes) ? doc.shapes : [];
  let connectors = Array.isArray(doc.connectors) ? doc.connectors : [];
  if (!shapes.length && Array.isArray(doc.nodes)) {        // migrate old node/edge maps
    shapes = doc.nodes.map((n) => ({
      id: n.id, kind: "rect",
      x: Math.round((n.x || 100) - 75), y: Math.round((n.y || 100) - 35),
      w: 150, h: 70, text: n.label || "", fill: "#ffffff", stroke: "#334155",
    }));
    if (Array.isArray(doc.edges)) connectors = doc.edges.map((e, i) => ({ id: "c" + i, from: e[0], to: e[1] }));
  }
  connectors = connectors.map((c) => migrateConn(c, shapes)).filter(Boolean);
  for (const sh of shapes) {        // table/dbtable rows → objects (older files stored plain strings)
    if (sh.kind === "table" || sh.kind === "dbtable") {
      sh.rows = (Array.isArray(sh.rows) ? sh.rows : [])
        .map((r) => (r && typeof r === "object") ? r : { t: String(r == null ? "" : r) });
      if (!sh.rows.length) sh.rows.push({ t: "" });   // cell editing assumes at least one row
    }
  }
  return { type: "mindmap", version: 2, title: doc.title || fallbackTitle || "Diagram", shapes, connectors };
}

// Normalize a connector to the current model: each endpoint `a`/`b` is either a shape
// anchor {shape, side} or a free point {x, y}; `waypoints` are user-placed bends; `routing`
// is "curved" | "straight" | "elbow". Migrates the legacy {from,fromSide,to,toSide,bend}
// form, mapping its single bend to one waypoint at the old curve apex.
function migrateConn(c, shapes) {
  if (!c || typeof c !== "object") return null;
  const id = c.id || rid("c");
  const heads = { start: !!c.start, end: c.end !== false, dash: c.dash || "none" };
  if (c.a || c.b) {
    const clean = (ep) => ep && (ep.shape != null || typeof ep.x === "number") ? ep : null;
    const out = { id, a: clean(c.a), b: clean(c.b),
      waypoints: Array.isArray(c.waypoints) ? c.waypoints : [], routing: c.routing || "curved", ...heads };
    if (c.head) out.head = c.head;   // arrowhead size must survive a reload
    if (typeof c.label === "string" && c.label) out.label = c.label;
    return out;
  }
  const a = c.from != null ? { shape: c.from, side: c.fromSide } : null;
  const b = c.to != null ? { shape: c.to, side: c.toSide } : null;
  if (!a && !b) return null;
  let waypoints = [];
  const sa = a && shapes.find((s) => s.id === a.shape);
  const sb = b && shapes.find((s) => s.id === b.shape);
  if (c.bend && (c.bend.dx || c.bend.dy) && sa && sb) {
    const p1 = a.side ? portPoint(sa, a.side) : center(sa);
    const p2 = b.side ? portPoint(sb, b.side) : center(sb);
    waypoints = [{ x: Math.round((p1.x + p2.x) / 2 + c.bend.dx / 2), y: Math.round((p1.y + p2.y) / 2 + c.bend.dy / 2) }];
  }
  const out = { id, a, b, waypoints, routing: "curved", ...heads };
  if (c.head) out.head = c.head;
  if (typeof c.label === "string" && c.label) out.label = c.label;
  return out;
}

async function openMindmap(item) {
  closeNestPanel();
  // If the file can't be fetched or parsed, open an empty canvas but NEVER auto-save
  // over it — a transient failure must not replace the real file with a blank doc.
  let loadFailed = false;
  const doc = await fetch(noteUrl(item.path))
    .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
    .catch(() => { loadFailed = true; return null; });
  mmap = { path: item.path, doc: normalizeDoc(doc, item.title), loadFailed };
  clearSel();
  $("#mapTitle").textContent = mmap.doc.title || baseName(item.path);
  $("#mapStatus").textContent = loadFailed ? "⚠ Couldn't load — changes won't be saved" : "";
  $("#mapEditor").hidden = false;
  resetHistory();
  restoreHistory();   // pick the undo/redo stacks back up if the file is unchanged
  zoom = 1;
  $("#diagram").setAttribute("width", 2400); $("#diagram").setAttribute("height", 1600);
  $("#diagram").style.backgroundSize = "26px 26px";
  updateZoomLabel();
  renderDiagram();
  pushView({ view: "map", path: item.path });
}
// Open by path without a library item in hand (used by panel mode / drill-in).
const openMindmapByPath = (path, title) =>
  openMindmap({ path, title: title || baseName(path).replace(/\.mmap$/i, "") });

// Double-click the editor title to rename the diagram in place.
function renameTitleInline() {
  if (!mmap) return;
  const span = $("#mapTitle");
  if (span.isContentEditable) return;
  const old = span.textContent;
  span.contentEditable = "true"; span.spellcheck = false;
  span.focus();
  const range = document.createRange(); range.selectNodeContents(span);
  const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
  const finish = (save) => {
    span.removeEventListener("blur", onBlur); span.onkeydown = null;
    span.contentEditable = "false";
    const name = span.textContent.trim();
    if (save && name && name !== old) {
      mmap.doc.title = name; span.textContent = name; scheduleMapSave();
    } else {
      span.textContent = old;
    }
  };
  const onBlur = () => finish(true);
  span.addEventListener("blur", onBlur);
  span.onkeydown = (e) => {
    e.stopPropagation();   // keep Esc/Space etc. from reaching the editor shortcuts
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  };
}

async function closeMindmap() {
  if (PANEL_MODE) return;             // the nested-editor iframe has no "back"
  clearTimeout(mapSaveTimer);
  if (mmap) await saveMap();
  closeNestPanel();
  $("#mapEditor").hidden = true;
  mmap = null;
  await loadLibrary();
  render();
  pushView({ view: "library", folder: state.current });
}

/* ---- nested-diagram side panel ---------------------------------------- */
// A shape with a `nested` path drills into a child .mmap, shown in a ~30% panel
// that hosts a full editor instance (the same app in "panel mode" via an iframe).
let PANEL_MODE = false;
let activeEditor = "main";   // "main" | "nest" — which canvas the palette adds to
let applyNestFmt = null;     // set in init(): (op, value) → apply a whole-shape format to this editor's selection
const isMapPath = (p) => /\.mmap$/i.test(p || "");   // a nested child can be a diagram (.mmap) or an HTML note
function openNestPanel(path, title) {
  const panel = $("#nestPanel"), frame = $("#nestFrame");
  const isMap = isMapPath(path);
  $("#nestTitle").textContent = title || baseName(path).replace(/\.(mmap|html?)$/i, "");
  frame.dataset.path = path;
  // Absolute URL + location.replace: resolves correctly from the iframe's about:blank
  // (which has no base URL) AND avoids adding a top-level back/forward entry. A diagram boots
  // the app in panel mode (#map=…); an HTML note loads directly as a read-only preview.
  const url = isMap ? (location.origin + "/#map=" + encodeURIComponent(path)) : (location.origin + noteUrl(path));
  try { frame.contentWindow.location.replace(url); } catch { frame.src = url; }
  panel.hidden = false;
  $("#nestResizer").hidden = false;
  setActiveEditor(isMap ? "nest" : "main");   // diagram → target it; HTML isn't an editable canvas
}
function closeNestPanel() {
  const panel = $("#nestPanel"), frame = $("#nestFrame");
  if (panel) panel.hidden = true;
  if (frame) { try { frame.contentWindow.location.replace("about:blank"); } catch { frame.src = "about:blank"; } delete frame.dataset.path; }
  if ($("#nestResizer")) $("#nestResizer").hidden = true;
  setActiveEditor("main");
}
// Pick which canvas the shared palette (parent) targets, and highlight it.
function setActiveEditor(which) {
  if (PANEL_MODE) return;
  const changed = activeEditor !== which;
  activeEditor = which;
  const open = !$("#nestPanel").hidden;
  $("#mapCanvasWrap").classList.toggle("editor-active", open && which === "main");
  $("#nestPanel").classList.toggle("editor-active", open && which === "nest");
  if (changed) syncToolbarEnabled();   // the toolbar now targets (or stops targeting) the nested panel
}
// Enable the text-format controls when a shape is selected here OR the nested panel is active.
function syncToolbarEnabled() {
  const firstSel = selShapes.size ? shapeById([...selShapes][0]) : null;
  const canFmt = !!firstSel || targetingNest();
  for (const id of ["fontFamily", "fontSize", "boldBtn", "italicBtn", "underlineBtn", "textLayout", "textColor", "dashBtn"]) {
    const c = $("#" + id); if (c) c.disabled = !canFmt;
  }
  const db = $("#dashBtn"); if (db) db.classList.toggle("active", !!(firstSel && firstSel.dash === "dotted"));
}
// True when a palette action should be sent to the nested editor instead of applied here.
const targetingNest = () => !PANEL_MODE && activeEditor === "nest" && !$("#nestPanel").hidden;
const sendToNest = (msg) => { const f = $("#nestFrame"); if (f && f.contentWindow) f.contentWindow.postMessage(msg, "*"); };
// Create a fresh child diagram (in the parent's folder), link the shape to it, open it.
async function nestNewDiagram(s) {
  const def = (s.text || "Nested").trim() || "Nested";
  const name = await uiPrompt("New nested diagram name:", def);
  if (name == null || !name.trim()) return;
  const res = await fetch("/api/mindmap", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder: parentOf(mmap.path), name: name.trim() }),
  }).then((r) => r.json()).catch(() => null);
  if (!res || res.error) return void uiAlert((res && res.error) || "Could not create diagram");
  const pre = cloneDoc();
  s.nested = res.path;
  recordHistory(pre); renderDiagram(); scheduleMapSave();
  await loadLibrary();                 // so it shows in the tree + "link existing" list
  openNestPanel(res.path, name.trim());
}
// Link the shape to an existing child, chosen from a menu — a diagram (default) or an HTML note.
// For HTML the menu also offers importing a file straight from the filesystem.
function nestLinkExisting(s, x, y, kind = "mindmap") {
  const pool = kind === "html"
    ? state.notes.filter((n) => n.type === "html")
    : state.notes.filter((n) => n.type === "mindmap" && n.path !== mmap.path);
  const link = (path, title) => {
    const pre = cloneDoc();
    s.nested = path;
    recordHistory(pre); renderDiagram(); scheduleMapSave();
    openNestPanel(path, title);
  };
  const items = [];
  if (kind === "html") items.push({ label: "Choose from computer…", action: () => nestFromFile(s) });
  for (const n of pool.slice(0, 50)) items.push({ label: n.title + (n.folder ? "  ·  " + n.folder : ""), action: () => link(n.path, n.title) });
  if (!items.length) return void uiAlert("No other diagrams to link yet — create one first.");
  showMenu(x, y, items);
}
// Pick an .html file from the filesystem, import it into the diagram's folder, link + open it.
function nestFromFile(s) {
  const input = document.createElement("input");
  input.type = "file"; input.accept = ".html,.htm,text/html";
  input.onchange = async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    if (!/\.html?$/i.test(file.name)) return void uiAlert("Please choose an .html file.");
    const content = await file.text();
    const res = await fetch("/api/upload", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder: parentOf(mmap.path), filename: file.name, content }),
    }).then((r) => r.json()).catch(() => null);
    if (!res || res.error || !res.path) return void uiAlert((res && res.error) || "Could not import HTML");
    const pre = cloneDoc();
    s.nested = res.path;
    recordHistory(pre); renderDiagram(); scheduleMapSave();
    await loadLibrary();                 // so the imported note shows in the tree + link lists
    openNestPanel(res.path, baseName(res.path).replace(/\.html?$/i, ""));
  };
  input.click();   // runs within the menu-click gesture, so the native picker is allowed to open
}
function unnestShape(s) {              // unlink only — never deletes the child file
  const pre = cloneDoc();
  const path = s.nested;
  delete s.nested;
  recordHistory(pre); renderDiagram(); scheduleMapSave();
  if ($("#nestFrame").dataset.path === path) closeNestPanel();
}
// Unlink the shape AND delete the child file from disk (after confirming).
async function unnestAndDelete(s) {
  const path = s.nested;
  if (!path) return;
  const isMap = isMapPath(path);
  const ok = await uiConfirm(`Delete the ${isMap ? "diagram" : "HTML file"} “${baseName(path).replace(/\.(mmap|html?)$/i, "")}” permanently? This removes the file from your library and can't be undone.`,
    { okLabel: "Delete file", danger: true });
  if (!ok) return;
  const pre = cloneDoc();
  mmap.doc.shapes.forEach((sh) => { if (sh.nested === path) delete sh.nested; });   // unlink every reference here
  recordHistory(pre); renderDiagram(); scheduleMapSave();
  if ($("#nestFrame").dataset.path === path) closeNestPanel();
  const res = await fetch("/api/note?path=" + encodeURIComponent(path), { method: "DELETE" }).then((r) => r.json()).catch(() => null);
  await loadLibrary();
  if (res && res.trashId) {
    const name = baseName(path).replace(/\.(mmap|html?)$/i, "");
    showToast(`Deleted “${name}”`, "Undo", async () => {
      await restoreTrash(res.trashId);                         // bring the file back
      if (mmap && mmap.doc.shapes.includes(s)) {               // …and re-link the shape, if still open
        const pre2 = cloneDoc(); s.nested = path;
        recordHistory(pre2); renderDiagram(); scheduleMapSave();
      }
    });
  }
}
// The trash button in the nested panel: offer unlink-only or delete-the-file for the open child.
function nestDeleteMenu(x, y) {
  const path = $("#nestFrame").dataset.path;
  if (!path) return;
  const owner = mmap && mmap.doc.shapes.find((s) => s.nested === path);
  if (!owner) return void uiAlert("This preview isn't linked to a shape here.");
  showMenu(x, y, [
    { label: "Remove nesting (keep file)", action: () => unnestShape(owner) },
    { label: "Delete file too", danger: true, action: () => unnestAndDelete(owner) },
  ]);
}

/* ---- geometry ---- */
function svgPoint(ev) {
  const r = $("#diagram").getBoundingClientRect();
  return { x: (ev.clientX - r.left) / zoom, y: (ev.clientY - r.top) / zoom };
}
// Screen coords (relative to this window's viewport) → model coords.
function modelFromClient(cx, cy) {
  const r = $("#diagram").getBoundingClientRect();
  return { x: (cx - r.left) / zoom, y: (cy - r.top) / zoom };
}
function viewCenter() {
  const wrap = $("#mapCanvasWrap");
  return { x: (wrap.scrollLeft + wrap.clientWidth / 2) / zoom, y: (wrap.scrollTop + wrap.clientHeight / 2) / zoom };
}
function edgePoint(s, toward) {        // where the center→toward ray exits s's bbox
  const cx = s.x + s.w / 2, cy = s.y + s.h / 2;
  const dx = toward.x - cx, dy = toward.y - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const tx = dx ? (s.w / 2) / Math.abs(dx) : Infinity;
  const ty = dy ? (s.h / 2) / Math.abs(dy) : Infinity;
  const t = Math.min(tx, ty);
  return { x: cx + dx * t, y: cy + dy * t };
}
function diamondPoints(s) {
  const cx = s.x + s.w / 2, cy = s.y + s.h / 2;
  return `${cx},${s.y} ${s.x + s.w},${cy} ${cx},${s.y + s.h} ${s.x},${cy}`;
}
const center = (s) => ({ x: s.x + s.w / 2, y: s.y + s.h / 2 });
// Per-kind side ports as bbox fractions, for shapes whose outline is inset from
// the bbox (so arrows touch the silhouette, not empty corner space).
const PORT_INSETS = {
  cloud: { top: [0.5, 0.25], bottom: [0.5, 0.85], left: [0.045, 0.68], right: [0.955, 0.62] },
};
function portPoint(s, side) {         // the fixed connection point on a given side
  const c = center(s);
  const inset = PORT_INSETS[s.kind] && PORT_INSETS[s.kind][side];
  if (inset) return { x: s.x + inset[0] * s.w, y: s.y + inset[1] * s.h };
  if (side === "top") return { x: c.x, y: s.y };
  if (side === "bottom") return { x: c.x, y: s.y + s.h };
  if (side === "left") return { x: s.x, y: c.y };
  if (side === "right") return { x: s.x + s.w, y: c.y };
  return c;
}
function nearestSide(s, p) {           // which of the 4 ports is closest to point p
  let best = "top", bd = Infinity;
  for (const side of ["top", "bottom", "left", "right"]) {
    const q = portPoint(s, side), d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
    if (d < bd) { bd = d; best = side; }
  }
  return best;
}

/* ---- render ---- */
let _autofitPass = false;   // guards the one-shot re-render after text auto-fit
function renderDiagram() {
  const svg = $("#diagram");
  for (const s of mmap.doc.shapes) if (s.kind === "table") s.h = tableHeight(s);   // height follows row count
  // One arrowhead marker per distinct head size in use (sized relative to line width).
  const sizes = new Set([7]);
  for (const c of mmap.doc.connectors) if (c.start || c.end !== false) sizes.add(c.head || 7);
  let defs = "<defs>";
  for (const sz of sizes) {
    defs += `<marker id="arrow-${sz}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="${sz}" markerHeight="${sz}" orient="auto-start-reverse">`
      + '<path d="M0,0 L10,5 L0,10 z" fill="#64748b"/></marker>';
  }
  svg.innerHTML = defs + "</defs>";
  for (const c of mmap.doc.connectors) { const l = connectorEl(c); if (l) svg.append(l); }
  for (const s of mmap.doc.shapes) svg.append(shapeEl(s));
  // Auto-fit shapes to their (possibly multi-line) label, keeping each centred: a Text
  // shape fits exactly; every other shape only grows so the text is never clipped. A
  // size change needs one re-render so the shape body is redrawn at the new size.
  let resized = false;
  for (const s of mmap.doc.shapes) {
    if (s.kind === "table") continue;
    const g = svg.querySelector('[data-id="' + s.id + '"]');
    const txt = g && g.querySelector(".shape-text");
    if (!txt || !txt.textContent) continue;
    const bb = txt.getBBox();
    if (s.kind === "text") {
      // Width is user-controlled (resize to re-wrap); fit the height to the wrapped lines.
      const nh = Math.max(30, Math.round(bb.height + 14));
      if (nh !== s.h) { s.h = nh; resized = true; }   // keep x/y top-left; box grows downward
    } else {
      const cx = s.x + s.w / 2, cy = s.y + s.h / 2;   // other shapes grow (never shrink), stay centred
      const nw = Math.max(s.w, Math.round(bb.width + 28)), nh = Math.max(s.h, Math.round(bb.height + 22));
      if (nw !== s.w || nh !== s.h) {
        s.w = nw; s.h = nh; s.x = Math.round(cx - nw / 2); s.y = Math.round(cy - nh / 2);
        resized = true;
      }
    }
  }
  if (resized && !_autofitPass) { _autofitPass = true; renderDiagram(); _autofitPass = false; return; }
  renderHandles();
  renderConnHandle();
  const firstSel = selShapes.size ? shapeById([...selShapes][0]) : null;
  $("#fillColor").disabled = !firstSel;
  if (firstSel) $("#fillColor").value = (firstSel.kind === "dbtable" ? (firstSel.headerColor || "#475569") : (firstSel.fill || "#ffffff"));
  // Text-format controls: enabled when a shape is selected here or the nested panel is the target.
  syncToolbarEnabled();
  if (firstSel) {
    $("#fontFamily").value = firstSel.fontFamily || "sans";
    // Show the text's real size: a per-run size overrides the shape default, so reflect that
    // (otherwise the box reads 13 while the text is actually 12, and nudges look like no-ops).
    const sizedRuns = richLines(firstSel).flat().filter((r) => r.t.trim());
    $("#fontSize").value = sizedRuns.length ? (sizedRuns[0].s || firstSel.fontSize || 13) : (firstSel.fontSize || 13);
    $("#textColor").value = firstSel.textColor || "#1f2430";
    const allFlag = (f) => { const rs = richLines(firstSel).flat().filter((r) => r.t.trim()); return rs.length > 0 && rs.every((r) => r[f]); };
    $("#boldBtn").classList.toggle("active", allFlag("b"));
    $("#italicBtn").classList.toggle("active", allFlag("i"));
    $("#underlineBtn").classList.toggle("active", allFlag("u"));
    $("#textLayout").value = firstSel.bullet ? "bullet" : firstSel.numbered ? "numbered" : (firstSel.align || "center");
  } else {
    for (const id of ["boldBtn", "italicBtn", "underlineBtn"]) $("#" + id).classList.remove("active");
  }
  const selConn0 = [...selConns].map((id) => mmap.doc.connectors.find((c) => c.id === id)).find(Boolean);
  $("#lineStyle").value = (selConn0 ? selConn0.routing : arrowStyle.routing) || "curved";
  $("#alignMenu").disabled = selShapes.size < 2;
}

const SHAPE_TYPES = [
  { kind: "rect", name: "Box" },
  { kind: "round", name: "Rounded" },
  { kind: "ellipse", name: "Ellipse" },
  { kind: "diamond", name: "Diamond" },
  { kind: "triangle", name: "Triangle" },
  { kind: "parallelogram", name: "Parallelogram" },
  { kind: "hexagon", name: "Hexagon" },
  { kind: "cylinder", name: "Cylinder" },
  { kind: "cloud", name: "Cloud" },
  { kind: "sandbox", name: "Sandbox" },
  { kind: "table", name: "Table" },
  { kind: "dbtable", name: "DB Table" },
  { kind: "container", name: "Container" },
  { kind: "text", name: "Text" },
];

// Cloud silhouette scaled to the shape's bbox: a flat-ish bottom with three top
// lobes, built from cubic beziers in bbox fractions so it fits any w/h.
function cloudPath(s) {
  const { x, y, w, h } = s;
  const px = (f) => x + f * w, py = (f) => y + f * h;
  return `M ${px(0.18)},${py(0.85)} `
    + `C ${px(0.03)},${py(0.85)} ${px(0.03)},${py(0.58)} ${px(0.16)},${py(0.53)} `
    + `C ${px(0.10)},${py(0.33)} ${px(0.36)},${py(0.25)} ${px(0.44)},${py(0.42)} `
    + `C ${px(0.50)},${py(0.22)} ${px(0.78)},${py(0.22)} ${px(0.82)},${py(0.45)} `
    + `C ${px(0.98)},${py(0.45)} ${px(0.98)},${py(0.80)} ${px(0.84)},${py(0.85)} Z`;
}

// The SVG primitive(s) that draw a shape of a given kind. A rim element (class
// "cyl-rim") is stroke-only (no fill) — used for the cylinder's top ellipse.
function shapeBodies(s) {
  const { x, y, w, h } = s, cx = x + w / 2, cy = y + h / 2;
  switch (s.kind) {
    case "ellipse": return [svgEl("ellipse", { cx, cy, rx: w / 2, ry: h / 2 })];
    case "diamond": return [svgEl("polygon", { points: diamondPoints(s) })];
    case "triangle": return [svgEl("polygon", { points: `${cx},${y} ${x + w},${y + h} ${x},${y + h}` })];
    case "parallelogram": { const o = w * 0.22; return [svgEl("polygon", { points: `${x + o},${y} ${x + w},${y} ${x + w - o},${y + h} ${x},${y + h}` })]; }
    case "hexagon": { const o = w * 0.22; return [svgEl("polygon", { points: `${x + o},${y} ${x + w - o},${y} ${x + w},${cy} ${x + w - o},${y + h} ${x + o},${y + h} ${x},${cy}` })]; }
    case "cylinder": {
      const ry = Math.min(h * 0.16, 18);
      const body = svgEl("path", { d: `M ${x},${y + ry} L ${x},${y + h - ry} A ${w / 2},${ry} 0 0 0 ${x + w},${y + h - ry} L ${x + w},${y + ry} A ${w / 2},${ry} 0 0 0 ${x},${y + ry} Z` });
      const rim = svgEl("path", { class: "cyl-rim", d: `M ${x},${y + ry} A ${w / 2},${ry} 0 0 0 ${x + w},${y + ry}` });
      return [body, rim];
    }
    case "cloud": return [svgEl("path", { d: cloudPath(s) })];
    case "sandbox": {        // a 3D box; the front face is left clear for text
      const dx = w * 0.26, dy = h * 0.22, fr = x + w - dx, ft = y + dy, b = y + h;
      const top = svgEl("polygon", { points: `${x},${ft} ${x + dx},${y} ${x + w},${y} ${fr},${ft}` });
      const right = svgEl("polygon", { points: `${fr},${ft} ${x + w},${y} ${x + w},${b - dy} ${fr},${b}` });
      const front = svgEl("polygon", { points: `${x},${ft} ${fr},${ft} ${fr},${b} ${x},${b}` });
      return [top, right, front];
    }
    case "round": return [svgEl("rect", { x, y, width: w, height: h, rx: 16 })];
    case "text": return [svgEl("rect", { x, y, width: w, height: h })];
    default: return [svgEl("rect", { x, y, width: w, height: h, rx: 6 })];
  }
}

const FONT_STACKS = {
  sans: '-apple-system, "Segoe UI", sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
  mono: 'ui-monospace, Menlo, Consolas, monospace',
};
// Apply a shape's text styling to its SVG <text> (inline styles beat the .shape-text CSS).
function applyTextStyle(t, s) {
  t.style.fontFamily = FONT_STACKS[s.fontFamily] || FONT_STACKS.sans;
  t.style.fontSize = (s.fontSize || 13) + "px";
  t.style.fontWeight = s.bold ? "700" : "400";
  t.style.fontStyle = s.italic ? "italic" : "normal";
  t.style.textDecoration = s.underline ? "underline" : "none";
  t.style.fill = s.textColor || "#1f2430";
}
const fontCss = (s) => (s.italic ? "italic " : "") + (s.bold ? "700 " : "400 ")
  + (s.fontSize || 13) + "px " + (FONT_STACKS[s.fontFamily] || FONT_STACKS.sans);
let _measureCtx = null;
function measureText(text, font) {
  if (!_measureCtx) _measureCtx = document.createElement("canvas").getContext("2d");
  _measureCtx.font = font;
  return _measureCtx.measureText(text).width;
}
// Word-wrap text to a pixel width, honouring explicit newlines. Overlong single words
// aren't broken (they just overflow).
function wrapText(text, maxW, font) {
  const out = [];
  for (const para of String(text == null ? "" : text).split("\n")) {
    let line = "";
    for (const word of para.split(" ")) {
      const test = line ? line + " " + word : word;
      if (line && measureText(test, font) > maxW) { out.push(line); line = word; }
      else line = test;
    }
    out.push(line);
  }
  return out.length ? out : [""];
}

/* ---- rich text: a label is lines of styled runs {t, b, i, u, c} ---- */
// The styled lines for a shape: its rich model, or (fallback) its plain text + shape style.
function richLines(s) {
  if (Array.isArray(s.rich) && s.rich.length) return s.rich;
  const base = {};
  if (s.bold) base.b = 1; if (s.italic) base.i = 1; if (s.underline) base.u = 1; if (s.textColor) base.c = s.textColor;
  return String(s.text || "").split("\n").map((ln) => [{ t: ln, ...base }]);
}
const plainFromRich = (lines) => lines.map((rs) => rs.map((r) => r.t).join("")).join("\n");
// Apply a mutation to every run of a shape (whole-shape formatting), materialising s.rich.
function styleAllRuns(s, mut) {
  const lines = richLines(s).map((rs) => rs.map((r) => ({ ...r })));
  for (const rs of lines) for (const r of rs) mut(r);
  s.rich = lines; s.text = plainFromRich(lines);
}
const runFontCss = (s, r) => (r.i ? "italic " : "") + (r.b ? "700 " : "400 ")
  + (r.s || s.fontSize || 13) + "px " + (FONT_STACKS[s.fontFamily] || FONT_STACKS.sans);
// Merge neighbouring runs with identical styling (fewer tspans).
function mergeRuns(runs) {
  const out = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (last && !!last.b === !!r.b && !!last.i === !!r.i && !!last.u === !!r.u && last.c === r.c && last.s === r.s) last.t += r.t;
    else out.push({ ...r });
  }
  return out;
}
// Word-wrap styled lines to a pixel width, preserving each run's style.
function wrapRich(lines, maxW, s) {
  const out = [];
  for (const runs of lines) {
    let cur = [], curW = 0;
    for (const r of runs) {
      const font = runFontCss(s, r);
      for (const p of ((r.t || "").match(/\S+\s*|\s+/g) || [])) {
        const w = measureText(p, font);
        if (cur.length && curW + w > maxW && p.trim() !== "") { out.push(cur); cur = []; curW = 0; }
        cur.push({ t: p, b: r.b, i: r.i, u: r.u, c: r.c, s: r.s });
        curW += w;
      }
    }
    out.push(cur.length ? mergeRuns(cur) : [{ t: "" }]);
  }
  return out;
}
// Build editor HTML from styled lines.
function richToHtml(lines) {
  return lines.map((runs) => (runs.length ? runs : [{ t: "" }]).map((r) => {
    const h = escapeHtml(r.t || "");
    const st = [];
    if (r.b) st.push("font-weight:700");
    if (r.i) st.push("font-style:italic");
    if (r.u) st.push("text-decoration:underline");
    if (r.c) st.push("color:" + r.c);
    if (r.s) st.push("font-size:" + r.s + "px");
    return st.length ? '<span style="' + st.join(";") + '">' + h + "</span>" : h;
  }).join("")).join("<br>");
}
// Parse the contenteditable back into styled lines.
function richFromEditor(el) {
  const lines = []; let cur = []; let lastBreak = false;
  const flush = () => { lines.push(cur); cur = []; lastBreak = true; };
  const push = (run) => { cur.push(run); lastBreak = false; };
  const walk = (node, st) => {
    for (const ch of node.childNodes) {
      if (ch.nodeType === 3) {                 // text node — a literal "\n" is a line break
        const segs = ch.nodeValue.split("\n");
        segs.forEach((seg, i) => { if (i > 0) flush(); if (seg) push({ t: seg, ...st }); });
        continue;
      }
      if (ch.nodeType !== 1) continue;
      const tag = ch.tagName.toLowerCase();
      if (tag === "br") { flush(); continue; }
      const block = tag === "div" || tag === "p";
      if (block && (cur.length || lines.length)) flush();
      const ns = { ...st };
      if (tag === "b" || tag === "strong") ns.b = 1;
      if (tag === "i" || tag === "em") ns.i = 1;
      if (tag === "u") ns.u = 1;
      const cs = ch.style;
      if (cs) {
        if (cs.fontWeight === "bold" || parseInt(cs.fontWeight, 10) >= 600) ns.b = 1;
        if (cs.fontStyle === "italic") ns.i = 1;
        if ((cs.textDecoration || cs.textDecorationLine || "").includes("underline")) ns.u = 1;
        if (cs.color) ns.c = cs.color;
        if (cs.fontSize) ns.s = parseInt(cs.fontSize, 10) || ns.s;
      }
      if (tag === "font" && ch.getAttribute("color")) ns.c = ch.getAttribute("color");
      walk(ch, ns);
    }
  };
  walk(el, {});
  if (!lastBreak || cur.length) flush();    // keep pending text; drop a bogus trailing <br> filler
  const norm = lines.map((ln) => mergeRuns(ln.filter((r) => r.t !== "")));
  return norm.length ? norm : [[{ t: "" }]];
}

/* ---- table shape: a titled box with one endpoint per row ---- */
const TBL = { HEADER_H: 30, ROW_H: 26, PAD: 10 };
const rowText = (r) => (r && typeof r === "object" ? (r.t || "") : (r || ""));
const rowInfo = (r) => (r && typeof r === "object" ? (r.info || "") : "");
function tableHeight(s) { return TBL.HEADER_H + Math.max(1, (s.rows || []).length) * TBL.ROW_H; }
function tableEl(s) {
  const { HEADER_H, ROW_H, PAD } = TBL;
  const rows = s.rows || (s.rows = []);
  const h = tableHeight(s); s.h = h;
  const g = svgEl("g", { class: "shape" + (isShapeSel(s.id) ? " selected" : ""), "data-id": s.id });
  const body = svgEl("rect", { x: s.x, y: s.y, width: s.w, height: h, rx: 8, class: "shape-body table" });
  body.setAttribute("fill", s.fill || "#ffffff");
  body.setAttribute("stroke", s.stroke || "#334155");
  applyShapeDash(body, s);
  g.append(body);
  // clip everything to the rounded body so long text / bands don't spill out
  const clipId = "tclip-" + s.id, clip = svgEl("clipPath", { id: clipId });
  clip.append(svgEl("rect", { x: s.x, y: s.y, width: s.w, height: h, rx: 8 }));
  g.append(clip);
  const cp = "url(#" + clipId + ")";
  const hdr = svgEl("rect", { x: s.x, y: s.y, width: s.w, height: HEADER_H, class: "table-header", "clip-path": cp });
  g.append(hdr);
  g.append(svgEl("line", { x1: s.x, y1: s.y + HEADER_H, x2: s.x + s.w, y2: s.y + HEADER_H, class: "table-hsep", "clip-path": cp }));
  const ht = svgEl("text", { x: s.x + PAD, y: s.y + HEADER_H / 2, class: "table-title", "dominant-baseline": "central", "clip-path": cp, "xml:space": "preserve" });
  ht.textContent = s.title || "Untitled";
  g.append(ht);
  if (s.info) g.append(svgEl("circle", { cx: s.x + s.w - 10, cy: s.y + 9, r: 3, class: "info-dot", "clip-path": cp }));
  rows.forEach((r, i) => {
    const ry = s.y + HEADER_H + i * ROW_H;
    const rg = svgEl("g", { class: "table-row" });
    rg.append(svgEl("rect", { x: s.x, y: ry, width: s.w, height: ROW_H, class: "row-hit", "clip-path": cp }));
    if (i > 0) rg.append(svgEl("line", { x1: s.x, y1: ry, x2: s.x + s.w, y2: ry, class: "table-sep", "clip-path": cp }));
    const rt = svgEl("text", { x: s.x + PAD, y: ry + ROW_H / 2, class: "table-row-text", "dominant-baseline": "central", "clip-path": cp, "xml:space": "preserve" });
    rt.textContent = rowText(r);
    rg.append(rt);
    if (rowInfo(r)) rg.append(svgEl("circle", { cx: s.x + s.w - 10, cy: ry + 6, r: 3, class: "info-dot", "clip-path": cp }));
    // Hover this row to reveal "−" (delete it) / "+" (insert one below and edit it).
    rg.append(rowCtrls(s, i, ry + ROW_H / 2, (ni) => editTableCell(s, ni)));
    g.append(rg);
  });
  wireShape(g, s);
  return g;
}
// A small round +/− button for the table footer (plus = true draws the vertical stroke too).
function tableBtn(cx, cy, plus, onClick) {
  const g = svgEl("g", { class: "table-btn" });
  g.append(svgEl("circle", { cx, cy, r: 7 }));
  g.append(svgEl("line", { x1: cx - 3.5, y1: cy, x2: cx + 3.5, y2: cy }));
  if (plus) g.append(svgEl("line", { x1: cx, y1: cy - 3.5, x2: cx, y2: cy + 3.5 }));
  g.addEventListener("pointerdown", (e) => { e.stopPropagation(); e.preventDefault(); onClick(); });
  return g;
}
// Per-row +/− controls, revealed on row hover. "−" deletes this row (always keeps at
// least one); "+" inserts an empty row just below and starts editing it via editCell(ni).
function rowCtrls(s, i, cy, editCell) {
  const g = svgEl("g", { class: "row-ctrls" });
  g.append(tableBtn(s.x + s.w - 30, cy, false, () => {
    if ((s.rows || []).length <= 1) return;        // keep at least one row
    const pre = cloneDoc(); s.rows.splice(i, 1);
    recordHistory(pre); renderDiagram(); scheduleMapSave();
  }));
  g.append(tableBtn(s.x + s.w - 13, cy, true, () => {
    const pre = cloneDoc(); s.rows = s.rows || [];
    const ni = i + 1; s.rows.splice(ni, 0, { t: "" });
    recordHistory(pre); renderDiagram(); editCell(ni);
  }));
  return g;
}
// Which cell a model-y lands on: "header" or a row index (clamped to the last row).
function tableCellAt(s, my) {
  if (my < s.y + TBL.HEADER_H) return "header";
  const idx = Math.floor((my - s.y - TBL.HEADER_H) / TBL.ROW_H);
  return Math.max(0, Math.min(idx, (s.rows || []).length - 1));
}

/* ---- database / ER table: coloured header + left field, right annotation per row ---- */
function dbTableEl(s) {
  const { HEADER_H, ROW_H, PAD } = TBL;
  const rows = s.rows || (s.rows = []);
  const h = tableHeight(s); s.h = h;
  const hc = s.headerColor || "#475569";
  const g = svgEl("g", { class: "shape" + (isShapeSel(s.id) ? " selected" : ""), "data-id": s.id });
  const body = svgEl("rect", { x: s.x, y: s.y, width: s.w, height: h, rx: 8, class: "shape-body dbtable" });
  body.setAttribute("fill", s.fill || "#ffffff"); body.setAttribute("stroke", hc);
  applyShapeDash(body, s);
  g.append(body);
  const clipId = "dbc-" + s.id, clip = svgEl("clipPath", { id: clipId });
  clip.append(svgEl("rect", { x: s.x, y: s.y, width: s.w, height: h, rx: 8 }));
  g.append(clip);
  const cp = "url(#" + clipId + ")";
  const hdr = svgEl("rect", { x: s.x, y: s.y, width: s.w, height: HEADER_H, "clip-path": cp });
  hdr.setAttribute("fill", hc); g.append(hdr);
  const ht = svgEl("text", { x: s.x + PAD, y: s.y + HEADER_H / 2, class: "dbtable-title", "dominant-baseline": "central", "clip-path": cp, "xml:space": "preserve" });
  ht.textContent = s.title || "table"; g.append(ht);
  rows.forEach((r, i) => {
    const ry = s.y + HEADER_H + i * ROW_H;
    const rg = svgEl("g", { class: "table-row" });
    rg.append(svgEl("rect", { x: s.x, y: ry, width: s.w, height: ROW_H, class: "row-hit", "clip-path": cp }));
    if (i > 0) rg.append(svgEl("line", { x1: s.x, y1: ry, x2: s.x + s.w, y2: ry, class: "table-sep", "clip-path": cp }));
    const lt = svgEl("text", { x: s.x + PAD, y: ry + ROW_H / 2, class: "dbtable-field", "dominant-baseline": "central", "clip-path": cp, "xml:space": "preserve" });
    lt.textContent = rowText(r); rg.append(lt);
    if (r && r.r) {
      const an = svgEl("text", { x: s.x + s.w - PAD, y: ry + ROW_H / 2, class: "dbtable-annot", "text-anchor": "end", "dominant-baseline": "central", "clip-path": cp, "xml:space": "preserve" });
      an.textContent = r.r; rg.append(an);
    }
    // Hover this row to reveal "−" (delete it) / "+" (insert one below and edit it).
    rg.append(rowCtrls(s, i, ry + ROW_H / 2, (ni) => editDbCell(s, { row: ni, col: "t" })));
    g.append(rg);
  });
  wireShape(g, s);
  return g;
}
// Which part of a db-table a point lands on: "header", or {row, col:"t"|"r"} (field | annotation).
function dbCellAt(s, mx, my) {
  if (my < s.y + TBL.HEADER_H) return "header";
  const idx = Math.max(0, Math.min(Math.floor((my - s.y - TBL.HEADER_H) / TBL.ROW_H), (s.rows || []).length - 1));
  return { row: idx, col: mx > s.x + s.w * 0.55 ? "r" : "t" };
}
// Edit the title, a field (col "t") or an annotation (col "r"). Enter: field→annotation→new row.
function editDbCell(s, target) {
  const { HEADER_H, ROW_H, PAD } = TBL;
  const input = $("#textEditor");
  const isHeader = target === "header";
  const row = isHeader ? -1 : target.row, col = isHeader ? null : target.col;
  const cy = isHeader ? s.y : s.y + HEADER_H + row * ROW_H;
  const ch = isHeader ? HEADER_H : ROW_H;
  let left, width, align;
  if (isHeader) { left = s.x + PAD; width = s.w - 2 * PAD; align = "left"; }
  else if (col === "t") { left = s.x + PAD; width = s.w * 0.55 - PAD; align = "left"; }
  else { left = s.x + s.w * 0.42; width = s.w * 0.58 - PAD; align = "right"; }
  input.value = isHeader ? (s.title || "") : (col === "t" ? rowText(s.rows[row]) : (s.rows[row].r || ""));
  const inset = 2 * zoom;
  input.style.left = left * zoom + "px"; input.style.top = cy * zoom + inset + "px";
  input.style.width = width * zoom + "px"; input.style.height = (ch * zoom - 2 * inset) + "px";
  input.style.fontSize = (13 * zoom) + "px"; input.style.fontFamily = FONT_STACKS.sans;
  input.style.fontWeight = (isHeader || col === "t") ? "600" : "400"; input.style.fontStyle = "normal"; input.style.textDecoration = "none";
  input.style.color = isHeader ? "#ffffff" : "#1f2430";
  input.style.background = isHeader ? (s.headerColor || "#475569") : "#fff";
  input.style.textAlign = align; input.style.lineHeight = ""; input.oninput = null;
  input.style.whiteSpace = "pre"; input.setAttribute("wrap", "off");
  input.hidden = false;
  const g = $("#diagram").querySelector('[data-id="' + s.id + '"]');
  const sel = isHeader ? ".dbtable-title" : (col === "t" ? ".dbtable-field" : ".dbtable-annot");
  const texts = g ? g.querySelectorAll(sel) : [];
  const under = isHeader ? texts[0] : (col === "t" ? texts[row] : [...texts].find((e) => Math.abs(parseFloat(e.getAttribute("y")) - (cy + ROW_H / 2)) < 1));
  if (under) under.style.visibility = "hidden";
  const pre = cloneDoc();
  const finish = (save, next) => {
    input.onblur = null; input.onkeydown = null; input.hidden = true; input.style.background = ""; input.style.textAlign = "";
    const v = input.value;
    if (save) {
      if (isHeader) s.title = v;
      else if (col === "t") s.rows[row] = { ...s.rows[row], t: v };
      else s.rows[row] = { ...s.rows[row], r: v };
      recordHistory(pre); scheduleMapSave();
    }
    renderDiagram();
    if (save && next && !isHeader) {
      if (col === "t") editDbCell(s, { row, col: "r" });                 // field → annotation
      else { const ni = row + 1; s.rows.splice(ni, 0, { t: "" }); renderDiagram(); editDbCell(s, { row: ni, col: "t" }); }
    }
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); finish(true, true); }
    else if (e.key === "Tab") { e.preventDefault(); finish(true, !isHeader && col === "t"); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false, false); }
  };
  input.onblur = keepEditorOnTabSwitch(input, () => finish(true, false));
  setTimeout(() => { input.focus(); input.select(); }, 0);
}

/* ---- additional info: a per-shape / per-row note shown as a chat bubble ---- */
let infoBubbleEl = null;
function closeInfoBubble() {
  if (infoBubbleEl) { infoBubbleEl.remove(); infoBubbleEl = null; document.removeEventListener("pointerdown", bubbleDismiss, true); }
}
function bubbleDismiss(e) { if (infoBubbleEl && !infoBubbleEl.contains(e.target)) closeInfoBubble(); }
function showInfoBubble(x, y, text) {
  closeInfoBubble();
  const b = el("div", "info-bubble");
  b.textContent = text;
  document.body.append(b);
  const r = b.getBoundingClientRect();
  let top = y - r.height - 12; if (top < 8) top = y + 16;          // flip below if no room above
  const left = Math.min(Math.max(8, x - 14), window.innerWidth - r.width - 8);
  b.style.left = left + "px"; b.style.top = top + "px";
  infoBubbleEl = b;
  setTimeout(() => document.addEventListener("pointerdown", bubbleDismiss, true), 0);
}
// cell: null/"header" → shape-level info (s.info); a number → that row's info.
const infoOf = (s, cell) => (typeof cell === "number") ? rowInfo(s.rows[cell]) : (s.info || "");
async function editInfoFor(s, cell) {
  const txt = await uiInfo(infoOf(s, cell));
  if (txt == null) return;                                        // cancelled
  const pre = cloneDoc();
  if (typeof cell === "number") {
    const r = { ...s.rows[cell] }; if (txt) r.info = txt; else delete r.info; s.rows[cell] = r;
  } else {
    if (txt) s.info = txt; else delete s.info;
  }
  recordHistory(pre); renderDiagram(); scheduleMapSave();
}
function showInfoFor(s, cell, x, y) {
  const txt = infoOf(s, cell);
  if (txt) showInfoBubble(x, y, txt);
}

// The region a shape's text occupies — the full bbox, except the sandbox's front face.
function textBox(s) {
  if (s.kind === "sandbox") {
    const dx = s.w * 0.26, dy = s.h * 0.22;
    return { x: s.x, y: s.y + dy, w: s.w - dx, h: s.h - dy };
  }
  return { x: s.x, y: s.y, w: s.w, h: s.h };
}

// A dotted/dashed outline for a shape body — mirrors the connector dash styles. `s.dash` is
// undefined (solid), "dashed" or "dotted"; applied to every body of every shape kind.
function applyShapeDash(body, s) {
  if (s.dash === "dashed") body.setAttribute("stroke-dasharray", "7 5");
  else if (s.dash === "dotted") { body.setAttribute("stroke-dasharray", "1.5 5"); body.setAttribute("stroke-linecap", "round"); }
}

/* ---- container: a titled zone that drags its contents along with it ---- */
const CONTAINER_BAR = 28;
function containerEl(s) {
  const g = svgEl("g", { class: "shape container" + (isShapeSel(s.id) ? " selected" : ""), "data-id": s.id });
  const body = svgEl("rect", { x: s.x, y: s.y, width: s.w, height: s.h, rx: 10, class: "shape-body container-body" });
  body.setAttribute("fill", s.fill || "#ffffff");
  body.setAttribute("fill-opacity", "0.55");   // the zone tints, never hides, what's inside
  body.setAttribute("stroke", s.stroke || "#94a3b8");
  applyShapeDash(body, s);
  g.append(body);
  const clipId = "contclip-" + s.id, clip = svgEl("clipPath", { id: clipId });
  clip.append(svgEl("rect", { x: s.x, y: s.y, width: s.w, height: s.h, rx: 10 }));
  g.append(clip);
  g.append(svgEl("rect", { x: s.x, y: s.y, width: s.w, height: CONTAINER_BAR, class: "container-bar", "clip-path": "url(#" + clipId + ")" }));
  g.append(svgEl("line", { x1: s.x, y1: s.y + CONTAINER_BAR, x2: s.x + s.w, y2: s.y + CONTAINER_BAR, class: "container-sep", "clip-path": "url(#" + clipId + ")" }));
  const t = svgEl("text", { x: s.x + 10, y: s.y + CONTAINER_BAR / 2, class: "container-title", "dominant-baseline": "central", "clip-path": "url(#" + clipId + ")", "xml:space": "preserve" });
  t.textContent = s.title || "Container";
  g.append(t);
  if (s.nested) g.append(svgEl("circle", { cx: s.x + s.w - 9, cy: s.y + 9, r: 5, class: "nest-badge" }));
  if (s.info) g.append(svgEl("circle", { cx: s.x + 9, cy: s.y + s.h - 9, r: 4, class: "info-dot" }));
  wireShape(g, s);
  return g;
}
// Everything geometrically inside a container (by centre point) — membership is
// computed at drag time, so dropping a shape in or out needs no bookkeeping.
function containedShapes(cont) {
  return mmap.doc.shapes.filter((sh) => {
    if (sh.id === cont.id) return false;
    const c = center(sh);
    return c.x >= cont.x && c.x <= cont.x + cont.w && c.y >= cont.y && c.y <= cont.y + cont.h;
  });
}
// Edit the container's title in the band at the top (double-click, or Enter when selected).
function editContainerTitle(s) {
  const input = $("#textEditor");
  input.value = s.title || "";
  const inset = 2 * zoom;
  input.style.left = (s.x + 8) * zoom + "px"; input.style.top = s.y * zoom + inset + "px";
  input.style.width = (s.w - 16) * zoom + "px"; input.style.height = (CONTAINER_BAR * zoom - 2 * inset) + "px";
  input.style.fontSize = (12.5 * zoom) + "px"; input.style.fontFamily = FONT_STACKS.sans;
  input.style.fontWeight = "600"; input.style.fontStyle = "normal"; input.style.textDecoration = "none";
  input.style.color = "#475569";
  input.style.background = "#fff";
  input.style.textAlign = "left"; input.style.lineHeight = ""; input.oninput = null;
  input.style.whiteSpace = "pre"; input.setAttribute("wrap", "off");
  input.hidden = false;
  const g = $("#diagram").querySelector('[data-id="' + s.id + '"]');
  const under = g && g.querySelector(".container-title");
  if (under) under.style.visibility = "hidden";
  const pre = cloneDoc();
  const finish = (save) => {
    input.onblur = null; input.onkeydown = null; input.hidden = true;
    input.style.background = ""; input.style.textAlign = "";
    if (save) { s.title = input.value; recordHistory(pre); scheduleMapSave(); }
    renderDiagram();
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  };
  input.onblur = keepEditorOnTabSwitch(input, () => finish(true));
  setTimeout(() => { input.focus(); input.select(); }, 0);
}
function shapeEl(s) {
  if (s.kind === "table") return tableEl(s);
  if (s.kind === "dbtable") return dbTableEl(s);
  if (s.kind === "container") return containerEl(s);
  const g = svgEl("g", { class: "shape" + (isShapeSel(s.id) ? " selected" : ""), "data-id": s.id });
  for (const body of shapeBodies(s)) {
    const isRim = body.getAttribute("class") === "cyl-rim";
    body.setAttribute("class", "shape-body " + s.kind + (isRim ? " cyl-rim" : ""));
    if (s.kind !== "text") {
      body.setAttribute("fill", isRim ? "none" : (s.fill || "#ffffff"));
      body.setAttribute("stroke", s.stroke || "#334155");
      applyShapeDash(body, s);
    }
    g.append(body);
  }
  const tb = textBox(s);
  const cx = tb.x + tb.w / 2, cy = tb.y + tb.h / 2;
  const t = svgEl("text", { x: cx, y: cy, class: "shape-text", "text-anchor": "start", "dominant-baseline": "central", "xml:space": "preserve" });
  applyTextStyle(t, s);
  // Styled runs; text shapes word-wrap to their (resizable) width, others break only on \n.
  let logical = richLines(s);
  if (s.bullet || s.numbered) {                      // list: "• " / "1. " in front of each point
    let n = 0;                                       // numbered list counts only non-empty lines
    logical = logical.map((runs) => {
      const rs = runs.map((r) => ({ ...r }));
      if (rs.map((r) => r.t).join("").trim()) rs.unshift({ t: s.numbered ? (++n) + ".  " : "•  " });
      return rs.length ? rs : [{ t: "" }];
    });
  }
  const display = s.kind === "text" ? wrapRich(logical, Math.max(16, tb.w - 16), s) : logical;
  const n = display.length, baseSize = s.fontSize || 13;
  // Each line is as tall as its biggest run, so a larger-sized run never clips its neighbours.
  const heights = display.map((runs) => 1.3 * Math.max(baseSize, ...(runs.length ? runs : [{}]).map((r) => r.s || baseSize)));
  const totalH = heights.reduce((a, b) => a + b, 0);
  const widthOf = (runs) => (runs.length ? runs : [{ t: "" }]).reduce((w, r) => w + measureText(r.t || "", runFontCss(s, r)), 0);
  const align = s.align || "center";
  const startX = (lineW) => {
    if (s.bullet || s.numbered || align === "left") return tb.x + 12;
    if (align === "right") return tb.x + tb.w - 12 - lineW;
    return cx - lineW / 2;
  };
  display.forEach((runs, li) => {
    const rs = runs.length ? runs : [{ t: "" }];
    const lineW = widthOf(rs);
    // Centre the block vertically; each line's baseline steps by the half-heights around it.
    const dy = li === 0 ? -totalH / 2 + heights[0] / 2 : heights[li - 1] / 2 + heights[li] / 2;
    let first = true;
    for (const r of rs) {
      const ts = svgEl("tspan", {});
      if (first) { ts.setAttribute("x", startX(lineW)); ts.setAttribute("dy", dy); }
      ts.textContent = (r.t && r.t.length) ? r.t : " ";
      ts.style.fontWeight = r.b ? "700" : "400";
      ts.style.fontStyle = r.i ? "italic" : "normal";
      if (r.s) ts.style.fontSize = r.s + "px";
      if (r.u) ts.style.textDecoration = "underline";
      if (r.c) ts.style.fill = r.c;
      t.append(ts);
      first = false;
    }
  });
  if (s.id === editingShapeId) t.style.visibility = "hidden";   // stay hidden behind the live editor
  g.append(t);
  if (s.nested) {        // small corner dot marking a shape you can drill into
    g.append(svgEl("circle", { cx: s.x + s.w - 9, cy: s.y + 9, r: 5, class: "nest-badge" }));
  }
  if (s.info) g.append(svgEl("circle", { cx: s.x + 9, cy: s.y + s.h - 9, r: 4, class: "info-dot" }));
  wireShape(g, s);
  return g;
}

function buildShapesPanel() {
  const list = $("#shapesList");
  list.innerHTML = "";
  for (const t of SHAPE_TYPES) {
    const b = el("button", "swatch");
    b.title = "Add " + t.name;
    const svg = svgEl("svg", { viewBox: "0 0 60 40", class: "swatch-svg" });
    if (t.kind === "text") {
      const tx = svgEl("text", { x: 30, y: 27, "text-anchor": "middle", "font-size": "20", fill: "#334155" });
      tx.textContent = "T"; svg.append(tx);
    } else if (t.kind === "table") {
      svg.append(svgEl("rect", { x: 6, y: 6, width: 48, height: 28, rx: 3, fill: "#fff", stroke: "#334155", "stroke-width": "1.5" }));
      svg.append(svgEl("rect", { x: 6, y: 6, width: 48, height: 9, fill: "#f1f5f9", stroke: "none" }));
      svg.append(svgEl("line", { x1: 6, y1: 15, x2: 54, y2: 15, stroke: "#334155", "stroke-width": "1.2" }));
      svg.append(svgEl("line", { x1: 6, y1: 24, x2: 54, y2: 24, stroke: "#cbd5e1", "stroke-width": "1" }));
    } else if (t.kind === "dbtable") {
      svg.append(svgEl("rect", { x: 6, y: 6, width: 48, height: 28, rx: 3, fill: "#fff", stroke: "#475569", "stroke-width": "1.5" }));
      svg.append(svgEl("rect", { x: 6, y: 6, width: 48, height: 9, fill: "#475569", stroke: "none" }));
      svg.append(svgEl("line", { x1: 6, y1: 24, x2: 54, y2: 24, stroke: "#cbd5e1", "stroke-width": "1" }));
      svg.append(svgEl("circle", { cx: 49, cy: 19.5, r: 1.6, fill: "#c2703a" }));
      svg.append(svgEl("circle", { cx: 49, cy: 28.5, r: 1.6, fill: "#2f7dbf" }));
    } else if (t.kind === "container") {
      svg.append(svgEl("rect", { x: 6, y: 6, width: 48, height: 28, rx: 3, fill: "#fff", stroke: "#94a3b8", "stroke-width": "1.5" }));
      svg.append(svgEl("line", { x1: 6, y1: 14, x2: 54, y2: 14, stroke: "#94a3b8", "stroke-width": "1" }));
      svg.append(svgEl("rect", { x: 11, y: 18.5, width: 15, height: 10, rx: 2, fill: "#fff", stroke: "#cbd5e1", "stroke-width": "1" }));
      svg.append(svgEl("rect", { x: 31, y: 18.5, width: 15, height: 10, rx: 2, fill: "#fff", stroke: "#cbd5e1", "stroke-width": "1" }));
    } else {
      for (const body of shapeBodies({ x: 6, y: 7, w: 48, h: 26, kind: t.kind })) {
        body.setAttribute("fill", body.getAttribute("class") === "cyl-rim" ? "none" : "#ffffff");
        body.setAttribute("stroke", "#334155");
        body.setAttribute("stroke-width", "1.5");
        svg.append(body);
      }
    }
    b.append(svg, el("span", "swatch-name", t.name));
    wireSwatchDrag(b, t.kind);
    list.append(b);
  }
}

// Drag a shape swatch onto a canvas to place it where you drop it. Dropping over the
// nested iframe places it there; over the main canvas, here. A plain click (no drag)
// falls back to adding at the active canvas's view centre.
function wireSwatchDrag(b, kind) {
  b.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX, startY = e.clientY, frame = $("#nestFrame");
    let ghost = null, dragging = false;
    // Listen on window so move/up fire no matter where the cursor goes (the small
    // swatch would otherwise lose the pointer the instant you drag off it).
    const onMove = (ev) => {
      if (!dragging) {
        if (Math.abs(ev.clientX - startX) < 5 && Math.abs(ev.clientY - startY) < 5) return;
        dragging = true;
        ghost = el("div", "drag-ghost");
        const svg = b.querySelector("svg");
        if (svg) ghost.appendChild(svg.cloneNode(true));
        document.body.appendChild(ghost);
        if (frame) frame.style.pointerEvents = "none";   // so events reach us over the iframe
      }
      ghost.style.left = ev.clientX + "px";
      ghost.style.top = ev.clientY + "px";
    };
    const onUp = (ev) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (frame) frame.style.pointerEvents = "";
      if (ghost) ghost.remove();
      if (!dragging) { addShape(kind); return; }          // click fallback
      dropShape(kind, ev.clientX, ev.clientY);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
}
// Resolve a drop at screen coords to a canvas + position and create the shape there.
function dropShape(kind, cx, cy) {
  const frame = $("#nestFrame"), panel = $("#nestPanel");
  if (frame && panel && !panel.hidden) {
    const r = frame.getBoundingClientRect();
    if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) {
      if (frame.contentWindow) frame.contentWindow.postMessage({ t: "dropShape", kind, clientX: cx - r.left, clientY: cy - r.top }, "*");
      return;
    }
  }
  const wr = $("#mapCanvasWrap").getBoundingClientRect();
  if (cx >= wr.left && cx <= wr.right && cy >= wr.top && cy <= wr.bottom) {
    addShape(kind, modelFromClient(cx, cy));
  }
  // dropped on the palette or outside any canvas → cancel
}

const ARROW_TYPES = [
  { name: "Arrow", start: false, end: true, dash: "none" },
  { name: "Line", start: false, end: false, dash: "none" },
  { name: "Double", start: true, end: true, dash: "none" },
  { name: "Dashed", start: false, end: true, dash: "dashed" },
  { name: "Dotted", start: false, end: true, dash: "dotted" },
];

function arrowPreviewHead(tx, dir) {   // small filled triangle pointing outward
  const bx = tx - dir * 7;
  return svgEl("polygon", { points: `${tx},12 ${bx},8 ${bx},16`, fill: "#334155" });
}

function buildArrowsPanel() {
  const list = $("#arrowsList");
  list.innerHTML = "";
  for (const t of ARROW_TYPES) {
    const b = el("button", "swatch");
    b.title = t.name;
    const svg = svgEl("svg", { viewBox: "0 0 60 24", class: "swatch-svg arrow-swatch-svg" });
    const line = svgEl("line", { x1: t.start ? 12 : 8, y1: 12, x2: t.end ? 48 : 52, y2: 12, stroke: "#334155", "stroke-width": 2 });
    if (t.dash === "dashed") line.setAttribute("stroke-dasharray", "6 5");
    else if (t.dash === "dotted") { line.setAttribute("stroke-dasharray", "2 5"); line.setAttribute("stroke-linecap", "round"); }
    svg.append(line);
    if (t.end) svg.append(arrowPreviewHead(52, 1));
    if (t.start) svg.append(arrowPreviewHead(8, -1));
    b.append(svg, el("span", "swatch-name", t.name));
    b.onclick = () => { pickArrowType(t); setActiveArrow(b); };
    list.append(b);
  }
  setActiveArrow(list.firstChild);
}

function setActiveArrow(btn) {
  for (const x of $("#arrowsList").children) x.classList.toggle("active", x === btn);
}

function pickArrowType(t) {
  if (targetingNest()) { sendToNest({ t: "arrow", arrow: { start: t.start, end: t.end, dash: t.dash } }); return; }
  arrowStyle = { ...arrowStyle, start: t.start, end: t.end, dash: t.dash };
  const targets = mmap.doc.connectors.filter((c) => selConns.has(c.id));
  if (targets.length) {
    const pre = cloneDoc();
    for (const c of targets) { c.start = t.start; c.end = t.end; c.dash = t.dash; }
    recordHistory(pre);
    renderDiagram(); scheduleMapSave();
  }
}

// The topmost shape whose bounding box contains point p — used to attach a dragged
// connector end to a shape, or leave it floating when released on empty canvas.
function shapeAtPoint(p) {
  for (let i = mmap.doc.shapes.length - 1; i >= 0; i--) {
    const s = mmap.doc.shapes[i];
    if (p.x < s.x || p.x > s.x + s.w || p.y < s.y || p.y > s.y + s.h) continue;
    // A zone's interior is ordinary canvas (so drag-out create works inside it);
    // arrows attach to the container itself only via its title band.
    if (s.kind === "container" && p.y > s.y + CONTAINER_BAR) continue;
    return s;
  }
  return null;
}
// Resolve one endpoint (shape anchor or free point) to an absolute position. `toward`
// orients a side-less anchor toward the rest of the path.
function endpointPos(ep, toward) {
  if (ep && ep.shape != null) {
    const s = shapeById(ep.shape);
    if (s) return ep.side ? portPoint(s, ep.side) : edgePoint(s, toward || center(s));
  }
  if (ep && typeof ep.x === "number") return { x: ep.x, y: ep.y };
  return null;
}
function endpointRough(ep) {   // rough reference point used to orient the opposite end
  if (ep && ep.shape != null) { const s = shapeById(ep.shape); if (s) return center(s); }
  if (ep && typeof ep.x === "number") return { x: ep.x, y: ep.y };
  return null;
}
// Full ordered vertex list [start, ...waypoints, end], or null if an endpoint can't be
// resolved (e.g. its shape was deleted and it carries no free coordinates).
function connPoints(c) {
  const wps = Array.isArray(c.waypoints) ? c.waypoints : [];
  const p1 = endpointPos(c.a, wps[0] || endpointRough(c.b));
  const p2 = endpointPos(c.b, wps[wps.length - 1] || endpointRough(c.a));
  if (!p1 || !p2) return null;
  return [p1, ...wps, p2];
}
// SVG path `d` for a vertex list under a routing style.
function connPath(routing, pts) {
  if (pts.length < 2) return "";
  if (routing === "straight") return "M " + pts.map((p) => `${p.x},${p.y}`).join(" L ");
  if (routing === "elbow") return elbowPath(pts);
  if (pts.length === 2) return `M ${pts[0].x},${pts[0].y} L ${pts[1].x},${pts[1].y}`;
  let d = `M ${pts[0].x},${pts[0].y}`;   // curved: Catmull-Rom spline through every point
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
    const c1 = { x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6 };
    const c2 = { x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6 };
    d += ` C ${c1.x},${c1.y} ${c2.x},${c2.y} ${p2.x},${p2.y}`;
  }
  return d;
}
// Orthogonal (right-angle) routing with gently rounded corners — the clean "square" look.
function elbowVerts(pts) {
  const V = [pts[0]];
  const push = (p) => { const l = V[V.length - 1]; if (p.x !== l.x || p.y !== l.y) V.push(p); };
  for (let i = 1; i < pts.length; i++) { push({ x: pts[i].x, y: pts[i - 1].y }); push(pts[i]); }
  return V;
}
function elbowPath(pts) {
  const V = elbowVerts(pts);
  if (V.length < 2) return `M ${pts[0].x},${pts[0].y}`;
  const r = 10;
  let d = `M ${V[0].x},${V[0].y}`;
  for (let i = 1; i < V.length - 1; i++) {
    const a = V[i - 1], c = V[i], b = V[i + 1];
    const L1 = Math.hypot(a.x - c.x, a.y - c.y) || 1, L2 = Math.hypot(b.x - c.x, b.y - c.y) || 1;
    const rr = Math.min(r, L1 / 2, L2 / 2);
    d += ` L ${c.x + (a.x - c.x) / L1 * rr},${c.y + (a.y - c.y) / L1 * rr}`;
    d += ` Q ${c.x},${c.y} ${c.x + (b.x - c.x) / L2 * rr},${c.y + (b.y - c.y) / L2 * rr}`;
  }
  d += ` L ${V[V.length - 1].x},${V[V.length - 1].y}`;
  return d;
}

// Point halfway along a vertex list (by arc length) — where a connector's label sits.
function polylineMid(V) {
  let total = 0;
  const L = [];
  for (let i = 0; i < V.length - 1; i++) { const d = Math.hypot(V[i + 1].x - V[i].x, V[i + 1].y - V[i].y); L.push(d); total += d; }
  if (!total) return V[0];
  let t = total / 2;
  for (let i = 0; i < L.length; i++) {
    if (t <= L[i]) { const k = L[i] ? t / L[i] : 0; return { x: V[i].x + (V[i + 1].x - V[i].x) * k, y: V[i].y + (V[i + 1].y - V[i].y) * k }; }
    t -= L[i];
  }
  return V[V.length - 1];
}
const connLabelPos = (c, pts) => polylineMid(c.routing === "elbow" ? elbowVerts(pts) : pts);

function connectorEl(c) {
  const pts = connPoints(c);
  if (!pts) return null;
  const d = connPath(c.routing, pts);
  const g = svgEl("g", { class: "conn-group", "data-id": c.id });
  const visible = svgEl("path", { d, class: "conn" + (isConnSel(c.id) ? " selected" : "") });
  const hs = c.head || 7;
  if (c.end !== false) visible.setAttribute("marker-end", `url(#arrow-${hs})`);
  if (c.start) visible.setAttribute("marker-start", `url(#arrow-${hs})`);
  if (c.dash === "dashed") visible.setAttribute("stroke-dasharray", "7 5");
  else if (c.dash === "dotted") { visible.setAttribute("stroke-dasharray", "2 6"); visible.setAttribute("stroke-linecap", "round"); }
  g.append(svgEl("path", { d, class: "conn-hit" }), visible);   // fat transparent hit area + visible line
  if (c.label) {                     // label pill riding the line's midpoint
    const mp = connLabelPos(c, pts);
    const lw = measureText(c.label, "600 12px " + FONT_STACKS.sans);
    const lg = svgEl("g", { class: "conn-label-g" });
    lg.append(svgEl("rect", { x: mp.x - lw / 2 - 7, y: mp.y - 10, width: lw + 14, height: 20, rx: 6, class: "conn-label-bg" }));
    const lt = svgEl("text", { x: mp.x, y: mp.y, class: "conn-label", "text-anchor": "middle", "dominant-baseline": "central", "xml:space": "preserve" });
    lt.textContent = c.label;
    lg.append(lt);
    g.append(lg);
  }
  g.addEventListener("pointerdown", (ev) => {
    ev.stopPropagation();
    // Manual double-click (selection re-renders replace the element between clicks):
    // two clicks on the same connector → edit its label.
    const now = Date.now();
    if (lastConnClick && lastConnClick.id === c.id && now - lastConnClick.t < 400) {
      lastConnClick = null; ev.preventDefault(); editConnLabel(c); return;
    }
    lastConnClick = { id: c.id, t: now };
    additive(ev) ? toggleConn(c.id) : selectConn(c.id);
  });
  g.oncontextmenu = (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    if (!isConnSel(c.id)) selectConn(c.id);
    const setRouting = (r) => {
      const pre = cloneDoc();
      for (const id of selConns) { const cc = mmap.doc.connectors.find((x) => x.id === id); if (cc) cc.routing = r; }
      recordHistory(pre); renderDiagram(); scheduleMapSave();
    };
    const tick = (r) => ((c.routing || "curved") === r ? " ✓" : "");
    const setHead = (sz) => {
      const pre = cloneDoc();
      for (const id of selConns) { const cc = mmap.doc.connectors.find((x) => x.id === id); if (cc) cc.head = sz; }
      arrowStyle.head = sz;                 // also the default for new arrows
      recordHistory(pre); renderDiagram(); scheduleMapSave();
    };
    const htick = (sz) => ((c.head || 7) === sz ? " ✓" : "");
    showMenu(ev.clientX, ev.clientY, [
      { label: c.label ? "Edit label…" : "Add label…", action: () => editConnLabel(c) },
      { label: "Curved" + tick("curved"), action: () => setRouting("curved") },
      { label: "Straight" + tick("straight"), action: () => setRouting("straight") },
      { label: "Elbow" + tick("elbow"), action: () => setRouting("elbow") },
      { label: "Head: Small" + htick(5), action: () => setHead(5) },
      { label: "Head: Medium" + htick(7), action: () => setHead(7) },
      { label: "Head: Large" + htick(10), action: () => setHead(10) },
      { label: "Head: X-Large" + htick(14), action: () => setHead(14) },
      { label: selCount() > 1 ? `Delete ${selCount()} items` : "Delete arrow", danger: true, action: () => deleteSelection() },
    ]);
  };
  return g;
}

// Handles for the single selected connector: draggable endpoints (attach to a shape or
// float free), a round handle per waypoint, and a faint "+" on each segment to add a bend.
function renderConnHandle() {
  if (selConns.size !== 1 || selShapes.size) return;
  const c = mmap.doc.connectors.find((x) => selConns.has(x.id));
  const pts = c && connPoints(c);
  if (!pts) return;
  const svg = $("#diagram");
  const wps = c.waypoints || (c.waypoints = []);

  // drag a segment's "+" to insert a new bend there
  for (let i = 0; i < pts.length - 1; i++) {
    const mx = (pts[i].x + pts[i + 1].x) / 2, my = (pts[i].y + pts[i + 1].y) / 2;
    const add = svgEl("circle", { cx: mx, cy: my, r: 5, class: "seg-add" });
    wireConnDrag(add, () => {
      let inserted = false;
      return (p) => {
        const pt = { x: Math.round(p.x), y: Math.round(p.y) };
        if (!inserted) { wps.splice(i, 0, pt); inserted = true; } else wps[i] = pt;
      };
    });
    svg.append(add);
  }
  // waypoint handles: drag to reshape, right-click to remove
  wps.forEach((wp, k) => {
    const h = svgEl("circle", { cx: wp.x, cy: wp.y, r: 6, class: "wp-handle" });
    wireConnDrag(h, () => (p) => { wps[k] = { x: Math.round(p.x), y: Math.round(p.y) }; });
    h.oncontextmenu = (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      showMenu(ev.clientX, ev.clientY, [{ label: "Remove bend", danger: true, action: () => {
        const pre = cloneDoc(); wps.splice(k, 1); recordHistory(pre); renderDiagram(); scheduleMapSave();
      } }]);
    };
    svg.append(h);
  });
  // endpoint handles: follow the cursor; snap to a shape when over one, else stay free
  for (const which of ["a", "b"]) {
    const p = which === "a" ? pts[0] : pts[pts.length - 1];
    const h = svgEl("rect", { x: p.x - 6, y: p.y - 6, width: 12, height: 12, class: "ep-handle" });
    wireConnDrag(h, () => (pt) => {
      const s = shapeAtPoint(pt);
      c[which] = s ? { shape: s.id, side: nearestSide(s, pt) } : { x: Math.round(pt.x), y: Math.round(pt.y) };
    }, true);
    svg.append(h);
  }
}

// Shared drag plumbing for connector handles. `begin(ev)` runs on pointerdown and returns
// an `update(point)` applied on each move (and, when `live`, once more on release so an
// endpoint can snap to the shape under the cursor). One undo entry per drag.
function wireConnDrag(h, begin, live) {
  h.addEventListener("pointerdown", (ev) => {
    ev.stopPropagation(); ev.preventDefault();
    const pre = cloneDoc();
    const update = begin(ev);
    let moved = false;
    const move = (m) => { moved = true; update(svgPoint(m)); renderDiagram(); };
    const up = (m) => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      if (live) update(svgPoint(m));
      renderDiagram();
      if (moved || live) { scheduleMapSave(); recordHistory(pre); }
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  });
}

function renderHandles() {
  if (editingShapeId || selShapes.size !== 1 || selConns.size) return;   // no handles while editing text
  const s = shapeById([...selShapes][0]);
  if (!s) return;
  const svg = $("#diagram");
  for (const [hx, hy, corner] of [
    [s.x, s.y, "nw"], [s.x + s.w, s.y, "ne"], [s.x, s.y + s.h, "sw"], [s.x + s.w, s.y + s.h, "se"]]) {
    const h = svgEl("rect", { x: hx - 5, y: hy - 5, width: 10, height: 10, class: "handle", "data-corner": corner });
    wireResize(h, s); svg.append(h);
  }
  for (const side of ["top", "bottom", "left", "right"]) {
    const q = portPoint(s, side);
    const d = svgEl("circle", { cx: q.x, cy: q.y, r: 5, class: "cdot" });
    wireConnectDot(d, s, side); svg.append(d);
  }
}

/* ---- selection + interactions ---- */
const isShapeSel = (id) => selShapes.has(id);
const isConnSel = (id) => selConns.has(id);
const selCount = () => selShapes.size + selConns.size;
const additive = (e) => e.shiftKey || e.metaKey;   // shift/⌘-click adds to the selection
function clearSel() { selShapes.clear(); selConns.clear(); }
function selectShape(id) { clearSel(); selShapes.add(id); renderDiagram(); }   // select only this shape
function selectConn(id) { clearSel(); selConns.add(id); renderDiagram(); }     // select only this connector
function toggleShape(id) { selShapes.has(id) ? selShapes.delete(id) : selShapes.add(id); renderDiagram(); }
function toggleConn(id) { selConns.has(id) ? selConns.delete(id) : selConns.add(id); renderDiagram(); }
function selectAll() {
  clearSel();
  for (const s of mmap.doc.shapes) selShapes.add(s.id);
  for (const c of mmap.doc.connectors) selConns.add(c.id);
  renderDiagram();
}
// Add everything touching the marquee rect to the current selection: shapes by bbox
// overlap; a connector if both its endpoints are selected or its midpoint is inside.
function marqueeSelect(x, y, w, h) {
  const x2 = x + w, y2 = y + h;
  for (const s of mmap.doc.shapes) {
    if (s.x < x2 && s.x + s.w > x && s.y < y2 && s.y + s.h > y) selShapes.add(s.id);
  }
  for (const c of mmap.doc.connectors) {
    const pts = connPoints(c);
    if (!pts) continue;
    const inside = (p) => p.x >= x && p.x <= x2 && p.y >= y && p.y <= y2;
    const bothAnchoredSel = c.a && c.b && c.a.shape != null && c.b.shape != null && selShapes.has(c.a.shape) && selShapes.has(c.b.shape);
    if (bothAnchoredSel || (inside(pts[0]) && inside(pts[pts.length - 1]))) selConns.add(c.id);
  }
  renderDiagram();
}

// Freeform lasso: select everything whose centre falls inside the drawn loop.
function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}
function lassoSelect(poly) {
  for (const s of mmap.doc.shapes) {
    if (pointInPoly(s.x + s.w / 2, s.y + s.h / 2, poly)) selShapes.add(s.id);
  }
  for (const c of mmap.doc.connectors) {
    const pts = connPoints(c);
    if (!pts) continue;
    const mid = pts[Math.floor(pts.length / 2)] || pts[0];
    if (mid && pointInPoly(mid.x, mid.y, poly)) selConns.add(c.id);
  }
  renderDiagram();
}

function wireShape(g, s) {
  g.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (e.target.classList.contains("handle") || e.target.classList.contains("cdot")) return;
    e.stopPropagation();

    // Manual double-click: a re-render replaces this element between clicks, so the
    // native dblclick event never fires. Two clicks on the same shape → edit its text.
    const now = Date.now();
    if (lastShapeClick && lastShapeClick.id === s.id && now - lastShapeClick.t < 400) {
      lastShapeClick = null;
      e.preventDefault();      // stop the default focus-steal so the text field keeps focus
      if (s.nested) openNestPanel(s.nested, s.text || undefined);   // drill into the child
      else if (s.kind === "table") editTableCell(s, tableCellAt(s, svgPoint(e).y));   // edit the row under the cursor
      else if (s.kind === "dbtable") { const p = svgPoint(e); editDbCell(s, dbCellAt(s, p.x, p.y)); }
      else if (s.kind === "container") editContainerTitle(s);
      else editText(s);
      return;
    }
    lastShapeClick = { id: s.id, t: now };

    if (additive(e)) { toggleShape(s.id); return; }   // shift/⌘-click toggles membership

    // Clicking an unselected shape selects just it; clicking a shape that's already part of a
    // multi-selection keeps the group so you can drag it (a no-drag click collapses to it).
    const inSel = selShapes.has(s.id);
    if (!inSel) selectShape(s.id);
    const canCollapse = inSel && selCount() > 1;

    const pre = cloneDoc();
    const start = svgPoint(e);
    const orig = new Map();
    for (const id of selShapes) { const sh = shapeById(id); if (sh) orig.set(id, { x: sh.x, y: sh.y }); }
    // A container drags everything sitting inside it (membership grabbed at drag start):
    // member shapes, plus any free arrow-ends and bend points lying in the zone.
    const origPts = [];
    for (const id of [...selShapes]) {
      const sel = shapeById(id);
      if (!sel || sel.kind !== "container") continue;
      for (const m of containedShapes(sel)) if (!orig.has(m.id)) orig.set(m.id, { x: m.x, y: m.y });
      const inside = (p) => p.x >= sel.x && p.x <= sel.x + sel.w && p.y >= sel.y && p.y <= sel.y + sel.h;
      for (const c of mmap.doc.connectors) {
        for (const ep of [c.a, c.b]) {
          if (ep && ep.shape == null && typeof ep.x === "number" && inside(ep)) origPts.push({ pt: ep, x: ep.x, y: ep.y });
        }
        for (const wp of (c.waypoints || [])) if (inside(wp)) origPts.push({ pt: wp, x: wp.x, y: wp.y });
      }
    }
    let moved = false;
    const move = (ev) => {
      const p = svgPoint(ev);
      let dx = p.x - start.x, dy = p.y - start.y;
      if (!moved && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) moved = true;
      if (!moved) return;
      const snap = dragSnap(orig, dx, dy);
      dx = snap.dx; dy = snap.dy;
      for (const [id, o] of orig) { const sh = shapeById(id); if (sh) { sh.x = Math.round(o.x + dx); sh.y = Math.round(o.y + dy); } }
      for (const o of origPts) { o.pt.x = Math.round(o.x + dx); o.pt.y = Math.round(o.y + dy); }
      renderDiagram();
      drawGuides(snap.guides);
    };
    const up = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      if (moved) { scheduleMapSave(); recordHistory(pre); renderDiagram(); }
      else if (canCollapse) selectShape(s.id);
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  });
  g.oncontextmenu = (e) => {
    e.preventDefault(); e.stopPropagation();
    if (!selShapes.has(s.id)) selectShape(s.id);
    const items = [];
    // Which "info" target is under the cursor: a table row, or the shape itself.
    const cell = s.kind === "table" ? tableCellAt(s, svgPoint(e).y) : null;
    const infoCell = (s.kind === "table" && typeof cell === "number") ? cell : null;
    if (s.kind === "table") {
      items.push({ label: "Add row", action: () => {
        const pre = cloneDoc(); s.rows = s.rows || []; s.rows.push({ t: "" });
        recordHistory(pre); renderDiagram(); editTableCell(s, s.rows.length - 1);
      } });
      items.push({ label: "Edit title…", action: () => editTableCell(s, "header") });
    }
    if (s.kind === "dbtable") {
      items.push({ label: "Add row", action: () => {
        const pre = cloneDoc(); s.rows = s.rows || []; s.rows.push({ t: "" });
        recordHistory(pre); renderDiagram(); editDbCell(s, { row: s.rows.length - 1, col: "t" });
      } });
      items.push({ label: "Edit title…", action: () => editDbCell(s, "header") });
      items.push({ label: "Header colour…", action: () => { $("#fillColor").click(); } });
    }
    if (s.kind === "container") {
      items.push({ label: "Edit title…", action: () => editContainerTitle(s) });
    }
    if (s.kind !== "text") {
      items.push({ label: "Change colour…", action: () => { $("#fillColor").click(); } });
      if (s.nested) {
        items.push({ label: isMapPath(s.nested) ? "Open nested diagram" : "Open nested HTML", action: () => openNestPanel(s.nested, s.text || undefined) });
        items.push({ label: "Edit label…", action: () => editText(s) });
        items.push({ label: "Remove nesting", submenu: [
          { label: "Unlink only (keep file)", action: () => unnestShape(s) },
          { label: "Delete file too", danger: true, action: () => unnestAndDelete(s) },
        ] });
      } else {
        items.push({ label: "Nest", submenu: [
          { label: "New diagram…", action: () => nestNewDiagram(s) },
          { label: "Existing diagram…", action: () => nestLinkExisting(s, e.clientX, e.clientY) },
          { label: "Existing HTML…", action: () => nestLinkExisting(s, e.clientX, e.clientY, "html") },
        ] });
      }
    }
    const hasInfo = infoOf(s, infoCell);
    items.push({ label: hasInfo ? "Edit additional info…" : "Additional info…", action: () => editInfoFor(s, infoCell) });
    if (hasInfo) items.push({ label: "Show additional info", action: () => showInfoFor(s, infoCell, e.clientX, e.clientY) });
    items.push({ label: "Bring to front", action: bringToFront });
    items.push({ label: "Send to back", action: sendToBack });
    items.push({ label: selCount() > 1 ? `Delete ${selCount()} items` : "Delete", danger: true, action: () => deleteSelection(e) });
    showMenu(e.clientX, e.clientY, items);
  };
}

function wireResize(h, s) {
  h.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    const pre = cloneDoc();
    const corner = h.dataset.corner, start = svgPoint(e), o = { x: s.x, y: s.y, w: s.w, h: s.h };
    const move = (ev) => {
      const p = svgPoint(ev), dx = p.x - start.x, dy = p.y - start.y;
      let { x, y, w, h: hh } = o;
      if (corner.includes("e")) w = Math.max(40, o.w + dx);
      if (corner.includes("s")) hh = Math.max(30, o.h + dy);
      if (corner.includes("w")) { w = Math.max(40, o.w - dx); x = o.x + (o.w - w); }
      if (corner.includes("n")) { hh = Math.max(30, o.h - dy); y = o.y + (o.h - hh); }
      Object.assign(s, { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(hh) });
      renderDiagram();
    };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); scheduleMapSave(); recordHistory(pre); };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  });
}

function wireConnectDot(d, s, side) {
  d.addEventListener("pointerdown", (e) => {
    e.stopPropagation(); e.preventDefault();
    const svg = $("#diagram"), start = portPoint(s, side);
    const tmp = svgEl("line", { x1: start.x, y1: start.y, x2: start.x, y2: start.y, class: "conn temp" });
    svg.append(tmp);
    let moved = false;
    const move = (ev) => { const p = svgPoint(ev); moved = true; tmp.setAttribute("x2", p.x); tmp.setAttribute("y2", p.y); };
    const up = (ev) => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      tmp.remove();
      if (!moved) return;                       // a click without dragging makes no arrow
      const p = svgPoint(ev);
      const target = shapeAtPoint(p);
      if (target && target.id !== s.id) {                      // attach to a shape
        addConnector({ shape: s.id, side }, { shape: target.id, side: nearestSide(target, p) });
        return;
      }
      // Released on empty canvas → offer to create the next shape here, pre-connected
      // (Lucid-style drag-out), or keep the plain floating arrow.
      quickCreateMenu(s, side, p, ev.clientX, ev.clientY);
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  });
}

// The drag-out menu: which shape to create at the arrow's loose end. The source's
// own kind comes first (the common "next box in the chain" case).
function quickCreateMenu(source, side, p, x, y) {
  const kinds = [];
  if (source.kind !== "container" && SHAPE_TYPES.some((t) => t.kind === source.kind)) kinds.push(source.kind);
  for (const k of ["rect", "round", "ellipse", "diamond", "text"]) if (!kinds.includes(k)) kinds.push(k);
  const name = (k) => (SHAPE_TYPES.find((t) => t.kind === k) || {}).name || k;
  const items = kinds.slice(0, 6).map((k, i) => ({
    label: (i === 0 && k === source.kind) ? "＋ " + name(k) + "  (same)" : "＋ " + name(k),
    action: () => createConnectedShape(k, source, side, p),
  }));
  items.push({ label: "→ Floating arrow", action: () =>
    addConnector({ shape: source.id, side }, { x: Math.round(p.x), y: Math.round(p.y) }) });
  showMenu(x, y, items);
}
// Create a shape centred at `p`, connected from the source port — one undo entry
// covers both, and the new shape opens straight into text editing.
function createConnectedShape(kind, source, side, p) {
  const pre = cloneDoc();
  const isTable = kind === "table", isDb = kind === "dbtable";
  const w = (isTable || isDb) ? 280 : (kind === "text" ? 120 : 150);
  const h = (isTable || isDb) ? tableHeight({ rows: [1] }) : (kind === "text" ? 40 : 72);
  const s = { id: rid("s"), kind, x: Math.round(p.x - w / 2), y: Math.round(p.y - h / 2), w, h,
    fill: "#ffffff", stroke: "#334155" };
  if (isTable) { s.title = "Group"; s.rows = [{ t: "" }]; }
  else if (isDb) { s.title = "table"; s.headerColor = "#475569"; s.rows = [{ t: "" }]; }
  else s.text = "";
  if (kind === source.kind) {        // match the source's styling, like Lucid does
    for (const k of ["fill", "stroke", "dash", "fontFamily", "fontSize", "textColor", "align"]) {
      if (source[k] != null) s[k] = source[k];
    }
  }
  mmap.doc.shapes.push(s);
  mmap.doc.connectors.push({ id: rid("c"), a: { shape: source.id, side },
    b: { shape: s.id, side: nearestSide(s, portPoint(source, side)) }, waypoints: [],
    routing: arrowStyle.routing || "curved", start: arrowStyle.start, end: arrowStyle.end,
    dash: arrowStyle.dash, head: arrowStyle.head || 7 });
  recordHistory(pre);
  selectShape(s.id);
  scheduleMapSave();
  if (isTable) editTableCell(s, "header");
  else if (isDb) editDbCell(s, "header");
  else editText(s);
}

// A blur handler that ignores losing focus to another tab/window/app: it keeps the
// editor open and refocuses it when this window regains focus. Only a real in-page
// blur (clicking elsewhere on the canvas/toolbar) commits.
function keepEditorOnTabSwitch(input, commitFn) {
  return (e) => {
    const rt = e && e.relatedTarget;
    // Focus moving to a text-format control (Bold/Italic/Underline/font/colour) must NOT
    // commit — it's styling the current selection; stay in the editor.
    if (rt && rt.closest && rt.closest(".txt-fmt")) return;
    // Focus moved elsewhere on the page (the canvas) → commit so that click can act.
    if (rt) { commitFn(); return; }
    // The whole window/tab lost focus → keep editing; refocus when we come back.
    if (!document.hasFocus()) {
      const refocus = () => { window.removeEventListener("focus", refocus); if (!input.hidden) input.focus(); };
      window.addEventListener("focus", refocus);
      return;
    }
    commitFn();
  };
}

// Insert a line break at the caret for the rich editor. Unlike execCommand("insertLineBreak"),
// it hoists the <br> OUT of any inline style wrapper (<b>/<span>/…) when it lands at the end of
// one — otherwise the newline lives inside styled text, where WebKit/Blink drop it on the next
// edit and merge the lines. That was the "side effect of bold" on line breaks. A trailing filler
// <br> keeps the new last line visible; richFromEditor ignores that bogus trailing break.
function insertBreakInEditor(ed) {
  const sel = window.getSelection();
  if (!sel.rangeCount) return;
  const range = sel.getRangeAt(0); range.deleteContents();
  const br = document.createElement("br"); range.insertNode(br);
  // Nothing but empty text nodes after it → it's effectively at the end of its inline wrapper.
  const nothingAfter = (n) => { let x = n.nextSibling; while (x) { if (x.nodeType === 1 || (x.nodeType === 3 && x.nodeValue !== "")) return false; x = x.nextSibling; } return true; };
  while (br.parentNode && br.parentNode !== ed && nothingAfter(br)) br.parentNode.after(br);
  if (nothingAfter(br)) br.after(document.createElement("br"));   // filler so the last line stays editable
  const r = document.createRange(); r.setStartAfter(br); r.collapse(true);
  sel.removeAllRanges(); sel.addRange(r);
}

let editingShapeId = null;   // id of the shape whose label is being rich-edited (null = none)
function editText(s) {
  const ed = $("#richEditor");
  const tb = textBox(s);     // sandbox edits over its front face, others over the full bbox
  ed.style.left = tb.x * zoom + "px"; ed.style.top = tb.y * zoom + "px";
  ed.style.width = tb.w * zoom + "px"; ed.style.minHeight = tb.h * zoom + "px";
  ed.style.fontSize = ((s.fontSize || 13) * zoom) + "px";
  ed.style.fontFamily = FONT_STACKS[s.fontFamily] || FONT_STACKS.sans;
  ed.style.color = s.textColor || "#1f2430";
  ed.style.lineHeight = "1.3";
  ed.style.whiteSpace = (s.kind === "text") ? "pre-wrap" : "pre";   // text shapes wrap while editing
  ed.style.textAlign = (s.bullet || s.numbered) ? "left" : (s.align || "center");
  ed.innerHTML = richToHtml(richLines(s));
  ed.hidden = false;
  editingShapeId = s.id;
  const g = $("#diagram").querySelector('[data-id="' + s.id + '"]');
  const label = g && g.querySelector(".shape-text");
  if (label) label.style.visibility = "hidden";          // hide the live label while editing
  for (const h of $("#diagram").querySelectorAll(".handle, .cdot")) h.style.display = "none";
  const pre = cloneDoc();
  const origJson = JSON.stringify(richLines(s));
  const reposition = () => {                               // follow the (growing) shape box
    const tb2 = textBox(s);
    ed.style.left = tb2.x * zoom + "px"; ed.style.top = tb2.y * zoom + "px";
    ed.style.width = tb2.w * zoom + "px"; ed.style.minHeight = tb2.h * zoom + "px";
  };
  ed.oninput = () => {                                     // grow the shape to fit as you type
    s.rich = richFromEditor(ed); s.text = plainFromRich(s.rich);
    renderDiagram(); reposition();
  };
  const commit = (save) => {
    ed.onblur = null; ed.onkeydown = null; ed.oninput = null; ed.hidden = true; editingShapeId = null;
    if (!save) { mmap.doc = pre; renderDiagram(); return; }   // cancel → revert text and size
    s.rich = richFromEditor(ed); s.text = plainFromRich(s.rich);
    if (JSON.stringify(s.rich) !== origJson) { recordHistory(pre); scheduleMapSave(); }
    renderDiagram();
  };
  ed.onkeydown = (e) => {
    e.stopPropagation();   // don't let shortcuts reach the global editor handler
    if (e.key === "Escape") { e.preventDefault(); commit(false); }
    else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(true); }
    else if (e.key === "Enter") { e.preventDefault(); insertBreakInEditor(ed); if (ed.oninput) ed.oninput(); }   // plain Enter = newline
  };
  ed.onblur = keepEditorOnTabSwitch(ed, () => commit(true));
  // Focus + select-all next tick so default mousedown focus handling runs first.
  setTimeout(() => {
    ed.focus();
    try { document.execCommand("defaultParagraphSeparator", false, "br"); } catch {}
    const r = document.createRange(); r.selectNodeContents(ed);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
  }, 0);
}
const richEditing = () => !$("#richEditor").hidden;

// Edit one cell of a table shape ("header" or a row index). Enter commits and starts
// a new row below (fast entry); clearing a row and committing removes it.
function editTableCell(s, which) {
  const { HEADER_H, ROW_H, PAD } = TBL;
  const input = $("#textEditor");
  const isHeader = which === "header";
  const idx = isHeader ? -1 : which;
  const cy = isHeader ? s.y : s.y + HEADER_H + idx * ROW_H;
  const ch = isHeader ? HEADER_H : ROW_H;
  input.value = isHeader ? (s.title || "") : rowText(s.rows[idx]);
  const inset = 2 * zoom;   // keep the cell's border/separator lines visible while editing
  input.style.left = (s.x + PAD) * zoom + "px"; input.style.top = cy * zoom + inset + "px";
  input.style.width = (s.w - 2 * PAD) * zoom + "px"; input.style.height = (ch * zoom - 2 * inset) + "px";
  input.style.fontSize = (13 * zoom) + "px";
  input.style.fontFamily = FONT_STACKS.sans;
  input.style.fontWeight = isHeader ? "700" : "400";
  input.style.fontStyle = "normal"; input.style.textDecoration = "none";
  input.style.color = "#1f2430";
  input.style.background = "#fff"; input.style.textAlign = "left";   // solid so the cell text doesn't show through
  input.style.lineHeight = ""; input.oninput = null;   // table cells are single-line (no auto-grow)
  input.style.whiteSpace = "pre"; input.setAttribute("wrap", "off");
  input.hidden = false;
  const g = $("#diagram").querySelector('[data-id="' + s.id + '"]');
  const texts = g ? g.querySelectorAll(isHeader ? ".table-title" : ".table-row-text") : [];
  const under = isHeader ? texts[0] : texts[idx];
  if (under) under.style.visibility = "hidden";
  const pre = cloneDoc();
  const finish = (save, next, del) => {
    input.onblur = null; input.onkeydown = null; input.hidden = true;
    input.style.background = ""; input.style.textAlign = "";
    const v = input.value;
    if (del && !isHeader) {                 // Backspace on an empty row removes it
      s.rows.splice(idx, 1); recordHistory(pre); scheduleMapSave(); renderDiagram();
      if (s.rows.length) editTableCell(s, Math.max(0, idx - 1));
      return;
    }
    if (save) {
      if (isHeader) s.title = v; else s.rows[idx] = { ...s.rows[idx], t: v };   // keep the row's info
      recordHistory(pre); scheduleMapSave();
    }
    renderDiagram();
    if (save && next && !isHeader) {        // Enter → start a fresh row below
      const ni = idx + 1; s.rows.splice(ni, 0, { t: "" }); renderDiagram(); editTableCell(s, ni);
    }
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); finish(true, true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false, false); }
    else if (e.key === "Backspace" && !isHeader && input.value === "" && s.rows.length > 1) { e.preventDefault(); finish(false, false, true); }
  };
  input.onblur = keepEditorOnTabSwitch(input, () => finish(true, false));
  setTimeout(() => { input.focus(); input.select(); }, 0);
}

// Edit the text label riding a connector (double-click the line, Enter with it
// selected, or the context menu). Committing an empty value removes the label.
function editConnLabel(c) {
  const pts = connPoints(c);
  if (!pts) return;
  const mp = connLabelPos(c, pts);
  const input = $("#textEditor");
  input.value = c.label || "";
  const w = Math.max(120, measureText(input.value, "600 12px " + FONT_STACKS.sans) + 48);
  input.style.left = (mp.x - w / 2) * zoom + "px";
  input.style.top = (mp.y - 11) * zoom + "px";
  input.style.width = w * zoom + "px";
  input.style.height = 22 * zoom + "px";
  input.style.fontSize = (12 * zoom) + "px"; input.style.fontFamily = FONT_STACKS.sans;
  input.style.fontWeight = "600"; input.style.fontStyle = "normal"; input.style.textDecoration = "none";
  input.style.color = "#3f4653";
  input.style.background = "#fff";
  input.style.textAlign = "center"; input.style.lineHeight = ""; input.oninput = null;
  input.style.whiteSpace = "pre"; input.setAttribute("wrap", "off");
  input.hidden = false;
  const lg = $("#diagram").querySelector('[data-id="' + c.id + '"] .conn-label-g');
  if (lg) lg.style.visibility = "hidden";
  const pre = cloneDoc();
  const finish = (save) => {
    input.onblur = null; input.onkeydown = null; input.hidden = true;
    input.style.background = ""; input.style.textAlign = "";
    if (save) {
      const v = input.value.trim();
      if (v) c.label = v; else delete c.label;
      recordHistory(pre); scheduleMapSave();
    }
    renderDiagram();
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  };
  input.onblur = keepEditorOnTabSwitch(input, () => finish(true));
  setTimeout(() => { input.focus(); input.select(); }, 0);
}

/* ---- mutations ---- */
function addShape(kind, center) {
  // A click (no explicit center) adds to whichever canvas is the active target; a
  // drag-drop passes the model point to place it at, and the drop already chose the canvas.
  if (!center && targetingNest()) { sendToNest({ t: "add", kind }); return; }
  const pre = cloneDoc();
  const c = center || viewCenter();
  const isTable = kind === "table", isDb = kind === "dbtable", isCont = kind === "container";
  const w = (isTable || isDb) ? 280 : isCont ? 420 : (kind === "text" ? 120 : 150);
  const h = (isTable || isDb) ? tableHeight({ rows: [1] }) : isCont ? 260 : (kind === "text" ? 40 : 72);
  const s = {
    id: rid("s"), kind, x: Math.round(c.x - w / 2), y: Math.round(c.y - h / 2), w, h,
    fill: "#ffffff", stroke: isCont ? "#94a3b8" : "#334155",
  };
  if (isTable) { s.title = "Group"; s.rows = [{ t: "" }]; }
  else if (isDb) { s.title = "table"; s.headerColor = "#475569"; s.rows = [{ t: "" }]; }
  else if (isCont) s.title = "Container";
  else s.text = kind === "text" ? "Text" : "";
  if (isCont) mmap.doc.shapes.unshift(s);   // containers sit behind what they'll hold
  else mmap.doc.shapes.push(s);
  recordHistory(pre);
  selectShape(s.id);
  scheduleMapSave();
  if (isTable) editTableCell(s, "header");
  else if (isDb) editDbCell(s, "header");
  else if (isCont) editContainerTitle(s);
  else editText(s);
}
function addConnector(a, b) {
  // avoid an exact duplicate between the same two shape ports
  if (a.shape != null && b.shape != null && mmap.doc.connectors.some((c) =>
    c.a && c.b && c.a.shape === a.shape && c.a.side === a.side && c.b.shape === b.shape && c.b.side === b.side)) return;
  const pre = cloneDoc();
  const nc = { id: rid("c"), a, b, waypoints: [], routing: arrowStyle.routing || "curved", start: arrowStyle.start, end: arrowStyle.end, dash: arrowStyle.dash, head: arrowStyle.head || 7 };
  mmap.doc.connectors.push(nc);
  recordHistory(pre);
  selectConn(nc.id);
  scheduleMapSave();
}
function deleteShape(id) {
  const pre = cloneDoc();
  mmap.doc.shapes = mmap.doc.shapes.filter((s) => s.id !== id);
  mmap.doc.connectors = mmap.doc.connectors.filter((c) => !(c.a && c.a.shape === id) && !(c.b && c.b.shape === id));
  selShapes.delete(id);
  recordHistory(pre);
  renderDiagram(); scheduleMapSave();
}
function deleteConn(id) {
  const pre = cloneDoc();
  mmap.doc.connectors = mmap.doc.connectors.filter((c) => c.id !== id);
  selConns.delete(id);
  recordHistory(pre);
  renderDiagram(); scheduleMapSave();
}
function deleteSelection(ev) {
  if (!selCount()) return;
  const ids = new Set(selShapes);
  const nested = mmap.doc.shapes.filter((s) => ids.has(s.id) && s.nested).map((s) => s.nested);
  if (nested.length) {       // deleting shape(s) that link to child diagrams/HTML → ask about the files
    const x = ev && ev.clientX != null ? ev.clientX : window.innerWidth / 2;
    const y = ev && ev.clientY != null ? ev.clientY : window.innerHeight / 2;
    const s = nested.length > 1 ? "s" : "";
    showMenu(x, y, [
      { label: `Delete, keep nested file${s}`, action: () => performDelete(ids, []) },
      { label: `Delete, remove nested file${s}`, danger: true, action: () => performDelete(ids, nested) },
    ]);
    return;
  }
  performDelete(ids, []);
}
async function performDelete(ids, pathsToDelete) {
  const pre = cloneDoc();
  mmap.doc.shapes = mmap.doc.shapes.filter((s) => !ids.has(s.id));
  mmap.doc.connectors = mmap.doc.connectors.filter(
    (c) => !selConns.has(c.id) && !(c.a && ids.has(c.a.shape)) && !(c.b && ids.has(c.b.shape)));
  clearSel();
  recordHistory(pre);
  renderDiagram(); scheduleMapSave();
  if (pathsToDelete.length) {
    const open = $("#nestFrame").dataset.path;
    if (open && pathsToDelete.includes(open)) closeNestPanel();
    const trashIds = [];
    for (const p of pathsToDelete) {
      const r = await fetch("/api/note?path=" + encodeURIComponent(p), { method: "DELETE" }).then((r) => r.json()).catch(() => null);
      if (r && r.trashId) trashIds.push(r.trashId);
    }
    await loadLibrary();      // drop the removed child(ren) from the tree + link lists
    undoDeleteToast(`Deleted ${trashIds.length} nested file${trashIds.length === 1 ? "" : "s"} · the shape too (⌘Z to undo the shape)`, trashIds);
  }
}

/* ---- copy / paste / duplicate ---- */
let clipboard = null, pasteStep = 0;
// Collect the selection (shapes + their internal/selected connectors) as deep clones.
function collectSelection() {
  const ids = new Set(selShapes);
  const shapes = mmap.doc.shapes.filter((s) => ids.has(s.id)).map(clone);
  const anchoredOk = (ep) => !ep || ep.shape == null || ids.has(ep.shape);
  const conns = mmap.doc.connectors.filter((c) => {
    const bothEndsCopied = c.a && c.b && ids.has(c.a.shape) && ids.has(c.b.shape);
    return (selConns.has(c.id) || bothEndsCopied) && anchoredOk(c.a) && anchoredOk(c.b);
  }).map(clone);
  return { shapes, conns };
}
// Insert clones of `data` offset by (dx,dy), remapping shape ids, and select the copies.
function pasteClones(data, dx, dy) {
  if (!data || (!data.shapes.length && !data.conns.length)) return;
  const pre = cloneDoc();
  const idMap = {};
  const newShapes = data.shapes.map((s) => { const n = clone(s); n.id = rid("s"); n.x = s.x + dx; n.y = s.y + dy; idMap[s.id] = n.id; return n; });
  const remap = (ep) => !ep ? ep : (ep.shape != null ? { ...ep, shape: idMap[ep.shape] || ep.shape } : { x: ep.x + dx, y: ep.y + dy });
  const newConns = data.conns.map((c) => {
    const n = clone(c); n.id = rid("c"); n.a = remap(n.a); n.b = remap(n.b);
    n.waypoints = (n.waypoints || []).map((w) => ({ x: w.x + dx, y: w.y + dy }));
    return n;
  });
  mmap.doc.shapes.push(...newShapes);
  mmap.doc.connectors.push(...newConns);
  clearSel();
  newShapes.forEach((s) => selShapes.add(s.id));
  newConns.forEach((c) => selConns.add(c.id));
  recordHistory(pre);
  renderDiagram(); scheduleMapSave();
}
function copySelection() { const d = collectSelection(); if (d.shapes.length || d.conns.length) { clipboard = d; pasteStep = 0; } }
function pasteClipboard() { if (clipboard) { pasteStep += 1; pasteClones(clipboard, 24 * pasteStep, 24 * pasteStep); } }
function duplicateSelection() { pasteClones(collectSelection(), 24, 24); }

/* ---- keyboard nudge (coalesced into one undo entry) ---- */
function nudge(dx, dy) {
  if (!selCount()) return;
  if (!nudgePre) nudgePre = cloneDoc();
  for (const id of selShapes) { const s = shapeById(id); if (s) { s.x += dx; s.y += dy; } }
  for (const id of selConns) {
    const c = mmap.doc.connectors.find((x) => x.id === id); if (!c) continue;
    for (const ep of [c.a, c.b]) if (ep && ep.shape == null && typeof ep.x === "number") { ep.x += dx; ep.y += dy; }
    (c.waypoints || []).forEach((w) => { w.x += dx; w.y += dy; });
  }
  renderDiagram(); scheduleMapSave();
  clearTimeout(nudgeTimer); nudgeTimer = setTimeout(flushNudge, 500);
}

/* ---- zoom + pan ---- */
let zoom = 1;
const ZOOM_MIN = 0.2, ZOOM_MAX = 4;
let spaceHeld = false;
function updateZoomLabel() { const el = $("#zoomLabel"); if (el) el.textContent = Math.round(zoom * 100) + "%"; }
function applyZoom(nz, cx, cy) {
  nz = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, nz));
  const wrap = $("#mapCanvasWrap"), svg = $("#diagram");
  const wrapR = wrap.getBoundingClientRect();
  if (cx == null) { cx = wrapR.left + wrap.clientWidth / 2; cy = wrapR.top + wrap.clientHeight / 2; }
  const svgR = svg.getBoundingClientRect();
  const mx = (cx - svgR.left) / zoom, my = (cy - svgR.top) / zoom;   // model point under cursor (old zoom)
  zoom = nz;
  svg.setAttribute("width", 2400 * zoom);
  svg.setAttribute("height", 1600 * zoom);
  svg.style.backgroundSize = (26 * zoom) + "px " + (26 * zoom) + "px";
  wrap.scrollLeft = mx * zoom - (cx - wrapR.left);   // keep that model point under the cursor
  wrap.scrollTop  = my * zoom - (cy - wrapR.top);
  updateZoomLabel();
}
function fitToContent(align = "center") {
  const wrap = $("#mapCanvasWrap"), svg = $("#diagram"), ss = mmap.doc.shapes;
  if (!ss.length) { applyZoom(1); wrap.scrollLeft = wrap.scrollTop = 0; return; }
  let L = Infinity, T = Infinity, R = -Infinity, B = -Infinity;
  for (const s of ss) { L = Math.min(L, s.x); T = Math.min(T, s.y); R = Math.max(R, s.x + s.w); B = Math.max(B, s.y + s.h); }
  for (const c of mmap.doc.connectors) {
    for (const p of [c.a, c.b, ...(c.waypoints || [])]) {
      if (p && p.x != null) { L = Math.min(L, p.x); T = Math.min(T, p.y); R = Math.max(R, p.x); B = Math.max(B, p.y); }
    }
  }
  const pad = 60, bw = (R - L) + pad * 2, bh = (B - T) + pad * 2;
  zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.min(wrap.clientWidth / bw, wrap.clientHeight / bh)));
  svg.setAttribute("width", 2400 * zoom); svg.setAttribute("height", 1600 * zoom);
  svg.style.backgroundSize = (26 * zoom) + "px " + (26 * zoom) + "px";
  updateZoomLabel();
  // "center": bbox centred in the viewport (editor). "topleft": bbox pinned to the top-left —
  // used for card thumbnails so tall/narrow content fills from the left instead of appearing
  // shifted right (it was centred, leaving a big left margin that the clipped thumb showed).
  if (align === "topleft") {
    wrap.scrollLeft = (L - pad) * zoom;
    wrap.scrollTop  = (T - pad) * zoom;
  } else {
    wrap.scrollLeft = (L - pad) * zoom - (wrap.clientWidth - bw * zoom) / 2;
    wrap.scrollTop  = (T - pad) * zoom - (wrap.clientHeight - bh * zoom) / 2;
  }
}

/* ---- export: a standalone SVG / PNG of the current diagram ------------- */
// The on-canvas SVG is styled by app CSS; a downloaded file has none of it, so the
// classes used inside the diagram are re-declared here and inlined into the export.
const EXPORT_CSS = `
  text { font-family: -apple-system, "Segoe UI", sans-serif; }
  .shape-body { stroke-width: 1.5; }
  .shape-body.text { fill: transparent; stroke: none; }
  .shape-text { font-size: 13px; fill: #1f2430; white-space: pre; }
  .table-header { fill: #f1f5f9; }
  .table-hsep { stroke: #334155; stroke-width: 1; }
  .table-sep { stroke: #e2e8f0; stroke-width: 1; }
  .table-title { font-weight: 700; font-size: 13px; fill: #1f2430; }
  .table-row-text { font-size: 12.5px; fill: #334155; }
  .dbtable-title { font-weight: 700; font-size: 13px; fill: #fff; }
  .dbtable-field { font-weight: 600; font-size: 12.5px; fill: #1f2430; }
  .dbtable-annot { font-size: 12px; fill: #64748b; }
  .container-bar { fill: rgba(100,116,139,.09); }
  .container-sep { stroke: rgba(100,116,139,.35); stroke-width: 1; }
  .container-title { font-weight: 600; font-size: 12.5px; fill: #475569; }
  .conn { stroke: #64748b; stroke-width: 2; fill: none; }
  .conn-label-bg { fill: #fff; stroke: #e2ded6; stroke-width: 1; }
  .conn-label { font-weight: 600; font-size: 12px; fill: #3f4653; }
  .cyl-rim { fill: none; }
`;
function exportBBox() {
  let L = Infinity, T = Infinity, R = -Infinity, B = -Infinity;
  const take = (x, y) => { L = Math.min(L, x); T = Math.min(T, y); R = Math.max(R, x); B = Math.max(B, y); };
  for (const s of mmap.doc.shapes) { take(s.x, s.y); take(s.x + s.w, s.y + s.h); }
  for (const c of mmap.doc.connectors) {
    const pts = connPoints(c);
    if (pts) for (const p of pts) take(p.x, p.y);
  }
  if (L === Infinity) return null;
  const pad = 40;
  return { x: L - pad, y: T - pad, w: (R - L) + pad * 2, h: (B - T) + pad * 2 };
}
function buildExportSvg() {
  const bb = exportBBox();
  if (!bb) return null;
  const clone = $("#diagram").cloneNode(true);
  // Strip editor chrome: handles, hit areas, selection styling, in-app badges.
  clone.querySelectorAll(".handle, .cdot, .seg-add, .wp-handle, .ep-handle, .marquee, .lasso, .smart-guide, .row-ctrls, .table-btn, .conn-hit, .nest-badge, .info-dot")
    .forEach((n) => n.remove());
  clone.querySelectorAll(".selected").forEach((n) => n.classList.remove("selected"));
  clone.removeAttribute("style"); clone.removeAttribute("class"); clone.removeAttribute("id");
  clone.setAttribute("xmlns", SVGNS);
  clone.setAttribute("viewBox", `${bb.x} ${bb.y} ${bb.w} ${bb.h}`);
  clone.setAttribute("width", bb.w);
  clone.setAttribute("height", bb.h);
  const style = document.createElementNS(SVGNS, "style");
  style.textContent = EXPORT_CSS;
  const bg = svgEl("rect", { x: bb.x, y: bb.y, width: bb.w, height: bb.h, fill: "#ffffff" });
  clone.insertBefore(bg, clone.firstChild);
  clone.insertBefore(style, clone.firstChild);
  return { svg: new XMLSerializer().serializeToString(clone), w: bb.w, h: bb.h };
}
function downloadBlob(name, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}
const exportFileStem = () =>
  (mmap.doc.title || baseName(mmap.path).replace(/\.mmap$/i, "")).replace(/[/\\:]/g, "_");
function exportSvgFile() {
  const built = buildExportSvg();
  if (!built) return void uiAlert("Nothing to export — the canvas is empty.");
  downloadBlob(exportFileStem() + ".svg", new Blob([built.svg], { type: "image/svg+xml" }));
}
function exportPngFile(scale = 2) {
  const built = buildExportSvg();
  if (!built) return void uiAlert("Nothing to export — the canvas is empty.");
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(built.w * scale);
    canvas.height = Math.round(built.h * scale);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    canvas.toBlob((blob) => { if (blob) downloadBlob(exportFileStem() + ".png", blob); }, "image/png");
  };
  img.onerror = () => uiAlert("PNG export failed — try SVG instead.");
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(built.svg);
}

let lassoMode = false;   // empty-canvas drag draws a freeform selection loop

/* ---- snap to grid + alignment guides (while dragging shapes) ---- */
let gridSnap = false;
const GRID = 10, SNAP_T = 6;
// Given the drag delta, return an adjusted delta (grid-snapped or aligned to neighbours)
// plus any guide lines to draw. `orig` is the id→{x,y} map captured at drag start.
function dragSnap(orig, dx, dy) {
  if (gridSnap) {
    const o = orig.values().next().value;
    if (o) { dx = Math.round((o.x + dx) / GRID) * GRID - o.x; dy = Math.round((o.y + dy) / GRID) * GRID - o.y; }
    return { dx, dy, guides: [] };
  }
  // Not a snap target: anything moving in this drag (selection + container members).
  const statics = mmap.doc.shapes.filter((s) => !orig.has(s.id) && !selShapes.has(s.id));
  let L = Infinity, T = Infinity, R = -Infinity, B = -Infinity;
  for (const [id, o] of orig) { const s = shapeById(id); if (!s) continue; L = Math.min(L, o.x); T = Math.min(T, o.y); R = Math.max(R, o.x + s.w); B = Math.max(B, o.y + s.h); }
  L += dx; R += dx; T += dy; B += dy;
  const vMarks = [L, (L + R) / 2, R], hMarks = [T, (T + B) / 2, B];
  let bx = null, by = null;
  for (const st of statics) {
    for (const t of [st.x, st.x + st.w / 2, st.x + st.w]) for (const m of vMarks) { const d = t - m; if (Math.abs(d) <= SNAP_T && (!bx || Math.abs(d) < Math.abs(bx.d))) bx = { d, x: t, st }; }
    for (const t of [st.y, st.y + st.h / 2, st.y + st.h]) for (const m of hMarks) { const d = t - m; if (Math.abs(d) <= SNAP_T && (!by || Math.abs(d) < Math.abs(by.d))) by = { d, y: t, st }; }
  }
  const guides = [];
  if (bx) { dx += bx.d; guides.push({ x1: bx.x, y1: Math.min(T, bx.st.y), x2: bx.x, y2: Math.max(B, bx.st.y + bx.st.h) }); }
  if (by) { dy += by.d; guides.push({ x1: Math.min(L, by.st.x), y1: by.y, x2: Math.max(R, by.st.x + by.st.w), y2: by.y }); }
  return { dx, dy, guides };
}
function drawGuides(guides) {
  const svg = $("#diagram");
  for (const g of guides) svg.append(svgEl("line", { x1: g.x1, y1: g.y1, x2: g.x2, y2: g.y2, class: "smart-guide" }));
}

/* ---- z-order / align / distribute ---- */
function reorderSelected(toFront) {
  if (!selShapes.size) return;
  const pre = cloneDoc();
  const sel = mmap.doc.shapes.filter((s) => selShapes.has(s.id));
  const rest = mmap.doc.shapes.filter((s) => !selShapes.has(s.id));
  mmap.doc.shapes = toFront ? [...rest, ...sel] : [...sel, ...rest];
  recordHistory(pre); renderDiagram(); scheduleMapSave();
}
const bringToFront = () => reorderSelected(true);
const sendToBack = () => reorderSelected(false);
function alignShapes(kind) {
  const ss = mmap.doc.shapes.filter((s) => selShapes.has(s.id));
  if (ss.length < 2) return;
  const pre = cloneDoc();
  const L = Math.min(...ss.map((s) => s.x)), R = Math.max(...ss.map((s) => s.x + s.w));
  const T = Math.min(...ss.map((s) => s.y)), B = Math.max(...ss.map((s) => s.y + s.h));
  const cx = (L + R) / 2, cy = (T + B) / 2;
  for (const s of ss) {
    if (kind === "left") s.x = L;
    else if (kind === "right") s.x = R - s.w;
    else if (kind === "cx") s.x = Math.round(cx - s.w / 2);
    else if (kind === "top") s.y = T;
    else if (kind === "bottom") s.y = B - s.h;
    else if (kind === "cy") s.y = Math.round(cy - s.h / 2);
  }
  recordHistory(pre); renderDiagram(); scheduleMapSave();
}
function distributeShapes(axis) {
  const ss = mmap.doc.shapes.filter((s) => selShapes.has(s.id));
  if (ss.length < 3) return;
  const pre = cloneDoc();
  const k = axis === "h" ? "x" : "y", dim = axis === "h" ? "w" : "h";
  ss.sort((a, b) => a[k] - b[k]);
  const first = ss[0], last = ss[ss.length - 1];
  const total = ss.reduce((a, s) => a + s[dim], 0);
  const gap = ((last[k] + last[dim]) - first[k] - total) / (ss.length - 1);
  let cur = first[k];
  for (const s of ss) { s[k] = Math.round(cur); cur += s[dim] + gap; }
  recordHistory(pre); renderDiagram(); scheduleMapSave();
}

/* ---- persistence ---- */
function scheduleMapSave() {
  if (mmap && mmap.loadFailed) return;   // never overwrite a file we failed to read
  $("#mapStatus").textContent = "Saving…";
  clearTimeout(mapSaveTimer);
  mapSaveTimer = setTimeout(saveMap, 400);
}
async function saveMap() {
  if (!mmap || mmap.loadFailed) return;
  try {
    const res = await fetch("/api/mindmap/save", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: mmap.path, data: mmap.doc }),
    });
    const out = await res.json().catch(() => null);
    if (!res.ok || !out || out.error) throw new Error((out && out.error) || "HTTP " + res.status);
    $("#mapStatus").textContent = "Saved ✓";
    persistHistory();   // keep the stored undo/redo stacks in step with the file
  } catch (err) {
    $("#mapStatus").textContent = "⚠ Save failed";   // don't lie with "Saved ✓", don't block closing
  }
}

async function newMindmap() {
  const name = await uiPrompt(`New diagram in “${state.current || "All notes"}”:`, "Untitled diagram");
  if (name == null || !name.trim()) return;
  const res = await fetch("/api/mindmap", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder: state.current, name: name.trim() }),
  }).then((r) => r.json());
  if (res.error) return void uiAlert(res.error);
  await loadLibrary();
  render();
  const item = state.notes.find((n) => n.path === res.path);
  if (item) openMindmap(item);
}

async function renameMindmap(item) {
  const name = await uiPrompt("Rename diagram:", item.title);
  if (name == null || !name.trim()) return;
  const res = await fetch("/api/rename", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "mindmap", path: item.path, name: name.trim() }),
  }).then((r) => r.json());
  if (res.error) return void uiAlert(res.error);
  await loadLibrary();
  state.q ? runSearch() : render();
}

/* ----------------------------- misc ------------------------------------- */
function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function wireSegments() {
  $("#modeSeg").querySelectorAll("button").forEach((b) => {
    b.onclick = () => {
      state.mode = b.dataset.mode;
      $("#modeSeg").querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
      if (state.q) runSearch();
    };
  });
  $("#scopeSeg").querySelectorAll("button").forEach((b) => {
    b.onclick = () => {
      state.scope = b.dataset.scope;
      $("#scopeSeg").querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
      if (state.q) runSearch();
    };
  });
}

function wireDragDrop() {
  const mask = $("#dropmask");
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
  const show = (e) => { if (hasFiles(e)) { e.preventDefault(); mask.hidden = false; } };
  window.addEventListener("dragenter", show);
  window.addEventListener("dragover", show);
  window.addEventListener("dragleave", (e) => { if (e.relatedTarget === null) mask.hidden = true; });
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    mask.hidden = true;
    if (e.dataTransfer.files && e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files);
  });
}

function init() {
  $("#search").addEventListener("input", onSearchInput);
  $("#addBtn").onclick = () => $("#fileInput").click();
  $("#fileInput").onchange = (e) => { uploadFiles(e.target.files); e.target.value = ""; };
  $("#newFolderBtn").onclick = newFolder;
  $("#newMapBtn").onclick = newMindmap;
  $("#trashBtn").onclick = () => openTrashView();
  $("#viewerBack").onclick = closeViewer;
  $("#viewerDelete").onclick = deleteViewing;
  $("#mapBack").onclick = closeMindmap;
  $("#mapUndo").onclick = undo;
  $("#mapRedo").onclick = redo;
  $("#mapDelete").onclick = async (ev) => {
    if (!selCount()) return;
    // Nested shapes already prompt (keep/remove the file); plain deletes get a yes/no first.
    const hasNested = [...selShapes].some((id) => { const s = shapeById(id); return s && s.nested; });
    if (!hasNested && !(await uiConfirm(`Delete ${selCount() > 1 ? selCount() + " items" : "this item"}?`, { okLabel: "Delete", danger: true }))) return;
    deleteSelection(ev);
  };
  const wireTab = (tab, listId) => {
    tab.onclick = () => { const l = $(listId); l.hidden = !l.hidden; tab.classList.toggle("collapsed", l.hidden); };
  };
  wireTab($("#shapesTab"), "#shapesList");
  wireTab($("#arrowsTab"), "#arrowsList");
  buildShapesPanel();
  buildArrowsPanel();
  const shapesPanel = $("#shapesPanel"), resizer = $("#shapesResizer");
  const SHAPES_MIN = 240, SHAPES_MAX = 600;
  const clampW = (w) => Math.max(SHAPES_MIN, Math.min(SHAPES_MAX, w));
  try { const w = parseInt(localStorage.getItem("htmlorg.shapesWidth"), 10); if (w) shapesPanel.style.width = clampW(w) + "px"; } catch {}
  resizer.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    resizer.classList.add("dragging");
    const startX = e.clientX, startW = shapesPanel.getBoundingClientRect().width;
    const move = (ev) => { shapesPanel.style.width = clampW(startW + ev.clientX - startX) + "px"; };
    const up = () => {
      resizer.classList.remove("dragging");
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      try { localStorage.setItem("htmlorg.shapesWidth", parseInt(shapesPanel.style.width, 10)); } catch {}
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  });
  $("#fillColor").oninput = (e) => {
    if (!selShapes.size) return;
    if (!colorPre) colorPre = cloneDoc();   // one history entry per picker session, not per tick
    for (const id of selShapes) { const s = shapeById(id); if (s) { if (s.kind === "dbtable") s.headerColor = e.target.value; else s.fill = e.target.value; } }
    renderDiagram(); scheduleMapSave();
  };
  $("#fillColor").onchange = () => { if (colorPre) { recordHistory(colorPre); colorPre = null; } };
  // Text formatting — apply to every selected shape with one undo step.
  const styleSelection = (mut) => {
    if (!selShapes.size) return;
    const pre = cloneDoc();
    for (const id of selShapes) { const s = shapeById(id); if (s) mut(s); }
    recordHistory(pre); renderDiagram(); scheduleMapSave();
  };
  const toggleWhole = (flag) => (s) => {
    const all = richLines(s).flat().filter((r) => r.t.trim()).every((r) => r[flag]);
    styleAllRuns(s, (r) => { if (all) delete r[flag]; else r[flag] = 1; });
  };
  // Whole-shape appliers — used by the toolbar here, and by the nested editor when the main
  // toolbar is used while the nested panel is the active target (the change is routed over
  // postMessage, same as adding a shape). This is what makes e.g. "To Left" work on a nested box.
  const applyFontFamily = (v) => styleSelection((s) => { s.fontFamily = v; });
  const applyFontSize = (v) => styleSelection((s) => { s.fontSize = v; if (Array.isArray(s.rich)) for (const ln of s.rich) for (const r of ln) delete r.s; });
  const applyColorAll = (v) => styleSelection((s) => styleAllRuns(s, (r) => { r.c = v; }));
  const applyBIU = (flag) => styleSelection(toggleWhole(flag));
  const applyLayout = (v) => {
    styleSelection((s) => {
      if (v === "bullet") { s.bullet = true; delete s.numbered; s.align = "left"; }
      else if (v === "numbered") { s.numbered = true; delete s.bullet; s.align = "left"; }
      else { delete s.bullet; delete s.numbered; s.align = v; }
    });
    // The live editor overlay sits on top of the shape while editing — realign it too, otherwise
    // the model/SVG change is hidden behind an overlay that's still centred ("I picked To Left but
    // it stays centred"). The overlay losing its text highlight here is just normal blur.
    if (richEditing()) $("#richEditor").style.textAlign = (v === "bullet" || v === "numbered" || v === "left") ? "left" : (v === "right" ? "right" : "center");
  };
  // Toggle a dotted outline on every selected shape (dotted ⇄ solid), based on whether they're all dotted.
  const applyDash = () => {
    const sels = [...selShapes].map(shapeById).filter(Boolean);
    const allDotted = sels.length > 0 && sels.every((s) => s.dash === "dotted");
    styleSelection((s) => { if (allDotted) delete s.dash; else s.dash = "dotted"; });
  };
  applyNestFmt = (op, value) => ({ font: applyFontFamily, size: applyFontSize, color: applyColorAll, biu: applyBIU, layout: applyLayout, dash: applyDash }[op] || (() => {}))(value);
  $("#dashBtn").onclick = () => {
    if (targetingNest()) { sendToNest({ t: "fmt", op: "dash" }); return; }
    applyDash();
  };

  $("#fontFamily").onchange = (e) => {
    if (targetingNest()) { sendToNest({ t: "fmt", op: "font", value: e.target.value }); return; }
    applyFontFamily(e.target.value);
    if (richEditing()) $("#richEditor").style.fontFamily = FONT_STACKS[e.target.value] || FONT_STACKS.sans;
  };
  // Capture the editor's selection before focus moves to a toolbar control (shared with colour).
  let savedRange = null;
  const saveEditorRange = () => {
    if (richEditing()) { const sel = window.getSelection(); savedRange = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null; }
  };
  // Font size: inside the editor → size just the selected text (per-run); otherwise whole shape.
  $("#fontSize").addEventListener("mousedown", saveEditorRange);
  $("#fontSize").onchange = (e) => {
    const v = Math.max(8, Math.min(96, parseInt(e.target.value, 10) || 13));
    e.target.value = v;
    if (targetingNest()) { sendToNest({ t: "fmt", op: "size", value: v }); return; }
    if (richEditing()) {
      const ed = $("#richEditor"); ed.focus();
      const sel = window.getSelection();
      // With a real selection, size just that text; with only a caret (nothing selected),
      // size the whole box — otherwise the change silently applies to nothing.
      if (savedRange && !savedRange.collapsed) { sel.removeAllRanges(); sel.addRange(savedRange); }
      else { const r = document.createRange(); r.selectNodeContents(ed); sel.removeAllRanges(); sel.addRange(r); }
      savedRange = null;
      document.execCommand("fontSize", false, "7");           // wrap the selection, then rewrite to px
      for (const f of ed.querySelectorAll('font[size="7"]')) {
        const span = document.createElement("span");
        span.style.fontSize = v + "px";
        while (f.firstChild) span.appendChild(f.firstChild);
        for (const inner of span.querySelectorAll("*")) if (inner.style) inner.style.fontSize = "";   // new size wins
        f.replaceWith(span);
      }
      if (ed.oninput) ed.oninput();                            // reparse runs → re-render
      return;
    }
    // Whole shape: set its base size and drop any per-run overrides so it changes uniformly.
    styleSelection((s) => { s.fontSize = v; if (Array.isArray(s.rich)) for (const ln of s.rich) for (const r of ln) delete r.s; });
  };
  // B/I/U: inside the editor → style the selection; otherwise → whole shape. The mousedown
  // preventDefault keeps the editor focused (and its selection) when the button is clicked.
  const wireFmt = (id, cmd, flag) => {
    const b = $("#" + id);
    b.addEventListener("mousedown", (e) => { if (richEditing()) e.preventDefault(); });
    b.onclick = () => {
      if (targetingNest()) { sendToNest({ t: "fmt", op: "biu", value: flag }); return; }
      if (richEditing()) { $("#richEditor").focus(); document.execCommand(cmd); } else applyBIU(flag);
    };
  };
  wireFmt("boldBtn", "bold", "b"); wireFmt("italicBtn", "italic", "i"); wireFmt("underlineBtn", "underline", "u");
  // Layout: Left/Center/Right alignment, or a bullet / numbered list (render-only prefix per line).
  $("#textLayout").onchange = (e) => {
    if (targetingNest()) { sendToNest({ t: "fmt", op: "layout", value: e.target.value }); return; }
    applyLayout(e.target.value);
  };
  $("#textColor").addEventListener("mousedown", saveEditorRange);
  $("#textColor").oninput = (e) => {
    if (targetingNest()) { sendToNest({ t: "fmt", op: "color", value: e.target.value }); return; }
    if (richEditing()) return;              // rich: applied on change (below)
    if (!selShapes.size) return;
    if (!colorPre) colorPre = cloneDoc();   // batch the picker session into one undo step
    for (const id of selShapes) { const s = shapeById(id); if (s) styleAllRuns(s, (r) => { r.c = e.target.value; }); }
    renderDiagram(); scheduleMapSave();
  };
  $("#textColor").onchange = (e) => {
    if (targetingNest()) return;
    if (richEditing()) {                    // colour the editor's selection, then stay editing
      const ed = $("#richEditor"); ed.focus();
      if (savedRange) { const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(savedRange); savedRange = null; }
      document.execCommand("foreColor", false, e.target.value);
      return;
    }
    if (colorPre) { recordHistory(colorPre); colorPre = null; }
  };
  $("#lineStyle").onchange = (e) => {
    const r = e.target.value;
    arrowStyle.routing = r;                 // becomes the default for new arrows
    if (!mmap) return;
    const targets = mmap.doc.connectors.filter((c) => selConns.has(c.id));
    if (targets.length) {                   // ...and retargets any selected arrows
      const pre = cloneDoc();
      for (const c of targets) c.routing = r;
      recordHistory(pre); renderDiagram(); scheduleMapSave();
    }
  };
  $("#gridSnap").onclick = () => { gridSnap = !gridSnap; $("#gridSnap").classList.toggle("active", gridSnap); };
  $("#lassoBtn").onclick = () => { lassoMode = !lassoMode; $("#lassoBtn").classList.toggle("active", lassoMode); };
  $("#mapTitle").title = "Double-click to rename";
  $("#mapTitle").addEventListener("dblclick", renameTitleInline);
  $("#zoomOut").onclick = () => applyZoom(zoom / 1.2);
  $("#zoomIn").onclick = () => applyZoom(zoom * 1.2);
  $("#zoomFit").onclick = fitToContent;
  $("#exportBtn").onclick = (e) => {
    if (!mmap) return;
    const r = e.currentTarget.getBoundingClientRect();
    showMenu(r.left, r.bottom + 4, [
      { label: "PNG (2×)", action: () => exportPngFile(2) },
      { label: "SVG", action: () => exportSvgFile() },
    ]);
  };
  // ⌘-scroll / trackpad pinch → zoom toward the cursor; plain scroll stays normal pan.
  $("#mapCanvasWrap").addEventListener("wheel", (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    applyZoom(zoom * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
  }, { passive: false });
  // Space-drag / middle-drag pan — capture phase + stopPropagation so it beats shape/marquee handlers.
  $("#mapCanvasWrap").addEventListener("pointerdown", (e) => {
    if (!(spaceHeld || e.button === 1)) return;
    e.preventDefault(); e.stopPropagation();
    const wrap = $("#mapCanvasWrap");
    const sx = e.clientX, sy = e.clientY, sl = wrap.scrollLeft, st = wrap.scrollTop;
    const mv = (ev) => { wrap.scrollLeft = sl - (ev.clientX - sx); wrap.scrollTop = st - (ev.clientY - sy); };
    const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  }, true);
  document.addEventListener("keyup", (e) => {
    if (e.code === "Space") { spaceHeld = false; $("#mapCanvasWrap").style.cursor = ""; }
  });
  $("#alignMenu").onchange = (e) => {
    const v = e.target.value; e.target.value = "";
    if (v === "dist-h") distributeShapes("h");
    else if (v === "dist-v") distributeShapes("v");
    else if (v) alignShapes(v);
  };
  // Empty-canvas press → rubber-band marquee, or a freeform lasso in lasso mode
  // (⌘/shift keeps the current selection).
  $("#diagram").addEventListener("pointerdown", (e) => {
    if (e.target.id !== "diagram" || e.button !== 0) return;
    if (!additive(e)) clearSel();
    renderDiagram();
    const start = svgPoint(e);
    if (lassoMode) {
      const pts = [start];
      const path = svgEl("path", { class: "lasso", d: `M ${start.x} ${start.y}` });
      $("#diagram").append(path);
      let moved = false;
      const move = (ev) => {
        const p = svgPoint(ev), last = pts[pts.length - 1];
        if (Math.abs(p.x - last.x) + Math.abs(p.y - last.y) < 3) return;   // sample the stroke
        pts.push(p);
        if (pts.length > 2) moved = true;
        path.setAttribute("d", "M " + pts.map((q) => q.x + " " + q.y).join(" L ") + " Z");
      };
      const up = () => {
        window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
        path.remove();
        moved ? lassoSelect(pts) : renderDiagram();
      };
      window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
      return;
    }
    const rect = svgEl("rect", { x: start.x, y: start.y, width: 0, height: 0, class: "marquee" });
    $("#diagram").append(rect);
    let moved = false, box = { x: start.x, y: start.y, w: 0, h: 0 };
    const move = (ev) => {
      const p = svgPoint(ev);
      box = { x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) };
      if (box.w > 2 || box.h > 2) moved = true;
      rect.setAttribute("x", box.x); rect.setAttribute("y", box.y);
      rect.setAttribute("width", box.w); rect.setAttribute("height", box.h);
    };
    const up = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      rect.remove();
      moved ? marqueeSelect(box.x, box.y, box.w, box.h) : renderDiagram();
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  });
  document.addEventListener("keydown", (e) => {
    // A modal dialog owns the keyboard: without this, Delete/arrows/⌘Z still reach the
    // canvas and mutate the diagram behind the open confirm/prompt.
    if (document.querySelector(".modal-mask")) return;
    const inEditor = !$("#mapEditor").hidden;
    const typing = /^(input|textarea)$/i.test(e.target.tagName || "");
    if (inEditor && !typing && e.code === "Space") {
      e.preventDefault(); spaceHeld = true; $("#mapCanvasWrap").style.cursor = "grab"; return;
    }
    if (inEditor && !typing && (e.metaKey || e.ctrlKey) && (e.key === "=" || e.key === "+")) {
      e.preventDefault(); applyZoom(zoom * 1.2); return;
    }
    if (inEditor && !typing && (e.metaKey || e.ctrlKey) && e.key === "-") {
      e.preventDefault(); applyZoom(zoom / 1.2); return;
    }
    if (inEditor && !typing && (e.metaKey || e.ctrlKey) && e.key === "0") {
      e.preventDefault(); applyZoom(1); return;
    }
    if (inEditor && !typing && (e.metaKey || e.ctrlKey) && (e.key === "z" || e.key === "Z")) {
      e.preventDefault(); e.shiftKey ? redo() : undo(); return;
    }
    if (inEditor && !typing && (e.metaKey || e.ctrlKey) && (e.key === "y" || e.key === "Y")) {
      e.preventDefault(); redo(); return;
    }
    if (inEditor && !typing && (e.metaKey || e.ctrlKey) && (e.key === "a" || e.key === "A")) {
      e.preventDefault(); selectAll(); return;
    }
    if (inEditor && !typing && (e.metaKey || e.ctrlKey) && (e.key === "c" || e.key === "C")) {
      // only hijack ⌘C when shapes/arrows are selected — otherwise let the browser
      // copy whatever text the user selected (info bubble, toolbar, …)
      if (selCount()) { e.preventDefault(); copySelection(); }
      return;
    }
    if (inEditor && !typing && (e.metaKey || e.ctrlKey) && (e.key === "v" || e.key === "V")) {
      e.preventDefault(); pasteClipboard(); return;
    }
    if (inEditor && !typing && (e.metaKey || e.ctrlKey) && (e.key === "d" || e.key === "D")) {
      e.preventDefault(); duplicateSelection(); return;
    }
    if (inEditor && !typing && (e.metaKey || e.ctrlKey) && (e.key === "]" || e.key === "[")) {
      e.preventDefault(); e.key === "]" ? bringToFront() : sendToBack(); return;
    }
    if (inEditor && !typing && !e.metaKey && !e.ctrlKey && e.key.startsWith("Arrow") && selCount()) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const d = { ArrowUp: [0, -step], ArrowDown: [0, step], ArrowLeft: [-step, 0], ArrowRight: [step, 0] }[e.key];
      if (d) nudge(d[0], d[1]);
      return;
    }
    if (inEditor && !typing && e.key === "Enter" && !e.metaKey && !e.ctrlKey && selCount() === 1) {
      e.preventDefault();          // Enter edits the selected shape's text / connector's label
      if (selShapes.size === 1) {
        const s = shapeById([...selShapes][0]);
        if (!s) return;
        if (s.kind === "table") editTableCell(s, "header");
        else if (s.kind === "dbtable") editDbCell(s, "header");
        else if (s.kind === "container") editContainerTitle(s);
        else editText(s);
      } else {
        const c = mmap.doc.connectors.find((x) => selConns.has(x.id));
        if (c) editConnLabel(c);
      }
      return;
    }
    if (inEditor && !typing && (e.key === "Delete" || e.key === "Backspace") && selCount()) {
      e.preventDefault(); deleteSelection(); return;
    }
    if (e.key !== "Escape") return;
    if (inEditor && !$("#nestPanel").hidden) { closeNestPanel(); return; }
    if (inEditor) closeMindmap();
    else if (!$("#viewer").hidden) closeViewer();
    else if (state.trashItems) navigate(state.current);
  });
  $("#nestClose").onclick = closeNestPanel;
  $("#nestDelete").onclick = (e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); nestDeleteMenu(r.left, r.bottom + 4); };
  $("#nestOpenFull").onclick = () => {
    const p = $("#nestFrame").dataset.path;
    if (p) window.open(isMapPath(p) ? "/#map=" + encodeURIComponent(p) : noteUrl(p), "_blank");
  };
  // Drag the divider to resize the nested panel. Pointer capture (+ disabling the
  // iframe's pointer events) keeps move/up flowing even as the cursor crosses the
  // iframe — otherwise the iframe swallows them and the drag never ends.
  $("#nestResizer").addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const nr = $("#nestResizer"), np = $("#nestPanel"), body = $(".mapedit-body"), frame = $("#nestFrame");
    nr.classList.add("dragging");
    frame.style.pointerEvents = "none";
    try { nr.setPointerCapture(e.pointerId); } catch {}
    const move = (ev) => {
      const r = body.getBoundingClientRect();
      const w = Math.max(220, Math.min(r.width - 300, r.right - ev.clientX));
      np.style.flexBasis = w + "px";
    };
    const up = (ev) => {
      nr.classList.remove("dragging");
      frame.style.pointerEvents = "";
      try { nr.releasePointerCapture(ev.pointerId); } catch {}
      nr.removeEventListener("pointermove", move);
      nr.removeEventListener("pointerup", up);
      nr.removeEventListener("pointercancel", up);
    };
    nr.addEventListener("pointermove", move);
    nr.addEventListener("pointerup", up);
    nr.addEventListener("pointercancel", up);
  });
  // Clicking the main canvas makes it the palette target; the nested iframe reports
  // its own focus via postMessage. The palette (addShape/pickArrowType) follows this.
  $("#mapCanvasWrap").addEventListener("pointerdown", () => setActiveEditor("main"), true);
  window.addEventListener("message", (e) => {
    const d = e.data;
    if (!d || typeof d !== "object") return;
    if (d.t === "focus") setActiveEditor("nest");         // parent: nested iframe was clicked
    else if (d.t === "add") addShape(d.kind);             // iframe: parent forwarded a shape (click)
    else if (d.t === "dropShape") addShape(d.kind, modelFromClient(d.clientX, d.clientY));  // dropped onto us
    else if (d.t === "arrow") pickArrowType(d.arrow);     // iframe: parent forwarded an arrow style
    else if (d.t === "fmt" && applyNestFmt) applyNestFmt(d.op, d.value);  // parent forwarded a text-format change
  });
  wireSegments();
  wireDragDrop();

  // Thumbnail mode: #thumb=<path> renders one diagram chrome-free, fit-to-content and
  // non-interactive — this is what a diagram card's preview iframe loads.
  const tm = /[#&]thumb=([^&]+)/.exec(location.hash);
  if (tm) {
    PANEL_MODE = true;
    document.body.classList.add("panel-mode", "thumb-mode");
    loadLibrary().then(() => openMindmapByPath(decodeURIComponent(tm[1]))).then(() => setTimeout(() => fitToContent("topleft"), 80));
    return;
  }
  // Panel mode: #map=<path> boots straight into one diagram with browse chrome
  // hidden — this is what the nested-diagram iframe loads.
  const m = /[#&]map=([^&]+)/.exec(location.hash);
  if (m) {
    PANEL_MODE = true;
    document.body.classList.add("panel-mode");
    // Tell the parent window this nested editor is being used, so its palette targets us.
    $("#mapEditor").addEventListener("pointerdown", () => {
      try { if (parent !== window) parent.postMessage({ t: "focus" }, "*"); } catch {}
    }, true);
    loadLibrary().then(() => openMindmapByPath(decodeURIComponent(m[1])));
    return;
  }
  // Browser ←/→ restore the matching view; the URL (?map=/?note=/?folder=) is deep-linkable.
  window.addEventListener("popstate", (e) => { applyView(e.state || stateFromLocation()); });
  const initial = stateFromLocation();
  loadLibrary().then(() => {
    history.replaceState(initial, "", viewUrl(initial));
    applyView(initial);
  });
}

init();
