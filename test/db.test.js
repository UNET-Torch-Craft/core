// Prueba de integración contra un MongoDB real. Se omite si no hay MONGODB_URI en el entorno
// (en CI lo aporta el servicio `mongo`; en local: MONGODB_URI=mongodb://127.0.0.1:27018 npm test).
// Cada ejecución usa su propia base y la elimina al terminar: no toca otras bases del servidor.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createInitialState, reserveStock, syncSales, registerStockOrder, removeProduct, setPagoMovil } = require("../domain");
const accounts = require("../accounts");
const { openStore } = require("../db");

const uri = process.env.MONGODB_URI;
const dbName = `torch_craft_test_${crypto.randomBytes(4).toString("hex")}`;

function sale(id, reference) {
  return {
    id,
    terminalId: "T1",
    standId: "stand-a",
    createdAt: "2026-12-11T15:00:00.000Z",
    rate: 100,
    items: [{ productId: "cafe", name: "Café frío", priceUsd: 2.5, qty: 1 }],
    totalUsd: 2.5,
    totalBs: 250,
    payment: { method: "pago_movil", destination: "Mercantil", reference }
  };
}

test("el estado sobrevive a un reinicio y los borrados se propagan", { skip: !uri && "sin MONGODB_URI" }, async () => {
  const first = await openStore({ uri, dbName });
  const second = await openStore({ uri, dbName });
  try {
    const { state: initial, empty } = await first.load();
    assert.equal(empty, true);
    assert.equal(initial.products.length, 0);

    const state = createInitialState();
    accounts.ensureAccounts(state, { demo: true });
    setPagoMovil(state, "stand-a", { bank: "Mercantil", phone: "0414-1234567", idNumber: "V-12345678" });
    reserveStock(state, { terminalId: "T1", standId: "stand-a", quantities: { cafe: 2 } });
    syncSales(state, { sales: [sale("s1", "ref-1")] });
    registerStockOrder(state, { standId: "stand-a", kind: "ingreso", note: "Compra", lines: [{ productId: "brownie", qty: 4 }] });
    const login = accounts.login(state, { email: "cafe@iw.demo", password: "demo1234" });
    await first.save(state);

    const reloaded = (await second.load()).state;
    assert.equal((await second.load()).empty, false);
    assert.deepEqual(reloaded.sales, state.sales, "la venta vuelve idéntica, sin campos internos de Mongo");
    assert.deepEqual(reloaded.stands.find((s) => s.id === "stand-a").pagoMovil, state.stands[0].pagoMovil);
    assert.equal(reloaded.stockOrders.length, state.stockOrders.length);
    assert.deepEqual(reloaded.reservations, state.reservations);
    assert.equal(reloaded.saleIds.s1, true);
    assert.equal(reloaded.mobileRefs["REF-1"], "s1", "el índice de referencias se reconstruye");
    assert.equal(accounts.sessionUser(reloaded, login.token)?.email, "cafe@iw.demo", "la sesión también persiste");

    removeProduct(state, "sticker");
    await first.save(state);
    assert.equal((await second.load()).state.products.some((p) => p.id === "sticker"), false);
  } finally {
    await first.dropDatabase();
    await first.close();
    await second.close();
  }
});

test("los índices de Mongo respaldan las invariantes", { skip: !uri && "sin MONGODB_URI" }, async () => {
  const store = await openStore({ uri, dbName: `${dbName}_idx` });
  try {
    const sales = store.db.collection("sales");
    await sales.insertOne({ _id: "a", standId: "stand-a", mobileRef: "R1" });
    await assert.rejects(sales.insertOne({ _id: "b", standId: "stand-a", mobileRef: "R1" }), /E11000/, "referencia de pago móvil repetida");
    await sales.insertOne({ _id: "c", standId: "stand-a" });
    await sales.insertOne({ _id: "d", standId: "stand-a" });

    await store.db.collection("users").insertOne({ _id: "u1", email: "x@y.z" });
    await assert.rejects(store.db.collection("users").insertOne({ _id: "u2", email: "x@y.z" }), /E11000/, "correo único");

    const sessionIndexes = await store.db.collection("sessions").indexes();
    assert.equal(sessionIndexes.some((index) => index.expireAfterSeconds === 0), true, "las sesiones caducan solas");
  } finally {
    await store.dropDatabase();
    await store.close();
  }
});
