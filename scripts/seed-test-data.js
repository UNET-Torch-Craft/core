#!/usr/bin/env node
// Carga datos de prueba en la base de `core` (MONGODB_URI / MONGODB_DB, por defecto de core/.env).
//
// Uso:
//   node scripts/seed-test-data.js              carga datos si la base está vacía; si no, sale con código 2
//   node scripts/seed-test-data.js --reset      elimina SOLO la base configurada en MONGODB_DB y la vuelve a cargar
//   node scripts/seed-test-data.js --dry-run    construye los datos y muestra el resumen sin conectar a Mongo
//
// Códigos de salida: 0 = listo · 1 = error · 2 = la base ya tiene datos (usar --reset para reemplazarlos).
//
// Seguridad: solo toca la base indicada en MONGODB_DB. El servidor Mongo puede alojar otros proyectos;
// nunca se listan ni modifican otras bases.
// Las cuentas usan las mismas credenciales de demo que el servidor (DEMO_PASSWORD, ORGANIZER_*).
const config = require("../config");
const { createInitialState, setRate, setPagoMovil, reserveStock, syncSales, registerStockOrder } = require("../domain");
const accounts = require("../accounts");
const { openStore } = require("../db");

const args = new Set(process.argv.slice(2));
const RESET = args.has("--reset");
const DRY_RUN = args.has("--dry-run");

const RATE = 120;

function buildState() {
  const state = createInitialState();
  accounts.ensureAccounts(state, { demo: true });
  setRate(state, RATE, { source: "manual" });

  setPagoMovil(state, "stand-a", { bank: "Mercantil", phone: "0414-1234567", idNumber: "V-12345678" });
  setPagoMovil(state, "stand-b", { bank: "Banesco", phone: "0412-7654321", idNumber: "J-30111222-3" });

  // Pedidos de stock adicionales (el stock inicial ya lo crea createInitialState).
  registerStockOrder(state, { standId: "stand-a", kind: "ingreso", note: "Compra de prueba", lines: [{ productId: "brownie", qty: 2 }] });
  registerStockOrder(state, { standId: "stand-b", kind: "merma", note: "Producto dañado (prueba)", lines: [{ productId: "sticker", qty: 1 }] });

  // Cupos offline por terminal: T1 vende en stand-a, T2 en stand-b.
  reserveStock(state, { terminalId: "T1", standId: "stand-a", quantities: { cafe: 4, brownie: 2 } });
  reserveStock(state, { terminalId: "T2", standId: "stand-b", quantities: { sticker: 4, llavero: 2 } });

  const now = Date.now();
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const sale = (id, terminalId, standId, items, payment, minutesAgo) => {
    const totalUsd = items.reduce((sum, item) => sum + item.priceUsd * item.qty, 0);
    return {
      id,
      terminalId,
      standId,
      createdAt: at(minutesAgo),
      rate: RATE,
      items,
      totalUsd: Math.round(totalUsd * 100) / 100,
      totalBs: Math.round(totalUsd * RATE * 100) / 100,
      payment
    };
  };

  const sales = [
    sale("test-sale-001", "T1", "stand-a", [{ productId: "cafe", name: "Café frío", priceUsd: 2.5, qty: 2 }], { method: "efectivo", reference: null, destination: "Caja" }, 50),
    sale("test-sale-002", "T1", "stand-a", [{ productId: "brownie", name: "Brownie", priceUsd: 1.5, qty: 1 }], { method: "pago_movil", reference: "TEST-REF-0001", destination: "Mercantil" }, 35),
    sale("test-sale-003", "T1", "stand-a", [{ productId: "cafe", name: "Café frío", priceUsd: 2.5, qty: 1 }], { method: "divisas", reference: null, destination: "Zelle" }, 20),
    sale("test-sale-004", "T2", "stand-b", [{ productId: "sticker", name: "Pack de stickers", priceUsd: 1.0, qty: 3 }], { method: "efectivo", reference: null, destination: "Caja" }, 40),
    sale("test-sale-005", "T2", "stand-b", [{ productId: "llavero", name: "Llavero IW", priceUsd: 3.0, qty: 1 }], { method: "pago_movil", reference: "TEST-REF-0002", destination: "Banesco" }, 10)
  ];
  const results = syncSales(state, { sales });
  const rejected = results.filter((result) => result.status !== "applied");
  if (rejected.length > 0) throw new Error(`Ventas de prueba rechazadas: ${JSON.stringify(rejected)}`);

  return state;
}

function summarize(state) {
  const totalUsd = Math.round(state.sales.reduce((sum, sale) => sum + sale.totalUsd, 0) * 100) / 100;
  return {
    rates: state.rates.length,
    users: state.users.map((user) => `${user.role}: ${user.email}`),
    stands: state.stands.length,
    products: state.products.length,
    stockOrders: state.stockOrders.length,
    reservations: Object.keys(state.reservations).length,
    sales: state.sales.length,
    totalUsd
  };
}

async function main() {
  const state = buildState();

  if (DRY_RUN) {
    console.log(`[dry-run] base destino (no se conectó): "${config.mongoDb}"`);
    console.log(JSON.stringify(summarize(state), null, 2));
    return 0;
  }

  const store = await openStore({ uri: config.mongoUri, dbName: config.mongoDb });
  try {
    const existing = await store.load();
    if (RESET) {
      await store.dropDatabase();
      console.log(`Base "${config.mongoDb}" eliminada (solo esta base).`);
    } else if (!existing.empty) {
      console.error(`La base "${config.mongoDb}" ya tiene datos. Usa --reset para reemplazarlos.`);
      return 2;
    }

    // Base nueva o vacía: el store no conoce nada aún, así que guardar escribe el estado completo.
    await store.save(state);
    console.log(`Datos de prueba cargados en "${config.mongoDb}".`);
    console.log(JSON.stringify(summarize(state), null, 2));
    return 0;
  } finally {
    await store.close();
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`Error al cargar datos de prueba: ${error.message}`);
    process.exitCode = 1;
  });
