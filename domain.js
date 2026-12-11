const crypto = require("node:crypto");
const { todayKey, SOURCE_NAME } = require("./rates");

const DEFAULT_RATE = 100;
const MAX_NAME = 60;
const MAX_PRICE_USD = 100000;
const MAX_STOCK = 100000;
const MAX_DESCRIPTION = 200;
const MAX_URL = 300;

// Estado canónico: listas (rates, users, stands, products, stockOrders, sales) y mapas (sessions, reservations).
// `saleIds` y `mobileRefs` son índices derivados de `sales`; `rebuildIndexes` los reconstruye al cargar.
// `rates` es el historial de la tasa (un documento por día); sobrevive al reinicio de la demo.
function createInitialState({ rates = [] } = {}) {
  const products = [
    { id: "cafe", standId: "stand-a", name: "Café frío", priceUsd: 2.5, available: 8 },
    { id: "brownie", standId: "stand-a", name: "Brownie", priceUsd: 1.5, available: 6 },
    { id: "sticker", standId: "stand-b", name: "Pack de stickers", priceUsd: 1.0, available: 10 },
    { id: "llavero", standId: "stand-b", name: "Llavero IW", priceUsd: 3.0, available: 5 }
  ];
  const createdAt = new Date().toISOString();
  return {
    rates,
    users: [],
    sessions: {},
    stands: [
      {
        id: "stand-a", name: "Café Andino", owner: "Emprendedor A", phone: "", imageUrl: "", pagoMovil: null,
        description: "Café frío, brownies y dulces caseros para aguantar la jornada."
      },
      {
        id: "stand-b", name: "Detalles IW", owner: "Emprendedor B", phone: "", imageUrl: "", pagoMovil: null,
        description: "Stickers, llaveros y recuerdos de la Industrial Week."
      }
    ],
    products,
    stockOrders: products.map((product) => ({
      id: `ord-seed-${product.id}`,
      standId: product.standId,
      kind: "inicial",
      note: "Stock inicial",
      createdAt,
      createdBy: { userId: null, name: "Sistema" },
      lines: [{ productId: product.id, productName: product.name, delta: product.available, stockBefore: 0, stockAfter: product.available }]
    })),
    reservations: {},
    sales: [],
    saleIds: {},
    mobileRefs: {}
  };
}

function rebuildIndexes(state) {
  state.saleIds = {};
  state.mobileRefs = {};
  for (const sale of state.sales) {
    state.saleIds[sale.id] = true;
    if (sale.payment?.method === "pago_movil" && sale.payment.reference) {
      state.mobileRefs[String(sale.payment.reference).trim().toUpperCase()] = sale.id;
    }
  }
  return state;
}

/* ---------- tasa del día ---------- */

// La tasa vigente es la del día más reciente; sin historial rige un valor inicial.
function currentRate(state) {
  const latest = state.rates.reduce((best, item) => (!best || item.date > best.date ? item : best), null);
  if (!latest) return { rate: DEFAULT_RATE, date: null, source: "default", apiUpdatedAt: null, setAt: null };
  return latest;
}

// Una tasa por día: fijar otra el mismo día reemplaza la anterior.
function setRate(state, rate, { source = "manual", apiUpdatedAt = null, now = new Date() } = {}) {
  const parsed = Number(rate);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1e9) throw new Error("Tasa inválida");
  if (!["manual", "dolarapi"].includes(source)) throw new Error("Fuente de tasa inválida");
  const date = todayKey(now);
  const entry = { id: date, date, rate: Math.round(parsed * 100) / 100, source, apiUpdatedAt, setAt: now.toISOString() };
  const index = state.rates.findIndex((item) => item.id === date);
  if (index === -1) state.rates.push(entry);
  else state.rates[index] = entry;
  return entry;
}

function rateInfo(state, now = new Date()) {
  const { rate, date, source, apiUpdatedAt, setAt } = currentRate(state);
  return {
    rate,
    date,
    source,
    sourceName: source === "dolarapi" ? SOURCE_NAME : source === "manual" ? "Organizador" : "Valor inicial",
    apiUpdatedAt,
    setAt,
    stale: date !== todayKey(now)
  };
}

function reservationKey(terminalId, productId) {
  return `${terminalId}::${productId}`;
}

function physicalStock(state, productId) {
  const product = state.products.find((item) => item.id === productId);
  if (!product) return 0;
  let reserved = 0;
  for (const reservation of Object.values(state.reservations)) {
    if (reservation.productId === productId) reserved += reservation.remaining;
  }
  return product.available + reserved;
}

