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
  registerStockOrder,
  listStockOrders,
  updateStandProfile,
  setPagoMovil,
  setRate,
  currentRate,
  rateInfo,
  rebuildIndexes
} = require("../domain");

test("el inventario se administra por producto: alta, edición y baja", () => {
  const state = createInitialState();
  const product = addProduct(state, { standId: "stand-a", name: "  Té  helado ", priceUsd: "2.505", stock: "12" });
  assert.equal(product.name, "Té helado");
  assert.equal(product.priceUsd, 2.51);
  assert.equal(physicalStock(state, product.id), 12);

  updateProduct(state, product.id, { name: "Té frío", priceUsd: 3, stock: 999 });
  assert.equal(product.name, "Té frío");
  assert.equal(physicalStock(state, product.id), 12, "editar el producto no mueve el stock");

  assert.throws(() => addProduct(state, { standId: "stand-a", name: "", priceUsd: 1, stock: 1 }), /obligatorio/);
  assert.throws(() => addProduct(state, { standId: "stand-a", name: "X", priceUsd: 0, stock: 1 }), /precio/);
  assert.throws(() => addProduct(state, { standId: "stand-a", name: "X", priceUsd: 1, stock: -1 }), /stock/);
  assert.throws(() => addProduct(state, { standId: "nope", name: "X", priceUsd: 1, stock: 1 }), /Stand/);

  removeProduct(state, product.id);
  assert.equal(state.products.some((item) => item.id === product.id), false);
});

test("el stock solo cambia con órdenes y cada una queda en el historial", () => {
  const state = createInitialState();
  const by = { userId: "u1", name: "Ana" };
  const product = addProduct(state, { standId: "stand-a", name: "Té", priceUsd: 2, stock: 5 }, by);
  assert.equal(listStockOrders(state, "stand-a").find((order) => order.lines[0].productId === product.id).kind, "inicial");

  const ingreso = registerStockOrder(state, { standId: "stand-a", kind: "ingreso", note: "  Compra  lunes ", lines: [{ productId: product.id, qty: "7" }] }, by);
  assert.equal(physicalStock(state, product.id), 12);
  assert.equal(ingreso.note, "Compra lunes");
  assert.deepEqual(ingreso.lines[0], { productId: product.id, productName: "Té", delta: 7, stockBefore: 5, stockAfter: 12 });
  assert.equal(ingreso.createdBy.name, "Ana");

  registerStockOrder(state, { standId: "stand-a", kind: "merma", note: "Se derramó", lines: [{ productId: product.id, qty: 2 }] }, by);
  assert.equal(physicalStock(state, product.id), 10);

  const history = listStockOrders(state, "stand-a").filter((order) => order.lines[0].productId === product.id);
  assert.deepEqual(history.map((order) => order.kind).sort(), ["ingreso", "inicial", "merma"]);
  assert.equal(listStockOrders(state, "stand-b").some((order) => order.lines[0].productId === product.id), false);
});

test("una orden inválida no cambia nada: todo o nada", () => {
  const state = createInitialState();
  const before = state.stockOrders.length;

  assert.throws(() => registerStockOrder(state, { standId: "stand-a", kind: "merma", lines: [{ productId: "cafe", qty: 99 }] }), /solo hay/);
  assert.throws(() => registerStockOrder(state, { standId: "stand-a", kind: "ingreso", lines: [] }), /al menos un producto/);
  assert.throws(() => registerStockOrder(state, { standId: "stand-a", kind: "ingreso", lines: [{ productId: "cafe", qty: 0 }] }), /mayor que 0/);
  assert.throws(() => registerStockOrder(state, { standId: "stand-a", kind: "regalo", lines: [{ productId: "cafe", qty: 1 }] }), /Tipo/);
  assert.throws(
    () => registerStockOrder(state, { standId: "stand-a", kind: "ingreso", lines: [{ productId: "cafe", qty: 3 }, { productId: "llavero", qty: 1 }] }),
    /fuera del stand/
  );

  assert.equal(physicalStock(state, "cafe"), 8, "la primera línea no se aplicó");
  assert.equal(state.stockOrders.length, before);
});

test("sacar stock respeta lo apartado por las cajas", () => {
  const state = createInitialState();
  reserveStock(state, { terminalId: "A", standId: "stand-a", quantities: { cafe: 3 } });
  assert.equal(physicalStock(state, "cafe"), 8);

  registerStockOrder(state, { standId: "stand-a", kind: "ingreso", lines: [{ productId: "cafe", qty: 2 }] });
  assert.equal(physicalStock(state, "cafe"), 10);
  assert.equal(state.products.find((item) => item.id === "cafe").available, 7);

  registerStockOrder(state, { standId: "stand-a", kind: "merma", lines: [{ productId: "cafe", qty: 7 }] });
  assert.equal(physicalStock(state, "cafe"), 3, "queda lo apartado, nada menos");
  assert.throws(
    () => registerStockOrder(state, { standId: "stand-a", kind: "merma", lines: [{ productId: "cafe", qty: 1 }] }),
    /apartadas/
  );
  assert.throws(() => removeProduct(state, "cafe"), /apartadas/);
});

