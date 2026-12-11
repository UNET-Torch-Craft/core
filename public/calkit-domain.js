(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.CalKitDomain = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const OPERATIONS = {
    "+": (left, right) => left + right,
    "−": (left, right) => left - right,
    "×": (left, right) => left * right,
    "÷": (left, right) => right === 0 ? null : left / right
  };

  function createCalculator(overrides = {}) {
    return {
      display: "0",
      accumulator: null,
      pendingOperation: null,
      waitingForOperand: false,
      expression: "",
      justEvaluated: false,
      error: null,
      ...overrides
    };
  }

  function normalize(value) {
    if (!Number.isFinite(value)) return null;
    if (Object.is(value, -0)) return 0;
    return Number.parseFloat(value.toFixed(10));
  }

  function format(value) {
    const normalized = normalize(value);
    return normalized === null ? "Error" : String(normalized);
  }

  function currentValue(state) {
    const value = Number(state.display);
    return Number.isFinite(value) ? value : 0;
  }

  function apply(left, right, operation) {
    const fn = OPERATIONS[operation];
    return fn ? normalize(fn(left, right)) : null;
  }

  function inputDigit(state, digit) {
    if (!/^\d$/.test(String(digit))) return state;
    if (state.error || state.justEvaluated) return createCalculator({ display: String(digit) });
    if (state.waitingForOperand) {
      return { ...state, display: String(digit), waitingForOperand: false };
    }
    return { ...state, display: state.display === "0" ? String(digit) : state.display + String(digit) };
  }

  function inputDecimal(state) {
    if (state.error || state.justEvaluated) return createCalculator({ display: "0." });
    if (state.waitingForOperand) return { ...state, display: "0.", waitingForOperand: false };
    if (state.display.includes(".")) return state;
    return { ...state, display: state.display + "." };
  }

  function toggleSign(state) {
    if (state.error || currentValue(state) === 0) return state;
    return { ...state, display: format(currentValue(state) * -1), justEvaluated: false };
  }

  function percent(state) {
    if (state.error) return state;
    return { ...state, display: format(currentValue(state) / 100), justEvaluated: false };
  }

  function chooseOperation(state, operation) {
    if (!OPERATIONS[operation] || state.error) return state;
    const input = currentValue(state);

    if (state.pendingOperation && !state.waitingForOperand) {
      const result = apply(state.accumulator, input, state.pendingOperation);
      if (result === null) return createCalculator({ display: "Error", error: "invalid-operation", justEvaluated: true });
      return {
        ...state,
        display: format(result),
        accumulator: result,
        pendingOperation: operation,
        waitingForOperand: true,
        expression: format(result) + " " + operation,
        justEvaluated: false
      };
    }

    return {
      ...state,
      accumulator: input,
      pendingOperation: operation,
      waitingForOperand: true,
      expression: format(input) + " " + operation,
      justEvaluated: false
    };
  }

  function equals(state) {
    if (state.error || !state.pendingOperation || state.waitingForOperand || state.accumulator === null) return state;
    const right = currentValue(state);
    const left = state.accumulator;
    const operation = state.pendingOperation;
    const result = apply(left, right, operation);

    if (result === null) {
      return createCalculator({
        display: "Error",
        expression: format(left) + " " + operation + " " + format(right),
        error: "invalid-operation",
        justEvaluated: true
      });
    }

    return createCalculator({
      display: format(result),
      expression: format(left) + " " + operation + " " + format(right) + " =",
      justEvaluated: true
    });
  }

  function resolveCalculator(state) {
    if (state.pendingOperation && !state.waitingForOperand && !state.error) return equals(state);
    return state;
  }

  function clearCalculator() {
    return createCalculator();
  }

  function hasActiveInput(state) {
    return !(state.display === "0" && state.accumulator === null && state.pendingOperation === null && state.expression === "" && !state.error);
  }

  function displayToMinor(display) {
    const value = Number(display);
    if (!Number.isFinite(value)) return null;
    return Math.round(value * 100);
  }

  function assertId(value, label) {
    if (typeof value !== "string" || value.length < 1) throw new TypeError(label + " must be a non-empty string");
  }

  function assertTimestamp(value) {
    if (!Number.isFinite(Date.parse(value))) throw new TypeError("occurredAt must be an ISO-compatible timestamp");
  }

  function recordCapture(events, { id, occurredAt, amountMinor, expression = "" }) {
    assertId(id, "id");
    assertTimestamp(occurredAt);
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new RangeError("amountMinor must be a positive safe integer");
    return [
      ...events,
      { schemaVersion: 1, type: "capture.recorded", id, occurredAt, amountMinor, expression: String(expression) }
    ];
  }

  function localDayKey(value) {
    const date = value instanceof Date ? value : new Date(value);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
  }

  function projectCaptures(events, { now = new Date() } = {}) {
    const voided = new Set(
      events.filter((event) => event && event.type === "capture.voided").map((event) => event.targetEventId)
    );
    const activeRecords = events
      .filter((event) => event && event.type === "capture.recorded" && !voided.has(event.id) && Number.isSafeInteger(event.amountMinor))
      .slice()
      .sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt));
    const today = localDayKey(now);
    const todayRecords = activeRecords.filter((event) => localDayKey(event.occurredAt) === today);
    return {
      activeRecords,
      todayCount: todayRecords.length,
      todayTotalMinor: todayRecords.reduce((total, event) => total + event.amountMinor, 0),
      latestValid: activeRecords.at(-1) || null
    };
  }

  function voidCapture(events, { id, occurredAt, targetEventId }) {
    assertId(id, "id");
    assertId(targetEventId, "targetEventId");
    assertTimestamp(occurredAt);
    const projection = projectCaptures(events, { now: new Date(occurredAt) });
    if (!projection.activeRecords.some((event) => event.id === targetEventId)) {
      throw new RangeError("targetEventId must reference an active capture");
    }
    return [...events, { schemaVersion: 1, type: "capture.voided", id, occurredAt, targetEventId }];
  }

  return {
    createCalculator,
    inputDigit,
    inputDecimal,
    toggleSign,
    percent,
    chooseOperation,
    equals,
    resolveCalculator,
    clearCalculator,
    hasActiveInput,
    displayToMinor,
    recordCapture,
    voidCapture,
    projectCaptures
  };
});
