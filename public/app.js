const STORAGE_KEY = "iw-feria-client-v2";
const OFFLINE_BUFFER = 2; // unidades por producto que cada caja aparta para vender sin internet
const app = document.querySelector("#app");
const networkBadge = document.querySelector("#networkBadge");
const toastEl = document.querySelector("#toast");

// crypto.randomUUID solo existe en contextos seguros (HTTPS o localhost). Por IP en la red local
// (http://192.168.x.x) no existe y el script moría al arrancar. getRandomValues sí funciona en HTTP.
function newId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
const state = {
  terminalId: saved.terminalId || newId(),
  token: saved.token || null,
  user: saved.user || null,
  stand: saved.stand || null, // el stand propio, con su pago móvil: debe estar disponible sin internet
  snapshot: saved.snapshot || null,
  quota: saved.quota || {},
  queue: saved.queue || [],
  history: saved.history || [],
  conflicts: saved.conflicts || [],
  forceOffline: Boolean(saved.forceOffline),
  // solo en memoria
  cart: {},
  tab: null,
  authMode: "login",
  managedStandId: null,
  entrepreneurs: [],
  rateData: null,
  lastReport: null
};

let syncing = false;
let preparing = false;

function persist() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    terminalId: state.terminalId,
    token: state.token,
    user: state.user,
    stand: state.stand,
    snapshot: state.snapshot,
    quota: state.quota,
    queue: state.queue,
    history: state.history.slice(0, 50),
    conflicts: state.conflicts.slice(0, 20),
    forceOffline: state.forceOffline
  }));
}

/* ---------- utilidades ---------- */

function effectiveOnline() {
  return navigator.onLine && !state.forceOffline;
}

function money(n, decimals = 2) {
  return Number(n || 0).toLocaleString("es-VE", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

// Valor para <input type="number">: nunca con separador de miles ni coma decimal.
function inputNumber(n) {
  return (Math.round(Number(n || 0) * 100) / 100).toFixed(2);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  }[char]));
}

function formatDateTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("es-VE", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

// "2026-12-11" → "11/12/2026"
function formatDay(key) {
  return key ? key.split("-").reverse().join("/") : "—";
}

let toastTimer = null;
function notify(message, kind = "info") {
  toastEl.textContent = message;
  toastEl.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.className = "toast"; }, 4500);
}

function isEntrepreneur() { return state.user?.role === "entrepreneur"; }
function isOrganizer() { return state.user?.role === "organizer"; }

async function api(path, options = {}) {
  if (!effectiveOnline()) throw new Error("Necesitas conexión a internet para esto.");
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;

  let response;
  try {
    response = await fetch(path, { ...options, headers });
  } catch {
    throw new Error("No se pudo conectar con el servidor.");
  }
  const payload = await response.json().catch(() => ({}));
  if (response.status === 401 && state.token) {
    endSession();
    notify("Tu sesión terminó. Inicia sesión de nuevo.", "bad");
    render();
  }
  if (!response.ok) throw new Error(payload.error || "Error de servidor");
  return payload;
}

function post(path, body = {}) {
  return api(path, { method: "POST", body: JSON.stringify(body) });
}

function updateNetworkBadge() {
  const online = effectiveOnline();
  networkBadge.className = `badge ${online ? "online" : "offline"}`;
  const pending = state.queue.length;
  networkBadge.textContent = online
    ? `● Con internet${pending ? ` · ${pending} por enviar` : ""}`
    : `● Sin internet · ${pending} guardada${pending === 1 ? "" : "s"}`;
}

/* ---------- ventanas (modales) ---------- */

let activeModal = null;

function closeModal() {
  if (!activeModal) return;
  document.removeEventListener("keydown", activeModal.onKey);
  activeModal.root.remove();
  document.body.classList.remove("modal-open");
  activeModal = null;
}

// Una sola ventana a la vez. `onBind` recibe el cuerpo para enganchar formularios y botones.
function openModal({ title, html, onBind }) {
  closeModal();
  const root = document.createElement("div");
  root.className = "modal-backdrop";
  root.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
      <header class="modal-head">
        <h3>${escapeHtml(title)}</h3>
        <button type="button" class="ghost modal-close" aria-label="Cerrar">✕</button>
      </header>
      <div class="modal-body">${html}</div>
    </div>`;
  const onKey = (event) => { if (event.key === "Escape") closeModal(); };
  root.addEventListener("mousedown", (event) => { if (event.target === root) closeModal(); });
  root.querySelector(".modal-close").addEventListener("click", closeModal);
  root.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", closeModal));
  document.addEventListener("keydown", onKey);
  document.body.appendChild(root);
  document.body.classList.add("modal-open");
  activeModal = { root, onKey };
  onBind?.(root.querySelector(".modal-body"));
  root.querySelector("input:not([disabled]), select, textarea")?.focus();
}

/* ---------- datos del servidor ---------- */

// El stock visible descuenta lo vendido en este equipo que el servidor aún no conoce.
function adoptSnapshot(snapshot) {
  const pending = {};
  for (const sale of state.queue) {
    for (const item of sale.items) pending[item.productId] = (pending[item.productId] || 0) + item.qty;
  }
  state.snapshot = {
    ...snapshot,
    products: snapshot.products.map((product) => ({
      ...product,
      stock: Math.max(0, product.stock - (pending[product.id] || 0))
    }))
  };
  persist();
}

async function refreshSnapshot() {
  try {
    adoptSnapshot(await api("/api/bootstrap"));
  } catch {}
}

async function refreshStand() {
  if (!isEntrepreneur()) return;
  try {
    state.stand = await api("/api/stand");
    persist();
  } catch {}
}

async function refreshQuota() {
  if (!isEntrepreneur()) return;
  try {
    const quota = await api(`/api/quota?terminalId=${encodeURIComponent(state.terminalId)}`);
    const pending = {};
    for (const sale of state.queue) {
      for (const item of sale.items) pending[item.productId] = (pending[item.productId] || 0) + item.qty;
    }
    state.quota = Object.fromEntries(quota.map((entry) => [entry.productId, Math.max(0, entry.remaining - (pending[entry.productId] || 0))]));
    persist();
  } catch {}
}

async function validateSession() {
  if (!state.token) return;
  try {
    state.user = await api("/api/me");
    persist();
  } catch {}
}

function endSession() {
  state.token = null;
  state.user = null;
  state.stand = null;
  state.quota = {};
  state.cart = {};
  state.tab = null;
  state.managedStandId = null;
  state.forceOffline = false;
  closeModal();
  persist();
}

/* ---------- sincronización y preparación sin internet ---------- */

async function syncQueue() {
  if (syncing || !isEntrepreneur() || !effectiveOnline()) return;
  // Las ventas de otro stand se conservan hasta que su dueño entre en este equipo.
  const mine = state.queue.filter((sale) => sale.standId === state.user.standId);
  if (mine.length === 0) return;

  syncing = true;
  try {
    const payload = await post("/api/sync", { sales: mine });
    const byId = Object.fromEntries(payload.results.map((result) => [result.id, result]));
    const settled = new Set();
    for (const sale of mine) {
      const result = byId[sale.id];
      if (!result) continue;
      settled.add(sale.id);
      if (result.status === "rejected") {
        for (const item of sale.items) {
          state.quota[item.productId] = (state.quota[item.productId] || 0) + item.qty;
        }
        state.conflicts.unshift({ id: sale.id, reason: result.reason, at: new Date().toISOString() });
      }
    }
    state.queue = state.queue.filter((sale) => !settled.has(sale.id));
    adoptSnapshot(payload.snapshot);
    updateNetworkBadge();
    render();
  } catch {
    // Sin servidor o sesión vencida: la cola queda intacta y se reintenta sola.
  } finally {
    syncing = false;
  }
}

function productsForStand(standId) {
  return (state.snapshot?.products || []).filter((product) => product.standId === standId);
}

// Aparta unidades para este equipo hasta cubrir OFFLINE_BUFFER por producto.
function bufferDeficits(products) {
  const quantities = {};
  for (const product of products) {
    const wanted = Math.min(OFFLINE_BUFFER, Number(product.stock || 0));
    const missing = wanted - (state.quota[product.id] || 0);
    const take = Math.min(missing, Number(product.availableToReserve || 0));
    if (take > 0) quantities[product.id] = take;
  }
  return quantities;
}

async function reserveQuantities(quantities) {
  const payload = await post("/api/reserve", { terminalId: state.terminalId, quantities });
  state.quota = Object.fromEntries(payload.quota.map((entry) => [entry.productId, entry.remaining]));
  adoptSnapshot(payload.snapshot);
}

async function ensureOfflineBuffer() {
  if (preparing || !isEntrepreneur() || !effectiveOnline()) return;
  const quantities = bufferDeficits(productsForStand(state.user.standId));
  if (Object.keys(quantities).length === 0) return;
  preparing = true;
  try {
    await reserveQuantities(quantities);
    render();
  } catch {} finally {
    preparing = false;
  }
}

function offlineReady() {
  if (!isEntrepreneur()) return false;
  return Object.keys(bufferDeficits(productsForStand(state.user.standId))).length === 0;
}

async function toggleSimulatedOutage() {
  state.forceOffline = !state.forceOffline;
  persist();
  updateNetworkBadge();
  if (!state.forceOffline) {
    await refreshSnapshot();
    await syncQueue();
    await refreshQuota();
    await ensureOfflineBuffer();
    notify("Volviste a tener internet.", "good");
  } else {
    notify("Simulando que se cae el internet. Las ventas se guardan en este equipo.");
  }
  render();
}

/* ---------- componentes compartidos ---------- */

function offlineBanner() {
  if (effectiveOnline()) return "";
  return `
    <div class="notice warn banner">
      <span>${state.forceOffline
        ? "Estás en modo demostración: la app actúa como si no hubiera internet."
        : "No hay internet. Las ventas se guardan en este equipo y se envían solas al volver."}</span>
      ${state.forceOffline ? '<button type="button" data-action="toggle-outage">Volver a tener internet</button>' : ""}
    </div>`;
}

function demoPanel() {
  return `
    <section class="section card demo-panel">
      <h3>Modo demostración</h3>
      <p class="small">Para probar qué pasa sin internet sin desconectar nada. Mientras esté activo la app trabaja como si no hubiera red: las ventas quedan guardadas en este equipo y se envían al volver.</p>
      <button type="button" data-action="toggle-outage" class="${state.forceOffline ? "warning" : "ghost"}">
        ${state.forceOffline ? "Volver a tener internet" : "Simular que se cae el internet"}
      </button>
    </section>`;
}

function tabsHtml(tabs) {
  return `<nav class="tabs" role="tablist">${tabs.map(([id, label]) =>
    `<button type="button" role="tab" class="tab ${state.tab === id ? "active" : ""}" data-tab="${id}">${label}</button>`
  ).join("")}</nav>`;
}

function bindCommon() {
  app.querySelectorAll("[data-action='toggle-outage']").forEach((button) => button.addEventListener("click", toggleSimulatedOutage));
  app.querySelectorAll("[data-tab]").forEach((button) => button.addEventListener("click", () => {
    state.tab = button.dataset.tab;
    state.managedStandId = null;
    render();
  }));
  const logout = app.querySelector("#logoutBtn");
  if (logout) logout.addEventListener("click", logoutAction);
}

async function logoutAction() {
  const pending = state.queue.length;
  if (effectiveOnline()) await post("/api/logout").catch(() => {});
  endSession();
  state.authMode = "login";
  if (pending) notify(`Quedan ${pending} venta(s) guardadas en este equipo; se enviarán cuando su dueño inicie sesión.`);
  render();
}

// Botón de dos pasos: evita borrar sin usar el diálogo bloqueante del navegador.
function armedClick(button, action) {
  if (button.dataset.armed) {
    clearTimeout(Number(button.dataset.armed));
    return action();
  }
  const label = button.textContent;
  button.textContent = "¿Seguro? Pulsa otra vez";
  button.dataset.armed = String(setTimeout(() => {
    delete button.dataset.armed;
    button.textContent = label;
  }, 4000));
}

// Tabla tipo hoja de cálculo. Las celdas llegan como HTML ya escapado por quien llama.
function dataTable({ columns, rows, foot = null, empty = "Aún no hay datos." }) {
  if (rows.length === 0) return `<p class="small empty">${empty}</p>`;
  const cell = (tag, value, index) => `<${tag}${columns[index].num ? ' class="num"' : ""}>${value}</${tag}>`;
  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr>${columns.map((column, index) => cell("th", column.label, index)).join("")}</tr></thead>
        <tbody>${rows.map((row) => `<tr>${row.map((value, index) => cell("td", value, index)).join("")}</tr>`).join("")}</tbody>
        ${foot ? `<tfoot><tr>${foot.map((value, index) => cell("td", value, index)).join("")}</tr></tfoot>` : ""}
      </table>
    </div>`;
}

