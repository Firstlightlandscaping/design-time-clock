// Serves this folder on this computer only, for trying the page before it is published:
//   node tools/serve.js        then open http://127.0.0.1:5173/   (add ?demo for made-up data)
const http = require("http");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const port = Number(process.env.PORT) || 5173;
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml" };

http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const file = path.normalize(path.join(root, urlPath === "/" ? "index.html" : urlPath));
  const inside = file.startsWith(root + path.sep);
  const hidden = path.relative(root, file).split(path.sep).some((part) => part.startsWith("."));
  if (!inside || hidden || !types[path.extname(file)]) { res.writeHead(404).end("Not found"); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404).end("Not found"); return; }
    res.writeHead(200, { "Content-Type": types[path.extname(file)], "Cache-Control": "no-store" }).end(data);
  });
}).listen(port, "127.0.0.1", () => console.log("Design clock on http://127.0.0.1:" + port + "/"));
