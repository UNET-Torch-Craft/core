// Tasa BCV del día. Fuente: DolarApi Venezuela, dólar oficial (PRD D12).
// Si la API falla, el sistema conserva la última tasa guardada y el organizador puede fijarla a mano (PRD D14).
const SOURCE_URL = "https://ve.dolarapi.com/v1/dolares/oficial";
const SOURCE_NAME = "DolarApi Venezuela (BCV)";
const TIMEOUT_MS = 5000;

// Fecha civil de la feria, no la del servidor: la tasa del día cambia a medianoche en Caracas.
function todayKey(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Caracas" }).format(now);
}

// Valida la respuesta en el borde: lo que no cumple el contrato se trata como fallo de la API.
function parseDolarApi(payload) {
  const rate = Number(payload?.promedio);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error("DolarApi devolvió una tasa inválida");
  const updated = new Date(payload.fechaActualizacion);
  if (Number.isNaN(updated.getTime())) throw new Error("DolarApi devolvió una fecha inválida");
  return { rate: Math.round(rate * 100) / 100, apiUpdatedAt: updated.toISOString() };
}

async function fetchBcvRate({ fetchImpl = fetch } = {}) {
  let response;
  try {
    response = await fetchImpl(SOURCE_URL, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/json" } });
  } catch {
    throw new Error("No se pudo consultar DolarApi");
  }
  if (!response.ok) throw new Error(`DolarApi respondió ${response.status}`);
  return parseDolarApi(await response.json());
}

module.exports = { SOURCE_URL, SOURCE_NAME, todayKey, parseDolarApi, fetchBcvRate };