// Campo de contraseña con botón para mostrarla u ocultarla (cambia el type entre password y text).
function passwordInput(name, autocomplete, extra = "") {
  return `
    <div class="pass-wrap">
      <input name="${name}" type="password" autocomplete="${autocomplete}" required ${extra}>
      <button type="button" class="ghost pass-toggle" data-toggle-pass aria-label="Mostrar contraseña" aria-pressed="false">Ver</button>
    </div>`;
}

function bindPasswordToggles(scope = app) {
  scope.querySelectorAll("[data-toggle-pass]").forEach((button) => button.addEventListener("click", () => {
    const input = button.closest(".pass-wrap").querySelector("input");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    button.textContent = show ? "Ocultar" : "Ver";
    button.setAttribute("aria-label", show ? "Ocultar contraseña" : "Mostrar contraseña");
    button.setAttribute("aria-pressed", String(show));
  }));
}

function standInitial(name) {
  return escapeHtml((String(name || "?").trim()[0] || "?").toUpperCase());
}

// Imagen del stand o, si no tiene (o no carga), su inicial sobre un fondo de color.
function standMedia(stand, className = "") {
  return `
    <div class="stand-media ${className}">
      <span class="stand-initial" aria-hidden="true">${standInitial(stand?.name)}</span>
      ${stand?.imageUrl ? `<img src="${escapeHtml(stand.imageUrl)}" alt="" loading="lazy">` : ""}
    </div>`;
}

function bindMediaFallback(scope = app) {
  scope.querySelectorAll(".stand-media img").forEach((img) => img.addEventListener("error", () => img.remove()));
}

/* ---------- inicio / cuentas ---------- */

function carouselHtml(stands) {
  return `
    <div class="carousel" data-carousel>
      <button type="button" class="carousel-nav prev" aria-label="Anterior" data-dir="-1">‹</button>
      <div class="carousel-track" tabindex="0">
        ${stands.map((stand) => `
          <a class="stand-slide" href="/?catalog=${encodeURIComponent(stand.id)}">
            ${standMedia(stand, "slide-media")}
            <div class="slide-body">
              <strong>${escapeHtml(stand.name)}</strong>
              <span class="small">${escapeHtml(stand.description || "Mira lo que ofrece este stand.")}</span>
            </div>
          </a>`).join("")}
      </div>
      <button type="button" class="carousel-nav next" aria-label="Siguiente" data-dir="1">›</button>
    </div>`;
}

function bindCarousel() {
  app.querySelectorAll("[data-carousel]").forEach((carousel) => {
    const track = carousel.querySelector(".carousel-track");
    carousel.querySelectorAll(".carousel-nav").forEach((button) => button.addEventListener("click", () => {
      track.scrollBy({ left: Number(button.dataset.dir) * Math.max(240, track.clientWidth * 0.8), behavior: "smooth" });
    }));
  });
}

async function loginView() {
  const stands = state.snapshot?.stands || [];
  let demoAccounts = [];
  try {
    demoAccounts = await api("/api/demo-accounts");
  } catch {}
  const registering = state.authMode === "register";

  app.innerHTML = `
    <section class="landing">
      <div class="landing-copy">
        <p class="kicker">Punto de venta para la feria</p>
        <h2>Cobra, lleva tu inventario y cierra el día sin cuadernos.</h2>
        <p>Toca lo que vendiste, elige cómo te pagaron y sigue atendiendo. La app calcula los bolívares con la tasa del día y el stock que te queda. Si se cae el internet, sigues vendiendo: las ventas se guardan y se envían solas al volver.</p>
        <ol class="steps">
          <li><strong>Crea tu cuenta</strong> con tu correo y el nombre de tu stand.</li>
          <li><strong>Carga tus productos</strong> con precio en USD y registra tu stock con órdenes.</li>
          <li><strong>Vende</strong> tocando cada producto.</li>
          <li><strong>Revisa tus ventas</strong> y mira cuánto vendiste y dónde quedó el dinero.</li>
        </ol>
        <p class="small">¿Organizas la feria? Entra con tu cuenta de organizador para gestionar emprendedores, la tasa del día y el cierre general.</p>
      </div>
      <div class="auth-modal card">
        <div class="seg">
          <button type="button" class="${registering ? "" : "active"}" data-auth="login">Iniciar sesión</button>
          <button type="button" class="${registering ? "active" : ""}" data-auth="register">Crear cuenta</button>
        </div>
        ${registering ? `
          <form id="registerForm" class="form-grid">
            <label>Tu nombre<input name="name" autocomplete="name" required maxlength="60"></label>
            <label>Nombre de tu stand<input name="standName" required maxlength="60"></label>
            <label>Teléfono (opcional)<input name="phone" type="tel" autocomplete="tel" maxlength="30"></label>
            <label>Correo<input name="email" type="email" autocomplete="email" required></label>
            <label>Contraseña (mínimo 6 caracteres)${passwordInput("password", "new-password", 'minlength="6"')}</label>
            <button class="primary">Crear cuenta y empezar</button>
          </form>` : `
          <form id="loginForm" class="form-grid">
            <label>Correo<input name="email" type="email" autocomplete="username" required></label>
            <label>Contraseña${passwordInput("password", "current-password")}</label>
            <button class="primary">Entrar</button>
          </form>`}
        <p class="small">Iniciar sesión necesita internet. Una vez dentro, puedes seguir vendiendo sin conexión.</p>
        ${demoAccounts.length ? `
          <div class="demo-accounts">
            <p class="small"><strong>Cuentas de demostración</strong> (toca una para llenar el formulario)</p>
            ${demoAccounts.map((account) => `<button type="button" class="ghost" data-demo="${escapeHtml(account.email)}|${escapeHtml(account.password)}">${escapeHtml(account.label)}</button>`).join("")}
          </div>` : ""}
      </div>
    </section>
    ${stands.length ? `
      <section class="catalog-section">
        <div class="kicker">CATÁLOGO</div>
        <h3>Conoce los stands de la feria</h3>
        <p class="small">Toca un stand para ver lo que vende. Cada catálogo tiene su enlace para convertirlo en un QR.</p>
        ${carouselHtml(stands)}
      </section>` : ""}
  `;

  bindCarousel();
  bindMediaFallback();
  bindPasswordToggles();
  app.querySelectorAll("[data-auth]").forEach((button) => button.addEventListener("click", () => {
    state.authMode = button.dataset.auth;
    render();
  }));
  app.querySelectorAll("[data-demo]").forEach((button) => button.addEventListener("click", () => {
    const [email, password] = button.dataset.demo.split("|");
    state.authMode = "login";
    render().then(() => {
      app.querySelector("#loginForm [name=email]").value = email;
      app.querySelector("#loginForm [name=password]").value = password;
    });
  }));
  app.querySelector("#loginForm")?.addEventListener("submit", (event) => submitAuth(event, "/api/login"));
  app.querySelector("#registerForm")?.addEventListener("submit", (event) => submitAuth(event, "/api/register"));
}