// Vista pública: nada de contacto ni cuentas, solo lo que ve un comprador.
function getSnapshot(state) {
  return {
    rate: currentRate(state).rate,
    rateInfo: rateInfo(state),
    stands: state.stands.map((stand) => ({
      id: stand.id,
      name: stand.name,
      description: stand.description || "",
      imageUrl: stand.imageUrl || ""
    })),
    products: state.products.map((product) => ({
      ...product,
      stock: physicalStock(state, product.id),
      availableToReserve: product.available
    }))
  };
}

function reservedUnits(state, productId) {
  return physicalStock(state, productId) - (state.products.find((item) => item.id === productId)?.available || 0);
}

function cleanText(value, label, { required = true, max = MAX_NAME } = {}) {
  const text = String(value ?? "").trim().replace(/\s+/g, " ");
  if (required && !text) throw new Error(`${label} es obligatorio`);
  if (text.length > max) throw new Error(`${label} no puede pasar de ${max} caracteres`);
  return text;
}

function parsePrice(value) {
  const price = Number(value);
  if (!Number.isFinite(price) || price <= 0 || price > MAX_PRICE_USD) {
    throw new Error("El precio en USD debe ser mayor que 0");
  }
  return Math.round(price * 100) / 100;
}

function parseStock(value) {
  const stock = Number(value);
  if (!Number.isInteger(stock) || stock < 0 || stock > MAX_STOCK) {
    throw new Error("El stock debe ser un número entero de 0 o más");
  }
  return stock;
}

function findStand(state, standId) {
  const stand = state.stands.find((item) => item.id === standId);
  if (!stand) throw new Error("Stand no encontrado");
  return stand;
}

function createStand(state, { name, owner, phone }) {
  const stand = {
    id: `stand-${crypto.randomBytes(4).toString("hex")}`,
    name: cleanText(name, "El nombre del stand"),
    owner: cleanText(owner, "El nombre del emprendedor"),
    phone: cleanText(phone, "El teléfono", { required: false, max: 30 }),
    description: "",
    imageUrl: "",
    pagoMovil: null
  };
  state.stands.push(stand);
  return stand;
}

// Datos de contacto que gestiona el organizador. Descripción, imagen y pago móvil son del emprendedor.
function updateStand(state, standId, { name, owner, phone }) {
  const stand = findStand(state, standId);
  stand.name = cleanText(name, "El nombre del stand");
  stand.owner = cleanText(owner, "El nombre del emprendedor");
  stand.phone = cleanText(phone, "El teléfono", { required: false, max: 30 });
  return stand;
}

function cleanImageUrl(value) {
  const url = String(value ?? "").trim();
  if (!url) return "";
  if (url.length > MAX_URL) throw new Error(`El enlace de la imagen no puede pasar de ${MAX_URL} caracteres`);
  if (!/^(https?:\/\/|\/)[^\s]*$/i.test(url)) throw new Error("La imagen debe ser un enlace http(s) o una ruta que empiece con /");
  return url;
}

// Lo que el emprendedor cuenta de su stand en el catálogo público.
function updateStandProfile(state, standId, { description, imageUrl }) {
  const stand = findStand(state, standId);
  stand.description = cleanText(description, "La descripción", { required: false, max: MAX_DESCRIPTION });
  stand.imageUrl = cleanImageUrl(imageUrl);
  return stand;
}

// Pago móvil del propio emprendedor: todo vacío lo desconfigura; si no, los tres datos son obligatorios.
function setPagoMovil(state, standId, { bank, phone, idNumber }) {
  const stand = findStand(state, standId);
  const values = [bank, phone, idNumber].map((value) => String(value ?? "").trim());
  if (values.every((value) => !value)) {
    stand.pagoMovil = null;
    return stand;
  }
  const cleanPhone = cleanText(phone, "El teléfono del pago móvil", { max: 20 });
  if (!/^[0-9+\-\s().]{7,20}$/.test(cleanPhone)) throw new Error("El teléfono del pago móvil no es válido");
  const cleanId = cleanText(idNumber, "La cédula o RIF", { max: 20 }).toUpperCase();
  if (!/^[VEJGP]?-?[0-9]{5,10}(-[0-9])?$/.test(cleanId)) throw new Error("La cédula o RIF no es válida (ej. V-12345678)");
  stand.pagoMovil = { bank: cleanText(bank, "El banco", { max: 40 }), phone: cleanPhone, idNumber: cleanId };
  return stand;
}

