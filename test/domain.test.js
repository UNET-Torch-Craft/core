const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createInitialState,
  reserveStock,
  syncSales,
  getReports,
  physicalStock
} = require("../domain");

function sale(id, terminalId, standId, productId, method = "efectivo", reference = null, destination = null) {
  return {
    id,
    terminalId,
    standId,
    createdAt: new Date().toISOString(),
    rate: 100,
    items: [{ productId, qty: 1, priceUsd: 1 }],
    totalUsd: 1,
    totalBs: 100,
    payment: { method, reference, destination }
  };
}

test("reservas por terminal evitan vender dos veces la última unidad", () => {
  const state = createInitialState();
  const product = state.products.find((item) => item.id === "llavero");
  product.available = 1;

  reserveStock(state, { terminalId: "A", standId: "stand-b", quantities: { llavero: 1 } });
  assert.equal(physicalStock(state, "llavero"), 1);
  assert.throws(
    () => reserveStock(state, { terminalId: "B", standId: "stand-b", quantities: { llavero: 1 } }),
    /Stock insuficiente/
  );

  const result = syncSales(state, { sales: [sale("s1", "A", "stand-b", "llavero")] });
  assert.equal(result[0].status, "applied");
  assert.equal(physicalStock(state, "llavero"), 0);
});

test("sincronización es idempotente", () => {
  const state = createInitialState();
  reserveStock(state, { terminalId: "A", standId: "stand-a", quantities: { cafe: 1 } });
  const s = sale("same-id", "A", "stand-a", "cafe");

  assert.equal(syncSales(state, { sales: [s] })[0].status, "applied");
  assert.equal(syncSales(state, { sales: [s] })[0].status, "duplicate");
  assert.equal(state.sales.length, 1);
});

test("referencias de pago móvil repetidas se rechazan", () => {
  const state = createInitialState();
  reserveStock(state, { terminalId: "A", standId: "stand-a", quantities: { cafe: 2 } });

  const first = sale("m1", "A", "stand-a", "cafe", "pago_movil", "ABC123");
  const second = sale("m2", "A", "stand-a", "cafe", "pago_movil", "abc123");

  assert.equal(syncSales(state, { sales: [first] })[0].status, "applied");
  const result = syncSales(state, { sales: [second] })[0];
  assert.equal(result.status, "rejected");
  assert.match(result.reason, /repetida/);
});

test("reporte agrega ventas por stand y general", () => {
  const state = createInitialState();
  reserveStock(state, { terminalId: "A", standId: "stand-a", quantities: { cafe: 1 } });
  syncSales(state, { sales: [sale("r1", "A", "stand-a", "cafe")] });

  const reports = getReports(state);
  assert.equal(reports.general.salesCount, 1);
  assert.equal(reports.stands.find((item) => item.standId === "stand-a").salesCount, 1);
});

test("cierre del día agrupa dinero por destino y productos vendidos", () => {
  const state = createInitialState();
  reserveStock(state, { terminalId: "A", standId: "stand-a", quantities: { cafe: 2 } });

  syncSales(state, {
    sales: [
      sale("c1", "A", "stand-a", "cafe", "pago_movil", "REF001", "Mercantil"),
      sale("c2", "A", "stand-a", "cafe", "divisas", null, "Binance")
    ]
  });

  const reports = getReports(state);
  assert.equal(reports.general.salesCount, 2);
  assert.equal(reports.general.byDestination.Mercantil.salesCount, 1);
  assert.equal(reports.general.byDestination.Binance.salesCount, 1);
  assert.equal(reports.general.paymentTotals.pago_movil.salesCount, 1);
  assert.equal(reports.general.topProducts[0].productId, "cafe");
  assert.equal(reports.general.topProducts[0].qty, 2);
});

const {
  addProduct,
  updateProduct,
  removeProduct,
  getSnapshot,
  normalizeState
} = require("../domain");