async function submitAuth(event, path) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const session = await post(path, Object.fromEntries(new FormData(form)));
    state.token = session.token;
    state.user = session.user;
    state.quota = {};
    state.cart = {};
    state.tab = null;
    persist();
    await refreshSnapshot();
    await refreshStand();
    await refreshQuota();
    await syncQueue();
    await ensureOfflineBuffer();
    notify(path === "/api/register" ? "Cuenta creada. Empieza cargando tus productos." : `Hola, ${session.user.name}.`, "good");
    if (path === "/api/register") state.tab = "inventory";
    render();
  } catch (error) {
    notify(error.message, "bad");
    button.disabled = false;
  }
}

/* ---------- inventario (emprendedor y organizador) ---------- */

const ORDER_KINDS = {
  ingreso: { label: "Ingreso", className: "in" },
  merma: { label: "Merma / salida", className: "out" },
  inicial: { label: "Stock inicial", className: "init" }
};

function inventoryHtml(standId) {
  const products = productsForStand(standId);
  const rate = Number(state.snapshot?.rate || 0);
  const offline = !effectiveOnline();
  return `
    ${offline ? '<div class="notice warn">Necesitas internet para cambiar el inventario. Mientras tanto puedes seguir vendiendo.</div>' : ""}
    <div class="section-head">
      <h3>Productos (${products.length})</h3>
      <div class="actions">
        <button type="button" class="primary" data-product-new="${escapeHtml(standId)}" ${offline ? "disabled" : ""}>+ Nuevo producto</button>
        <button type="button" data-order-new="${escapeHtml(standId)}" ${offline || !products.length ? "disabled" : ""}>+ Orden de stock</button>
      </div>
    </div>
    ${dataTable({
      columns: [
        { label: "Producto" },
        { label: "Precio USD", num: true },
        { label: "Precio Bs", num: true },
        { label: "Stock", num: true },
        { label: "" }
      ],
      rows: products.map((product) => [
        `<strong>${escapeHtml(product.name)}</strong>`,
        `$ ${money(product.priceUsd)}`,
        `Bs ${money(product.priceUsd * rate)}`,
        product.stock === 0 ? '<span class="pill out">Agotado</span>' : `<strong>${product.stock}</strong>`,
        `<div class="row-actions">
           <button type="button" class="ghost" data-order-new="${escapeHtml(standId)}" data-product="${escapeHtml(product.id)}" ${offline ? "disabled" : ""}>+ Stock</button>
           <button type="button" class="ghost" data-product-edit="${escapeHtml(product.id)}" ${offline ? "disabled" : ""}>Editar</button>
         </div>`
      ]),
      empty: "Aún no hay productos. Crea el primero con “Nuevo producto”."
    })}
    <p class="small">El stock cambia solo con órdenes: cada ingreso o salida queda en el historial.</p>
    <div class="section-head spaced-top">
      <h3>Historial de órdenes de stock</h3>
    </div>
    <div id="ordersTable"><p class="small">Cargando…</p></div>
  `;
}

function ordersTableHtml(orders) {
  return dataTable({
    columns: [{ label: "Fecha" }, { label: "Tipo" }, { label: "Detalle" }, { label: "Nota" }, { label: "Registró" }],
    rows: orders.map((order) => {
      const kind = ORDER_KINDS[order.kind] || { label: order.kind, className: "" };
      return [
        escapeHtml(formatDateTime(order.createdAt)),
        `<span class="pill ${kind.className}">${escapeHtml(kind.label)}</span>`,
        order.lines.map((line) =>
          `${escapeHtml(line.productName)} <strong class="delta ${line.delta > 0 ? "in" : "out"}">${line.delta > 0 ? "+" : "−"}${Math.abs(line.delta)}</strong> <span class="small">(${line.stockBefore} → ${line.stockAfter})</span>`
        ).join("<br>"),
        escapeHtml(order.note || "—"),
        escapeHtml(order.createdBy?.name || "—")
      ];
    }),
    empty: "Todavía no hay órdenes."
  });
}

async function loadOrders(standId) {
  const target = app.querySelector("#ordersTable");
  if (!target) return;
  try {
    const orders = await api(`/api/stock-orders?standId=${encodeURIComponent(standId)}`);
    target.innerHTML = ordersTableHtml(orders);
  } catch (error) {
    target.innerHTML = `<div class="notice warn">${escapeHtml(error.message)}</div>`;
  }
}

// Tras cambiar productos o stock: el snapshot manda, y la caja re-aparta lo que haga falta.
async function afterInventoryChange(snapshot, message) {
  const scrollY = window.scrollY;
  adoptSnapshot(snapshot);
  if (isEntrepreneur()) await ensureOfflineBuffer();
  closeModal();
  notify(message, "good");
  await render();
  window.scrollTo(0, scrollY);
}

function productModal(standId, productId = null) {
  const product = productId ? productsForStand(standId).find((item) => item.id === productId) : null;
  const rate = Number(state.snapshot?.rate || 0);
  openModal({
    title: product ? "Editar producto" : "Nuevo producto",
    html: `
      <form id="productForm" class="form-grid">
        <label>Nombre<input name="name" required maxlength="60" placeholder="Ej. Empanada de queso" value="${escapeHtml(product?.name || "")}"></label>
        <label>Precio (USD)<input name="priceUsd" type="number" step="0.01" min="0.01" required placeholder="2.50" value="${product ? inputNumber(product.priceUsd) : ""}"></label>
        <p class="small" id="bsPreview"></p>
        ${product
          ? `<div class="notice">Stock actual: <strong>${product.stock}</strong>. Para cambiarlo registra una orden de stock.</div>`
          : `<label>Stock inicial<input name="stock" type="number" step="1" min="0" required value="0"></label>
             <p class="small">Queda registrado como la primera orden del historial.</p>`}
        <div class="modal-actions">
          ${product ? '<button type="button" class="danger" id="deleteProduct">Eliminar</button>' : ""}
          <span class="spacer"></span>
          <button type="button" class="ghost" data-close>Cancelar</button>
          <button class="primary">${product ? "Guardar cambios" : "Crear producto"}</button>
        </div>
      </form>`,
    onBind(body) {
      const form = body.querySelector("#productForm");
      const preview = body.querySelector("#bsPreview");
      const updatePreview = () => {
        const price = Number(form.priceUsd.value || 0);
        preview.textContent = price > 0 ? `Se cobra a Bs ${money(price * rate)} con la tasa de hoy.` : "";
      };
      form.priceUsd.addEventListener("input", updatePreview);
      updatePreview();

      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const data = Object.fromEntries(new FormData(form));
        try {
          const payload = product
            ? await post("/api/products/update", { ...data, productId: product.id })
            : await post("/api/products", { ...data, standId });
          await afterInventoryChange(payload.snapshot, product ? "Cambios guardados." : `Producto "${data.name}" creado.`);
          if (!product) loadOrders(standId);
        } catch (error) {
          notify(error.message, "bad");
        }
      });

      const del = body.querySelector("#deleteProduct");
      del?.addEventListener("click", () => armedClick(del, async () => {
        try {
          const payload = await post("/api/products/delete", { productId: product.id });
          await afterInventoryChange(payload.snapshot, "Producto eliminado.");
        } catch (error) {
          notify(error.message, "bad");
        }
      }));
    }
  });
}

function orderModal(standId, productId = null) {
  const products = productsForStand(standId);
  if (!products.length) return notify("Primero crea un producto.", "bad");

  const lineHtml = (selected) => `
    <div class="order-line">
      <select name="productId" aria-label="Producto">
        ${products.map((product) => `<option value="${escapeHtml(product.id)}" ${product.id === selected ? "selected" : ""}>${escapeHtml(product.name)} (stock ${product.stock})</option>`).join("")}
      </select>
      <input name="qty" type="number" min="1" step="1" placeholder="Cant." aria-label="Cantidad" required>
      <button type="button" class="ghost" data-remove-line aria-label="Quitar línea">✕</button>
    </div>`;

  openModal({
    title: "Orden de stock",
    html: `
      <form id="orderForm" class="form-grid">
        <label>Tipo
          <select name="kind">
            <option value="ingreso">Ingreso de mercancía (suma)</option>
            <option value="merma">Merma o salida (resta)</option>
          </select>
        </label>
        <div class="order-lines" id="orderLines">${lineHtml(productId || products[0].id)}</div>
        <button type="button" class="ghost" id="addLine">+ Agregar otro producto</button>
        <label>Nota (opcional)<input name="note" maxlength="120" placeholder="Ej. Compra del lunes, se derramó, conteo"></label>
        <div class="modal-actions">
          <span class="spacer"></span>
          <button type="button" class="ghost" data-close>Cancelar</button>
          <button class="primary">Registrar orden</button>
        </div>
      </form>`,
    onBind(body) {
      const form = body.querySelector("#orderForm");
      const lines = body.querySelector("#orderLines");
      const sync = () => lines.querySelectorAll("[data-remove-line]").forEach((button) => { button.hidden = lines.children.length === 1; });
      lines.addEventListener("click", (event) => {
        const remove = event.target.closest("[data-remove-line]");
        if (remove) { remove.closest(".order-line").remove(); sync(); }
      });
      body.querySelector("#addLine").addEventListener("click", () => {
        lines.insertAdjacentHTML("beforeend", lineHtml(products[0].id));
        sync();
        lines.lastElementChild.querySelector("input").focus();
      });
      sync();
      lines.querySelector("input").focus();

      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const rows = [...lines.querySelectorAll(".order-line")].map((row) => ({
          productId: row.querySelector("select").value,
          qty: Number(row.querySelector("input").value)
        }));
        try {
          const payload = await post("/api/stock-orders", { standId, kind: form.kind.value, note: form.note.value, lines: rows });
          await afterInventoryChange(payload.snapshot, "Orden registrada.");
          loadOrders(standId);
        } catch (error) {
          notify(error.message, "bad");
        }
      });
    }
  });
}

