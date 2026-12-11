const STORAGE_KEY = "iw-feria-client-v2";
const OFFLINE_BUFFER = 2; // unidades por producto que cada caja aparta para vender sin internet
const app = document.querySelector("#app");
const networkBadge = document.querySelector("#networkBadge");
const toastEl = document.querySelector("#toast");

const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
const state = {
  terminalId: saved.terminalId || crypto.randomUUID(),
  token: saved.token || null,
  user: saved.user || null,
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
  entrepreneurs: []
};

let syncing = false;
let preparing = false;

function persist() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    terminalId: state.terminalId,
    token: state.token,
    user: state.user,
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
  state.quota = {};
  state.cart = {};
  state.tab = null;
  state.managedStandId = null;
  state.forceOffline = false;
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

/* ---------- inicio / cuentas ---------- */

async function loginView() {
  const stands = state.snapshot?.stands || [];
  let demoAccounts = [];
  try {
    demoAccounts = await api("/api/demo-accounts");
  } catch {}
  const registering = state.authMode === "register";

  app.innerHTML = `
    <section class="hero card">
      <div>
        <p class="kicker">Punto de venta para la feria</p>
        <h2>Cobra, lleva tu inventario y cierra el día sin cuadernos.</h2>
        <p>Toca lo que vendiste, elige cómo te pagaron y sigue atendiendo. La app calcula los bolívares con la tasa del día, el vuelto y el stock que te queda. Si se cae el internet, sigues vendiendo: las ventas se guardan y se envían solas al volver.</p>
        <ol class="steps">
          <li><strong>Crea tu cuenta</strong> con tu correo y el nombre de tu stand.</li>
          <li><strong>Carga tus productos</strong> con precio en USD y cantidad.</li>
          <li><strong>Vende</strong> tocando cada producto.</li>
          <li><strong>Cierra el día</strong> y mira cuánto vendiste y dónde quedó el dinero.</li>
        </ol>
        <p class="small">¿Organizas la feria? Entra con tu cuenta de organizador para gestionar emprendedores, la tasa del día y el cierre general.</p>
      </div>
      <div class="auth-box">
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
            <label>Contraseña (mínimo 6 caracteres)<input name="password" type="password" autocomplete="new-password" minlength="6" required></label>
            <button class="primary">Crear cuenta y empezar</button>
          </form>` : `
          <form id="loginForm" class="form-grid">
            <label>Correo<input name="email" type="email" autocomplete="username" required></label>
            <label>Contraseña<input name="password" type="password" autocomplete="current-password" required></label>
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
      <section class="section card">
        <h3>Catálogos de los stands</h3>
        <p class="small">Lo que ve un comprador. Cada enlace puede convertirse en un QR del stand.</p>
        <div class="stand-links">
          ${stands.map((stand) => `<a class="chip" href="/?catalog=${encodeURIComponent(stand.id)}">${escapeHtml(stand.name)}</a>`).join("")}
        </div>
      </section>` : ""}
  `;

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

function inventoryHtml(standId) {
  const products = productsForStand(standId);
  const rate = Number(state.snapshot?.rate || 0);
  const offline = !effectiveOnline();
  return `
    ${offline ? '<div class="notice warn">Necesitas internet para cambiar el inventario. Mientras tanto puedes seguir vendiendo.</div>' : ""}
    <form class="inv-add" data-inv-add="${escapeHtml(standId)}">
      <h3>Agregar producto</h3>
      <div class="inv-row">
        <label>Nombre<input name="name" required maxlength="60" placeholder="Ej. Empanada de queso"></label>
        <label>Precio (USD)<input name="priceUsd" type="number" step="0.01" min="0.01" required placeholder="2.50"></label>
        <label>Cantidad en stock<input name="stock" type="number" step="1" min="0" required placeholder="20"></label>
        <button class="primary" ${offline ? "disabled" : ""}>Agregar</button>
      </div>
    </form>
    <h3>Productos (${products.length})</h3>
    ${products.map((product) => `
      <form class="inv-item" data-inv-save="${escapeHtml(product.id)}">
        <div class="inv-row">
          <label>Nombre<input name="name" value="${escapeHtml(product.name)}" required maxlength="60"></label>
          <label>Precio (USD)<input name="priceUsd" type="number" step="0.01" min="0.01" value="${inputNumber(product.priceUsd)}" required></label>
          <label>Stock<input name="stock" type="number" step="1" min="0" value="${product.stock}" required></label>
          <div class="inv-actions">
            <button ${offline ? "disabled" : ""}>Guardar</button>
            <button type="button" class="danger" data-inv-delete="${escapeHtml(product.id)}" ${offline ? "disabled" : ""}>Eliminar</button>
          </div>
        </div>
        <div class="small">Se cobra a Bs ${money(product.priceUsd * rate)} con la tasa de hoy.</div>
      </form>`).join("") || '<p class="small">Aún no hay productos. Agrega el primero arriba.</p>'}
  `;
}

async function mutateProducts(path, body, message) {
  const scrollY = window.scrollY;
  const payload = await post(path, body);
  adoptSnapshot(payload.snapshot);
  if (isEntrepreneur()) await ensureOfflineBuffer();
  notify(message, "good");
  await render();
  window.scrollTo(0, scrollY);
}

function bindInventory() {
  app.querySelectorAll("form[data-inv-add], form[data-inv-save]").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = Object.fromEntries(new FormData(form));
      try {
        if (form.dataset.invAdd !== undefined) {
          await mutateProducts("/api/products", { ...data, standId: form.dataset.invAdd }, `Producto "${data.name}" agregado.`);
        } else {
          await mutateProducts("/api/products/update", { ...data, productId: form.dataset.invSave }, "Cambios guardados.");
        }
      } catch (error) {
        notify(error.message, "bad");
      }
    });
  });
  app.querySelectorAll("[data-inv-delete]").forEach((button) => button.addEventListener("click", () => {
    armedClick(button, async () => {
      try {
        await mutateProducts("/api/products/delete", { productId: button.dataset.invDelete }, "Producto eliminado.");
      } catch (error) {
        notify(error.message, "bad");
      }
    });
  }));
}

/* ---------- cierre del día ---------- */

function paymentLabel(method) {
  return { efectivo: "Efectivo", pago_movil: "Pago móvil", divisas: "Divisas" }[method] || method;
}

function closingRows(bucket, labeler = (value) => value) {
  const rows = Object.entries(bucket || {}).sort((a, b) => b[1].totalUsd - a[1].totalUsd);
  if (rows.length === 0) return '<p class="small">Aún no hay ventas sincronizadas.</p>';
  return rows.map(([key, summary]) => `
    <div class="report-row">
      <div>
        <strong>${escapeHtml(labeler(key))}</strong>
        <div class="small">${summary.salesCount} venta${summary.salesCount === 1 ? "" : "s"}</div>
      </div>
      <div>
        <strong>$ ${money(summary.totalUsd)}</strong>
        <div class="small">Bs ${money(summary.totalBs)}</div>
      </div>
    </div>`).join("");
}

function closingHtml(reports, { standId = null } = {}) {
  const products = standId ? productsForStand(standId) : (state.snapshot?.products || []);
  return `
    <div class="kicker">CIERRE DEL DÍA</div>
    <h2>${standId ? "Así te fue hoy" : "Terminó la locura. Esto fue lo que pasó."}</h2>
    <div class="metrics">
      <div class="metric"><span class="small">Ventas</span><strong>${reports.general.salesCount}</strong></div>
      <div class="metric"><span class="small">Total USD</span><strong>$ ${money(reports.general.totalUsd)}</strong></div>
      <div class="metric"><span class="small">Equivalente en Bs</span><strong>${money(reports.general.totalBs)}</strong></div>
    </div>
    <hr>
    <h3>¿Dónde debería estar el dinero?</h3>
    ${closingRows(reports.general.byDestination)}
    <hr>
    <h3>Cómo pagaron</h3>
    ${closingRows(reports.general.paymentTotals, paymentLabel)}
    <hr>
    <h3>Lo más vendido</h3>
    ${(reports.general.topProducts || []).slice(0, 5).map((product, index) => `
      <div class="report-row"><span>${index + 1}. ${escapeHtml(product.name)}</span><strong>${product.qty} uds.</strong></div>
    `).join("") || '<p class="small">Aún no hay ventas sincronizadas.</p>'}
    ${standId ? "" : `
      <hr>
      <h3>Por stand</h3>
      ${reports.stands.map((stand) => `
        <div class="report-row">
          <div>
            <strong>${escapeHtml(stand.standName)}</strong>
            <div class="small">${stand.salesCount} ventas · Efectivo ${stand.byPayment.efectivo || 0} · Móvil ${stand.byPayment.pago_movil || 0} · Divisas ${stand.byPayment.divisas || 0}</div>
          </div>
          <div><strong>$ ${money(stand.totalUsd)}</strong><div class="small">Bs ${money(stand.totalBs)}</div></div>
        </div>`).join("")}`}
    <hr>
    <h3>Inventario restante</h3>
    ${products.map((product) => `<div class="report-row"><span>${escapeHtml(product.name)}</span><strong>${product.stock}</strong></div>`).join("") || '<p class="small">Sin productos.</p>'}
  `;
}

async function loadClosing(standId = null) {
  const target = app.querySelector("#reports");
  if (!target) return;
  try {
    const reports = await api("/api/reports");
    await refreshSnapshot();
    target.innerHTML = closingHtml(reports, { standId });
  } catch (error) {
    const local = state.history.length;
    target.innerHTML = `<div class="notice warn">${escapeHtml(error.message)} El cierre se arma cuando vuelva la conexión${standId ? ` — en este equipo hay ${local} venta${local === 1 ? "" : "s"} guardada${local === 1 ? "" : "s"}` : ""}.</div>`;
  }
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

async function checkout() {
  const { totalUsd, totalBs } = cartTotals();
  if (totalUsd <= 0) return notify("Agrega al menos un producto.", "bad");

  const method = app.querySelector("#paymentMethod").value;
  const reference = app.querySelector("#mobileRef")?.value?.trim() || "";
  const destination = app.querySelector("#paymentDestination")?.value?.trim() || "Sin especificar";
  const receivedBs = Number(app.querySelector("#receivedBs")?.value || 0);
  const receivedUsd = Number(app.querySelector("#receivedUsd")?.value || 0);
  const rate = Number(state.snapshot?.rate || 0);

  if (method === "pago_movil") {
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
    id: crypto.randomUUID(),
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

function paymentDestinationOptions(method) {
  if (method === "pago_movil") return ["Pago móvil principal", "Mercantil", "Banesco", "Cuenta de tercero"];
  if (method === "divisas") return ["Caja USD", "Binance", "Bancolombia / Nequi", "Cuenta de tercero"];
  return ["Caja Bs", "Caja USD", "Caja mixta"];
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
    fields.innerHTML = `
      ${destination}
      <label>Referencia del pago<input id="mobileRef" placeholder="Ej. 834921" autocomplete="off"></label>
      <div class="notice">Monto exacto: Bs ${money(totalBs)}</div>`;
  } else if (method === "divisas") {
    fields.innerHTML = `
      ${destination}
      <label>USD recibidos<input id="receivedUsd" type="number" min="0" step="0.01" value="${inputNumber(totalUsd)}"></label>
      <label>Bs recibidos<input id="receivedBs" type="number" min="0" step="0.01" value="0"></label>`;
  } else {
    fields.innerHTML = `
      ${destination}
      <label>Bs recibidos<input id="receivedBs" type="number" min="0" step="0.01" value="${inputNumber(totalBs)}"></label>
      <label>USD recibidos<input id="receivedUsd" type="number" min="0" step="0.01" value="0"></label>`;
  }

  const update = () => {
    const preview = app.querySelector("#changePreview");
    if (!preview || method === "pago_movil") return;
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

function entrepreneurView() {
  const stand = state.snapshot?.stands?.find((item) => item.id === state.user.standId);
  state.tab = state.tab || "sell";
  const standUrl = `${location.origin}/?catalog=${encodeURIComponent(state.user.standId)}`;

  let body = "";
  if (state.tab === "sell") body = sellTabHtml();
  else if (state.tab === "inventory") {
    body = `
      <section class="section card">
        <h2>Mi inventario</h2>
        <p class="small">Estos son los productos que vendes. El precio es en USD; los bolívares se calculan con la tasa del día (Bs ${money(state.snapshot?.rate)} por USD).</p>
        ${inventoryHtml(state.user.standId)}
      </section>`;
  } else {
    body = `<section id="reports" class="section card"><h2>Mi cierre del día</h2><p class="small">Cargando…</p></section>`;
  }

  app.innerHTML = `
    <div class="dashboard">
      <section class="toolbar card">
        <div>
          <div class="kicker">${escapeHtml(stand?.name || "Mi stand")}</div>
          <div class="small">${escapeHtml(state.user.name)} · tasa ${money(state.snapshot?.rate)} Bs por USD · <a href="${escapeHtml(standUrl)}" target="_blank" rel="noopener">catálogo público</a></div>
        </div>
        <div class="actions"><button id="logoutBtn" class="ghost">Cerrar sesión</button></div>
      </section>
      ${offlineBanner()}
      ${tabsHtml([["sell", "Vender"], ["inventory", "Mi inventario"], ["closing", "Mi cierre del día"]])}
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
    bindInventory();
  } else {
    loadClosing(state.user.standId);
  }
}