// El stock no se escribe a mano: nace de una orden (ver `registerStockOrder`).
function addProduct(state, { standId, name, priceUsd, stock = 0 }, by = null) {
  findStand(state, standId);
  const initial = parseStock(stock);
  const product = {
    id: `p-${crypto.randomBytes(4).toString("hex")}`,
    standId,
    name: cleanText(name, "El nombre del producto"),
    priceUsd: parsePrice(priceUsd),
    available: 0
  };
  state.products.push(product);
  if (initial > 0) {
    recordOrder(state, { standId, kind: "inicial", note: "Stock inicial", by, entries: [{ product, delta: initial }] });
  }
  return product;
}

function updateProduct(state, productId, { name, priceUsd }) {
  const product = state.products.find((item) => item.id === productId);
  if (!product) throw new Error("Producto no encontrado");
  product.name = cleanText(name, "El nombre del producto");
  product.priceUsd = parsePrice(priceUsd);
  return product;
}

/* ---------- órdenes de stock ---------- */

// Aplica los cambios ya validados y deja constancia. El total físico incluye lo apartado en cajas,
// que no se toca: lo que cambia es lo disponible para reservar.
function recordOrder(state, { standId, kind, note, by, entries, now = new Date() }) {
  const lines = entries.map(({ product, delta }) => {
    const stockBefore = physicalStock(state, product.id);
    product.available += delta;
    return { productId: product.id, productName: product.name, delta, stockBefore, stockAfter: stockBefore + delta };
  });
  const order = {
    id: `ord-${crypto.randomBytes(5).toString("hex")}`,
    standId,
    kind,
    note,
    createdAt: now.toISOString(),
    createdBy: { userId: by?.userId || null, name: by?.name || "Sistema" },
    lines
  };
  state.stockOrders.push(order);
  return order;
}

// kind: "ingreso" suma mercancía; "merma" resta (pérdida, regalo, conteo). Todo o nada.
function registerStockOrder(state, { standId, kind, note, lines }, by = null) {
  findStand(state, standId);
  if (!["ingreso", "merma"].includes(kind)) throw new Error("Tipo de orden inválido");
  if (!Array.isArray(lines) || lines.length === 0) throw new Error("La orden necesita al menos un producto");
  const sign = kind === "ingreso" ? 1 : -1;

  const totals = new Map();
  for (const line of lines) {
    const qty = Number(line?.qty);
    if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_STOCK) throw new Error("La cantidad debe ser un entero mayor que 0");
    totals.set(line.productId, (totals.get(line.productId) || 0) + qty);
  }

  const entries = [];
  for (const [productId, qty] of totals) {
    const product = state.products.find((item) => item.id === productId && item.standId === standId);
    if (!product) throw new Error("Producto fuera del stand");
    const total = physicalStock(state, productId);
    const next = total + sign * qty;
    if (next > MAX_STOCK) throw new Error(`${product.name}: el stock no puede pasar de ${MAX_STOCK}`);
    if (next < 0) throw new Error(`${product.name}: solo hay ${total} unidad(es), no puedes sacar ${qty}`);
    const reserved = reservedUnits(state, productId);
    if (next < reserved) {
      throw new Error(`${product.name}: no puedes dejar menos de ${reserved}; hay ${reserved} unidad(es) apartadas para vender sin internet en cajas conectadas`);
    }
    entries.push({ product, delta: sign * qty });
  }

  return recordOrder(state, { standId, kind, note: cleanText(note, "La nota", { required: false, max: 120 }), by, entries });
}

// El orden de las listas en memoria no es significativo (Mongo no lo conserva): se ordena por fecha.
const newestFirst = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt));

function listStockOrders(state, standId, limit = 100) {
  return state.stockOrders
    .filter((order) => order.standId === standId)
    .sort(newestFirst)
    .slice(0, limit);
}

function removeProduct(state, productId) {
  const index = state.products.findIndex((item) => item.id === productId);
  if (index === -1) throw new Error("Producto no encontrado");
  if (state.sales.some((sale) => sale.items.some((item) => item.productId === productId))) {
    throw new Error("Este producto ya tiene ventas; déjalo en stock 0 para conservar el historial");
  }
  if (reservedUnits(state, productId) > 0) {
    throw new Error("Este producto tiene unidades apartadas en una caja; sincroniza las cajas antes de eliminarlo");
  }
  const [removed] = state.products.splice(index, 1);
  return removed;
}

function getTerminalQuota(state, terminalId, standId) {
  return Object.values(state.reservations)
    .filter((reservation) => reservation.terminalId === terminalId && reservation.standId === standId)
    .map((reservation) => ({
      productId: reservation.productId,
      remaining: reservation.remaining,
      reserved: reservation.reserved
    }));
}