function bindInventory(standId) {
  app.querySelectorAll("[data-product-new]").forEach((button) => button.addEventListener("click", () => productModal(button.dataset.productNew)));
  app.querySelectorAll("[data-product-edit]").forEach((button) => button.addEventListener("click", () => productModal(standId, button.dataset.productEdit)));
  app.querySelectorAll("[data-order-new]").forEach((button) => button.addEventListener("click", () => orderModal(button.dataset.orderNew, button.dataset.product || null)));
  if (effectiveOnline()) loadOrders(standId);
  else app.querySelector("#ordersTable").innerHTML = '<div class="notice warn">El historial necesita internet.</div>';
}

/* ---------- cierre / ventas ---------- */

const PAYMENT_METHODS = {
  pago_movil: { label: "Pago móvil", className: "pm" },
  divisas: { label: "Divisas", className: "fx" },
  efectivo: { label: "Efectivo", className: "cash" }
};

function paymentLabel(method) {
  return PAYMENT_METHODS[method]?.label || method;
}

function paymentPill(method) {
  const info = PAYMENT_METHODS[method] || { label: method, className: "" };
  return `<span class="pill ${info.className}">${escapeHtml(info.label)}</span>`;
}

// Lista de dinero por categoría (destino o método) con barra de proporción: se lee de un vistazo.
function moneyBars(bucket, { total, labeler = (value) => value, pill = false, empty }) {
  const rows = Object.entries(bucket || {}).sort((a, b) => b[1].totalUsd - a[1].totalUsd);
  if (rows.length === 0) return `<p class="small empty">${empty}</p>`;
  const max = Math.max(...rows.map(([, summary]) => summary.totalUsd), 0.0001);
  return `
    <div class="bars">
      ${rows.map(([key, summary]) => `
        <div class="bar-row">
          <div class="bar-head">
            <span class="bar-label">${pill ? paymentPill(key) : escapeHtml(labeler(key))}</span>
            <span class="bar-value"><strong>$ ${money(summary.totalUsd)}</strong> <span class="small">· Bs ${money(summary.totalBs)}</span></span>
          </div>
          <div class="bar-track"><div class="bar-fill ${pill ? PAYMENT_METHODS[key]?.className || "" : "fx"}" style="width:${Math.max(3, (summary.totalUsd / max) * 100)}%"></div></div>
          <div class="small">${summary.salesCount} venta${summary.salesCount === 1 ? "" : "s"}${total.totalUsd > 0 ? ` · ${Math.round((summary.totalUsd / total.totalUsd) * 100)}% del total` : ""}</div>
        </div>`).join("")}
    </div>`;
}

function closingHtml(reports, { standId = null } = {}) {
  const mine = Boolean(standId);
  const general = reports.general;
  const products = mine ? productsForStand(standId) : (state.snapshot?.products || []);
  const standNames = Object.fromEntries((state.snapshot?.stands || []).map((stand) => [stand.id, stand.name]));
  const noSales = "Aún no hay ventas sincronizadas.";
  const average = general.salesCount ? general.totalUsd / general.salesCount : 0;

  const ledgerColumns = [
    { label: "Hora" },
    ...(mine ? [] : [{ label: "Stand" }]),
    { label: "Productos" },
    { label: "Pago" },
    { label: "Total", num: true }
  ];

  return `
    <div class="section-head">
      <div>
        <div class="kicker">${mine ? "MIS VENTAS" : "CIERRE DEL DÍA"}</div>
        <h2>${mine ? "Así te va vendiendo" : "Terminó la locura. Esto fue lo que pasó."}</h2>
      </div>
      <div class="actions"><button type="button" class="primary" id="pdfBtn">⬇ Descargar PDF del día</button></div>
    </div>

    <div class="metrics big">
      <div class="metric m-cyan"><span class="small">Ventas</span><strong>${general.salesCount}</strong></div>
      <div class="metric m-green"><span class="small">Total en USD</span><strong>$ ${money(general.totalUsd)}</strong></div>
      <div class="metric m-orange"><span class="small">Equivalente en Bs</span><strong>Bs ${money(general.totalBs)}</strong></div>
      <div class="metric m-violet"><span class="small">Venta promedio</span><strong>$ ${money(average)}</strong></div>
    </div>

    <div class="grid spaced-top">
      <div class="panel col-6">
        <h3><span class="dot cyan"></span>Cómo pagaron</h3>
        ${moneyBars(general.paymentTotals, { total: general, pill: true, empty: noSales })}
      </div>
      <div class="panel col-6">
        <h3><span class="dot green"></span>¿Dónde debería estar el dinero?</h3>
        ${moneyBars(general.byDestination, { total: general, empty: noSales })}
      </div>
    </div>

    ${mine ? "" : `
      <div class="panel spaced-top">
        <h3><span class="dot orange"></span>Por stand</h3>
        ${dataTable({
          columns: [
            { label: "Stand" }, { label: "Ventas", num: true }, { label: "Pago móvil", num: true },
            { label: "Divisas", num: true }, { label: "USD", num: true }, { label: "Bs", num: true }
          ],
          rows: reports.stands.map((stand) => [
            `<strong>${escapeHtml(stand.standName)}</strong>`, stand.salesCount,
            stand.byPayment.pago_movil || 0, stand.byPayment.divisas || 0,
            `<strong class="money-usd">$ ${money(stand.totalUsd)}</strong>`, `Bs ${money(stand.totalBs)}`
          ]),
          foot: ["Total", general.salesCount, "", "", `$ ${money(general.totalUsd)}`, `Bs ${money(general.totalBs)}`],
          empty: "Aún no hay stands."
        })}
      </div>`}

    <div class="grid spaced-top">
      <div class="panel col-6">
        <h3><span class="dot violet"></span>Lo más vendido</h3>
        ${dataTable({
          columns: [{ label: "#", num: true }, { label: "Producto" }, { label: "Unidades", num: true }],
          rows: (general.topProducts || []).slice(0, 8).map((product, index) => [index + 1, escapeHtml(product.name), `<strong>${product.qty}</strong>`]),
          empty: noSales
        })}
      </div>
      <div class="panel col-6">
        <h3><span class="dot cyan"></span>Inventario restante</h3>
        ${dataTable({
          columns: [{ label: "Producto" }, ...(mine ? [] : [{ label: "Stand" }]), { label: "Stock", num: true }],
          rows: products.map((product) => [
            escapeHtml(product.name),
            ...(mine ? [] : [escapeHtml(standNames[product.standId] || "")]),
            product.stock === 0 ? '<span class="pill out">Agotado</span>' : product.stock <= 3 ? `<span class="pill low">${product.stock}</span>` : product.stock
          ]),
          empty: "Sin productos."
        })}
      </div>
    </div>

    <div class="panel spaced-top">
      <h3><span class="dot green"></span>Libro de ventas</h3>
      ${dataTable({
        columns: ledgerColumns,
        rows: (reports.recentSales || []).map((sale) => [
          escapeHtml(formatDateTime(sale.createdAt)),
          ...(mine ? [] : [escapeHtml(sale.standName)]),
          sale.items.map((item) => `${item.qty}× ${escapeHtml(item.name)}`).join(", "),
          `${paymentPill(sale.method)}<div class="small">${escapeHtml(sale.destination)}${sale.reference ? ` · ref. <code>${escapeHtml(sale.reference)}</code>` : ""}</div>`,
          `<strong class="money-usd">$ ${money(sale.totalUsd)}</strong><div class="small">Bs ${money(sale.totalBs)}</div>`
        ]),
        empty: noSales
      })}
    </div>
  `;
}

async function loadClosing(standId = null) {
  const target = app.querySelector("#reports");
  if (!target) return;
  try {
    const reports = await api("/api/reports");
    await refreshSnapshot();
    state.lastReport = { reports, standId };
    target.innerHTML = closingHtml(reports, { standId });
    target.querySelector("#pdfBtn")?.addEventListener("click", exportDailyPdf);
  } catch (error) {
    const local = state.history.length;
    target.innerHTML = `<div class="notice warn">${escapeHtml(error.message)} Las ventas se arman cuando vuelva la conexión${standId ? ` — en este equipo hay ${local} venta${local === 1 ? "" : "s"} guardada${local === 1 ? "" : "s"}` : ""}.</div>`;
  }
}

/* ---------- reporte PDF del día ---------- */

