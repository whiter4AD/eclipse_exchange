// Учёт активности: нужен, чтобы фоновые задачи не будили базу (Neon усыпляет её через 5 минут без запросов)
// и не тратили бесплатные часы, когда в приложении никого нет.
let last = 0;
const wake = [];
const recent = ms => Date.now() - last < ms;

function touch() {
  const wasIdle = !recent(10 * 60 * 1000);
  last = Date.now();
  if (wasIdle) wake.forEach(fn => { try { fn(); } catch (e) { /* не критично */ } });   // после простоя — сразу обновить данные
}
const onWake = fn => wake.push(fn);

module.exports = { touch, recent, onWake };
