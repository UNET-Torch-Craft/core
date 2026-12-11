const DEFAULT_RATE = 100;

function createInitialState() {
  return {
    rate: DEFAULT_RATE,
    stands: [
      { id: "stand-a", name: "Café Andino", owner: "Emprendedor A" },
      { id: "stand-b", name: "Detalles IW", owner: "Emprendedor B" }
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

function getSnapshot(state) {
  return {
    rate: state.rate,
    stands: state.stands,
    products: state.products.map((product) => ({
      ...product,
      stock: physicalStock(state, product.id),
      availableToReserve: product.available
    }))
  };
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

function syncSales(state, { sales }) {
  if (!Array.isArray(sales)) throw new Error("Lista de ventas inválida");

  const results = [];
  for (const sale of sales) {
    if (state.saleIds[sale.id]) {
      results.push({ id: sale.id, status: "duplicate" });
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

function getReports(state) {
  const perStand = {};
  for (const stand of state.stands) {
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
  getSnapshot,
  getTerminalQuota,
  reserveStock,
  syncSales,
  setRate,
  getReports,
  physicalStock
};
