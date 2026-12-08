// Демо-статистика для личного проекта: к реальным цифрам в админке добавляется симулируемый рост,
// который накапливается каждый день сам (даже без заявок и новых пользователей).
// Включено по умолчанию; выключить — переменная DEMO_STATS=0. DEMO_START — дата, с которой копится «история» (по умолчанию 2026-11-01).
const on = () => !/^(0|false|no|off)$/i.test(String(process.env.DEMO_STATS || ''));
const START = () => (/^\d{4}-\d{2}-\d{2}$/.test(process.env.DEMO_START || '') ? process.env.DEMO_START : '2026-11-01');
const USDT_RATE = 94;

const MSK = () => new Date(Date.now() + 3 * 3600 * 1000);
const keyOf = d => d.toISOString().slice(0, 10);
const addDays = (key, n) => keyOf(new Date(Date.parse(key + 'T00:00:00Z') + n * 86400000));
const label = key => key.slice(8, 10) + '.' + key.slice(5, 7);

function rng(key) {                       // одинаковые числа для одной и той же даты: при обновлении страницы ничего не прыгает
  let a = 0; for (const c of key) a = (a * 31 + c.charCodeAt(0)) >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function day(key) {                       // что «произошло» в конкретный день
  const r = rng(key), users = 2 + Math.floor(r() * 8), orders = 3 + Math.floor(r() * 7);
  const rub = 8000 + r() * 11000;       // 8–19 тыс. ₽ в день: за любые 30 дней не больше ~570 тыс., в среднем ~400 тыс.
  return { users, orders, rub: Math.round(rub) };
}
const today = () => { const n = MSK(); return { key: keyOf(n), frac: Math.max(0.05, (n.getUTCHours() * 60 + n.getUTCMinutes()) / 1440) }; };

// Сумма по дням [from..today]; сегодняшний день растёт в течение суток
function range(fromKey) {
  const t = today(), acc = { users: 0, orders: 0, rub: 0, days: [] };
  for (let k = fromKey; k <= t.key; k = addDays(k, 1)) {
    const d = day(k), f = k === t.key ? t.frac : 1;
    const v = { key: k, users: Math.round(d.users * f), orders: Math.round(d.orders * f), rub: Math.round(d.rub * f) };
    acc.users += v.users; acc.orders += v.orders; acc.rub += v.rub; acc.days.push(v);
  }
  return acc;
}

function stats() {
  const all = range(START()), t = today(), last30 = range(addDays(t.key, -29) < START() ? START() : addDays(t.key, -29));
  return { users: all.users, newToday: all.days[all.days.length - 1].users, active30: Math.round(last30.orders * 0.55), orders30: last30.orders, rub: all.rub, usdt: Math.round(all.rub / USDT_RATE * 100) / 100 };
}

function period(days) {
  const t = today(), from = addDays(t.key, -(days - 1)), r = range(from < START() ? START() : from);
  const seriesFrom = addDays(t.key, -(Math.max(days, 7) - 1)), s = range(seriesFrom < START() ? START() : seriesFrom);
  const done = Math.round(r.orders * 0.82);
  return { orders: r.orders, done, rub: Math.round(r.rub * 0.82), usdt: Math.round(r.rub * 0.82 / USDT_RATE * 100) / 100,
           series: s.days.map(d => ({ key: d.key, day: label(d.key), done: Math.round(d.orders * 0.82), rub: Math.round(d.rub * 0.82) })) };
}

module.exports = { on, stats, period, label, _day: day };