// "2026-12-11" en hora local del equipo.
function localDayKey(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function sumBy(sales, keyOf) {
  const buckets = {};
  for (const sale of sales) {
    const key = keyOf(sale) || "Sin especificar";
    const bucket = buckets[key] || { salesCount: 0, totalUsd: 0, totalBs: 0 };
    bucket.salesCount += 1;
    bucket.totalUsd += sale.totalUsd;
    bucket.totalBs += sale.totalBs;
    buckets[key] = bucket;
  }
  return Object.entries(buckets).sort((a, b) => b[1].totalUsd - a[1].totalUsd);
}

function exportDailyPdf() {
  const last = state.lastReport;
  if (!last) return notify("Espera a que carguen las ventas.", "bad");
  const { reports, standId } = last;
  const mine = Boolean(standId);
  const today = localDayKey(new Date());
  const sales = (reports.recentSales || []).filter((sale) => localDayKey(new Date(sale.createdAt)) === today);
  const totalUsd = sales.reduce((sum, sale) => sum + sale.totalUsd, 0);
  const totalBs = sales.reduce((sum, sale) => sum + sale.totalBs, 0);
  const pdfMoney = (usd, bs) => [`$ ${money(usd)}`, `Bs ${money(bs)}`];

  const products = {};
  for (const sale of sales) for (const item of sale.items) products[item.name] = (products[item.name] || 0) + Number(item.qty || 0);
  const topProducts = Object.entries(products).sort((a, b) => b[1] - a[1]);

  const stock = (mine ? productsForStand(standId) : (state.snapshot?.products || []));
  const standNames = Object.fromEntries((state.snapshot?.stands || []).map((stand) => [stand.id, stand.name]));
  const title = mine ? (state.snapshot?.stands?.find((stand) => stand.id === standId)?.name || "Mi stand") : "Cierre general de la feria";

  const blocks = [
    { type: "title", text: `Reporte del día · ${title}`, sub: `${formatDay(today)} · tasa Bs ${money(state.snapshot?.rate)} por USD · generado ${formatDateTime(new Date().toISOString())}` },
    { type: "metrics", items: [
      { label: "VENTAS", value: String(sales.length) },
      { label: "TOTAL USD", value: `$ ${money(totalUsd)}` },
      { label: "EQUIVALENTE BS", value: `Bs ${money(totalBs)}` },
      { label: "VENTA PROMEDIO", value: `$ ${money(sales.length ? totalUsd / sales.length : 0)}` }
    ] },
    { type: "heading", text: "Cómo pagaron" },
    { type: "table", columns: [{ label: "Método", width: 3 }, { label: "Ventas", num: true }, { label: "USD", num: true, width: 2 }, { label: "Bs", num: true, width: 2 }],
      rows: sumBy(sales, (sale) => sale.method).map(([key, b]) => [paymentLabel(key), b.salesCount, ...pdfMoney(b.totalUsd, b.totalBs)]),
      empty: "No hubo ventas hoy." },
    { type: "heading", text: "¿Dónde debería estar el dinero?" },
    { type: "table", columns: [{ label: "Destino", width: 3 }, { label: "Ventas", num: true }, { label: "USD", num: true, width: 2 }, { label: "Bs", num: true, width: 2 }],
      rows: sumBy(sales, (sale) => sale.destination).map(([key, b]) => [key, b.salesCount, ...pdfMoney(b.totalUsd, b.totalBs)]),
      empty: "No hubo ventas hoy." }
  ];

  if (!mine) {
    blocks.push(
      { type: "heading", text: "Por stand" },
      { type: "table", columns: [{ label: "Stand", width: 3 }, { label: "Ventas", num: true }, { label: "USD", num: true, width: 2 }, { label: "Bs", num: true, width: 2 }],
        rows: sumBy(sales, (sale) => sale.standName).map(([key, b]) => [key, b.salesCount, ...pdfMoney(b.totalUsd, b.totalBs)]),
        empty: "No hubo ventas hoy." }
    );
  }

  blocks.push(
    { type: "heading", text: "Lo más vendido" },
    { type: "table", columns: [{ label: "Producto", width: 5 }, { label: "Unidades", num: true }],
      rows: topProducts.slice(0, 10).map(([name, qty]) => [name, qty]), empty: "No hubo ventas hoy." },
    { type: "heading", text: "Inventario restante" },
    { type: "table", columns: [{ label: "Producto", width: 4 }, ...(mine ? [] : [{ label: "Stand", width: 3 }]), { label: "Stock", num: true }],
      rows: stock.map((product) => [product.name, ...(mine ? [] : [standNames[product.standId] || ""]), product.stock === 0 ? "Agotado" : product.stock]),
      empty: "Sin productos." },
    { type: "heading", text: "Ventas del día" },
    { type: "table",
      columns: [{ label: "Hora" }, ...(mine ? [] : [{ label: "Stand", width: 2 }]), { label: "Productos", width: 4 }, { label: "Pago", width: 2 }, { label: "Ref.", width: 1.5 }, { label: "USD", num: true }],
      rows: [...sales].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)).map((sale) => [
        new Date(sale.createdAt).toLocaleTimeString("es-VE", { hour: "2-digit", minute: "2-digit" }),
        ...(mine ? [] : [sale.standName]),
        sale.items.map((item) => `${item.qty}x ${item.name}`).join(", "),
        paymentLabel(sale.method),
        sale.reference || "-",
        `$ ${money(sale.totalUsd)}`
      ]),
      foot: ["Total", ...(mine ? [] : [""]), "", "", "", `$ ${money(totalUsd)}`],
      empty: "No hubo ventas hoy." }
  );

  downloadBlob(buildPdf(blocks, { footer: "IW Feria · Torch Craft" }), `reporte-${mine ? "stand" : "feria"}-${today}.pdf`);
  notify("Reporte del día descargado.", "good");
}

/* ---------- vista del emprendedor ---------- */

function cartTotals() {
  let totalUsd = 0;
  for (const product of productsForStand(state.user.standId)) {
    totalUsd += (state.cart[product.id] || 0) * product.priceUsd;
  }
  const rate = Number(state.snapshot?.rate || 0);
  return { totalUsd, totalBs: totalUsd * rate };
}

// Cuántas unidades puede poner esta caja en el carrito ahora mismo.
function sellableLimit(product) {
  const quota = state.quota[product.id] || 0;
  return effectiveOnline() ? quota + Number(product.availableToReserve || 0) : quota;
}

function addToCart(productId) {
  const product = productsForStand(state.user.standId).find((item) => item.id === productId);
  if (!product) return;
  const inCart = state.cart[productId] || 0;
  if (inCart >= sellableLimit(product)) {
    notify(effectiveOnline()
      ? `No quedan más unidades de ${product.name}.`
      : `Sin internet solo puedes vender las ${state.quota[productId] || 0} unidades de ${product.name} que ya tenías preparadas. Reconecta para seguir.`, "bad");
    return;
  }
  state.cart[productId] = inCart + 1;
  render();
}

function removeFromCart(productId) {
  const qty = state.cart[productId] || 0;
  if (qty <= 1) delete state.cart[productId];
  else state.cart[productId] = qty - 1;
  render();
}

function localMobileReferenceExists(ref) {
  const normalized = String(ref || "").trim().toUpperCase();
  if (!normalized) return false;
  return [...state.queue, ...state.history].some(
    (sale) => sale.payment?.method === "pago_movil" &&
      String(sale.payment.reference || "").trim().toUpperCase() === normalized
  );
}

// El pago móvil es del emprendedor: el dinero queda siempre en la cuenta que él configuró.
function pagoMovilLabel() {
  const pago = state.stand?.pagoMovil;
  return pago ? `${pago.bank} · ${pago.phone}` : null;
}

