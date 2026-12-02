import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "127.0.0.1";

const ROUTE_TO_PAGE = {
  "/VI": "pages/home.html",
  "/VI/": "pages/home.html",
  "/VI/gta-plus": "pages/gta-plus.html",
  "/VI/gta-plus/": "pages/gta-plus.html",
  "/VI/launch-gallery": "pages/launch-gallery.html",
  "/VI/launch-gallery/": "pages/launch-gallery.html",
  "/VI/media": "pages/media.html",
  "/VI/media/": "pages/media.html",
  "/VI/media/artwork-wallpapers": "pages/media-artwork.html",
  "/VI/media/artwork-wallpapers/": "pages/media-artwork.html",
  "/VI/media/screenshots": "pages/media-screenshots.html",
  "/VI/media/screenshots/": "pages/media-screenshots.html",
  "/VI/media/videos": "pages/media-videos.html",
  "/VI/media/videos/": "pages/media-videos.html",
  "/VI/music": "pages/music.html",
  "/VI/music/": "pages/music.html",
  "/VI/only-in-leonida": "pages/only-in-leonida.html",
  "/VI/only-in-leonida/": "pages/only-in-leonida.html",
};

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".otf": "font/otf",
  ".ttf": "font/ttf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".ts": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

/** Resolve a URL pathname safely to an existing file on disk. */
function resolveFile(urlPathname) {
  if (urlPathname === "/favicon.ico") {
    return path.join(ROOT, "assets/icons/favicon.ico");
  }

  const mappedPage = ROUTE_TO_PAGE[urlPathname];
  if (mappedPage) {
    return path.join(ROOT, mappedPage);
  }

  const decoded = decodeURIComponent(urlPathname);
  const rel = decoded.replace(/^\/+/, "");
  const candidate = path.resolve(ROOT, rel);
  if (candidate !== ROOT && !candidate.startsWith(ROOT + path.sep)) {
    return null;
  }

  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return candidate;
  }

  return null;
}

const server = http.createServer((req, res) => {
  if (!req.url || (req.method !== "GET" && req.method !== "HEAD")) {
    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("Method Not Allowed");
    return;
  }

  const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (parsed.pathname === "/") {
    res.writeHead(302, { Location: "/VI" });
    res.end();
    return;
  }

  let filePath;
  try {
    filePath = resolveFile(parsed.pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("Bad Request");
    return;
  }

  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
    return;
  }

  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";

  const rangeHeader = req.headers.range;
  if (rangeHeader && stat.size > 0) {
    const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        "Content-Type": contentType,
        "Content-Length": end - start + 1,
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": stat.size,
    "Accept-Ranges": "bytes",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`GTA VI clone server running at http://${HOST}:${PORT}/VI`);
});
