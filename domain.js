const crypto = require("node:crypto");

const DEFAULT_RATE = 100;
const MAX_NAME = 60;
const MAX_PRICE_USD = 100000;
const MAX_STOCK = 100000;

function createInitialState() {
  return {
    rate: DEFAULT_RATE,
    users: [],
    sessions: {},
    stands: [
      { id: "stand-a", name: "Café Andino", owner: "Emprendedor A", phone: "" },
      { id: "stand-b", name: "Detalles IW", owner: "Emprendedor B", phone: "" }
    ],
    products: [
      { id: "cafe", standId: "stand-a", name: "Café frío", priceUsd: 2.5, available: 8 },
      { id: "brownie", standId: "stand-a", name: "Brownie", priceUsd: 1.5, available: 6 },
      { id: "sticker", standId: "stand-b", name: "Pack de stickers", priceUsd: 1.0, available: 10 },
      { id: "llavero", standId: "stand-b", name: "Llavero IW", priceUsd: 3.0, available: 5 }
    ],
    reservations: {},
    sales: [],
    saleIds: {},
    mobileRefs: {}
  };
}

// Estados guardados por versiones anteriores no traen cuentas ni sesiones.
function normalizeState(state) {
  const base = createInitialState();
  for (const key of Object.keys(base)) {
    if (state[key] === undefined) state[key] = base[key];
  }
  for (const stand of state.stands) {
    if (stand.phone === undefined) stand.phone = "";
  }
  return state;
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
    rate: state.rate,
    stands: state.stands.map((stand) => ({ id: stand.id, name: stand.name })),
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
    phone: cleanText(phone, "El teléfono", { required: false, max: 30 })
  };
  state.stands.push(stand);
  return stand;
}

function updateStand(state, standId, { name, owner, phone }) {
  const stand = findStand(state, standId);
  stand.name = cleanText(name, "El nombre del stand");
  stand.owner = cleanText(owner, "El nombre del emprendedor");
  stand.phone = cleanText(phone, "El teléfono", { required: false, max: 30 });
  return stand;
}

function addProduct(state, { standId, name, priceUsd, stock }) {
  findStand(state, standId);
  const product = {
    id: `p-${crypto.randomBytes(4).toString("hex")}`,
    standId,
    name: cleanText(name, "El nombre del producto"),
    priceUsd: parsePrice(priceUsd),
    available: parseStock(stock)
  };
  state.products.push(product);
  return product;
}

// `stock` es el total físico del stand; lo apartado en cajas se descuenta del disponible.
function updateProduct(state, productId, { name, priceUsd, stock }) {
  const product = state.products.find((item) => item.id === productId);
  if (!product) throw new Error("Producto no encontrado");
  const nextName = cleanText(name, "El nombre del producto");
  const nextPrice = parsePrice(priceUsd);
  const nextStock = parseStock(stock);
  const reserved = reservedUnits(state, productId);
  if (nextStock < reserved) {
    throw new Error(`No puedes dejar menos de ${reserved}: hay ${reserved} unidad(es) apartadas para vender sin internet en cajas conectadas`);
  }
  product.name = nextName;
  product.priceUsd = nextPrice;
  product.available = nextStock - reserved;
  return product;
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

function setRate(state, rate) {
  const parsed = Number(rate);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error("Tasa inválida");
  state.rate = Math.round(parsed * 100) / 100;
  return state.rate;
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
    stands
  };
}

module.exports = {
  createInitialState,
  normalizeState,
  getSnapshot,
  createStand,
  updateStand,
  addProduct,
  updateProduct,
  removeProduct,
  getTerminalQuota,
  reserveStock,
  syncSales,
  setRate,
  getReports,
  physicalStock
};