test("el inventario se administra por producto: alta, edición y baja", () => {
  const state = createInitialState();
  const product = addProduct(state, { standId: "stand-a", name: "  Té  helado ", priceUsd: "2.505", stock: "12" });
  assert.equal(product.name, "Té helado");
  assert.equal(product.priceUsd, 2.51);
  assert.equal(physicalStock(state, product.id), 12);

  updateProduct(state, product.id, { name: "Té frío", priceUsd: 3, stock: 7 });
  assert.equal(physicalStock(state, product.id), 7);

  assert.throws(() => addProduct(state, { standId: "stand-a", name: "", priceUsd: 1, stock: 1 }), /obligatorio/);
  assert.throws(() => addProduct(state, { standId: "stand-a", name: "X", priceUsd: 0, stock: 1 }), /precio/);
  assert.throws(() => addProduct(state, { standId: "stand-a", name: "X", priceUsd: 1, stock: -1 }), /stock/);
  assert.throws(() => addProduct(state, { standId: "nope", name: "X", priceUsd: 1, stock: 1 }), /Stand/);

  removeProduct(state, product.id);
  assert.equal(state.products.some((item) => item.id === product.id), false);
});

test("el stock editado respeta lo apartado por las cajas", () => {
  const state = createInitialState();
  reserveStock(state, { terminalId: "A", standId: "stand-a", quantities: { cafe: 3 } });
  assert.equal(physicalStock(state, "cafe"), 8);

  assert.throws(
    () => updateProduct(state, "cafe", { name: "Café frío", priceUsd: 2.5, stock: 2 }),
    /apartadas/
  );
  updateProduct(state, "cafe", { name: "Café frío", priceUsd: 2.5, stock: 10 });
  assert.equal(physicalStock(state, "cafe"), 10);
  assert.equal(state.products.find((item) => item.id === "cafe").available, 7);
  assert.throws(() => removeProduct(state, "cafe"), /apartadas/);
});

test("un producto con ventas no se elimina", () => {
  const state = createInitialState();
  reserveStock(state, { terminalId: "A", standId: "stand-a", quantities: { cafe: 1 } });
  syncSales(state, { sales: [sale("v1", "A", "stand-a", "cafe")] });
  state.reservations = {};
  assert.throws(() => removeProduct(state, "cafe"), /ventas/);
});

test("sincronizar con alcance de stand rechaza ventas ajenas", () => {
  const state = createInitialState();
  reserveStock(state, { terminalId: "A", standId: "stand-a", quantities: { cafe: 1 } });
  const result = syncSales(state, { sales: [sale("x1", "A", "stand-a", "cafe")] }, { standId: "stand-b" });
  assert.equal(result[0].status, "rejected");
  assert.match(result[0].reason, /otro stand/);
  assert.equal(state.sales.length, 0);
});

test("el cierre del emprendedor solo incluye su stand", () => {
  const state = createInitialState();
  reserveStock(state, { terminalId: "A", standId: "stand-a", quantities: { cafe: 1 } });
  reserveStock(state, { terminalId: "B", standId: "stand-b", quantities: { llavero: 1 } });
  syncSales(state, { sales: [sale("a1", "A", "stand-a", "cafe"), sale("b1", "B", "stand-b", "llavero")] });

  const own = getReports(state, { standId: "stand-a" });
  assert.equal(own.stands.length, 1);
  assert.equal(own.general.salesCount, 1);
  assert.equal(getReports(state).general.salesCount, 2);
});

test("la vista pública no expone datos de contacto y un estado viejo se normaliza", () => {
  const state = createInitialState();
  state.stands[0].phone = "0414-0000000";
  assert.deepEqual(Object.keys(getSnapshot(state).stands[0]).sort(), ["id", "name"]);

  const legacy = { rate: 90, stands: [{ id: "s", name: "S", owner: "O" }], products: [], reservations: {}, sales: [], saleIds: {}, mobileRefs: {} };
  normalizeState(legacy);
  assert.deepEqual(legacy.users, []);
  assert.deepEqual(legacy.sessions, {});
  assert.equal(legacy.stands[0].phone, "");
});
