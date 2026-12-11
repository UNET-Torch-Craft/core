const test = require("node:test");
const assert = require("node:assert/strict");
const { createInitialState, addProduct } = require("../domain");
const accounts = require("../accounts");

function entrepreneurInput(overrides = {}) {
  return { name: "Ana Pérez", standName: "Arepas Ana", email: "Ana@Test.com", phone: "0414", password: "secreto1", ...overrides };
}

test("registrar crea stand y cuenta; el correo es único sin importar mayúsculas", () => {
  const state = createInitialState();
  const user = accounts.registerEntrepreneur(state, entrepreneurInput());
  assert.equal(user.email, "ana@test.com");
  assert.equal(user.role, "entrepreneur");
  assert.ok(state.stands.some((stand) => stand.id === user.standId && stand.name === "Arepas Ana"));
  assert.notEqual(user.hash, "secreto1");

  const standsBefore = state.stands.length;
  assert.throws(() => accounts.registerEntrepreneur(state, entrepreneurInput({ email: "ANA@test.com" })), /Ya existe/);
  assert.equal(state.stands.length, standsBefore, "un registro fallido no deja stands huérfanos");
});

test("el registro valida correo, contraseña y nombres", () => {
  const state = createInitialState();
  assert.throws(() => accounts.registerEntrepreneur(state, entrepreneurInput({ email: "no-es-correo" })), /correo/);
  assert.throws(() => accounts.registerEntrepreneur(state, entrepreneurInput({ password: "123" })), /contraseña/);
  assert.throws(() => accounts.registerEntrepreneur(state, entrepreneurInput({ standName: " " })), /obligatorio/);
});

test("login abre sesión, rechaza contraseñas malas y logout la cierra", () => {
  const state = createInitialState();
  accounts.registerEntrepreneur(state, entrepreneurInput());

  assert.throws(() => accounts.login(state, { email: "ana@test.com", password: "otra" }), /incorrectos/);
  assert.throws(() => accounts.login(state, { email: "nadie@test.com", password: "secreto1" }), /incorrectos/);

  const { token, user } = accounts.login(state, { email: " ANA@test.com ", password: "secreto1" });
  assert.equal(accounts.sessionUser(state, token).id, user.id);
  assert.equal(user.hash, undefined, "la respuesta pública no incluye el hash");

  accounts.logout(state, token);
  assert.equal(accounts.sessionUser(state, token), null);
});

test("una sesión vencida deja de valer", () => {
  const state = createInitialState();
  accounts.registerEntrepreneur(state, entrepreneurInput());
  const { token } = accounts.login(state, { email: "ana@test.com", password: "secreto1" });
  state.sessions[token].createdAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
  assert.equal(accounts.sessionUser(state, token), null);
});

test("ensureAccounts crea organizador y emprendedores demo una sola vez", () => {
  const state = createInitialState();
  accounts.ensureAccounts(state, { demo: true });
  accounts.ensureAccounts(state, { demo: true });
  assert.equal(state.users.filter((user) => user.role === "organizer").length, 1);
  assert.equal(state.users.filter((user) => user.role === "entrepreneur").length, 2);

  const clean = createInitialState();
  accounts.ensureAccounts(clean, { demo: false });
  assert.deepEqual(clean.users.map((user) => user.role), ["organizer"]);
});

test("el organizador lista y edita emprendedores sin ver hashes", () => {
  const state = createInitialState();
  const user = accounts.registerEntrepreneur(state, entrepreneurInput());
  addProduct(state, { standId: user.standId, name: "Arepa", priceUsd: 2, stock: 10 });

  const [item] = accounts.listEntrepreneurs(state);
  assert.equal(item.standName, "Arepas Ana");
  assert.equal(item.productCount, 1);
  assert.equal(item.hash, undefined);
  assert.equal(item.pagoMovilConfigured, false);
  assert.equal(Object.values(item).some((value) => value && typeof value === "object"), false, "el organizador no recibe datos de pago móvil");

  const { token } = accounts.login(state, { email: "ana@test.com", password: "secreto1" });
  accounts.updateEntrepreneur(state, user.id, { name: "Ana M.", standName: "Arepas Ana 2", phone: "0412", password: "nueva-clave" });
  assert.equal(accounts.sessionUser(state, token), null, "cambiar la contraseña cierra sus sesiones");
  assert.equal(accounts.listEntrepreneurs(state)[0].standName, "Arepas Ana 2");
  assert.ok(accounts.login(state, { email: "ana@test.com", password: "nueva-clave" }).token);
  assert.throws(() => accounts.updateEntrepreneur(state, "nadie", { name: "x", standName: "x" }), /no encontrado/);
});
