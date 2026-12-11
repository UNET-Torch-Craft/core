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
