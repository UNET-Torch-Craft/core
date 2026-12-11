const crypto = require("node:crypto");
const { createStand, updateStand, getReports } = require("./domain");

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_PASSWORD = 6;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const DEMO_PASSWORD = process.env.DEMO_PASSWORD || "demo1234";
const ORGANIZER_EMAIL = (process.env.ORGANIZER_EMAIL || "organizador@iw.demo").toLowerCase();
const ORGANIZER_PASSWORD = process.env.ORGANIZER_PASSWORD || "feria2026";

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 32).toString("hex");
  return { salt, hash };
}

function passwordMatches(password, user) {
  const candidate = crypto.scryptSync(String(password), user.salt, 32);
  return crypto.timingSafeEqual(candidate, Buffer.from(user.hash, "hex"));
}

function normalizeEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  if (!EMAIL_PATTERN.test(email) || email.length > 120) throw new Error("Escribe un correo válido");
  return email;
}

function checkPassword(value) {
  const password = String(value ?? "");
  if (password.length < MIN_PASSWORD) throw new Error(`La contraseña debe tener al menos ${MIN_PASSWORD} caracteres`);
  if (password.length > 200) throw new Error("La contraseña es demasiado larga");
  return password;
}

function publicUser(user) {
  return { id: user.id, role: user.role, name: user.name, email: user.email, standId: user.standId || null };
}

function addUser(state, { role, name, email, password, standId = null }) {
  if (state.users.some((user) => user.email === email)) throw new Error("Ya existe una cuenta con ese correo");
  const user = {
    id: `u-${crypto.randomBytes(5).toString("hex")}`,
    role,
    name,
    email,
    standId,
    createdAt: new Date().toISOString(),
    ...hashPassword(password)
  };
  state.users.push(user);
  return user;
}

// Valida todo antes de crear el stand para no dejar stands huérfanos si la cuenta falla.
function registerEntrepreneur(state, { name, standName, email, phone, password }) {
  const normalizedEmail = normalizeEmail(email);
  const checkedPassword = checkPassword(password);
  if (state.users.some((user) => user.email === normalizedEmail)) throw new Error("Ya existe una cuenta con ese correo");
  const stand = createStand(state, { name: standName, owner: name, phone });
  return addUser(state, {
    role: "entrepreneur",
    name: stand.owner,
    email: normalizedEmail,
    password: checkedPassword,
    standId: stand.id
  });
}

function startSession(state, user) {
  const token = crypto.randomBytes(24).toString("hex");
  state.sessions[token] = { userId: user.id, createdAt: Date.now() };
  return { token, user: publicUser(user) };
}

function login(state, { email, password }) {
  const user = state.users.find((candidate) => candidate.email === String(email ?? "").trim().toLowerCase());
  if (!user || !passwordMatches(password, user)) throw new Error("Correo o contraseña incorrectos");
  return startSession(state, user);
}

function sessionUser(state, token) {
  const session = token && state.sessions[token];
  if (!session) return null;
  if (Date.now() - session.createdAt > SESSION_TTL_MS) {
    delete state.sessions[token];
    return null;
  }
  const user = state.users.find((candidate) => candidate.id === session.userId);
  return user || null;
}

function logout(state, token) {
  delete state.sessions[token];
}

function dropSessionsOf(state, userId) {
  for (const [token, session] of Object.entries(state.sessions)) {
    if (session.userId === userId) delete state.sessions[token];
  }
}

// Vista del organizador: contacto + actividad de cada emprendedor, sin hashes.
function listEntrepreneurs(state) {
  const reports = Object.fromEntries(getReports(state).stands.map((report) => [report.standId, report]));
  return state.users
    .filter((user) => user.role === "entrepreneur")
    .map((user) => {
      const stand = state.stands.find((item) => item.id === user.standId);
      const report = reports[user.standId];
      const products = state.products.filter((product) => product.standId === user.standId);
      return {
        userId: user.id,
        email: user.email,
        createdAt: user.createdAt,
        standId: user.standId,
        standName: stand?.name || "",
        owner: stand?.owner || user.name,
        phone: stand?.phone || "",
        // El pago móvil lo gestiona el propio emprendedor; el organizador solo ve si ya lo configuró.
        pagoMovilConfigured: Boolean(stand?.pagoMovil),
        productCount: products.length,
        salesCount: report?.salesCount || 0,
        totalUsd: report?.totalUsd || 0,
        totalBs: report?.totalBs || 0
      };
    });
}

function updateEntrepreneur(state, userId, { name, standName, phone, password }) {
  const user = state.users.find((candidate) => candidate.id === userId && candidate.role === "entrepreneur");
  if (!user) throw new Error("Emprendedor no encontrado");
  const nextPassword = password ? checkPassword(password) : null;
  const stand = updateStand(state, user.standId, { name: standName, owner: name, phone });
  user.name = stand.owner;
  if (nextPassword) {
    Object.assign(user, hashPassword(nextPassword));
    dropSessionsOf(state, user.id);
  }
  return user;
}

// Cuentas de demostración: el organizador siempre existe; los emprendedores de ejemplo, solo en modo demo.
function ensureAccounts(state, { demo }) {
  if (!state.users.some((user) => user.email === ORGANIZER_EMAIL)) {
    addUser(state, { role: "organizer", name: "Organización IW", email: ORGANIZER_EMAIL, password: ORGANIZER_PASSWORD });
  }
  if (!demo) return;
  const demoOwners = [
    { standId: "stand-a", email: "cafe@iw.demo" },
    { standId: "stand-b", email: "detalles@iw.demo" }
  ];
  for (const { standId, email } of demoOwners) {
    const stand = state.stands.find((item) => item.id === standId);
    const hasOwner = state.users.some((user) => user.standId === standId);
    if (stand && !hasOwner && !state.users.some((user) => user.email === email)) {
      addUser(state, { role: "entrepreneur", name: stand.owner, email, password: DEMO_PASSWORD, standId });
    }
  }
}

function demoAccounts() {
  return [
    { label: "Organizador", email: ORGANIZER_EMAIL, password: ORGANIZER_PASSWORD },
    { label: "Café Andino", email: "cafe@iw.demo", password: DEMO_PASSWORD },
    { label: "Detalles IW", email: "detalles@iw.demo", password: DEMO_PASSWORD }
  ];
}

module.exports = {
  SESSION_TTL_MS,
  registerEntrepreneur,
  updateEntrepreneur,
  listEntrepreneurs,
  startSession,
  login,
  logout,
  sessionUser,
  publicUser,
  ensureAccounts,
  demoAccounts
};