async function checkout() {
  const { totalUsd, totalBs } = cartTotals();
  if (totalUsd <= 0) return notify("Agrega al menos un producto.", "bad");

  const method = app.querySelector("#paymentMethod").value;
  const reference = app.querySelector("#mobileRef")?.value?.trim() || "";
  const receivedBs = Number(app.querySelector("#receivedBs")?.value || 0);
  const receivedUsd = Number(app.querySelector("#receivedUsd")?.value || 0);
  const rate = Number(state.snapshot?.rate || 0);

  let destination = app.querySelector("#paymentDestination")?.value?.trim() || "Sin especificar";
  if (method === "pago_movil") {
    destination = pagoMovilLabel();
    if (!destination) return notify("Configura tu pago móvil en la pestaña Configuración para cobrar así.", "bad");
    if (!reference) return notify("La referencia de pago móvil es obligatoria.", "bad");
    if (localMobileReferenceExists(reference)) return notify("Esa referencia de pago móvil ya se usó.", "bad");
  }

  const paidBs = method === "pago_movil" ? totalBs : receivedBs + receivedUsd * rate;
  if (paidBs + 0.0001 < totalBs) return notify("El monto recibido no alcanza para cubrir la venta.", "bad");

  const changeBs = Math.max(0, paidBs - totalBs);
  const mixedChangeUsd = rate > 0 ? Math.floor((changeBs / rate) * 100) / 100 : 0;
  const mixedChangeBs = Math.max(0, changeBs - mixedChangeUsd * rate);

  const items = productsForStand(state.user.standId)
    .filter((product) => (state.cart[product.id] || 0) > 0)
    .map((product) => ({ productId: product.id, name: product.name, priceUsd: product.priceUsd, qty: state.cart[product.id] }));

  // Con internet se aparta al vuelo lo que falte; sin internet solo se vende lo ya apartado.
  const missing = {};
  for (const item of items) {
    const short = item.qty - (state.quota[item.productId] || 0);
    if (short > 0) missing[item.productId] = short;
  }
  if (Object.keys(missing).length > 0) {
    if (!effectiveOnline()) return notify("Sin internet no alcanzan las unidades preparadas para esta venta.", "bad");
    try {
      await reserveQuantities(missing);
    } catch (error) {
      await refreshSnapshot();
      await refreshQuota();
      render();
      return notify(`No se pudo apartar el stock: ${error.message}`, "bad");
    }
  }

  const sale = {
    id: newId(),
    terminalId: state.terminalId,
    standId: state.user.standId,
    createdAt: new Date().toISOString(),
    rate,
    items,
    totalUsd: Math.round(totalUsd * 100) / 100,
    totalBs: Math.round(totalBs * 100) / 100,
    payment: {
      method,
      destination,
      reference: method === "pago_movil" ? reference.toUpperCase() : null,
      receivedBs: Math.round(receivedBs * 100) / 100,
      receivedUsd: Math.round(receivedUsd * 100) / 100,
      changeBs: Math.round(changeBs * 100) / 100,
      mixedChangeUsd: Math.round(mixedChangeUsd * 100) / 100,
      mixedChangeBs: Math.round(mixedChangeBs * 100) / 100
    }
  };

  for (const item of items) {
    state.quota[item.productId] = Math.max(0, (state.quota[item.productId] || 0) - item.qty);
    const product = state.snapshot?.products?.find((candidate) => candidate.id === item.productId);
    if (product) product.stock = Math.max(0, Number(product.stock || 0) - item.qty);
  }
  state.queue.push(sale);
  state.history.unshift(sale);
  state.cart = {};
  persist();
  updateNetworkBadge();
  render();

  if (effectiveOnline()) {
    await syncQueue();
    await ensureOfflineBuffer();
    const changeText = sale.payment.changeBs > 0 ? ` Vuelto: $${money(sale.payment.mixedChangeUsd)} + Bs ${money(sale.payment.mixedChangeBs)}.` : "";
    notify(`Venta registrada.${changeText}`, "good");
  } else {
    notify("Venta guardada en este equipo. Se enviará cuando vuelva el internet.", "good");
  }
}

function paymentDestinationOptions() {
  return ["Caja USD", "Binance", "Bancolombia / Nequi", "Cuenta de tercero"];
}

function renderPaymentFields() {
  const fields = app.querySelector("#paymentFields");
  if (!fields) return;
  const method = app.querySelector("#paymentMethod").value;
  const { totalBs, totalUsd } = cartTotals();

  const destination = `
    <label>¿Dónde quedó el dinero?
      <select id="paymentDestination">${paymentDestinationOptions(method).map((option) => `<option>${escapeHtml(option)}</option>`).join("")}</select>
    </label>`;

  if (method === "pago_movil") {
    const pago = state.stand?.pagoMovil;
    fields.innerHTML = pago ? `
      <div class="pago-card">
        <span class="small">El cliente paga a</span>
        <strong>${escapeHtml(pago.bank)}</strong>
        <span>${escapeHtml(pago.phone)} · ${escapeHtml(pago.idNumber)}</span>
      </div>
      <label>Referencia del pago<input id="mobileRef" placeholder="Ej. 834921" autocomplete="off"></label>
      <div class="notice">Monto exacto: Bs ${money(totalBs)}</div>` : `
      <div class="notice warn">Aún no configuras tu pago móvil. <button type="button" class="link" data-go-settings>Configúralo aquí</button> para cobrar con él.</div>`;
    fields.querySelector("[data-go-settings]")?.addEventListener("click", () => { state.tab = "settings"; render(); });
  } else {
    fields.innerHTML = `
      ${destination}
      <label>USD recibidos<input id="receivedUsd" type="number" min="0" step="0.01" value="${inputNumber(totalUsd)}"></label>
      <label>Bs recibidos<input id="receivedBs" type="number" min="0" step="0.01" value="0"></label>`;
  }

  const update = () => {
    const preview = app.querySelector("#changePreview");
    if (!preview) return;
    if (method === "pago_movil") { preview.textContent = ""; return; }
    const bs = Number(app.querySelector("#receivedBs")?.value || 0);
    const usd = Number(app.querySelector("#receivedUsd")?.value || 0);
    const rate = Number(state.snapshot?.rate || 0);
    const changeBs = Math.max(0, bs + usd * rate - totalBs);
    const changeUsd = rate > 0 ? Math.floor((changeBs / rate) * 100) / 100 : 0;
    const restBs = Math.max(0, changeBs - changeUsd * rate);
    preview.textContent = `Vuelto sugerido: $${money(changeUsd)} + Bs ${money(restBs)}`;
  };
  fields.querySelectorAll("input").forEach((input) => input.addEventListener("input", update));
  update();
}

function productCard(product) {
  const quota = state.quota[product.id] || 0;
  const online = effectiveOnline();
  const limit = sellableLimit(product);
  const inCart = state.cart[product.id] || 0;
  let hint = "";
  if (product.stock === 0) hint = "Agotado";
  else if (limit === 0) hint = online ? "Sin unidades disponibles" : "Sin internet: no tienes unidades preparadas";
  else if (!online) hint = `Sin internet puedes vender hasta ${quota}`;
  const disabled = inCart >= limit;
  return `
    <article class="product ${product.stock === 0 ? "soldout" : ""}">
      <h3>${escapeHtml(product.name)}</h3>
      <div class="price">$ ${money(product.priceUsd)} · Bs ${money(product.priceUsd * (state.snapshot?.rate || 0))}</div>
      <div class="stock">Quedan <strong>${product.stock}</strong>${inCart ? ` · en la venta: ${inCart}` : ""}</div>
      ${hint ? `<div class="small hint">${escapeHtml(hint)}</div>` : ""}
      <button data-add="${escapeHtml(product.id)}" ${disabled ? "disabled" : ""}>+ Agregar a la venta</button>
    </article>`;
}

function sellTabHtml() {
  const products = productsForStand(state.user.standId);
  const { totalUsd, totalBs } = cartTotals();
  const ready = offlineReady();
  return `
    <div class="grid">
      <section class="section card col-8">
        <h2>Toca lo que vendiste</h2>
        ${products.length ? `<div class="products">${products.map(productCard).join("")}</div>` : `
          <div class="notice">Todavía no tienes productos. <button type="button" class="link" data-tab="inventory">Cárgalos en "Mi inventario"</button> para empezar a vender.</div>`}
        <hr>
        <div class="notice ${ready ? "good" : ""}">${ready
          ? "✓ Si se cae el internet puedes seguir vendiendo; las ventas se envían solas al volver."
          : effectiveOnline() ? "Preparando tu caja para vender aunque se caiga el internet…" : "Sin internet: vendes con lo que ya tenías preparado."}</div>
      </section>

      <section class="section card col-4">
        <h2>Cobrar</h2>
        <div>
          ${products.filter((p) => state.cart[p.id]).map((product) => `
            <div class="cart-row">
              <span>${escapeHtml(product.name)} × ${state.cart[product.id]}</span>
              <button data-remove="${escapeHtml(product.id)}" aria-label="Quitar uno">−</button>
            </div>`).join("") || '<p class="small">Toca un producto para empezar la venta.</p>'}
        </div>
        <p class="total">$ ${money(totalUsd)} · Bs ${money(totalBs)}</p>
        <label>Método de pago
          <select id="paymentMethod">
            <option value="efectivo">Efectivo</option>
            <option value="pago_movil">Pago móvil</option>
            <option value="divisas">Divisas</option>
          </select>
        </label>
        <div id="paymentFields" class="form-grid"></div>
        <div id="changePreview" class="small"></div>
        <button id="checkoutBtn" class="primary wide">Cobrar y guardar</button>
      </section>

      <section class="section card col-12">
        <h3>Ventas por enviar</h3>
        <div class="metrics">
          <div class="metric"><span class="small">Pendientes de enviar</span><strong>${state.queue.length}</strong></div>
          <div class="metric"><span class="small">Vendidas en este equipo</span><strong>${state.history.length}</strong></div>
          <div class="metric"><span class="small">Rechazadas</span><strong>${state.conflicts.length}</strong></div>
        </div>
        ${state.queue.slice(0, 4).map((sale) => `<div class="queue-row"><code>${sale.id.slice(0, 8)}</code><span>${sale.items.length} ítems · Bs ${money(sale.totalBs)}</span><span class="small">pendiente</span></div>`).join("")}
        ${state.conflicts.slice(0, 2).map((item) => `<div class="notice bad spaced">Venta ${item.id.slice(0, 8)} rechazada: ${escapeHtml(item.reason)}</div>`).join("")}
      </section>
    </div>`;
}

const BANKS = ["Banesco", "Mercantil", "Banco de Venezuela", "BBVA Provincial", "BNC", "Bancamiga", "Banplus", "Banco del Tesoro", "Bancaribe", "Banco Exterior"];

