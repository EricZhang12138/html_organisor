# HTML Organiser

[![CI](https://github.com/EricZhang12138/html_organisor/actions/workflows/ci.yml/badge.svg)](https://github.com/EricZhang12138/html_organisor/actions/workflows/ci.yml)

A tiny local app to store and browse self-contained HTML notes. No dependencies —
Python standard library only.

## Run

```bash
python3 app.py
```

It opens `http://localhost:8787` in your browser. `Ctrl+C` to stop.

## How it works

- Your notes live in the **`library/`** folder next to `app.py`. The folder tree on
  disk *is* the organisation — nested folders, many notes per folder, one folder per
  note. No tags, no database.
- You can add notes two ways: **drag `.html` files** onto the window (they land in the
  folder you're viewing) / the **+ Add HTML** button, or just drop files into
  `library/` with Finder. The app always reflects what's on disk.

## Three item types

1. **HTML file** — a self-contained note, rendered in the viewer.
2. **Folder** — groups items; nests arbitrarily deep.
3. **Mind map** (`.mmap`) — a visual canvas of nodes. Each node links to a **file**
   (double-click → opens the note), a **folder** (double-click → jumps into it), or is
   a plain **label**. Drag nodes to move; drag the ◦ handle onto another node to
   connect; right-click to delete. Changes auto-save. Create one with **New mindmap**.

   Drawing helpers:
   - **Connector labels** — double-click any arrow (or press Enter with it selected)
     to put text on the line; the label rides the midpoint through reroutes.
   - **Drag-out create** — drag from a shape's ◦ handle onto empty canvas and pick
     the next shape from the menu; it lands there pre-connected, ready to type into.
   - **Containers** — a titled zone that moves everything inside it (shapes, loose
     arrow ends, bends) along with it. Grab the title band to move or select the
     zone — its body is click-through, so lines and marquee-selection inside the
     zone still work. Drop shapes in or out to change membership; double-click
     the band to retitle.
   - **Export** — the Export button downloads the diagram as a PNG (2×) or SVG.
   - Undo history is saved per diagram, so ⌘Z still works after closing and
     reopening a map (as long as the file wasn't changed elsewhere).

## Right-click actions

Right-click (Ctrl-click / two-finger) any note card, folder card, mind map, or sidebar
folder for **Rename / Delete**. Renaming a note edits its `<title>`; renaming a mind map
edits its title; renaming a folder renames the directory.

## Browsing & search

- **Sidebar** — the folder tree, with a nested-note count per folder.
- **Cards** — each note shows a live **thumbnail** (the real page, scaled down), its
  title, and a text snippet. Click to open the full-screen viewer.
- **Search** has two toggles:
  - **Title / Content** — match note titles only, or search the full text inside each note.
  - **This folder / Everywhere** — "This folder" searches the current folder *and everything nested under it*; "Everywhere" searches the whole library.

## Layout

```
html_organiser/
  app.py            # stdlib HTTP server + filesystem scan + search
  web/              # UI (index.html, style.css, app.js)
  library/          # ← your HTML notes live here, in nested folders
```

Set a different port with `PORT=9000 python3 app.py`.
Disable auto-opening the browser with `HTML_ORG_NO_OPEN=1 python3 app.py`.
Point at a different library folder with `HTML_ORG_LIBRARY=/path/to/lib python3 app.py`.

## Tests

```bash
python3 -m unittest discover -s tests        # backend (stdlib only)
cd tests-ui && npm install && npx playwright test   # UI (drives real Chrome)
```

Both run against throwaway temp libraries. CI (GitHub Actions) runs the backend
suite on Python 3.10 and 3.13, syntax-checks the frontend, and runs the
Playwright UI suite in headless Chrome.
