// Persistencia en MongoDB. El dominio sigue siendo puro: opera sobre `state` en memoria y este módulo
// lo carga al arrancar y guarda, tras cada mutación, solo los documentos que cambiaron.
//
// Colecciones (un documento por entidad, `_id` = id natural):
//   rates         una tasa por día                       _id = "YYYY-MM-DD"
//   users         cuentas (hash scrypt)                  único: email
//   sessions      sesiones con caducidad automática      TTL: expiresAt
//   stands        perfil del stand y su pago móvil
//   products      precio y stock disponible              índice: standId
//   stockOrders   historial de órdenes de stock          índice: standId + createdAt
//   reservations  cupo offline por caja y producto       índices: standId+terminalId, productId
//   sales         ventas aceptadas (inmutables)          único parcial: mobileRef (pago móvil repetido)
//
// `saleIds` y `mobileRefs` no se guardan: son índices derivados de `sales` (la unicidad la garantizan
// `_id` y el índice único de `mobileRef`).
const { MongoClient } = require("mongodb");
const { rebuildIndexes } = require("./domain");
const { SESSION_TTL_MS } = require("./accounts");

const listDoc = ({ id, ...rest }) => ({ _id: id, ...rest });
const listItem = ({ _id, ...rest }) => ({ id: _id, ...rest });

const SPECS = [
  { name: "rates", kind: "list", toDoc: listDoc, fromDoc: listItem },
  { name: "users", kind: "list", toDoc: listDoc, fromDoc: listItem },
  { name: "stands", kind: "list", toDoc: listDoc, fromDoc: listItem },
  { name: "products", kind: "list", toDoc: listDoc, fromDoc: listItem },
  { name: "stockOrders", kind: "list", toDoc: listDoc, fromDoc: listItem },
  {
    name: "sales",
    kind: "list",
    toDoc: (sale) => {
      const doc = listDoc(sale);
      if (sale.payment?.method === "pago_movil" && sale.payment.reference) {
        doc.mobileRef = String(sale.payment.reference).trim().toUpperCase();
      }
      return doc;
    },
    fromDoc: ({ mobileRef, ...doc }) => listItem(doc)
  },
  {
    name: "sessions",
    kind: "map",
    toDoc: (token, session) => ({ _id: token, ...session, expiresAt: new Date(session.createdAt + SESSION_TTL_MS) }),
    fromDoc: ({ _id, expiresAt, ...session }) => [_id, session]
  },
  {
    name: "reservations",
    kind: "map",
    toDoc: (key, reservation) => ({ _id: key, ...reservation }),
    fromDoc: ({ _id, ...reservation }) => [_id, reservation]
  }
];

const INDEXES = {
  users: [[{ email: 1 }, { unique: true }], [{ standId: 1 }, {}]],
  sessions: [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]],
  products: [[{ standId: 1 }, {}]],
  stockOrders: [[{ standId: 1, createdAt: -1 }, {}]],
  reservations: [[{ standId: 1, terminalId: 1 }, {}], [{ productId: 1 }, {}]],
  sales: [
    [{ standId: 1, createdAt: -1 }, {}],
    [{ mobileRef: 1 }, { unique: true, partialFilterExpression: { mobileRef: { $type: "string" } } }]
  ]
};

function emptyState() {
  return { rates: [], users: [], sessions: {}, stands: [], products: [], stockOrders: [], reservations: {}, sales: [], saleIds: {}, mobileRefs: {} };
}

// Documentos actuales del estado, por colección: Map(_id → documento).
function documentsOf(state, spec) {
  const docs = new Map();
  if (spec.kind === "list") {
    for (const item of state[spec.name]) docs.set(item.id, spec.toDoc(item));
  } else {
    for (const [key, value] of Object.entries(state[spec.name])) docs.set(key, spec.toDoc(key, value));
  }
  return docs;
}

class Store {
  constructor(client, db) {
    this.client = client;
    this.db = db;
    this.saved = {}; // colección → Map(_id → JSON del documento guardado por última vez)
    this.tail = Promise.resolve();
  }

  async ensureIndexes() {
    for (const [collection, indexes] of Object.entries(INDEXES)) {
      for (const [keys, options] of indexes) await this.db.collection(collection).createIndex(keys, options);
    }
  }

  // Reconstruye el estado completo desde las colecciones. Devuelve `empty: true` si la base es nueva.
  async load() {
    const state = emptyState();
    let empty = true;
    for (const spec of SPECS) {
      const docs = await this.db.collection(spec.name).find({}).toArray();
      if (docs.length > 0 && spec.name !== "sessions") empty = false;
      for (const doc of docs) {
        if (spec.kind === "list") {
          state[spec.name].push(spec.fromDoc(doc));
        } else {
          const [key, value] = spec.fromDoc(doc);
          state[spec.name][key] = value;
        }
      }
      this.saved[spec.name] = new Map([...documentsOf(state, spec)].map(([id, doc]) => [id, JSON.stringify(doc)]));
    }
    rebuildIndexes(state);
    return { state, empty };
  }

  // Escribe la diferencia entre `state` y lo último guardado. Las llamadas se encolan para que dos
  // mutaciones seguidas nunca calculen su diferencia a la vez. Si falla, no se marca nada como guardado:
  // el siguiente guardado reintenta lo pendiente.
  save(state) {
    const run = () => this.#write(state);
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => {});
    return result;
  }

  async #write(state) {
    for (const spec of SPECS) {
      const previous = this.saved[spec.name] || new Map();
      const current = documentsOf(state, spec);
      const operations = [];
      const next = new Map();

      for (const [id, doc] of current) {
        const json = JSON.stringify(doc);
        next.set(id, json);
        if (previous.get(id) !== json) {
          operations.push({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } });
        }
      }
      for (const id of previous.keys()) {
        if (!current.has(id)) operations.push({ deleteOne: { filter: { _id: id } } });
      }

      if (operations.length > 0) await this.db.collection(spec.name).bulkWrite(operations, { ordered: false });
      this.saved[spec.name] = next;
    }
  }

  async dropDatabase() {
    await this.db.dropDatabase();
  }

  async close() {
    await this.client.close();
  }
}

async function openStore({ uri, dbName }) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 4000 });
  try {
    await client.connect();
    const store = new Store(client, client.db(dbName));
    await store.ensureIndexes();
    return store;
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}

module.exports = { openStore, SPECS };
