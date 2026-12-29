// Shared definitions and calculations for the athlete form and server validation.
const hyrox = (() => {
  const tests = [
    ["run", "Carrera · 5 km", "Tiempo total", "time", 5, "km"],
    ["row", "RowErg · 2.000 m", "Tiempo total", "time", 4, "500 m"],
    ["ski", "SkiErg · 2.000 m", "Tiempo total", "time", 4, "500 m"],
    ["wall", "Wall Balls · 4 min", "Repeticiones", "integer", 0, "rep.", "Peso del balón (kg)"],
    ["squat", "Back Squat · 1RM", "Peso máximo (kg)", "decimal", 0, "kg"],
    ["press", "Strict Press · 1RM", "Peso máximo (kg)", "decimal", 0, "kg"],
    ["deadlift", "Deadlift · 1RM", "Peso máximo (kg)", "decimal", 0, "kg"],
    ["burpee", "Burpee Broad Jumps · 4 min", "Distancia (m)", "decimal", 0, "m"],
    ["carry", "Farmer’s Carry · 4 min", "Distancia (m)", "decimal", 0, "m", "Peso por mano (kg)"],
    ["lunges", "Sandbag Lunges · 4 min", "Distancia (m)", "decimal", 0, "m", "Peso del saco (kg)"],
    ["bike", "BikeErg · 20 min", "Potencia promedio (W)", "decimal", 0, "W"],
  ].map(([key, title, label, type, divisor, unit, load]) => ({ key, title, label, type, divisor, unit, load }));

  function seconds(raw) {
    const m = /^(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)$/.exec(String(raw));
    if (!m || (m[1] && Number(m[2]) > 59)) return 0;
    return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  function clock(value) {
    const n = Math.round(value);
    return Math.floor(n / 60) + ":" + String(n % 60).padStart(2, "0");
  }
  function pace(test, value, percent = 100) {
    const total = seconds(value);
    return test.divisor && total ? clock(total * 100 / (test.divisor * percent)) + " / " + test.unit : "";
  }
  function validate(values, complete) {
    if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("Evaluación inválida.");
    const clean = {};
    for (const test of tests) {
      const entry = values[test.key] || {};
      const value = String(entry.value ?? "").trim().replace(",", ".");
      const load = test.load ? String(entry.load ?? "").trim().replace(",", ".") : "";
      const validNumber = (n) => /^\d{1,6}(?:\.\d{1,2})?$/.test(n) && Number(n) > 0;
      if (value && !(test.type === "time" ? seconds(value) : validNumber(value) &&
        (test.type !== "integer" || /^\d+$/.test(value)))) {
        throw new Error(test.title + ": " + (test.divisor ? "usa mm:ss o hh:mm:ss." : "ingresa un valor positivo válido."));
      }
      if (load && !validNumber(load)) throw new Error(test.title + ": revisa el peso.");
      if (complete && (!value || (test.load && !load))) throw new Error("Completa " + test.title + " antes de enviar.");
      if (value || load) clean[test.key] = { value, load };
    }
    return clean;
  }
  function target(test, value, percent) {
    return test.divisor ? pace(test, value, percent) : Number((Number(value) * percent / 100).toFixed(2)) + " " + test.unit;
  }
  function referenceFor(name) {
    const key = String(name || "").split("/")[0].trim().toLowerCase();
    const references = {
      run: "run", running: "run", carrera: "run", correr: "run",
      row: "row", rowerg: "row", rowing: "row", "remo ergómetro": "row",
      skierg: "ski", "ski erg": "ski", bikeerg: "bike", "bike erg": "bike",
      "back squat": "squat", "sentadilla trasera": "squat", "strict press": "press",
      "press estricto": "press", deadlift: "deadlift", "peso muerto convencional": "deadlift",
    };
    return tests.find(t => t.key === references[key]);
  }
  return { tests, seconds, clock, pace, validate, target, referenceFor };
})();
if (typeof module !== "undefined") module.exports = hyrox;
