// Seed a fresh throwaway library before the web server starts.
const fs = require("fs");
const path = require("path");

module.exports = async () => {
  const lib = path.join(__dirname, ".tmp-library");
  fs.rmSync(lib, { recursive: true, force: true });
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, "note.html"),
    "<html><head><title>Seed note</title></head><body>hello seed</body></html>");
  fs.writeFileSync(path.join(lib, "seed.mmap"), JSON.stringify({
    type: "mindmap", version: 2, title: "Seed map",
    shapes: [
      { id: "z1", kind: "container", x: 80, y: 80, w: 400, h: 300, title: "Zone", fill: "#ffffff", stroke: "#94a3b8" },
      { id: "s1", kind: "rect", x: 140, y: 160, w: 150, h: 70, text: "Inside", fill: "#ffffff", stroke: "#334155" },
      { id: "s2", kind: "rect", x: 620, y: 160, w: 150, h: 70, text: "Outside", fill: "#ffffff", stroke: "#334155" },
    ],
    connectors: [],
  }));
};
