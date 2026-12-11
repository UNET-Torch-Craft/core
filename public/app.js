const STORAGE_KEY = "iw-feria-client-v1";
const app = document.querySelector("#app");
const networkBadge = document.querySelector("#networkBadge");

const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
const state = {
  terminalId: saved.terminalId || crypto.randomUUID(),
  role: saved.role || null,
  standId: saved.standId || null,
  snapshot: saved.snapshot || null,
  quota: saved.quota || {},
  queue: saved.queue || [],
  history: saved.history || [],
  conflicts: saved.conflicts || [],
  cart: {},
  forceOffline: Boolean(saved.forceOffline)
};

function persist() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    terminalId: state.terminalId,
    role: state.role,
    standId: state.standId,
    snapshot: state.snapshot,
    quota: state.quota,
    queue: state.queue,
    history: state.history.slice(-50),
    conflicts: state.conflicts.slice(-20),
    forceOffline: state.forceOffline
  }));
}

function effectiveOnline() {
  return navigator.onLine && !state.forceOffline;
}

function money(n, decimals = 2) {
  return Number(n || 0).toLocaleString("es-VE", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  }[char]));
}

async function api(path, options = {}) {
  if (!effectiveOnline()) throw new Error("Sin conexión");
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || "Error de servidor");
  return payload;
}

function updateNetworkBadge() {
  const online = effectiveOnline();
  networkBadge.className = `badge ${online ? "online" : "offline"}`;
  networkBadge.textContent = online ? `● ONLINE · ${state.queue.length} pendientes` : `● OFFLINE · ${state.queue.length} en cola`;
}

async function refreshSnapshot() {
  try {
    const snapshot = await api("/api/bootstrap");
    state.snapshot = snapshot;
    persist();
  } catch {}
}

async function refreshQuota() {
  if (!state.standId) return;
  try {
    const quota = await api(`/api/quota?terminalId=${encodeURIComponent(state.terminalId)}&standId=${encodeURIComponent(state.standId)}`);
    state.quota = Object.fromEntries(quota.map((entry) => [entry.productId, entry.remaining]));
    persist();
  } catch {}
}

async function syncQueue() {
  if (!effectiveOnline() || state.queue.length === 0) return;
  const queued = [...state.queue];
  try {
    const payload = await api("/api/sync", {
      method: "POST",
      body: JSON.stringify({ sales: queued })
    });

    const byId = Object.fromEntries(payload.results.map((result) => [result.id, result]));
    const keep = [];
    for (const sale of queued) {
      const result = byId[sale.id];
      if (!result) {
        keep.push(sale);
        continue;
      }
      if (result.status === "rejected") {
        for (const item of sale.items) {
          state.quota[item.productId] = (state.quota[item.productId] || 0) + item.qty;
        }
        state.conflicts.unshift({ id: sale.id, reason: result.reason, at: new Date().toISOString() });
      }
    }
    state.queue = keep;
    state.snapshot = payload.snapshot;
    persist();
    updateNetworkBadge();
    render();
  } catch {}
}

function loginView() {
  const template = document.querySelector("#loginTemplate").content.cloneNode(true);
  const role = template.querySelector("#roleInput");
  const stand = template.querySelector("#standInput");
  const standWrap = template.querySelector("#standWrap");

  const stands = state.snapshot?.stands || [
    { id: "stand-a", name: "Café Andino" },
    { id: "stand-b", name: "Detalles IW" }
  ];
  stand.innerHTML = stands.map((item) => `<option value="${item.id}">${escapeHtml(item.name)}</option>`).join("");

  role.addEventListener("change", () => {
    standWrap.hidden = role.value === "organizer";
  });
  template.querySelector("#enterBtn").addEventListener("click", () => {
    state.role = role.value;
    state.standId = role.value === "entrepreneur" ? stand.value : null;
    state.cart = {};
    persist();
    render();
  });
  app.replaceChildren(template);
}

function productsForStand() {
  return (state.snapshot?.products || []).filter((product) => product.standId === state.standId);
}

function cartTotals() {
  let totalUsd = 0;
  for (const product of productsForStand()) {
    const qty = state.cart[product.id] || 0;
    totalUsd += qty * product.priceUsd;
  }
  const rate = Number(state.snapshot?.rate || 0);
  return { totalUsd, totalBs: totalUsd * rate };
}

