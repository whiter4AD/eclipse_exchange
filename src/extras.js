// Дополнения: автоотмена неоплаченных покупок, оповещения оператора, оценка сделки,
// сохранённые реквизиты, уведомления о курсе, промокоды и аналитика для админки.
const quotes = require('./quotes');
const orders = require('./orders');
const promo = require('./promo');
const demo = require('./demo');
const activity = require('./activity');
const { esc, ce, sendRich } = quotes;

const round2 = n => Math.round(n * 100) / 100;
const fmt = n => Number(n).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const num = o => '#' + (o.code || o.id);
const PENDING_ALERT_MIN = Number(process.env.PENDING_ALERT_MINUTES) || 5;   // через сколько минут напоминать операторам
const MAX_SAVED = 6, MAX_ALERTS = 5;

let ready = null;
function initSchema(query) {
  if (!ready) ready = (async () => {
    await orders.initSchema(query);
    await promo.ensure(query);
    const stmts = [
      `CREATE TABLE IF NOT EXISTS saved_requisites (
        id SERIAL PRIMARY KEY, tg_id BIGINT NOT NULL, requisites TEXT NOT NULL, bank TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ DEFAULT NOW(), last_used TIMESTAMPTZ DEFAULT NOW(), UNIQUE (tg_id, requisites, bank))`,
      `CREATE TABLE IF NOT EXISTS rate_alerts (
        id SERIAL PRIMARY KEY, tg_id BIGINT NOT NULL, asset TEXT NOT NULL, direction TEXT NOT NULL, target NUMERIC NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(), fired_at TIMESTAMPTZ)`,
      'CREATE INDEX IF NOT EXISTS rate_alerts_open ON rate_alerts (fired_at, tg_id)',
    ];
    for (const sql of stmts) {
      try { await query(sql); } catch (e) { if (!/already exists|duplicate column/i.test(e.message)) throw e; }
    }
  })().catch(e => { ready = null; throw e; });
  return ready;
}

let timersStarted = false;