/* ---------- vista del organizador ---------- */

function organizerEntrepreneursHtml() {
  if (state.managedStandId) return managedEntrepreneurHtml();
  return `
    <section class="section card">
      <h2>Emprendedores</h2>
      ${state.entrepreneurs.map((item) => `
        <div class="report-row">
          <div>
            <strong>${escapeHtml(item.standName)}</strong>
            <div class="small">${escapeHtml(item.owner)} · ${escapeHtml(item.email)}${item.phone ? ` · ${escapeHtml(item.phone)}` : ""}</div>
            <div class="small">${item.productCount} producto${item.productCount === 1 ? "" : "s"} · ${item.salesCount} venta${item.salesCount === 1 ? "" : "s"} · $ ${money(item.totalUsd)}</div>
          </div>
          <button type="button" data-manage="${escapeHtml(item.standId)}">Gestionar</button>
        </div>`).join("") || '<p class="small">Aún no hay emprendedores. Se registran solos desde el inicio o puedes crearlos aquí abajo.</p>'}
      <hr>
      <details>
        <summary>Crear un emprendedor</summary>
        <form id="newEntrepreneurForm" class="form-grid spaced">
          <label>Nombre<input name="name" required maxlength="60"></label>
          <label>Nombre del stand<input name="standName" required maxlength="60"></label>
          <label>Teléfono (opcional)<input name="phone" type="tel" maxlength="30"></label>
          <label>Correo<input name="email" type="email" required></label>
          <label>Contraseña inicial (mínimo 6 caracteres)<input name="password" type="text" minlength="6" required autocomplete="off"></label>
          <button class="primary">Crear emprendedor</button>
        </form>
      </details>
    </section>`;
}

