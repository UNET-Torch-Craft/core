const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const {
  createInitialState,
  getSnapshot,
  getTerminalQuota,
  reserveStock,
  syncSales,
  setRate,
  getReports
} = require("./domain");

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, ".data");
const DATA_FILE = path.join(DATA_DIR, "state.json");

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch {
    return createInitialState();
  }
}

let state = loadState();

function persist() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error("Payload demasiado grande"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("JSON inválido"));
      }
    });
    req.on("error", reject);
  });
}

function contentType(file) {
  const ext = path.extname(file);
  return {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml"
  }[ext] || "application/octet-stream";
}

function serveStatic(req, res) {
  let pathname = new URL(req.url, `http://${req.headers.host || "localhost"}`).pathname;
  if (pathname === "/") pathname = "/index.html";
  const target = path.normalize(path.join(PUBLIC, pathname));
  if (!target.startsWith(PUBLIC)) return json(res, 403, { error: "Ruta inválida" });

  fs.readFile(target, (error, data) => {
    if (error) return json(res, 404, { error: "No encontrado" });
    res.writeHead(200, {
      "Content-Type": contentType(target),
      "Cache-Control": pathname === "/sw.js" ? "no-cache" : "public, max-age=60"
    });
    res.end(data);
  });
}

async function api(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  try {
    if (req.method === "GET" && url.pathname === "/api/bootstrap") {
      return json(res, 200, getSnapshot(state));
    }

    if (req.method === "GET" && url.pathname === "/api/quota") {
      return json(
        res,
        200,
        getTerminalQuota(state, url.searchParams.get("terminalId"), url.searchParams.get("standId"))
      );
    }

    if (req.method === "GET" && url.pathname === "/api/reports") {
      return json(res, 200, getReports(state));
    }

    if (req.method === "POST" && url.pathname === "/api/reserve") {
      const body = await readJson(req);
      const quota = reserveStock(state, body);
      persist();
      return json(res, 200, { quota, snapshot: getSnapshot(state) });
    }

    if (req.method === "POST" && url.pathname === "/api/sync") {
      const body = await readJson(req);
      const results = syncSales(state, body);
      persist();
      return json(res, 200, { results, reports: getReports(state), snapshot: getSnapshot(state) });
    }

    if (req.method === "POST" && url.pathname === "/api/rate") {
      const body = await readJson(req);
      const rate = setRate(state, body.rate);
      persist();
      return json(res, 200, { rate });
    }

    if (req.method === "POST" && url.pathname === "/api/reset-demo") {
      state = createInitialState();
      persist();
      return json(res, 200, { ok: true, snapshot: getSnapshot(state) });
    }

    return json(res, 404, { error: "API no encontrada" });
  } catch (error) {
    return json(res, 400, { error: error.message || "Error" });
  }
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/")) return api(req, res);
  return serveStatic(req, res);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`IW Feria lista en http://localhost:${PORT}`);
});