function reserveStock(state, { terminalId, standId, quantities }) {
  if (!terminalId || !standId || !quantities || typeof quantities !== "object") {
    throw new Error("Reserva inválida");
  }

  const requested = [];
  for (const [productId, rawQty] of Object.entries(quantities)) {
    const qty = Number(rawQty);
    if (!Number.isInteger(qty) || qty < 0) throw new Error("Cantidad de reserva inválida");
    if (qty === 0) continue;

    const product = state.products.find((item) => item.id === productId && item.standId === standId);
    if (!product) throw new Error("Producto fuera del stand");
    if (product.available < qty) {
      throw new Error(`Stock insuficiente para ${product.name}. Disponible para reservar: ${product.available}`);
    }
    requested.push({ product, qty });
  }

  for (const { product, qty } of requested) {
    product.available -= qty;
    const key = reservationKey(terminalId, product.id);
    const current = state.reservations[key] || {
      terminalId,
      standId,
      productId: product.id,
      reserved: 0,
      remaining: 0
    };
    current.reserved += qty;
    current.remaining += qty;
    state.reservations[key] = current;
  }

  return getTerminalQuota(state, terminalId, standId);
}

function validateSaleAgainstReservation(state, sale) {
  if (!sale || !sale.id || !sale.terminalId || !sale.standId || !Array.isArray(sale.items) || sale.items.length === 0) {
    return "Venta inválida";
  }

  for (const item of sale.items) {
    const qty = Number(item.qty);
    if (!Number.isInteger(qty) || qty <= 0) return "Cantidad de venta inválida";
    const product = state.products.find((candidate) => candidate.id === item.productId && candidate.standId === sale.standId);
    if (!product) return "Producto inválido";
    const reservation = state.reservations[reservationKey(sale.terminalId, item.productId)];
    if (!reservation || reservation.remaining < qty) {
      return `Cupo offline agotado para ${product.name}`;
    }
  }

  if (sale.payment?.method === "pago_movil") {
    const ref = String(sale.payment.reference || "").trim().toUpperCase();
    if (!ref) return "Pago móvil sin referencia";
    if (state.mobileRefs[ref]) return "Referencia de pago móvil repetida";
  }

  return null;
}

// `scope.standId` limita la sincronización al stand de quien la envía.
function syncSales(state, { sales }, scope = {}) {
  if (!Array.isArray(sales)) throw new Error("Lista de ventas inválida");

  const results = [];
  for (const sale of sales) {
    if (state.saleIds[sale.id]) {
      results.push({ id: sale.id, status: "duplicate" });
      continue;
    }

    if (scope.standId && sale?.standId !== scope.standId) {
      results.push({ id: sale?.id, status: "rejected", reason: "La venta pertenece a otro stand" });
      continue;
    }

    const error = validateSaleAgainstReservation(state, sale);
    if (error) {
      results.push({ id: sale.id, status: "rejected", reason: error });
      continue;
    }

    for (const item of sale.items) {
      const reservation = state.reservations[reservationKey(sale.terminalId, item.productId)];
      reservation.remaining -= Number(item.qty);
    }

    if (sale.payment?.method === "pago_movil") {
      const ref = String(sale.payment.reference).trim().toUpperCase();
      state.mobileRefs[ref] = sale.id;
      sale.payment.reference = ref;
    }

    state.saleIds[sale.id] = true;
    state.sales.push(sale);
    results.push({ id: sale.id, status: "applied" });
  }

  return results;
}

function addMoneyBucket(container, key, sale) {
  const normalized = String(key || "Sin especificar").trim() || "Sin especificar";
  const bucket = container[normalized] || { salesCount: 0, totalUsd: 0, totalBs: 0 };
  bucket.salesCount += 1;
  bucket.totalUsd += Number(sale.totalUsd || 0);
  bucket.totalBs += Number(sale.totalBs || 0);
  container[normalized] = bucket;
}

function roundBucketMap(map) {
  return Object.fromEntries(
    Object.entries(map).map(([key, bucket]) => [
      key,
      {
        salesCount: bucket.salesCount,
        totalUsd: Math.round(bucket.totalUsd * 100) / 100,
        totalBs: Math.round(bucket.totalBs * 100) / 100
      }
    ])
  );
}

function rankedProducts(products, state) {
  const names = Object.fromEntries(state.products.map((product) => [product.id, product.name]));
  return Object.entries(products)
    .map(([productId, qty]) => ({ productId, name: names[productId] || productId, qty }))
    .sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name));
}