test("la tasa es un documento por día y sale del historial", () => {
  const state = createInitialState();
  assert.equal(currentRate(state).source, "default");

  const monday = new Date("2026-12-07T16:00:00Z");
  const tuesday = new Date("2026-12-08T16:00:00Z");
  setRate(state, 900, { source: "dolarapi", apiUpdatedAt: "2026-12-07T00:00:00-04:00", now: monday });
  setRate(state, "910.456", { source: "manual", now: monday });
  assert.equal(state.rates.length, 1, "fijarla otra vez el mismo día la reemplaza");
  assert.equal(currentRate(state).rate, 910.46);
  assert.equal(currentRate(state).source, "manual");

  setRate(state, 920, { source: "dolarapi", now: tuesday });
  assert.equal(state.rates.length, 2);
  assert.equal(currentRate(state).date, "2026-12-08");
  assert.equal(rateInfo(state, tuesday).stale, false);
  assert.equal(rateInfo(state, new Date("2026-12-09T16:00:00Z")).stale, true, "sin tasa de hoy se avisa que es la última guardada");
  assert.equal(getSnapshot(state).rate, 920);

  assert.throws(() => setRate(state, 0), /inválida/);
  assert.throws(() => setRate(state, "abc"), /inválida/);
  assert.throws(() => setRate(state, 5, { source: "otra" }), /Fuente/);
});

test("el pago móvil es del emprendedor y no sale en la vista pública", () => {
  const state = createInitialState();
  setPagoMovil(state, "stand-a", { bank: " Mercantil ", phone: "0414-1234567", idNumber: "v-12345678" });
  assert.deepEqual(state.stands[0].pagoMovil, { bank: "Mercantil", phone: "0414-1234567", idNumber: "V-12345678" });
  assert.equal(JSON.stringify(getSnapshot(state)).includes("0414-1234567"), false);

  assert.throws(() => setPagoMovil(state, "stand-a", { bank: "Mercantil", phone: "0414", idNumber: "V-12345678" }), /teléfono/);
  assert.throws(() => setPagoMovil(state, "stand-a", { bank: "Mercantil", phone: "0414-1234567", idNumber: "hola" }), /cédula/);
  assert.throws(() => setPagoMovil(state, "stand-a", { bank: "", phone: "0414-1234567", idNumber: "V-12345678" }), /banco/);
  assert.notEqual(state.stands[0].pagoMovil, null, "un intento inválido no borra lo guardado");

  setPagoMovil(state, "stand-a", { bank: "", phone: "", idNumber: "" });
  assert.equal(state.stands[0].pagoMovil, null);
});

test("el perfil del stand valida descripción e imagen", () => {
  const state = createInitialState();
  updateStandProfile(state, "stand-a", { description: "  Café   de altura ", imageUrl: "https://ejemplo.com/a.jpg" });
  assert.equal(state.stands[0].description, "Café de altura");
  assert.deepEqual(Object.keys(getSnapshot(state).stands[0]).sort(), ["description", "id", "imageUrl", "name"]);
  assert.throws(() => updateStandProfile(state, "stand-a", { description: "x", imageUrl: "javascript:alert(1)" }), /imagen/);
  assert.throws(() => updateStandProfile(state, "stand-a", { description: "x".repeat(201), imageUrl: "" }), /descripción/);
  updateStandProfile(state, "stand-a", { description: "", imageUrl: "" });
  assert.equal(state.stands[0].imageUrl, "");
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

test("la vista pública no expone datos de contacto", () => {
  const state = createInitialState();
  state.stands[0].phone = "0414-0000000";
  const publicStand = getSnapshot(state).stands[0];
  assert.equal(JSON.stringify(publicStand).includes("0414-0000000"), false);
  assert.equal(publicStand.owner, undefined);
});

test("los índices de idempotencia y de referencia se reconstruyen desde las ventas", () => {
  const state = createInitialState();
  reserveStock(state, { terminalId: "A", standId: "stand-a", quantities: { cafe: 1 } });
  syncSales(state, { sales: [sale("i1", "A", "stand-a", "cafe", "pago_movil", "ref-9")] });

  state.saleIds = {};
  state.mobileRefs = {};
  rebuildIndexes(state);
  assert.equal(state.saleIds.i1, true);
  assert.equal(state.mobileRefs["REF-9"], "i1");
});

test("el libro de ventas del cierre trae las más recientes primero y respeta el alcance", () => {
  const state = createInitialState();
  reserveStock(state, { terminalId: "A", standId: "stand-a", quantities: { cafe: 2 } });
  reserveStock(state, { terminalId: "B", standId: "stand-b", quantities: { llavero: 1 } });
  const older = { ...sale("l1", "A", "stand-a", "cafe", "efectivo", null, "Caja Bs"), createdAt: "2026-12-11T10:00:00.000Z" };
  const newer = { ...sale("l2", "A", "stand-a", "cafe", "pago_movil", "R1", "Mercantil"), createdAt: "2026-12-11T11:00:00.000Z" };
  syncSales(state, { sales: [older, newer, sale("l3", "B", "stand-b", "llavero")] });

  const own = getReports(state, { standId: "stand-a" }).recentSales;
  assert.deepEqual(own.map((row) => row.id), ["l2", "l1"]);
  assert.equal(own[0].destination, "Mercantil");
  assert.equal(getReports(state).recentSales.length, 3);
});