function managedEntrepreneurHtml() {
  const item = state.entrepreneurs.find((entry) => entry.standId === state.managedStandId);
  if (!item) return '<section class="section card"><p class="small">Emprendedor no encontrado.</p></section>';
  return `
    <section class="section card">
      <button type="button" class="ghost" data-manage="">← Volver a la lista</button>
      <h2>${escapeHtml(item.standName)}</h2>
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
        <button class="primary">Guardar datos</button>
      </form>
    </section>
    <section class="section card">
      <h2>Inventario de ${escapeHtml(item.standName)}</h2>
      ${inventoryHtml(item.standId)}
    </section>`;
}

function organizerRateHtml() {
  return `
    <section class="section card">
      <h2>Tasa del día</h2>
      <p class="small">Cuántos bolívares vale un dólar hoy. Todos los precios en Bs se calculan con este valor.</p>
      <form id="rateForm" class="form-grid">
        <label>Bs por USD<input id="rateInput" type="number" step="0.01" min="0.01" value="${inputNumber(state.snapshot?.rate || 100)}" required></label>
        <button class="primary">Guardar tasa</button>
      </form>
    </section>
    <section class="section card">
      <h3>Reiniciar demo</h3>
      <p class="small">Borra ventas, productos y emprendedores registrados y vuelve a los datos de ejemplo. Los demás usuarios tendrán que iniciar sesión de nuevo.</p>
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

async function organizerView() {
  state.tab = state.tab || "closing";
  if (state.tab === "entrepreneurs" && effectiveOnline()) await loadEntrepreneurs();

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
    bindInventory();
    app.querySelector("#newEntrepreneurForm")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        state.entrepreneurs = await post("/api/entrepreneurs", Object.fromEntries(new FormData(event.currentTarget)));
        await refreshSnapshot();
        notify("Emprendedor creado.", "good");
        render();
      } catch (error) {
        notify(error.message, "bad");
      }
    });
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
    app.querySelector("#rateForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        const result = await post("/api/rate", { rate: Number(app.querySelector("#rateInput").value) });
        state.snapshot.rate = result.rate;
        persist();
        notify(`Tasa guardada: Bs ${money(result.rate)} por USD.`, "good");
        render();
      } catch (error) {
        notify(error.message, "bad");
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
    <section class="section card">
      <div class="kicker">CATÁLOGO</div>
      <h2>${escapeHtml(stand?.name || "Stand IW")}</h2>
      <div class="products">
        ${products.map((product) => `
          <article class="product ${product.stock === 0 ? "soldout" : ""}">
            <h3>${escapeHtml(product.name)}</h3>
            <div class="price">$ ${money(product.priceUsd)} · Bs ${money(product.priceUsd * (state.snapshot?.rate || 0))}</div>
            <div class="stock">${product.stock === 0 ? "Agotado" : `Disponibles: ${product.stock}`}</div>
          </article>`).join("") || '<p class="small">Este stand aún no tiene productos.</p>'}
      </div>
      <p class="small"><a href="/">Ir a la app de la feria</a></p>
    </section>`;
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
  await refreshQuota();
  await syncQueue();
  await ensureOfflineBuffer();
  render();
})();