// Con `scope.standId` el "general" es el cierre de ese stand (vista del emprendedor).
function getReports(state, scope = {}) {
  const perStand = {};
  for (const stand of state.stands) {
    if (scope.standId && stand.id !== scope.standId) continue;
    perStand[stand.id] = {
      standId: stand.id,
      standName: stand.name,
      salesCount: 0,
      totalUsd: 0,
      totalBs: 0,
      byPayment: { efectivo: 0, pago_movil: 0, divisas: 0 },
      paymentTotals: {},
      byDestination: {},
      products: {}
    };
  }

  for (const sale of state.sales) {
    const report = perStand[sale.standId];
    if (!report) continue;

    report.salesCount += 1;
    report.totalUsd += Number(sale.totalUsd || 0);
    report.totalBs += Number(sale.totalBs || 0);

    const method = sale.payment?.method || "otro";
    report.byPayment[method] = (report.byPayment[method] || 0) + 1;
    addMoneyBucket(report.paymentTotals, method, sale);
    addMoneyBucket(report.byDestination, sale.payment?.destination, sale);

    for (const item of sale.items) {
      report.products[item.productId] = (report.products[item.productId] || 0) + Number(item.qty || 0);
    }
  }

  const stands = Object.values(perStand).map((report) => ({
    ...report,
    totalUsd: Math.round(report.totalUsd * 100) / 100,
    totalBs: Math.round(report.totalBs * 100) / 100,
    paymentTotals: roundBucketMap(report.paymentTotals),
    byDestination: roundBucketMap(report.byDestination),
    topProducts: rankedProducts(report.products, state)
  }));

  const general = {
    salesCount: 0,
    totalUsd: 0,
    totalBs: 0,
    paymentTotals: {},
    byDestination: {},
    products: {}
  };

  for (const report of stands) {
    general.salesCount += report.salesCount;
    general.totalUsd += report.totalUsd;
    general.totalBs += report.totalBs;

    for (const [method, bucket] of Object.entries(report.paymentTotals)) {
      const target = general.paymentTotals[method] || { salesCount: 0, totalUsd: 0, totalBs: 0 };
      target.salesCount += bucket.salesCount;
      target.totalUsd += bucket.totalUsd;
      target.totalBs += bucket.totalBs;
      general.paymentTotals[method] = target;
    }

    for (const [destination, bucket] of Object.entries(report.byDestination)) {
      const target = general.byDestination[destination] || { salesCount: 0, totalUsd: 0, totalBs: 0 };
      target.salesCount += bucket.salesCount;
      target.totalUsd += bucket.totalUsd;
      target.totalBs += bucket.totalBs;
      general.byDestination[destination] = target;
    }

    for (const [productId, qty] of Object.entries(report.products)) {
      general.products[productId] = (general.products[productId] || 0) + qty;
    }
  }

  general.totalUsd = Math.round(general.totalUsd * 100) / 100;
  general.totalBs = Math.round(general.totalBs * 100) / 100;
  general.paymentTotals = roundBucketMap(general.paymentTotals);
  general.byDestination = roundBucketMap(general.byDestination);
  general.topProducts = rankedProducts(general.products, state);

  return {
    generatedAt: new Date().toISOString(),
    general,
    stands,
    recentSales: recentSales(state, scope)
  };
}

// Libro de ventas (las más recientes primero) para el cierre en forma de tabla.
function recentSales(state, scope = {}, limit = 100) {
  const standNames = Object.fromEntries(state.stands.map((stand) => [stand.id, stand.name]));
  const names = Object.fromEntries(state.products.map((product) => [product.id, product.name]));
  return state.sales
    .filter((sale) => !scope.standId || sale.standId === scope.standId)
    .sort(newestFirst)
    .slice(0, limit)
    .map((sale) => ({
      id: sale.id,
      createdAt: sale.createdAt,
      standId: sale.standId,
      standName: standNames[sale.standId] || sale.standId,
      items: sale.items.map((item) => ({ name: item.name || names[item.productId] || item.productId, qty: item.qty })),
      method: sale.payment?.method || "otro",
      destination: sale.payment?.destination || "Sin especificar",
      reference: sale.payment?.reference || null,
      totalUsd: Number(sale.totalUsd || 0),
      totalBs: Number(sale.totalBs || 0)
    }));
}

module.exports = {
  createInitialState,
  rebuildIndexes,
  currentRate,
  rateInfo,
  getSnapshot,
  createStand,
  updateStand,
  updateStandProfile,
  setPagoMovil,
  addProduct,
  updateProduct,
  removeProduct,
  registerStockOrder,
  listStockOrders,
  getTerminalQuota,
  reserveStock,
  syncSales,
  setRate,
  getReports,
  physicalStock
};