function addToCart(productId) {
  const available = state.quota[productId] || 0;
  const inCart = state.cart[productId] || 0;
  if (inCart >= available) return alert("No hay más cupo offline reservado para este producto.");
  state.cart[productId] = inCart + 1;
  render();
}

function removeFromCart(productId) {
  const qty = state.cart[productId] || 0;
  if (qty <= 1) delete state.cart[productId];
  else state.cart[productId] = qty - 1;
  render();
}

async function prepareOffline() {
  if (!effectiveOnline()) return alert("Necesitas conexión para reservar cupos antes de quedar offline.");
  const quantities = {};
  for (const product of productsForStand()) {
    quantities[product.id] = Math.min(2, Number(product.availableToReserve || 0));
  }
  try {
    const payload = await api("/api/reserve", {
      method: "POST",
      body: JSON.stringify({ terminalId: state.terminalId, standId: state.standId, quantities })
    });
    state.quota = Object.fromEntries(payload.quota.map((entry) => [entry.productId, entry.remaining]));
    state.snapshot = payload.snapshot;
    persist();
    render();
  } catch (error) {
    alert(error.message);
  }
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
  if (totalUsd <= 0) return alert("Agrega al menos un producto.");

  const method = document.querySelector("#paymentMethod").value;
  const reference = document.querySelector("#mobileRef")?.value?.trim() || "";
  const destination = document.querySelector("#paymentDestination")?.value?.trim() || "Sin especificar";
  const receivedBs = Number(document.querySelector("#receivedBs")?.value || 0);
  const receivedUsd = Number(document.querySelector("#receivedUsd")?.value || 0);
  const rate = Number(state.snapshot?.rate || 0);

  if (method === "pago_movil") {
    if (!reference) return alert("La referencia de pago móvil es obligatoria.");
    if (localMobileReferenceExists(reference)) return alert("Referencia de pago móvil repetida.");
  }

  const paidBs = method === "pago_movil" ? totalBs : receivedBs + receivedUsd * rate;
  if (paidBs + 0.0001 < totalBs) return alert("Monto recibido insuficiente.");

  const changeBs = Math.max(0, paidBs - totalBs);
  const mixedChangeUsd = rate > 0 ? Math.floor((changeBs / rate) * 100) / 100 : 0;
  const mixedChangeBs = Math.max(0, changeBs - mixedChangeUsd * rate);

  const items = productsForStand()
    .filter((product) => (state.cart[product.id] || 0) > 0)
    .map((product) => ({
      productId: product.id,
      name: product.name,
      priceUsd: product.priceUsd,
      qty: state.cart[product.id]
    }));

  const sale = {
    id: crypto.randomUUID(),
    terminalId: state.terminalId,
    standId: state.standId,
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

  if (effectiveOnline()) await syncQueue();
}

function entrepreneurView() {
  const stand = state.snapshot?.stands?.find((item) => item.id === state.standId);
  const { totalUsd, totalBs } = cartTotals();
  const products = productsForStand();
  const offlineReady = products.length > 0 && products.every(
    (product) => (state.quota[product.id] || 0) > 0 || Number(product.stock || 0) === 0
  );

  app.innerHTML = `
    <div class="dashboard">
      <section class="toolbar card">
        <div>
          <div class="kicker">EMPRENDEDOR · ${escapeHtml(stand?.name || state.standId)}</div>
          <div class="small">Terminal <code>${state.terminalId.slice(0, 8)}</code> · tasa ${money(state.snapshot?.rate)} Bs/$</div>
        </div>
        <div class="actions">
          <button id="reserveBtn" ${offlineReady ? "disabled" : ""}>${offlineReady ? "✓ Listo sin internet" : "Preparar venta sin internet"}</button>
          <button id="offlineBtn" class="${state.forceOffline ? "warning" : "ghost"}">${state.forceOffline ? "Volver online" : "Simular corte"}</button>
          <button id="syncBtn">Sincronizar</button>
          <button id="calkitBtn" class="calkit-entry">⌨ Probar CalKit</button>
          <button id="logoutBtn" class="ghost">Cambiar rol</button>
        </div>
      </section>

      <div class="grid">
        <section class="section card col-8">
          <h2>Toca lo que vendiste</h2>
          <div class="products">
            ${products.map((product) => `
              <article class="product">
                <h3>${escapeHtml(product.name)}</h3>
                <div class="price">$ ${money(product.priceUsd)} · Bs ${money(product.priceUsd * (state.snapshot?.rate || 0))}</div>
                <div class="stock">Disponible aquí: <strong>${state.quota[product.id] || 0}</strong> · stock feria: ${product.stock}</div>
                <button data-add="${product.id}" ${(state.quota[product.id] || 0) <= (state.cart[product.id] || 0) ? "disabled" : ""}>+1 vendido</button>
              </article>
            `).join("")}
          </div>
          <hr>
          <div class="notice good">${offlineReady ? "✓ Listo para seguir vendiendo aunque se caiga internet." : "Prepara una vez la venta sin internet. El sistema protege el stock para no vender dos veces la última unidad."}</div>
        </section>

        <section class="section card col-4">
          <h2>Cobrar</h2>
          <div>
            ${products.filter((p) => state.cart[p.id]).map((product) => `
              <div class="cart-row">
                <span>${escapeHtml(product.name)} × ${state.cart[product.id]}</span>
                <button data-remove="${product.id}">−</button>
              </div>
            `).join("") || '<p class="small">Carrito vacío.</p>'}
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
          <button id="checkoutBtn" class="primary" style="width:100%;margin-top:14px">Cobrar y guardar</button>
        </section>

        <section class="section card col-12">
          <h3>Cola de sincronización</h3>
          <div class="metrics">
            <div class="metric"><span class="small">Pendientes</span><strong>${state.queue.length}</strong></div>
            <div class="metric"><span class="small">Ventas locales</span><strong>${state.history.length}</strong></div>
            <div class="metric"><span class="small">Conflictos</span><strong>${state.conflicts.length}</strong></div>
          </div>
          ${state.queue.slice(0,4).map((sale) => `<div class="queue-row"><code>${sale.id.slice(0,8)}</code><span>${sale.items.length} ítems · Bs ${money(sale.totalBs)}</span><span class="small">pendiente</span></div>`).join("")}
          ${state.conflicts.slice(0,2).map((item) => `<div class="notice bad" style="margin-top:8px">Venta ${item.id.slice(0,8)}: ${escapeHtml(item.reason)}</div>`).join("")}
        </section>
      </div>
    </div>
  `;

  document.querySelectorAll("[data-add]").forEach((button) => button.addEventListener("click", () => addToCart(button.dataset.add)));
  document.querySelectorAll("[data-remove]").forEach((button) => button.addEventListener("click", () => removeFromCart(button.dataset.remove)));
  document.querySelector("#reserveBtn").addEventListener("click", prepareOffline);
  document.querySelector("#syncBtn").addEventListener("click", syncQueue);
  document.querySelector("#calkitBtn").addEventListener("click", () => { location.href = "/calkit.html"; });
  document.querySelector("#offlineBtn").addEventListener("click", async () => {
    state.forceOffline = !state.forceOffline;
    persist();
    updateNetworkBadge();
    if (!state.forceOffline) {
      await refreshSnapshot();
      await syncQueue();
      await refreshQuota();
    }
    render();
  });
  document.querySelector("#logoutBtn").addEventListener("click", () => {
    state.role = null; state.standId = null; state.cart = {}; persist(); render();
  });
  document.querySelector("#checkoutBtn").addEventListener("click", checkout);

  const method = document.querySelector("#paymentMethod");
  method.addEventListener("change", renderPaymentFields);
  renderPaymentFields();
}

function paymentDestinationOptions(method) {
  if (method === "pago_movil") {
    return [
      ["Pago móvil principal", "Pago móvil principal"],
      ["Mercantil", "Mercantil"],
      ["Banesco", "Banesco"],
      ["Cuenta de tercero", "Cuenta de tercero"]
    ];
  }
  if (method === "divisas") {
    return [
      ["Caja USD", "Caja USD"],
      ["Binance", "Binance"],
      ["Bancolombia / Nequi", "Bancolombia / Nequi"],
      ["Cuenta de tercero", "Cuenta de tercero"]
    ];
  }
  return [
    ["Caja Bs", "Caja Bs"],
    ["Caja USD", "Caja USD"],
    ["Caja mixta", "Caja mixta"]
  ];
}

function paymentDestinationField(method) {
  const options = paymentDestinationOptions(method)
    .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
    .join("");
  return `
    <label>¿Dónde quedó el dinero?
      <select id="paymentDestination">${options}</select>
    </label>
  `;
}

function renderPaymentFields() {
  const fields = document.querySelector("#paymentFields");
  if (!fields) return;
  const method = document.querySelector("#paymentMethod").value;
  const { totalBs, totalUsd } = cartTotals();

  if (method === "pago_movil") {
    fields.innerHTML = `
      ${paymentDestinationField(method)}
      <label>Referencia
        <input id="mobileRef" placeholder="Ej. 834921">
      </label>
      <div class="notice">Monto exacto: Bs ${money(totalBs)}</div>
    `;
  } else if (method === "divisas") {
    fields.innerHTML = `
      ${paymentDestinationField(method)}
      <label>USD recibidos
        <input id="receivedUsd" type="number" min="0" step="0.01" value="${money(totalUsd).replace(",", ".")}">
      </label>
      <label>Bs recibidos
        <input id="receivedBs" type="number" min="0" step="0.01" value="0">
      </label>
    `;
  } else {
    fields.innerHTML = `
      ${paymentDestinationField(method)}
      <label>Bs recibidos
        <input id="receivedBs" type="number" min="0" step="0.01" value="${money(totalBs).replace(",", ".")}">
      </label>
      <label>USD recibidos
        <input id="receivedUsd" type="number" min="0" step="0.01" value="0">
      </label>
    `;
  }

  const update = () => {
    const preview = document.querySelector("#changePreview");
    if (!preview || method === "pago_movil") return;
    const bs = Number(document.querySelector("#receivedBs")?.value || 0);
    const usd = Number(document.querySelector("#receivedUsd")?.value || 0);
    const rate = Number(state.snapshot?.rate || 0);
    const changeBs = Math.max(0, bs + usd * rate - totalBs);
    const changeUsd = rate > 0 ? Math.floor((changeBs / rate) * 100) / 100 : 0;
    const restBs = Math.max(0, changeBs - changeUsd * rate);
    preview.textContent = `Vuelto mixto sugerido: $${money(changeUsd)} + Bs ${money(restBs)}`;
  };
  fields.querySelectorAll("input").forEach((input) => input.addEventListener("input", update));
  update();
}

async function organizerView() {
  app.innerHTML = `
    <div class="dashboard">
      <section class="toolbar card">
        <div>
          <div class="kicker">ORGANIZADOR</div>
          <div class="small">Cierre del día y control de tasa</div>
        </div>
        <div class="actions">
          <button id="refreshReports">Actualizar</button>
          <button id="logoutBtn" class="ghost">Cambiar rol</button>
        </div>
      </section>
      <div class="grid">
        <section class="section card col-4">
          <h2>Tasa del día</h2>
          <label>Bs por USD
            <input id="rateInput" type="number" step="0.01" min="0.01" value="${state.snapshot?.rate || 100}">
          </label>
          <button id="rateBtn" class="primary" style="width:100%;margin-top:12px">Guardar tasa</button>
          <hr>
          <button id="resetBtn" class="danger" style="width:100%">Reiniciar demo</button>
        </section>
        <section id="reports" class="section card col-8">
          <h2>Cierre del día</h2>
          <p class="small">Cargando…</p>
        </section>
      </div>
    </div>
  `;

  document.querySelector("#logoutBtn").addEventListener("click", () => {
    state.role = null; persist(); render();
  });
  document.querySelector("#refreshReports").addEventListener("click", loadReports);
  document.querySelector("#rateBtn").addEventListener("click", async () => {
    try {
      const result = await api("/api/rate", {
        method: "POST",
        body: JSON.stringify({ rate: Number(document.querySelector("#rateInput").value) })
      });
      state.snapshot.rate = result.rate;
      persist();
      await loadReports();
    } catch (error) {
      alert(error.message);
    }
  });
  document.querySelector("#resetBtn").addEventListener("click", async () => {
    if (!confirm("¿Reiniciar ventas y stock de la demo?")) return;
    try {
      const result = await api("/api/reset-demo", { method: "POST", body: "{}" });
      state.snapshot = result.snapshot;
      state.queue = [];
      state.history = [];
      state.quota = {};
      state.conflicts = [];
      persist();
      render();
    } catch (error) {
      alert(error.message);
    }
  });
  await loadReports();
}

function paymentLabel(method) {
  return {
    efectivo: "Efectivo",
    pago_movil: "Pago móvil",
    divisas: "Divisas"
  }[method] || method;
}

function closingRows(bucket, labeler = (value) => value) {
  const rows = Object.entries(bucket || {})
    .sort((a, b) => b[1].totalUsd - a[1].totalUsd);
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
    </div>
  `).join("");
}

async function loadReports() {
  const target = document.querySelector("#reports");
  if (!target) return;
  try {
    const reports = await api("/api/reports");
    await refreshSnapshot();
    target.innerHTML = `
      <div class="kicker">CIERRE DEL DÍA</div>
      <h2>Terminó la locura. Esto fue lo que pasó.</h2>
      <div class="metrics">
        <div class="metric"><span class="small">Ventas</span><strong>${reports.general.salesCount}</strong></div>
        <div class="metric"><span class="small">Total USD</span><strong>$ ${money(reports.general.totalUsd)}</strong></div>
        <div class="metric"><span class="small">Equiv. Bs</span><strong>${money(reports.general.totalBs)}</strong></div>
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
        <div class="report-row">
          <span>${index + 1}. ${escapeHtml(product.name)}</span>
          <strong>${product.qty} uds.</strong>
        </div>
      `).join("") || '<p class="small">Aún no hay ventas sincronizadas.</p>'}

      <hr>
      <h3>Por stand</h3>
      ${reports.stands.map((stand) => `
        <div class="report-row">
          <div>
            <strong>${escapeHtml(stand.standName)}</strong>
            <div class="small">${stand.salesCount} ventas · Efectivo ${stand.byPayment.efectivo || 0} · Móvil ${stand.byPayment.pago_movil || 0} · Divisas ${stand.byPayment.divisas || 0}</div>
          </div>
          <div><strong>$ ${money(stand.totalUsd)}</strong><div class="small">Bs ${money(stand.totalBs)}</div></div>
        </div>
      `).join("")}

      <hr>
      <h3>Inventario físico restante</h3>
      ${(state.snapshot?.products || []).map((product) => `<div class="report-row"><span>${escapeHtml(product.name)}</span><strong>${product.stock}</strong></div>`).join("")}
    `;
  } catch (error) {
    target.innerHTML = `<div class="notice bad">Sin conexión: el cierre general se consolida al volver online. Las ventas del emprendedor siguen guardadas localmente.</div>`;
  }
}

