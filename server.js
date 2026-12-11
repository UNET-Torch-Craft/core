const config = require("./config");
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
  currentRate,
  rateInfo,
  getReports,
  addProduct,
  updateProduct,
  removeProduct,
  registerStockOrder,
  listStockOrders,
  updateStandProfile,
  setPagoMovil
} = require("./domain");
const accounts = require("./accounts");
const { openStore } = require("./db");
const { fetchBcvRate, todayKey } = require("./rates");

const { port: PORT, demo: DEMO } = config;
const PUBLIC = path.join(__dirname, "public");
const RATE_CHECK_MS = 10 * 60 * 1000;
const FLUSH_RETRY_MS = 10 * 1000;

let store;
let state;
let flushPending = false;

async function persist() {
  try {
    await store.save(state);
    flushPending = false;
  } catch (error) {
    flushPending = true;
    console.error("No se pudo guardar en MongoDB:", error.message);
    throw new HttpError(503, "No se pudo guardar en la base de datos. Intenta de nuevo.");
  }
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
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".webp": "image/webp"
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

// Vista privada del stand propio: incluye el pago móvil, que nunca sale en el snapshot público.
function ownStand(user) {
  const stand = state.stands.find((item) => item.id === user.standId);
  if (!stand) throw new HttpError(404, "Stand no encontrado");
  return {
    id: stand.id,
    name: stand.name,
    owner: stand.owner,
    phone: stand.phone || "",
    description: stand.description || "",
    imageUrl: stand.imageUrl || "",
    pagoMovil: stand.pagoMovil || null
  };
}

function actor(user) {
  return { userId: user.id, name: user.name };
}

function resetDemo(organizerToken, organizerEmail) {
  // La tasa del día no es dato de demostración: se conserva.
  state = createInitialState({ rates: state.rates });
  accounts.ensureAccounts(state, { demo: DEMO });
  // Quien reinicia conserva su sesión; las demás se cierran porque sus cuentas ya no existen.
  const organizer = state.users.find((candidate) => candidate.email === organizerEmail);
  if (organizer) state.sessions[organizerToken] = { userId: organizer.id, createdAt: Date.now() };
}

/* ---------- tasa del día ---------- */

// Al empezar el día carga la tasa BCV de DolarApi. Si ya hay una tasa de hoy (la del organizador o
// la de la API) no la pisa; si la API falla, rige la última guardada hasta que el organizador la fije.
async function loadDailyRate({ force = false } = {}) {
  if (!force && currentRate(state).date === todayKey()) return rateInfo(state);
  const { rate, apiUpdatedAt } = await fetchBcvRate();
  setRate(state, rate, { source: "dolarapi", apiUpdatedAt });
  await persist();
  return rateInfo(state);
}

function checkDailyRate() {
  loadDailyRate().catch((error) => console.warn(`Tasa del día no actualizada: ${error.message}`));
}

/* ---------- API ---------- */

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
        await persist();
        return json(res, 200, session);
      }

      case "POST /api/login": {
        const session = accounts.login(state, await readJson(req));
        await persist();
        return json(res, 200, session);
      }

      case "POST /api/logout": {
        const { token } = authenticate(req);
        accounts.logout(state, token);
        await persist();
        return json(res, 200, { ok: true });
      }

      case "GET /api/me": {
        const { user } = authenticate(req);
        return json(res, 200, accounts.publicUser(user));
      }

      case "GET /api/stand": {
        const { user } = authenticate(req, ["entrepreneur"]);
        return json(res, 200, ownStand(user));
      }

      case "POST /api/stand": {
        const { user } = authenticate(req, ["entrepreneur"]);
        updateStandProfile(state, user.standId, await readJson(req));
        await persist();
        return json(res, 200, { stand: ownStand(user), snapshot: getSnapshot(state) });
      }

      case "POST /api/stand/pago-movil": {
        const { user } = authenticate(req, ["entrepreneur"]);
        setPagoMovil(state, user.standId, await readJson(req));
        await persist();
        return json(res, 200, { stand: ownStand(user) });
      }

      case "GET /api/quota": {
        const { user } = authenticate(req, ["entrepreneur"]);
        return json(res, 200, getTerminalQuota(state, url.searchParams.get("terminalId"), user.standId));
      }

      case "POST /api/reserve": {
        const { user } = authenticate(req, ["entrepreneur"]);
        const body = await readJson(req);
        const quota = reserveStock(state, { ...body, standId: user.standId });
        await persist();
        return json(res, 200, { quota, snapshot: getSnapshot(state) });
      }

      case "POST /api/sync": {
        const { user } = authenticate(req, ["entrepreneur"]);
        const results = syncSales(state, await readJson(req), { standId: user.standId });
        await persist();
        return json(res, 200, { results, snapshot: getSnapshot(state) });
      }

      case "GET /api/reports": {
        const { user } = authenticate(req);
        const scope = user.role === "entrepreneur" ? { standId: user.standId } : {};
        return json(res, 200, getReports(state, scope));
      }

      case "GET /api/rates": {
        authenticate(req, ["organizer"]);
        const history = [...state.rates].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30);
        return json(res, 200, { info: rateInfo(state), history });
      }

      case "POST /api/rate": {
        authenticate(req, ["organizer"]);
        const body = await readJson(req);
        setRate(state, body.rate, { source: "manual" });
        await persist();
        return json(res, 200, { info: rateInfo(state) });
      }

      case "POST /api/rate/refresh": {
        authenticate(req, ["organizer"]);
        try {
          return json(res, 200, { info: await loadDailyRate({ force: true }) });
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(502, `${error.message}. Se mantiene la última tasa guardada; puedes escribirla a mano.`);
        }
      }

      case "POST /api/reset-demo": {
        const { user, token } = authenticate(req, ["organizer"]);
        resetDemo(token, user.email);
        await persist();
        return json(res, 200, { ok: true, snapshot: getSnapshot(state) });
      }

      case "POST /api/products": {
        const { user } = authenticate(req, ["entrepreneur", "organizer"]);
        const body = await readJson(req);
        const product = addProduct(state, { ...body, standId: targetStandId(user, body.standId) }, actor(user));
        await persist();
        return json(res, 200, { product, snapshot: getSnapshot(state) });
      }

      case "POST /api/products/update": {
        const { user } = authenticate(req, ["entrepreneur", "organizer"]);
        const body = await readJson(req);
        assertCanEditProduct(user, body.productId);
        const product = updateProduct(state, body.productId, body);
        await persist();
        return json(res, 200, { product, snapshot: getSnapshot(state) });
      }

      case "POST /api/products/delete": {
        const { user } = authenticate(req, ["entrepreneur", "organizer"]);
        const body = await readJson(req);
        assertCanEditProduct(user, body.productId);
        removeProduct(state, body.productId);
        await persist();
        return json(res, 200, { ok: true, snapshot: getSnapshot(state) });
      }

      case "GET /api/stock-orders": {
        const { user } = authenticate(req, ["entrepreneur", "organizer"]);
        return json(res, 200, listStockOrders(state, targetStandId(user, url.searchParams.get("standId"))));
      }

      case "POST /api/stock-orders": {
        const { user } = authenticate(req, ["entrepreneur", "organizer"]);
        const body = await readJson(req);
        const order = registerStockOrder(state, { ...body, standId: targetStandId(user, body.standId) }, actor(user));
        await persist();
        return json(res, 200, { order, snapshot: getSnapshot(state) });
      }

      case "GET /api/entrepreneurs": {
        authenticate(req, ["organizer"]);
        return json(res, 200, accounts.listEntrepreneurs(state));
      }

      case "POST /api/entrepreneurs": {
        authenticate(req, ["organizer"]);
        accounts.registerEntrepreneur(state, await readJson(req));
        await persist();
        return json(res, 200, accounts.listEntrepreneurs(state));
      }

      case "POST /api/entrepreneurs/update": {
        authenticate(req, ["organizer"]);
        const body = await readJson(req);
        accounts.updateEntrepreneur(state, body.userId, body);
        await persist();
        return json(res, 200, accounts.listEntrepreneurs(state));
      }

      default:
        return json(res, 404, { error: "API no encontrada" });
    }
  } catch (error) {
    return json(res, error.status || 400, { error: error.message || "Error" });
  }
}

