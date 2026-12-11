const test = require("node:test");
const assert = require("node:assert/strict");
const domain = require("../public/calkit-domain");

function digits(state, value) {
  return String(value).split("").reduce(
    (next, token) => token === "." ? domain.inputDecimal(next) : domain.inputDigit(next, token),
    state
  );
}

test("CalKit conserva un flujo normal de cálculo", () => {
  let state = digits(domain.createCalculator(), "3");
  state = domain.chooseOperation(state, "×");
  state = digits(state, "1.5");
  state = domain.equals(state);

  assert.equal(state.display, "4.5");
  assert.equal(domain.displayToMinor(state.display), 450);
});

test("registrar puede resolver una operación pendiente sin tocar igual", () => {
  let state = digits(domain.createCalculator(), "3");
  state = domain.chooseOperation(state, "+");
  state = digits(state, "2");

  const resolved = domain.resolveCalculator(state);
  assert.equal(resolved.display, "5");
  assert.equal(domain.displayToMinor(resolved.display), 500);
});

test("anular conserva evidencia y corrige la proyección del día", () => {
  const now = new Date("2026-12-11T16:00:00Z");
  let events = domain.recordCapture([], {
    id: "capture-1",
    occurredAt: "2026-12-11T15:00:00Z",
    amountMinor: 1250,
    expression: "10 + 2.5 ="
  });

  let projection = domain.projectCaptures(events, { now });
  assert.equal(projection.todayTotalMinor, 1250);
  assert.equal(projection.todayCount, 1);

  events = domain.voidCapture(events, {
    id: "void-1",
    occurredAt: "2026-12-11T15:01:00Z",
    targetEventId: "capture-1"
  });

  projection = domain.projectCaptures(events, { now });
  assert.equal(events.length, 2);
  assert.equal(projection.todayTotalMinor, 0);
  assert.equal(projection.todayCount, 0);
  assert.equal(projection.latestValid, null);
});