function buyerCatalogView(standId) {
  const stand = state.snapshot?.stands?.find((item) => item.id === standId);
  const products = (state.snapshot?.products || []).filter((product) => product.standId === standId);
  app.innerHTML = `
    <section class="section card">
      <div class="kicker">CATÁLOGO COMPRADOR</div>
      <h2>${escapeHtml(stand?.name || "Stand IW")}</h2>
      <div class="products">
        ${products.map((product) => `
          <article class="product">
            <h3>${escapeHtml(product.name)}</h3>
            <div class="price">$ ${money(product.priceUsd)} · Bs ${money(product.priceUsd * (state.snapshot?.rate || 0))}</div>
            <div class="stock">Disponibles: ${product.stock}</div>
          </article>
        `).join("")}
      </div>
      <p class="small">Esta vista pública está lista para enlazarse desde un QR del stand.</p>
    </section>
  `;
}

async function render() {
  updateNetworkBadge();
  const catalogStand = new URLSearchParams(location.search).get("catalog");
  if (!state.snapshot) await refreshSnapshot();
  if (catalogStand) return buyerCatalogView(catalogStand);
  if (!state.role) return loginView();
  if (state.role === "organizer") return organizerView();
  return entrepreneurView();
}

window.addEventListener("online", async () => {
  updateNetworkBadge();
  await refreshSnapshot();
  await syncQueue();
  await refreshQuota();
  render();
});
window.addEventListener("offline", () => {
  updateNetworkBadge();
  render();
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

refreshSnapshot()
  .then(refreshQuota)
  .then(syncQueue)
  .finally(render);