/* ---------- arranque ---------- */

async function start() {
  try {
    store = await openStore({ uri: config.mongoUri, dbName: config.mongoDb });
  } catch (error) {
    console.error(`No se pudo conectar a MongoDB (${config.mongoUri}): ${error.message}`);
    console.error("Levanta MongoDB (docker start lisamarah-mongo) o ajusta MONGODB_URI en core/.env.");
    process.exit(1);
  }

  const loaded = await store.load();
  state = loaded.empty ? createInitialState() : loaded.state;
  accounts.ensureAccounts(state, { demo: DEMO });
  await store.save(state);
  console.log(`MongoDB: base "${config.mongoDb}" en ${config.mongoUri}${loaded.empty ? " (inicializada con datos de ejemplo)" : ""}`);

  await loadDailyRate().catch((error) => console.warn(`Tasa del día no actualizada: ${error.message}`));
  setInterval(checkDailyRate, RATE_CHECK_MS).unref();
  // Si MongoDB falló al guardar, lo pendiente se reintenta solo.
  setInterval(() => { if (flushPending) persist().catch(() => {}); }, FLUSH_RETRY_MS).unref();

  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/api/")) return api(req, res);
    return serveStatic(req, res);
  });
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`IW Feria lista en http://localhost:${PORT}`);
  });

  const shutdown = async () => {
    server.close();
    await store.save(state).catch(() => {});
    await store.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

start().catch((error) => {
  console.error(error);
  process.exit(1);
});