// Lo que el emprendedor gestiona por sí mismo: su ficha en el catálogo y su pago móvil.
function settingsHtml() {
  const stand = state.stand;
  if (!stand) {
    return `<section class="section card"><div class="notice warn">${effectiveOnline() ? "Cargando tu configuración…" : "Necesitas internet para cargar tu configuración."}</div></section>`;
  }
  const pago = stand.pagoMovil;
  return `
    <div class="grid">
      <section class="section card col-6">
        <h2>Mi stand en el catálogo</h2>
        <p class="small">Esto es lo que ve el comprador: tu descripción y tu imagen.</p>
        <form id="profileForm" class="form-grid">
          <label>¿Qué ofreces?<textarea name="description" rows="3" maxlength="200" placeholder="Ej. Café de altura, brownies y dulces caseros.">${escapeHtml(stand.description)}</textarea></label>
          <label>Imagen (enlace, opcional)<input name="imageUrl" maxlength="300" placeholder="https://…" value="${escapeHtml(stand.imageUrl)}"></label>
          <p class="small">Sin imagen se muestra la inicial de tu stand.</p>
          <button class="primary">Guardar mi stand</button>
        </form>
      </section>

      <section class="section card col-6">
        <h2>Mi pago móvil</h2>
        <p class="small">Solo tú gestionas estos datos. Aparecen al cobrar con pago móvil y es donde queda ese dinero en tu cierre.</p>
        <form id="pagoMovilForm" class="form-grid">
          <label>Banco<input name="bank" list="bankList" maxlength="40" required placeholder="Ej. Mercantil" value="${escapeHtml(pago?.bank || "")}"></label>
          <datalist id="bankList">${BANKS.map((bank) => `<option value="${escapeHtml(bank)}"></option>`).join("")}</datalist>
          <label>Teléfono<input name="phone" type="tel" maxlength="20" required placeholder="0414-1234567" value="${escapeHtml(pago?.phone || "")}"></label>
          <label>Cédula o RIF<input name="idNumber" maxlength="20" required placeholder="V-12345678" value="${escapeHtml(pago?.idNumber || "")}"></label>
          <button class="primary">${pago ? "Actualizar pago móvil" : "Guardar pago móvil"}</button>
          ${pago ? '<button type="button" class="danger" id="clearPago">Quitar pago móvil</button>' : ""}
        </form>
      </section>
    </div>`;
}

function bindSettings() {
  const wrap = (form, handler) => form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    try { await handler(Object.fromEntries(new FormData(form))); } catch (error) { notify(error.message, "bad"); }
  });

  wrap(app.querySelector("#profileForm"), async (data) => {
    const payload = await post("/api/stand", data);
    state.stand = payload.stand;
    adoptSnapshot(payload.snapshot);
    notify("Tu stand se actualizó en el catálogo.", "good");
    render();
  });

  wrap(app.querySelector("#pagoMovilForm"), async (data) => {
    state.stand = (await post("/api/stand/pago-movil", data)).stand;
    persist();
    notify("Pago móvil guardado.", "good");
    render();
  });

  const clear = app.querySelector("#clearPago");
  clear?.addEventListener("click", () => armedClick(clear, async () => {
    try {
      state.stand = (await post("/api/stand/pago-movil", { bank: "", phone: "", idNumber: "" })).stand;
      persist();
      notify("Pago móvil eliminado.", "good");
      render();
    } catch (error) {
      notify(error.message, "bad");
    }
  }));
}

function entrepreneurView() {
  const stand = state.snapshot?.stands?.find((item) => item.id === state.user.standId);
  state.tab = state.tab || "sell";
  const standUrl = `${location.origin}/?catalog=${encodeURIComponent(state.user.standId)}`;
  const rateInfo = state.snapshot?.rateInfo;

  let body = "";
  if (state.tab === "sell") body = sellTabHtml();
  else if (state.tab === "inventory") {
    body = `
      <section class="section card">
        <h2>Mi inventario</h2>
        <p class="small">Tus productos con precio en USD; los bolívares se calculan con la tasa del día (Bs ${money(state.snapshot?.rate)} por USD).</p>
        ${inventoryHtml(state.user.standId)}
      </section>`;
  } else if (state.tab === "settings") {
    body = settingsHtml();
  } else {
    body = `<section id="reports" class="section card"><h2>Mis ventas</h2><p class="small">Cargando…</p></section>`;
  }

  app.innerHTML = `
    <div class="dashboard">
      <section class="toolbar card">
        <div>
          <div class="kicker">${escapeHtml(stand?.name || "Mi stand")}</div>
          <div class="small">${escapeHtml(state.user.name)} · tasa ${money(state.snapshot?.rate)} Bs por USD${rateInfo?.source === "dolarapi" ? " (BCV)" : ""} · <a href="${escapeHtml(standUrl)}" target="_blank" rel="noopener">catálogo público</a></div>
        </div>
        <div class="actions"><a class="calkit-entry" href="/calkit.html">⌨ Probar CalKit</a><button id="logoutBtn" class="ghost">Cerrar sesión</button></div>
      </section>
      ${offlineBanner()}
      ${tabsHtml([["sell", "Vender"], ["inventory", "Mi inventario"], ["closing", "Mis ventas"], ["settings", "Configuración"]])}
      ${body}
      ${demoPanel()}
    </div>`;

  bindCommon();
  if (state.tab === "sell") {
    app.querySelectorAll("[data-add]").forEach((button) => button.addEventListener("click", () => addToCart(button.dataset.add)));
    app.querySelectorAll("[data-remove]").forEach((button) => button.addEventListener("click", () => removeFromCart(button.dataset.remove)));
    app.querySelector("#checkoutBtn").addEventListener("click", checkout);
    app.querySelector("#paymentMethod").addEventListener("change", renderPaymentFields);
    renderPaymentFields();
  } else if (state.tab === "inventory") {
    bindInventory(state.user.standId);
  } else if (state.tab === "settings") {
    if (!state.stand && effectiveOnline()) refreshStand().then(() => { if (state.tab === "settings" && state.stand) render(); });
    bindSettings();
  } else {
    loadClosing(state.user.standId);
  }
}

/* ---------- vista del organizador ---------- */

function organizerEntrepreneursHtml() {
  if (state.managedStandId) return managedEntrepreneurHtml();
  return `
    <section class="section card">
      <div class="section-head">
        <h2>Emprendedores (${state.entrepreneurs.length})</h2>
        <div class="actions"><button type="button" class="primary" id="newEntrepreneurBtn">+ Crear emprendedor</button></div>
      </div>
      ${dataTable({
        columns: [
          { label: "Stand" }, { label: "Emprendedor" }, { label: "Correo" }, { label: "Teléfono" },
          { label: "Productos", num: true }, { label: "Ventas", num: true }, { label: "Total USD", num: true },
          { label: "Pago móvil" }, { label: "" }
        ],
        rows: state.entrepreneurs.map((item) => [
          `<strong>${escapeHtml(item.standName)}</strong>`,
          escapeHtml(item.owner),
          escapeHtml(item.email),
          escapeHtml(item.phone) || "—",
          item.productCount,
          item.salesCount,
          `$ ${money(item.totalUsd)}`,
          item.pagoMovilConfigured ? '<span class="pill in">Configurado</span>' : '<span class="pill out">Pendiente</span>',
          `<button type="button" data-manage="${escapeHtml(item.standId)}">Gestionar</button>`
        ]),
        empty: "Aún no hay emprendedores. Se registran solos desde el inicio o puedes crearlos con el botón."
      })}
    </section>`;
}

function newEntrepreneurModal() {
  openModal({
    title: "Crear emprendedor",
    html: `
      <form id="newEntrepreneurForm" class="form-grid">
        <label>Nombre<input name="name" required maxlength="60"></label>
        <label>Nombre del stand<input name="standName" required maxlength="60"></label>
        <label>Teléfono (opcional)<input name="phone" type="tel" maxlength="30"></label>
        <label>Correo<input name="email" type="email" required></label>
        <label>Contraseña inicial (mínimo 6 caracteres)<input name="password" type="text" minlength="6" required autocomplete="off"></label>
        <p class="small">El pago móvil lo configura el propio emprendedor al entrar.</p>
        <div class="modal-actions">
          <span class="spacer"></span>
          <button type="button" class="ghost" data-close>Cancelar</button>
          <button class="primary">Crear emprendedor</button>
        </div>
      </form>`,
    onBind(body) {
      body.querySelector("#newEntrepreneurForm").addEventListener("submit", async (event) => {
        event.preventDefault();
        try {
          state.entrepreneurs = await post("/api/entrepreneurs", Object.fromEntries(new FormData(event.currentTarget)));
          await refreshSnapshot();
          closeModal();
          notify("Emprendedor creado.", "good");
          render();
        } catch (error) {
          notify(error.message, "bad");
        }
      });
    }
  });
}

function managedEntrepreneurHtml() {
  const item = state.entrepreneurs.find((entry) => entry.standId === state.managedStandId);
  if (!item) return '<section class="section card"><p class="small">Emprendedor no encontrado.</p></section>';
  return `
    <section class="section card">
      <button type="button" class="ghost" data-manage="">← Volver a la lista</button>
      <h2 class="spaced-top">${escapeHtml(item.standName)}</h2>
      <div class="metrics">
        <div class="metric"><span class="small">Ventas</span><strong>${item.salesCount}</strong></div>
        <div class="metric"><span class="small">Total USD</span><strong>$ ${money(item.totalUsd)}</strong></div>
        <div class="metric"><span class="small">Productos</span><strong>${item.productCount}</strong></div>
      </div>
      <p class="small">Alta: ${new Date(item.createdAt).toLocaleDateString("es-VE")} · <a href="/?catalog=${encodeURIComponent(item.standId)}" target="_blank" rel="noopener">catálogo público</a></p>
      <hr>
      <h3>Datos del emprendedor</h3>
      <form id="editEntrepreneurForm" class="form-grid" data-user="${escapeHtml(item.userId)}">
        <label>Correo (no se puede cambiar)<input value="${escapeHtml(item.email)}" disabled></label>
        <label>Nombre<input name="name" value="${escapeHtml(item.owner)}" required maxlength="60"></label>
        <label>Nombre del stand<input name="standName" value="${escapeHtml(item.standName)}" required maxlength="60"></label>
        <label>Teléfono<input name="phone" type="tel" value="${escapeHtml(item.phone)}" maxlength="30"></label>
        <label>Nueva contraseña (déjalo vacío para no cambiarla)<input name="password" type="text" minlength="6" autocomplete="off"></label>
        <p class="small">Pago móvil: ${item.pagoMovilConfigured ? "ya configurado" : "pendiente"}. Lo gestiona el propio emprendedor desde su cuenta.</p>
        <button class="primary">Guardar datos</button>
      </form>
    </section>
    <section class="section card">
      <h2>Inventario de ${escapeHtml(item.standName)}</h2>
      ${inventoryHtml(item.standId)}
    </section>`;
}

