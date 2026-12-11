const APP_STORAGE_KEY = "iw-feria-client-v2";
const CALKIT_STORAGE_KEY = "iw-feria-calkit-v1";
const domain = globalThis.CalKitDomain;

const appState = JSON.parse(localStorage.getItem(APP_STORAGE_KEY) || "{}");
const saved = JSON.parse(localStorage.getItem(CALKIT_STORAGE_KEY) || "{}");
let calculator = domain.createCalculator();
let events = Array.isArray(saved.events) ? saved.events : [];
let toastTimer = null;

const display = document.querySelector("#calcDisplay");
const expression = document.querySelector("#calcExpression");
const todayAmount = document.querySelector("#todayAmount");
const todayCount = document.querySelector("#todayCount");
const latestCapture = document.querySelector("#latestCapture");
const latestAmount = document.querySelector("#latestAmount");
const latestExpression = document.querySelector("#latestExpression");
const context = document.querySelector("#calkitContext");
const networkBadge = document.querySelector("#calkitNetworkBadge");
const toast = document.querySelector("#calkitToast");

function uid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
  }
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
}

function persist() {
  localStorage.setItem(CALKIT_STORAGE_KEY, JSON.stringify({ events }));
}

function formatMinor(amountMinor) {
  return new Intl.NumberFormat("es-VE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(Number(amountMinor || 0) / 100);
}

function notify(message) {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 2200);
}

function renderNetwork() {
  const offline = !navigator.onLine || Boolean(appState.forceOffline);
  networkBadge.className = "badge " + (offline ? "offline" : "online");
  networkBadge.textContent = offline ? "● OFFLINE · registro local" : "● ONLINE · registro local";
}

function currentStand() {
  const standId = appState.user?.standId || appState.stand?.id || null;
  if (appState.stand && (!standId || appState.stand.id === standId)) return appState.stand;
  return (appState.snapshot?.stands || []).find((item) => item.id === standId) || null;
}

function renderContext() {
  const stand = currentStand();
  const user = appState.user;
  if (stand) {
    context.textContent = `${stand.name} · ${user?.name || "Emprendedor"} · captura experimental`;
  } else {
    context.textContent = "Captura experimental local · vuelve al POS para iniciar sesión";
  }
}

function renderCalculator() {
  display.textContent = calculator.display;
  expression.textContent = calculator.expression || " ";
}

function renderLedger() {
  const projection = domain.projectCaptures(events);
  todayAmount.textContent = formatMinor(projection.todayTotalMinor);
  todayCount.textContent = String(projection.todayCount);

  if (!projection.latestValid) {
    latestCapture.hidden = true;
    return;
  }

  latestCapture.hidden = false;
  latestAmount.textContent = formatMinor(projection.latestValid.amountMinor);
  latestExpression.textContent = projection.latestValid.expression || "Monto registrado";
}

function render() {
  renderNetwork();
  renderContext();
  renderCalculator();
  renderLedger();
}

function registerCurrent() {
  const resolved = domain.resolveCalculator(calculator);
  const amountMinor = domain.displayToMinor(resolved.display);
  if (!amountMinor || amountMinor <= 0 || resolved.error) {
    notify("No hay un monto válido para registrar.");
    return;
  }

  events = domain.recordCapture(events, {
    id: uid(),
    occurredAt: new Date().toISOString(),
    amountMinor,
    expression: resolved.expression || resolved.display
  });
  calculator = domain.clearCalculator();
  persist();
  notify("Registrado " + formatMinor(amountMinor));
  if (navigator.vibrate) navigator.vibrate(18);
  render();
}

function discardCurrent() {
  if (!domain.hasActiveInput(calculator)) return;
  if (!confirm("¿Descartar esta cuenta sin registrarla?")) return;
  calculator = domain.clearCalculator();
  notify("Cuenta descartada.");
  renderCalculator();
}

function voidLatest() {
  const projection = domain.projectCaptures(events);
  if (!projection.latestValid) return;
  if (!confirm("¿Anular el último registro? El historial conservará la corrección.")) return;

  events = domain.voidCapture(events, {
    id: uid(),
    occurredAt: new Date().toISOString(),
    targetEventId: projection.latestValid.id
  });
  persist();
  notify("Registro anulado.");
  renderLedger();
}

document.querySelector("#calkitKeypad").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;

  if (button.dataset.digit) calculator = domain.inputDigit(calculator, button.dataset.digit);
  else if (button.dataset.op) calculator = domain.chooseOperation(calculator, button.dataset.op);
  else if (button.dataset.action === "decimal") calculator = domain.inputDecimal(calculator);
  else if (button.dataset.action === "equals") calculator = domain.equals(calculator);
  else if (button.dataset.action === "percent") calculator = domain.percent(calculator);
  else if (button.dataset.action === "register") return registerCurrent();
  else if (button.dataset.action === "discard") return discardCurrent();

  renderCalculator();
});

document.querySelector("#voidLatest").addEventListener("click", voidLatest);
window.addEventListener("online", renderNetwork);
window.addEventListener("offline", renderNetwork);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

render();
