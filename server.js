const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const {
  createInitialState,
  normalizeState,
  getSnapshot,
  getTerminalQuota,
  reserveStock,
  syncSales,
  setRate,
  getReports,
  addProduct,
  updateProduct,
  removeProduct
} = require("./domain");
const accounts = require("./accounts");

const PORT = Number(process.env.PORT || 3000);
const DEMO = process.env.IW_DEMO !== "0";
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, ".data");
const DATA_FILE = path.join(DATA_DIR, "state.json");

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadState() {
  let loaded;
  try {
    loaded = normalizeState(JSON.parse(fs.readFileSync(DATA_FILE, "utf8")));
  } catch {
    loaded = createInitialState();
  }
  accounts.ensureAccounts(loaded, { demo: DEMO });
  return loaded;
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

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function authenticate(req, roles) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const user = accounts.sessionUser(state, token);
  if (!user) throw new HttpError(401, "Inicia sesión para continuar");
  if (roles && !roles.includes(user.role)) throw new HttpError(403, "No tienes permiso para esto");
  return { user, token };
}

// El emprendedor solo toca su stand; el organizador indica el stand en la petición.
function targetStandId(user, requested) {
  return user.role === "entrepreneur" ? user.standId : requested;
}

function assertCanEditProduct(user, productId) {
  const product = state.products.find((item) => item.id === productId);
  if (!product) throw new HttpError(404, "Producto no encontrado");
  if (user.role === "entrepreneur" && product.standId !== user.standId) {
    throw new HttpError(403, "Ese producto es de otro stand");
  }
}

function resetDemo(organizerToken, organizerEmail) {
  state = createInitialState();
  accounts.ensureAccounts(state, { demo: DEMO });
  // Quien reinicia conserva su sesión; las demás se cierran porque sus cuentas ya no existen.
  const organizer = state.users.find((candidate) => candidate.email === organizerEmail);
  if (organizer) state.sessions[organizerToken] = { userId: organizer.id, createdAt: Date.now() };
}

async function api(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const route = `${req.method} ${url.pathname}`;

  try {
    switch (route) {
      case "GET /api/bootstrap":
        return json(res, 200, getSnapshot(state));

      case "GET /api/demo-accounts":
        if (!DEMO) throw new HttpError(404, "No encontrado");
        return json(res, 200, accounts.demoAccounts());

      case "POST /api/register": {
        const user = accounts.registerEntrepreneur(state, await readJson(req));
        const session = accounts.startSession(state, user);
        persist();
        return json(res, 200, session);
      }

      case "POST /api/login": {
        const session = accounts.login(state, await readJson(req));
        persist();
        return json(res, 200, session);
      }

      case "POST /api/logout": {
        const { token } = authenticate(req);
        accounts.logout(state, token);
        persist();
        return json(res, 200, { ok: true });
      }

      case "GET /api/me": {
        const { user } = authenticate(req);
        return json(res, 200, accounts.publicUser(user));
      }

      case "GET /api/quota": {
        const { user } = authenticate(req, ["entrepreneur"]);
        return json(res, 200, getTerminalQuota(state, url.searchParams.get("terminalId"), user.standId));
      }

      case "POST /api/reserve": {
        const { user } = authenticate(req, ["entrepreneur"]);
        const body = await readJson(req);
        const quota = reserveStock(state, { ...body, standId: user.standId });
        persist();
        return json(res, 200, { quota, snapshot: getSnapshot(state) });
      }

      case "POST /api/sync": {
        const { user } = authenticate(req, ["entrepreneur"]);
        const results = syncSales(state, await readJson(req), { standId: user.standId });
        persist();
        return json(res, 200, { results, snapshot: getSnapshot(state) });
      }

      case "GET /api/reports": {
        const { user } = authenticate(req);
        const scope = user.role === "entrepreneur" ? { standId: user.standId } : {};
        return json(res, 200, getReports(state, scope));
      }

      case "POST /api/rate": {
        authenticate(req, ["organizer"]);
        const body = await readJson(req);
        const rate = setRate(state, body.rate);
        persist();
        return json(res, 200, { rate });
      }

      case "POST /api/reset-demo": {
        const { user, token } = authenticate(req, ["organizer"]);
        resetDemo(token, user.email);
        persist();
        return json(res, 200, { ok: true, snapshot: getSnapshot(state) });
      }

      case "POST /api/products": {
        const { user } = authenticate(req, ["entrepreneur", "organizer"]);
        const body = await readJson(req);
        const product = addProduct(state, { ...body, standId: targetStandId(user, body.standId) });
        persist();
        return json(res, 200, { product, snapshot: getSnapshot(state) });
      }

      case "POST /api/products/update": {
        const { user } = authenticate(req, ["entrepreneur", "organizer"]);
        const body = await readJson(req);
        assertCanEditProduct(user, body.productId);
        const product = updateProduct(state, body.productId, body);
        persist();
        return json(res, 200, { product, snapshot: getSnapshot(state) });
      }

      case "POST /api/products/delete": {
        const { user } = authenticate(req, ["entrepreneur", "organizer"]);
        const body = await readJson(req);
        assertCanEditProduct(user, body.productId);
        removeProduct(state, body.productId);
        persist();
        return json(res, 200, { ok: true, snapshot: getSnapshot(state) });
      }

      case "GET /api/entrepreneurs": {
        authenticate(req, ["organizer"]);
        return json(res, 200, accounts.listEntrepreneurs(state));
      }

      case "POST /api/entrepreneurs": {
        authenticate(req, ["organizer"]);
        accounts.registerEntrepreneur(state, await readJson(req));
        persist();
        return json(res, 200, accounts.listEntrepreneurs(state));
      }

      case "POST /api/entrepreneurs/update": {
        authenticate(req, ["organizer"]);
        const body = await readJson(req);
        accounts.updateEntrepreneur(state, body.userId, body);
        persist();
        return json(res, 200, accounts.listEntrepreneurs(state));
      }

      default:
        return json(res, 404, { error: "API no encontrada" });
    }
  } catch (error) {
    return json(res, error.status || 400, { error: error.message || "Error" });
  }
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/")) return api(req, res);
  return serveStatic(req, res);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`IW Feria lista en http://localhost:${PORT}`);
});
