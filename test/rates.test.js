const test = require("node:test");
const assert = require("node:assert/strict");
const { parseDolarApi, fetchBcvRate, todayKey, SOURCE_URL } = require("../rates");

const GOOD = { moneda: "USD", fuente: "oficial", promedio: 939.3233, fechaActualizacion: "2026-12-11T00:00:00-04:00" };

function fakeFetch(response) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    if (response instanceof Error) throw response;
    return response;
  };
  impl.calls = calls;
  return impl;
}

test("la respuesta de DolarApi se valida en el borde", () => {
  assert.deepEqual(parseDolarApi(GOOD), { rate: 939.32, apiUpdatedAt: "2026-12-11T04:00:00.000Z" });
  assert.throws(() => parseDolarApi({ ...GOOD, promedio: null }), /tasa inválida/);
  assert.throws(() => parseDolarApi({ ...GOOD, promedio: 0 }), /tasa inválida/);
  assert.throws(() => parseDolarApi({ ...GOOD, promedio: "abc" }), /tasa inválida/);
  assert.throws(() => parseDolarApi({ ...GOOD, fechaActualizacion: "mañana" }), /fecha inválida/);
  assert.throws(() => parseDolarApi(null), /inválida/);
});

test("fetchBcvRate consulta el dólar oficial y traduce los fallos", async () => {
  const ok = fakeFetch({ ok: true, status: 200, json: async () => GOOD });
  assert.equal((await fetchBcvRate({ fetchImpl: ok })).rate, 939.32);
  assert.equal(ok.calls[0].url, SOURCE_URL);

  await assert.rejects(fetchBcvRate({ fetchImpl: fakeFetch(new Error("ENOTFOUND")) }), /No se pudo consultar/);
  await assert.rejects(fetchBcvRate({ fetchImpl: fakeFetch({ ok: false, status: 503 }) }), /503/);
  await assert.rejects(fetchBcvRate({ fetchImpl: fakeFetch({ ok: true, status: 200, json: async () => ({ promedio: -1 }) }) }), /inválida/);
});

test("el día de la feria cambia a medianoche en Caracas, no en UTC", () => {
  assert.equal(todayKey(new Date("2026-12-11T03:30:00Z")), "2026-12-10");
  assert.equal(todayKey(new Date("2026-12-11T04:30:00Z")), "2026-12-11");
});