function organizerRateHtml() {
  const data = state.rateData;
  const info = data?.info || state.snapshot?.rateInfo;
  const rate = info?.rate ?? state.snapshot?.rate ?? 0;
  return `
    <section class="section card rate-card">
      <div class="kicker">TASA DEL DÍA</div>
      <div class="rate-figure">Bs <strong>${money(rate)}</strong> <span>por USD</span></div>
      <p class="small">Fuente: ${escapeHtml(info?.sourceName || "—")}${info?.date ? ` · día ${formatDay(info.date)}` : ""}${info?.apiUpdatedAt ? ` · publicada por la API el ${escapeHtml(formatDateTime(info.apiUpdatedAt))}` : ""}</p>
      ${info?.stale ? `<div class="notice warn">Todavía no hay tasa de hoy; rige la última guardada${info.date ? ` (${formatDay(info.date)})` : ""}. Tráela de DolarApi o escríbela a mano.</div>` : ""}
      <p class="small">Cuántos bolívares vale un dólar hoy. Todos los precios en Bs se calculan con este valor. Se carga sola al empezar el día desde DolarApi Venezuela (BCV); tú decides si la dejas o la ajustas.</p>
      <div class="actions">
        <button type="button" class="primary" id="refreshRateBtn">Traer la tasa de DolarApi</button>
      </div>
      <hr>
      <form id="rateForm" class="form-grid">
        <label>O fíjala a mano (Bs por USD)<input id="rateInput" type="number" step="0.01" min="0.01" value="${inputNumber(rate)}" required></label>
        <button>Guardar tasa manual</button>
      </form>
    </section>
    <section class="section card">
      <h3>Historial de tasas</h3>
      ${dataTable({
        columns: [{ label: "Día" }, { label: "Tasa (Bs/USD)", num: true }, { label: "Fuente" }, { label: "Fijada" }],
        rows: (data?.history || []).map((entry) => [
          formatDay(entry.date),
          money(entry.rate),
          escapeHtml(entry.source === "dolarapi" ? "DolarApi (BCV)" : "Organizador"),
          escapeHtml(formatDateTime(entry.setAt))
        ]),
        empty: "Aún no hay tasas guardadas."
      })}
    </section>
    <section class="section card">
      <h3>Reiniciar demo</h3>
      <p class="small">Borra ventas, productos y emprendedores registrados y vuelve a los datos de ejemplo. La tasa se conserva. Los demás usuarios tendrán que iniciar sesión de nuevo.</p>
      <button id="resetBtn" class="danger">Reiniciar demo</button>
    </section>
    ${demoPanel()}`;
}

async function loadEntrepreneurs() {
  try {
    state.entrepreneurs = await api("/api/entrepreneurs");
    return true;
  } catch (error) {
    notify(error.message, "bad");
    return false;
  }
}

async function loadRates() {
  try {
    state.rateData = await api("/api/rates");
  } catch {
    state.rateData = null;
  }
}

async function organizerView() {
  state.tab = state.tab || "closing";
  if (state.tab === "entrepreneurs" && effectiveOnline()) await loadEntrepreneurs();
  if (state.tab === "rate" && effectiveOnline()) await loadRates();

  let body = "";
  if (state.tab === "closing") {
    body = `<section id="reports" class="section card"><h2>Cierre del día</h2><p class="small">Cargando…</p></section>`;
  } else if (state.tab === "entrepreneurs") {
    body = effectiveOnline() ? organizerEntrepreneursHtml() : '<section class="section card"><div class="notice warn">Necesitas internet para ver y gestionar emprendedores.</div></section>';
  } else {
    body = organizerRateHtml();
  }

  app.innerHTML = `
    <div class="dashboard">
      <section class="toolbar card">
        <div>
          <div class="kicker">ORGANIZADOR</div>
          <div class="small">${escapeHtml(state.user.name)} · cierre general, emprendedores y tasa del día</div>
        </div>
        <div class="actions">
          <button id="refreshBtn">Actualizar</button>
          <button id="logoutBtn" class="ghost">Cerrar sesión</button>
        </div>
      </section>
      ${offlineBanner()}
      ${tabsHtml([["closing", "Cierre del día"], ["entrepreneurs", "Emprendedores"], ["rate", "Tasa y sistema"]])}
      ${body}
    </div>`;

  bindCommon();
  app.querySelector("#refreshBtn").addEventListener("click", () => render());
  app.querySelectorAll("[data-manage]").forEach((button) => button.addEventListener("click", () => {
    state.managedStandId = button.dataset.manage || null;
    render();
  }));

  if (state.tab === "closing") await loadClosing();
  if (state.tab === "entrepreneurs") {
    app.querySelector("#newEntrepreneurBtn")?.addEventListener("click", newEntrepreneurModal);
    if (state.managedStandId) bindInventory(state.managedStandId);
    app.querySelector("#editEntrepreneurForm")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      try {
        state.entrepreneurs = await post("/api/entrepreneurs/update", { ...Object.fromEntries(new FormData(form)), userId: form.dataset.user });
        await refreshSnapshot();
        notify("Datos guardados.", "good");
        render();
      } catch (error) {
        notify(error.message, "bad");
      }
    });
  }
  if (state.tab === "rate") {
    const applyRate = async (message) => {
      await refreshSnapshot();
      notify(message, "good");
      render();
    };
    app.querySelector("#rateForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        const { info } = await post("/api/rate", { rate: Number(app.querySelector("#rateInput").value) });
        await applyRate(`Tasa guardada: Bs ${money(info.rate)} por USD.`);
      } catch (error) {
        notify(error.message, "bad");
      }
    });
    const refresh = app.querySelector("#refreshRateBtn");
    refresh.addEventListener("click", async () => {
      refresh.disabled = true;
      try {
        const { info } = await post("/api/rate/refresh");
        await applyRate(`Tasa de DolarApi: Bs ${money(info.rate)} por USD.`);
      } catch (error) {
        notify(error.message, "bad");
        refresh.disabled = false;
      }
    });
    const reset = app.querySelector("#resetBtn");
    reset.addEventListener("click", () => armedClick(reset, async () => {
      try {
        const result = await post("/api/reset-demo");
        adoptSnapshot(result.snapshot);
        state.queue = [];
        state.history = [];
        state.quota = {};
        state.conflicts = [];
        persist();
        notify("Demo reiniciada.", "good");
        render();
      } catch (error) {
        notify(error.message, "bad");
      }
    }));
  }
}

/* ---------- catálogo público ---------- */

function buyerCatalogView(standId) {
  const stand = state.snapshot?.stands?.find((item) => item.id === standId);
  const products = productsForStand(standId);
  app.innerHTML = `
    <section class="section card catalog-page">
      <div class="catalog-head">
        ${standMedia(stand, "head-media")}
        <div>
          <div class="kicker">CATÁLOGO</div>
          <h2>${escapeHtml(stand?.name || "Stand IW")}</h2>
          ${stand?.description ? `<p class="catalog-desc">${escapeHtml(stand.description)}</p>` : ""}
        </div>
      </div>
      <div class="products">
        ${products.map((product) => `
          <article class="product ${product.stock === 0 ? "soldout" : ""}">
            <h3>${escapeHtml(product.name)}</h3>
            <div class="price">$ ${money(product.priceUsd)} · Bs ${money(product.priceUsd * (state.snapshot?.rate || 0))}</div>
            <div class="stock">${product.stock === 0 ? "Agotado" : `Disponibles: ${product.stock}`}</div>
          </article>`).join("") || '<p class="small">Este stand aún no tiene productos.</p>'}
      </div>
      <p class="small"><a href="/">← Ir a la app de la feria</a></p>
    </section>`;
  bindMediaFallback();
}

/* ---------- arranque ---------- */

async function render() {
  updateNetworkBadge();
  const catalogStand = new URLSearchParams(location.search).get("catalog");
  if (!state.snapshot) await refreshSnapshot();
  if (catalogStand) return buyerCatalogView(catalogStand);
  if (!state.user) return loginView();
  if (isOrganizer()) return organizerView();
  return entrepreneurView();
}

window.addEventListener("online", async () => {
  updateNetworkBadge();
  await refreshSnapshot();
  await syncQueue();
  await refreshQuota();
  await ensureOfflineBuffer();
  render();
});
window.addEventListener("offline", () => {
  updateNetworkBadge();
  render();
});

// Si el servidor estaba caído al vender, reintenta solo.
setInterval(() => { if (state.queue.length) syncQueue(); }, 15000);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

(async function start() {
  await refreshSnapshot();
  await validateSession();
  await refreshStand();
  await refreshQuota();
  await syncQueue();
  await ensureOfflineBuffer();
  render();
})();