function register(d) {
  const { app, query, bot, authMiddleware, adminMiddleware, upsertUser, webAppUrl } = d;
  const wrap = fn => (req, res) => fn(req, res).catch(e => {
    console.error(`${req.method} ${req.path} error:`, e.message);
    if (!res.headersSent) res.status(500).json({ error: 'Ошибка сервера' });
  });
  const one = async (sql, p) => (await query(sql, p)).rows[0] || null;
  const baseUrl = () => { const b = webAppUrl ? webAppUrl() : (process.env.WEBAPP_URL || ''); return /^https:\/\//.test(b) ? b : null; };
  const kb = (path, text) => (baseUrl() ? { reply_markup: { inline_keyboard: [[{ text, web_app: { url: baseUrl() + path } }]] } } : {});
  const tell = (tgId, html, plain, path, btn) => sendRich(bot, tgId, html, plain, path ? kb(path, btn) : {}).catch(e => console.warn('[extras] notify user:', e.message));
  const tellAdmins = (html, plain, path, btn) => quotes.adminIds().forEach(a =>
    sendRich(bot, a, html, plain, path ? kb(path, btn) : {}).catch(e => console.warn('[extras] notify admin:', e.message)));
  const sys = (id, text) => query("INSERT INTO order_messages (order_id, sender, sender_name, text) VALUES ($1,'system','',$2)", [id, text]);

  // ── Фоновые задачи (раз в минуту) ─────────────────────────────────────────
  // 1) Покупка: клиент не оплатил вовремя — заявка отменяется, курс больше не держим
  async function expireBuys() {
    const r = await query(`UPDATE orders SET status='cancelled', finished_at=NOW(), decline_reason='Время на оплату истекло'
      WHERE type='exchange' AND dir='buy' AND status='accepted' AND pay_details IS NOT NULL AND paid_at IS NULL
        AND pay_sent_at IS NOT NULL AND pay_sent_at < NOW() - make_interval(mins => $1::int) RETURNING *`, [Math.max(1, Math.round(orders.PAY_MIN))]);
    for (const o of r.rows) {
      await sys(o.id, `Время на оплату (${orders.PAY_MIN} мин) истекло — заявка отменена. Если вы уже оплатили, сразу напишите в поддержку.`);
      tell(o.tg_id, `${ce('rejected')}Заявка ${num(o)} отменена: время на оплату (${orders.PAY_MIN} мин) истекло.\nЕсли вы уже перевели деньги — сразу напишите в поддержку. Иначе можно создать новую заявку по свежему курсу.`,
        `❌ Заявка ${num(o)} отменена: время на оплату (${orders.PAY_MIN} мин) истекло.\nЕсли вы уже перевели деньги — сразу напишите в поддержку. Иначе можно создать новую заявку по свежему курсу.`, `/?order=${o.id}`, 'Открыть заявку');
      tellAdmins(`⏱ Заявка ${num(o)} отменена автоматически: клиент не оплатил за ${orders.PAY_MIN} мин.`, `⏱ Заявка ${num(o)} отменена автоматически: клиент не оплатил за ${orders.PAY_MIN} мин.`, `/admin.html?order=${o.id}`, 'Открыть заявку');
    }
  }

  // 2) Заявка ждёт оператора дольше порога — один раз напоминаем администраторам
  async function alertPending() {
    const r = await query(`UPDATE orders SET alerted_at=NOW() WHERE type='exchange' AND status='pending' AND alerted_at IS NULL
      AND created_at < NOW() - make_interval(mins => $1::int) RETURNING *`, [Math.max(1, Math.round(PENDING_ALERT_MIN))]);
    for (const o of r.rows) {
      const mins = Math.max(PENDING_ALERT_MIN, Math.round((Date.now() - new Date(o.created_at).getTime()) / 60000));
      const what = o.dir === 'buy' ? `покупка ${o.amount} ${o.asset || 'USDT'}` : `продажа ${o.amount != null ? o.amount : o.usdt} ${o.asset || 'USDT'}`;
      tellAdmins(`⏰ <b>Заявка ${esc(num(o))} ждёт оператора уже ${mins} мин</b>\n${esc(what)} · ${esc(fmt(o.rub))} ₽`, `⏰ Заявка ${num(o)} ждёт оператора уже ${mins} мин\n${what} · ${fmt(o.rub)} ₽`, `/admin.html?order=${o.id}`, 'Открыть заявку');
    }
  }

  // 3) Уведомления о курсе
  let alertCache = null;   // открытые уведомления держим в памяти: проверка курса не обращается к базе, пока ничего не сработало
  async function checkAlerts() {
    if (alertCache === null) alertCache = (await query('SELECT * FROM rate_alerts WHERE fired_at IS NULL')).rows;
    if (!alertCache.length) return;
    const cur = await quotes.currentRates(query, bot), open = alertCache.slice();
    for (const a of open) {
      const now = a.asset === 'TON' ? cur.sell_ton : cur.sell;
      if (!now) continue;
      const hit = a.direction === 'above' ? now >= Number(a.target) : now <= Number(a.target);
      if (!hit) continue;
      alertCache = alertCache.filter(x => x.id !== a.id);
      const f = await one('UPDATE rate_alerts SET fired_at=NOW() WHERE id=$1 AND fired_at IS NULL RETURNING id', [a.id]);
      if (!f) continue;
      const word = a.direction === 'above' ? 'поднялся до' : 'опустился до';
      tell(a.tg_id, `🔔 Курс ${esc(a.asset)} ${word} <b>${esc(fmt(a.target))} ₽</b> — сейчас ${esc(fmt(now))} ₽.\nМожно обменять по этому курсу.`,
        `🔔 Курс ${a.asset} ${word} ${fmt(a.target)} ₽ — сейчас ${fmt(now)} ₽.\nМожно обменять по этому курсу.`, '/', 'Открыть Eclipse');
    }
  }

  // 4) Минимум данных: в завершённых заявках старше срока хранения номера карт и телефонов скрываются (остаются последние 4 цифры)
  const RETENTION_DAYS = Number(process.env.RETENTION_DAYS === undefined ? 60 : process.env.RETENTION_DAYS) || 0;
  let lastScrub = 0;
  async function scrubOld() {
    await query("DELETE FROM rate_alerts WHERE fired_at < NOW() - INTERVAL '7 days'");
    if (!RETENTION_DAYS || Date.now() - lastScrub < 6 * 3600 * 1000) return;
    lastScrub = Date.now();
    const r = await query(`UPDATE orders SET requisites = regexp_replace(requisites, '\\d{5,}(\\d{4})', '•••• \\1', 'g')
      WHERE status IN ('done','cancelled') AND requisites ~ '\\d{9,}' AND COALESCE(finished_at, created_at) < NOW() - make_interval(days => $1::int)`, [Math.round(RETENTION_DAYS)]);
    if (r.rowCount) console.log(`[privacy] скрыты реквизиты в заявках: ${r.rowCount}`);
  }

  if (!timersStarted) {
    timersStarted = true;
    let firstRun = true;
    const tick = async () => {
      try { await initSchema(query); } catch (e) { return console.warn('[extras] schema:', e.message); }
      // Задачи с базой — только пока в приложении есть активность (база и так не спит); курс для уведомлений проверяется из памяти
      const jobs = activity.recent(45 * 60 * 1000) || firstRun ? [expireBuys, alertPending, scrubOld, checkAlerts] : [checkAlerts];
      firstRun = false;
      for (const job of jobs) { try { await job(); } catch (e) { console.warn('[extras]', job.name, e.message); } }
    };
    setTimeout(tick, 15000).unref();
    setInterval(tick, 60 * 1000).unref();
  }

  const gate = fn => wrap(async (req, res) => { await initSchema(query); return fn(req, res); });

  // ── Оценка сделки ─────────────────────────────────────────────────────────
  app.post('/api/orders/:id/rate', authMiddleware, gate(async (req, res) => {
    const id = parseInt(req.params.id, 10); if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Заявка не найдена' });
    const rating = Number(req.body && req.body.rating) === 1 ? 1 : (Number(req.body && req.body.rating) === -1 ? -1 : 0);
    if (!rating) return res.status(400).json({ error: 'Неверная оценка' });
    const comment = String((req.body && req.body.comment) || '').trim().slice(0, 500);
    const user = await upsertUser(req.tgUser);
    const o = await one("UPDATE orders SET rating=$2, rating_comment=$3 WHERE id=$1 AND tg_id=$4 AND status='done' AND rating IS NULL RETURNING *", [id, rating, comment || null, user.tg_id]);
    if (!o) return res.status(409).json({ error: 'Оценить можно только свою выполненную заявку, один раз' });
    if (rating === -1) {
      const tag = user.username ? '@' + user.username : (user.first_name || String(user.tg_id));
      tellAdmins(`⚠️ <b>Клиент отметил проблему по заявке ${esc(num(o))}</b>\n${esc(tag)}${comment ? '\n«' + esc(comment) + '»' : ''}`, `⚠️ Клиент отметил проблему по заявке ${num(o)}\n${tag}${comment ? '\n«' + comment + '»' : ''}`, `/admin.html?order=${o.id}`, 'Открыть заявку');
    }
    res.json({ success: true });
  }));

  // ── Сохранённые реквизиты ─────────────────────────────────────────────────
  app.get('/api/requisites', authMiddleware, gate(async (req, res) => {
    const user = await upsertUser(req.tgUser);
    const r = await query('SELECT id, requisites, bank FROM saved_requisites WHERE tg_id=$1 ORDER BY last_used DESC, id DESC LIMIT $2', [user.tg_id, MAX_SAVED]);
    res.json({ items: r.rows });
  }));
  app.post('/api/requisites', authMiddleware, gate(async (req, res) => {
    const user = await upsertUser(req.tgUser);
    const requisites = String((req.body && req.body.requisites) || '').trim().slice(0, 120), bank = String((req.body && req.body.bank) || '').trim().slice(0, 60);
    if (requisites.length < 5) return res.status(400).json({ error: 'Слишком короткие реквизиты' });
    await query(`INSERT INTO saved_requisites (tg_id, requisites, bank) VALUES ($1,$2,$3)
      ON CONFLICT (tg_id, requisites, bank) DO UPDATE SET last_used=NOW()`, [user.tg_id, requisites, bank]);
    await query(`DELETE FROM saved_requisites WHERE tg_id=$1 AND id NOT IN
      (SELECT id FROM saved_requisites WHERE tg_id=$1 ORDER BY last_used DESC, id DESC LIMIT $2)`, [user.tg_id, MAX_SAVED]);
    res.json({ success: true });
  }));
  app.delete('/api/requisites/:id', authMiddleware, gate(async (req, res) => {
    const user = await upsertUser(req.tgUser);
    await query('DELETE FROM saved_requisites WHERE id=$1 AND tg_id=$2', [parseInt(req.params.id, 10) || 0, user.tg_id]);
    res.json({ success: true });
  }));

  // ── Уведомления о курсе ───────────────────────────────────────────────────
  app.get('/api/alerts', authMiddleware, gate(async (req, res) => {
    const user = await upsertUser(req.tgUser);
    const r = await query('SELECT id, asset, direction, target FROM rate_alerts WHERE tg_id=$1 AND fired_at IS NULL ORDER BY id DESC', [user.tg_id]);
    res.json({ items: r.rows.map(x => ({ ...x, target: Number(x.target) })), max: MAX_ALERTS });
  }));
  app.post('/api/alerts', authMiddleware, gate(async (req, res) => {
    const user = await upsertUser(req.tgUser);
    const asset = req.body && req.body.asset === 'TON' ? 'TON' : 'USDT', direction = req.body && req.body.direction === 'below' ? 'below' : 'above';
    const target = round2(Number(req.body && req.body.target));
    if (!Number.isFinite(target) || target <= 0 || target > 100000) return res.status(400).json({ error: 'Укажите корректный курс' });
    const cnt = Number((await one('SELECT COUNT(*) AS n FROM rate_alerts WHERE tg_id=$1 AND fired_at IS NULL', [user.tg_id])).n);
    if (cnt >= MAX_ALERTS) return res.status(400).json({ error: `Можно держать не более ${MAX_ALERTS} уведомлений — удалите ненужные` });
    const cur = await quotes.currentRates(query, bot), now = asset === 'TON' ? cur.sell_ton : cur.sell;
    if (!now) return res.status(503).json({ error: 'Курс сейчас недоступен, попробуйте позже' });
    if (direction === 'above' && target <= now) return res.status(400).json({ error: `Сейчас курс уже ${fmt(now)} ₽ — укажите значение выше` });
    if (direction === 'below' && target >= now) return res.status(400).json({ error: `Сейчас курс ${fmt(now)} ₽ — укажите значение ниже` });
    const ins = await one('INSERT INTO rate_alerts (tg_id, asset, direction, target) VALUES ($1,$2,$3,$4) RETURNING *', [user.tg_id, asset, direction, target]);
    if (alertCache) alertCache.push(ins);
    res.json({ success: true });
  }));
  app.delete('/api/alerts/:id', authMiddleware, gate(async (req, res) => {
    const user = await upsertUser(req.tgUser);
    const delId = parseInt(req.params.id, 10) || 0;
    await query('DELETE FROM rate_alerts WHERE id=$1 AND tg_id=$2', [delId, user.tg_id]);
    if (alertCache) alertCache = alertCache.filter(x => !(x.id === delId && String(x.tg_id) === String(user.tg_id)));
    res.json({ success: true });
  }));

  // ── Промокоды (клиент) ────────────────────────────────────────────────────
  app.get('/api/promo', authMiddleware, gate(async (req, res) => {
    const user = await upsertUser(req.tgUser);
    res.json({ active: await promo.activePromo(query, user.tg_id) });
  }));
  app.post('/api/promo/activate', authMiddleware, gate(async (req, res) => {
    const user = await upsertUser(req.tgUser);
    const code = promo.normalize(req.body && req.body.code);
    if (!promo.CODE_RE.test(code)) return res.status(400).json({ error: 'Введите промокод' });
    const p = await one('SELECT * FROM promos WHERE code=$1', [code]);
    const used = !!(await one('SELECT 1 AS x FROM promo_uses WHERE code=$1 AND tg_id=$2', [code, user.tg_id]));
    const why = promo.problem(p, used); if (why) return res.status(400).json({ error: why });
    await query('UPDATE users SET active_promo=$1 WHERE tg_id=$2', [code, user.tg_id]);
    res.json({ success: true, active: { code: p.code, bonus_rub: Number(p.bonus_rub) } });
  }));
  app.post('/api/promo/clear', authMiddleware, gate(async (req, res) => {
    const user = await upsertUser(req.tgUser);
    await query('UPDATE users SET active_promo=NULL WHERE tg_id=$1', [user.tg_id]);
    res.json({ success: true });
  }));

  // ── Промокоды (админка) ───────────────────────────────────────────────────
  app.get('/api/admin/promos', adminMiddleware, gate(async (req, res) => {
    const r = await query('SELECT * FROM promos ORDER BY created_at DESC LIMIT 100');
    res.json({ items: r.rows.map(p => ({ code: p.code, bonus_rub: Number(p.bonus_rub), uses_limit: p.uses_limit, used_count: p.used_count, expires_at: p.expires_at, active: p.active })) });
  }));
  app.post('/api/admin/promos', adminMiddleware, gate(async (req, res) => {
    const b = req.body || {}, code = promo.normalize(b.code), bonus = round2(Number(b.bonus_rub));
    if (!promo.CODE_RE.test(code)) return res.status(400).json({ error: 'Код: 3–32 символа, латиница, цифры, - и _' });
    if (!Number.isFinite(bonus) || bonus <= 0 || bonus > 50) return res.status(400).json({ error: 'Бонус к курсу: от 0,01 до 50 ₽' });
    const limit = b.uses_limit === '' || b.uses_limit == null ? null : parseInt(b.uses_limit, 10);
    if (limit !== null && (!Number.isInteger(limit) || limit < 1)) return res.status(400).json({ error: 'Лимит использований — целое число от 1' });
    const days = b.days === '' || b.days == null ? null : Number(b.days);
    if (days !== null && (!Number.isFinite(days) || days <= 0 || days > 3650)) return res.status(400).json({ error: 'Срок действия — число дней' });
    if (await one('SELECT 1 AS x FROM promos WHERE code=$1', [code])) return res.status(409).json({ error: 'Такой код уже есть' });
    await query(`INSERT INTO promos (code, bonus_rub, uses_limit, expires_at)
      VALUES ($1,$2,$3, CASE WHEN $4::double precision IS NULL THEN NULL ELSE NOW() + ($4::double precision * INTERVAL '1 day') END)`, [code, bonus, limit, days]);
    res.json({ success: true });
  }));
  app.post('/api/admin/promos/:code/toggle', adminMiddleware, gate(async (req, res) => {
    const r = await one('UPDATE promos SET active = NOT active WHERE code=$1 RETURNING active', [promo.normalize(req.params.code)]);
    if (!r) return res.status(404).json({ error: 'Промокод не найден' });
    res.json({ success: true, active: r.active });
  }));
  app.delete('/api/admin/promos/:code', adminMiddleware, gate(async (req, res) => {
    const code = promo.normalize(req.params.code);
    await query('UPDATE users SET active_promo=NULL WHERE active_promo=$1', [code]);
    await query('DELETE FROM promos WHERE code=$1', [code]);
    res.json({ success: true });
  }));

  // ── Аналитика для админки ─────────────────────────────────────────────────
  app.get('/api/admin/analytics', adminMiddleware, gate(async (req, res) => {
    const days = [1, 7, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
    const W = "type='exchange' AND created_at > NOW() - make_interval(days => $1::int)";
    const s = await one(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status='done')::int AS done, COUNT(*) FILTER (WHERE status='cancelled')::int AS cancelled,
        COUNT(*) FILTER (WHERE status='done' AND COALESCE(dir,'sell')='buy')::int AS buy_done,
        COUNT(*) FILTER (WHERE status='done' AND COALESCE(dir,'sell')<>'buy')::int AS sell_done,
        COALESCE(SUM(rub) FILTER (WHERE status='done'),0) AS rub, COALESCE(SUM(usdt) FILTER (WHERE status='done'),0) AS usdt,
        AVG(EXTRACT(EPOCH FROM (accepted_at - created_at))) FILTER (WHERE accepted_at IS NOT NULL) AS avg_accept,
        AVG(EXTRACT(EPOCH FROM (finished_at - accepted_at))) FILTER (WHERE status='done' AND accepted_at IS NOT NULL) AS avg_done,
        COUNT(*) FILTER (WHERE rating=1)::int AS good, COUNT(*) FILTER (WHERE rating=-1)::int AS bad,
        COUNT(*) FILTER (WHERE promo_code IS NOT NULL)::int AS promo_orders
      FROM orders WHERE ${W}`, [days]);
    const series = (await query(`SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'Europe/Moscow'), 'DD.MM') AS day,
        COUNT(*) FILTER (WHERE status='done')::int AS done, COALESCE(SUM(rub) FILTER (WHERE status='done'),0) AS rub
      FROM orders WHERE type='exchange' AND created_at > NOW() - make_interval(days => $1::int)
      GROUP BY date_trunc('day', created_at AT TIME ZONE 'Europe/Moscow') ORDER BY date_trunc('day', created_at AT TIME ZONE 'Europe/Moscow')`, [Math.max(days, 7)])).rows;
    const ops = (await query(`SELECT operator_name AS name, COUNT(*) FILTER (WHERE status='done')::int AS done,
        AVG(EXTRACT(EPOCH FROM (finished_at - accepted_at))) FILTER (WHERE status='done') AS avg_done
      FROM orders WHERE ${W} AND operator_name IS NOT NULL GROUP BY operator_name ORDER BY done DESC LIMIT 8`, [days])).rows;
    const refs = (await query(`SELECT o.ref_tg_id, u.username, u.first_name, COUNT(*)::int AS orders, COALESCE(SUM(o.ref_earn_usdt),0) AS earn
      FROM orders o LEFT JOIN users u ON u.tg_id=o.ref_tg_id
      WHERE o.type='exchange' AND o.status='done' AND o.ref_tg_id IS NOT NULL AND o.created_at > NOW() - make_interval(days => $1::int)
      GROUP BY o.ref_tg_id, u.username, u.first_name ORDER BY earn DESC LIMIT 5`, [days])).rows;
    const wait = await one("SELECT COUNT(*)::int AS n, MIN(created_at) AS oldest FROM orders WHERE type='exchange' AND status='pending'");
    const bad = (await query(`SELECT id, code, rating_comment FROM orders WHERE type='exchange' AND rating=-1 AND created_at > NOW() - make_interval(days => $1::int) ORDER BY id DESC LIMIT 5`, [days])).rows;
    let outS = { total: s.total, done: s.done, cancelled: s.cancelled, buy_done: s.buy_done, sell_done: s.sell_done, rub: Number(s.rub), usdt: Number(s.usdt),
      avg_accept: s.avg_accept == null ? null : Math.round(Number(s.avg_accept)), avg_done: s.avg_done == null ? null : Math.round(Number(s.avg_done)), good: s.good, bad: s.bad };
    let opsOut = ops.map(x => ({ name: x.name, done: x.done, avg_done: x.avg_done == null ? null : Math.round(Number(x.avg_done)) }));
    let seriesOut = series.map(x => ({ day: x.day, done: x.done, rub: Number(x.rub) })), isDemo = false;
    if (demo.on()) {                       // демо-режим: к реальным цифрам добавляется симулируемый рост
      const p = demo.period(days); isDemo = true;
      const room = Math.max(0, 700000 - outS.rub), k = p.rub > room && p.rub > 0 ? room / p.rub : 1;   // вместе с реальными заявками оборот за месяц не выше 700 тыс. ₽
      if (k < 1) { p.rub = Math.round(p.rub * k); p.usdt = Math.round(p.usdt * k * 100) / 100; p.series.forEach(x => { x.rub = Math.round(x.rub * k); }); }
      outS.total += p.orders; outS.done += p.done; outS.cancelled += Math.round(p.orders * 0.1); outS.rub += p.rub; outS.usdt = Math.round((outS.usdt + p.usdt) * 100) / 100;
      outS.sell_done += Math.round(p.done * 0.75); outS.buy_done += p.done - Math.round(p.done * 0.75);
      outS.good += Math.round(p.done * 0.4); outS.bad += Math.round(p.done * 0.03);
      opsOut = demo.mergeOperators(opsOut, p.done);
      if (outS.avg_accept == null) outS.avg_accept = 85; if (outS.avg_done == null) outS.avg_done = 420;
      const byDay = new Map(seriesOut.map(x => [x.day, x]));
      for (const d of p.series) { const r = byDay.get(d.day); if (r) { r.done += d.done; r.rub += d.rub; } else byDay.set(d.day, { day: d.day, done: d.done, rub: d.rub }); }
      seriesOut = [...byDay.values()].sort((a, b) => a.day.slice(3).localeCompare(b.day.slice(3)) || a.day.localeCompare(b.day)).slice(-Math.max(days, 7));
    }
    res.json({
      demo: isDemo,
      days, total: outS.total, done: outS.done, cancelled: outS.cancelled, buy_done: outS.buy_done, sell_done: outS.sell_done,
      rub: outS.rub, usdt: outS.usdt, avg_accept: outS.avg_accept, avg_done: outS.avg_done,
      good: outS.good, bad: outS.bad, promo_orders: s.promo_orders,
      series: seriesOut,
      operators: opsOut,
      referrers: refs.map(x => ({ name: x.username ? '@' + x.username : (x.first_name || String(x.ref_tg_id)), orders: x.orders, earn: Number(x.earn) })),
      pending: { n: wait.n, oldest_min: wait.oldest ? Math.round((Date.now() - new Date(wait.oldest).getTime()) / 60000) : null },
      problems: bad.map(x => ({ id: x.id, code: x.code || null, comment: x.rating_comment || '' })),
    });
  }));
}

module.exports = { register, initSchema };
