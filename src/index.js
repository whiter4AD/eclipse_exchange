const express = require('express');
const TelegramBot = require('node-telegram-bot-api');
const { Pool } = require('pg');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const multer = require('multer');
const quotes = require('./quotes');
const orders = require('./orders');
const extras = require('./extras');
const security = require('./security');
const demo = require('./demo');
const activity = require('./activity');
const broadcast = require('./broadcast');
const captcha = require('./captcha');

const upload = multer({
  storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => /^image\/(jpeg|png|webp)$/.test(file.mimetype) ? cb(null, true) : cb(Object.assign(new Error('Допустимы только изображения JPG, PNG или WebP'), { status: 400 })),
});

const app = express();
const PORT = process.env.PORT || 3000;

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const MIN_RUB = 4000;
const REFERRAL_PERCENT = 2; // реферальная наценка фиксирована: 2 % с каждой сделки приглашённого
const TERMS_URL = 'https://telegra.ph/Eclipse-Exchange-05-23';
const REQUIRE_AGREEMENT = false; // согласие теперь принимается в приложении (онбординг), в чате не требуется

if (!BOT_TOKEN) { console.error('❌ BOT_TOKEN not set.'); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error('❌ DATABASE_URL not set.'); process.exit(1); }

// ── PostgreSQL ────────────────────────────────────────────────────────────────
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 8,
  idleTimeoutMillis: 30000,          // свободные соединения закрываем сами, пока их не оборвал сервер
  connectionTimeoutMillis: 20000,    // запас на «пробуждение» базы (Neon просыпается за 1–3 секунды)
  keepAlive: true,
});
pool.on('error', e => console.warn('pg pool:', e.message));   // без этого обрыв соединения с базой мог бы уронить весь процесс

const DB_RETRY = /Connection terminated|ECONNRESET|ETIMEDOUT|timeout exceeded when trying to connect|server closed the connection/i;
async function query(text, params) {
  for (let attempt = 0; ; attempt++) {
    let client, broken = false, stage = 'connect';
    try {
      client = await pool.connect(); stage = 'query';
      return await client.query(text, params);
    } catch (e) {
      broken = DB_RETRY.test(e.message);
      // один повтор: если не удалось подключиться (база просыпалась) или оборвался безопасный SELECT
      if (attempt < 1 && broken && (stage === 'connect' || /^\s*(SELECT|WITH)\b/i.test(text))) { await new Promise(r => setTimeout(r, 700)); continue; }
      throw e;
    } finally { if (client) client.release(broken); }
  }
}

async function initDB() {
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      tg_id       BIGINT PRIMARY KEY,
      username    TEXT,
      first_name  TEXT,
      last_name   TEXT,
      balance     NUMERIC DEFAULT 0,
      agreed      INTEGER DEFAULT 0,
      blocked     INTEGER DEFAULT 0,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS orders (
      id          SERIAL PRIMARY KEY,
      tg_id       BIGINT,
      type        TEXT,
      usdt        NUMERIC DEFAULT 0,
      rub         NUMERIC DEFAULT 0,
      requisites  TEXT,
      check_url   TEXT,
      status      TEXT DEFAULT 'pending',
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      FOREIGN KEY (tg_id) REFERENCES users(tg_id)
    );
  `);
  // migrations
  try { await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`); } catch(e) {}
  // referral program
  try { await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ref_code TEXT UNIQUE`); } catch(e) {}
  try { await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by BIGINT`); } catch(e) {}
  try { await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ref_delta NUMERIC`); } catch(e) {}
  try { await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ref_delta_type TEXT DEFAULT 'rub'`); } catch(e) {}
  try { await query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ref_tg_id BIGINT`); } catch(e) {}
  try { await query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ref_earn NUMERIC DEFAULT 0`); } catch(e) {}
  try { await query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ref_earn_usdt NUMERIC DEFAULT 0`); } catch(e) {}
  // quotes / high-check / TON / consent / settings (новые поля и таблицы)
  try { await query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS high_check BOOLEAN DEFAULT FALSE`); } catch(e) {}
  try { await query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS asset TEXT DEFAULT 'USDT'`); } catch(e) {}
  try { await query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS amount NUMERIC`); } catch(e) {}
  try { await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS agreed_at TIMESTAMPTZ`); } catch(e) {}
  try { await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS bot_stopped INTEGER DEFAULT 0`); } catch(e) {}
  // единая реферальная наценка: приводим сохранённые значения к 2 %
  try { await query(`UPDATE users SET ref_delta=$1, ref_delta_type='percent' WHERE ref_code IS NOT NULL`, [REFERRAL_PERCENT]); } catch(e) {}
  await orders.initSchema(query);
  await captcha.migrate(query);
  console.log('✅ Database ready');
}

// Fetch avatar and return as permanent base64 data URL
async function getTelegramAvatarUrl(tgId) {
  try {
    const photos = await bot.getUserProfilePhotos(tgId, { limit: 1 });
    if (!photos.total_count) return null;
    const sizes = photos.photos[0];
    const fileId = sizes[0].file_id; // smallest
    const file = await bot.getFile(fileId);
    const url = `https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`;

    const response = await new Promise((resolve, reject) => {
      const https = require('https');
      https.get(url, (res) => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      }).on('error', reject);
    });

    return `data:image/jpeg;base64,${response.toString('base64')}`;
  } catch(e) {
    return null;
  }
}

// ── MSK time ──────────────────────────────────────────────────────────────────
function formatMsk(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit'
  }) + ' МСК';
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function verifyTelegramData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const sorted = [...params.entries()].sort(([a],[b]) => a.localeCompare(b));
  const dcs = sorted.map(([k,v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256','WebAppData').update(BOT_TOKEN).digest();
  const computed = crypto.createHmac('sha256',secret).update(dcs).digest('hex');
  const okSig = computed.length === hash.length && crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(hash));
  if (!okSig) return null;
  // Данные Telegram действуют ограниченное время: украденная строка не будет работать вечно
  const authDate = Number(params.get('auth_date')), maxAge = (Number(process.env.INITDATA_MAX_AGE_HOURS) || 24) * 3600, now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || now - authDate > maxAge || authDate - now > 300) return null;
  const u = params.get('user');
  try { return u ? JSON.parse(u) : null; } catch (e) { return null; }
}

async function upsertUser(tgUser) {
  const res = await query(`
    INSERT INTO users (tg_id, username, first_name, last_name)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (tg_id) DO UPDATE SET
      username=EXCLUDED.username,
      first_name=EXCLUDED.first_name,
      last_name=EXCLUDED.last_name,
      bot_stopped=0
    RETURNING *
  `, [tgUser.id, tgUser.username||null, tgUser.first_name||null, tgUser.last_name||null]);
  return res.rows[0];
}

async function getUser(tgId) {
  const res = await query('SELECT * FROM users WHERE tg_id=$1', [tgId]);
  return res.rows[0] || null;
}

function isAdmin(tgId) {
  return quotes.isAdminId(tgId); // MANAGER_CHAT_ID и необязательный список ADMIN_IDS
}

// ── Referral program ──────────────────────────────────────────────────────────
async function generateRefCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 10; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    const exists = await query('SELECT 1 FROM users WHERE ref_code=$1', [code]);
    if (!exists.rows[0]) return code;
  }
  throw new Error('Не удалось сгенерировать реферальный код');
}

// Реферальная наценка/скидка к курсу USDT→₽ (пользователь продаёт, получает меньше при наличии реферера)
function applyReferralRate(baseRate, delta, deltaType, direction) {
  if (!delta) return baseRate;
  const diff = deltaType === 'percent' ? baseRate * (Number(delta) / 100) : Number(delta);
  return direction === 'sell' ? baseRate - diff : baseRate + diff;
}

// Возвращает { rate, refTgId } — эффективный курс для пользователя с учётом того, кто его пригласил
async function getEffectiveRate(user, baseRate, direction) {
  if (!user.referred_by) return { rate: baseRate, refTgId: null };
  const refUser = await getUser(user.referred_by);
  if (!refUser || !refUser.ref_code) return { rate: baseRate, refTgId: null };
  const rate = applyReferralRate(baseRate, REFERRAL_PERCENT, 'percent', direction);
  return { rate, refTgId: refUser.tg_id };
}

const botUsernameCache = { value: null };
async function getBotUsername() {
  if (botUsernameCache.value) return botUsernameCache.value;
  const me = await bot.getMe();
  botUsernameCache.value = me.username;
  return me.username;
}

function refLink(username, code) {
  return `https://t.me/${username}?start=ref_${code}`;
}

// ── Telegram Bot ──────────────────────────────────────────────────────────────
const bot = new TelegramBot(BOT_TOKEN, { polling: true });
bot.on('message', () => activity.touch());
bot.on('callback_query', () => activity.touch());
try { require('./botguard')(bot); } catch (e) { console.warn('botguard не подключён:', e.message); } // логи ошибок бота, авто-исправление WEBAPP_URL
const webAppUrl = () => process.env.WEBAPP_URL || 'https://your-app.railway.app';

bot.onText(/\/start(?:\s+(.+))?/, async (msg, match) => {
  const isNewUser = !(await getUser(msg.from.id));
  const user = await upsertUser({ id: msg.from.id, username: msg.from.username,
    first_name: msg.from.first_name, last_name: msg.from.last_name });

  // Привязываем реферала, только если это новый пользователь и ссылка валидна
  const payload = match && match[1];
  if (isNewUser && payload && payload.startsWith('ref_')) {
    const code = payload.slice(4);
    const refRes = await query('SELECT tg_id FROM users WHERE ref_code=$1', [code]);
    const refUser = refRes.rows[0];
    if (refUser && Number(refUser.tg_id) !== Number(msg.from.id)) {
      await query('UPDATE users SET referred_by=$1 WHERE tg_id=$2', [refUser.tg_id, msg.from.id]);
    }
  }

  // Fetch and save avatar in background
  getTelegramAvatarUrl(msg.from.id).then(url => {
    if (url) query('UPDATE users SET avatar_url=$1 WHERE tg_id=$2', [url, msg.from.id]).catch(()=>{});
  });

  if (user.blocked) return bot.sendMessage(msg.chat.id, '🚫 Ваш аккаунт заблокирован.');
  if (!user.captcha_ok) return captcha.send(bot, msg.chat.id, msg.from.id); // сначала капча, потом приветствие

  if (REQUIRE_AGREEMENT && !user.agreed) {
    return bot.sendMessage(msg.chat.id,
      `👋 Привет, *${msg.from.first_name || 'друг'}*!\n\nДобро пожаловать в *Eclipse Exchange*.\n\nПеред началом работы ознакомьтесь с пользовательским соглашением.`,
      { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [
        [{ text: '📄 Читать соглашение', url: TERMS_URL }],
        [{ text: '✅ Принять и продолжить', callback_data: 'agree' }],
      ]}}
    );
  }
  sendMainMenu(msg.chat.id, user);
});

bot.onText(/\/admin/, async (msg) => {
  if (!isAdmin(msg.from.id)) return;
  const panelUrl = webAppUrl() + '/admin.html';
  const id = quotes.emojiId('admin');
  if (id) {
    try {
      const r = await bot.sendMessage(msg.chat.id, `<tg-emoji emoji-id="${id}">🛡</tg-emoji> Админ-панель:`, { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[
        { text: 'Открыть панель', icon_custom_emoji_id: id, web_app: { url: panelUrl } } ]] } });
      if (r) return;
    } catch (e) { console.warn('[admin] вариант с кастомным эмодзи не отправился:', e.message); }
  }
  bot.sendMessage(msg.chat.id, '🛡 Админ-панель:', { reply_markup: { inline_keyboard: [[ { text: '🛡 Открыть панель', web_app: { url: panelUrl } } ]] } });
});

bot.onText(/\/stats/, async (msg) => {
  if (!isAdmin(msg.from.id)) return;
  await sendStats(msg.chat.id);
});

async function sendMainMenu(chatId, user) {
  const btnId = quotes.emojiId('btn');
  const kbPlain = { reply_markup: { inline_keyboard: [[ { text: '🌑 Открыть обменник', web_app: { url: webAppUrl() } } ]] } };
  const kb = btnId ? { reply_markup: { inline_keyboard: [[ { text: 'Открыть обменник', icon_custom_emoji_id: btnId, web_app: { url: webAppUrl() } } ]] } } : kbPlain;
  let d = null;
  try { d = await quotes.getGreetingData(query, bot, user, getEffectiveRate); }
  catch (e) { console.warn('Greeting error:', e.message); }
  // Вариант с кастомными эмодзи (HTML). Если Telegram его не принял — отправляем обычный текст
  if (d && quotes.customEmojiEnabled()) {
    try {
      const r = await bot.sendMessage(chatId, quotes.greetingHtml(d), { parse_mode: 'HTML', ...kb });
      if (r) {
        if (!(r.entities || []).some(en => en.type === 'custom_emoji'))
          console.warn('[greeting] Telegram не применил кастомные эмодзи — у бота нет на них права (нужен доп. юзернейм на Fragment или Premium у владельца). Отключить: CUSTOM_EMOJI=off');
        return;
      }
    } catch (e) { console.warn('[greeting] вариант с кастомными эмодзи не отправился:', e.message); }
  }
  bot.sendMessage(chatId, d ? quotes.greetingText(d) : '*Eclipse Exchange* — обмен USDT и TON на рубли', { parse_mode: 'Markdown', ...kbPlain });
}

async function sendStats(chatId) {
  const [tu, au, mo, tr, tu2, pe] = await Promise.all([
    query("SELECT COUNT(*) as c FROM users WHERE agreed=1"),
    query("SELECT COUNT(DISTINCT tg_id) as c FROM orders WHERE created_at >= NOW() - INTERVAL '30 days'"),
    query("SELECT COUNT(*) as c FROM orders WHERE created_at >= NOW() - INTERVAL '30 days'"),
    query("SELECT COALESCE(SUM(rub),0) as s FROM orders WHERE type='exchange' AND status='done'"),
    query("SELECT COALESCE(SUM(usdt),0) as s FROM orders WHERE type='exchange' AND status='done'"),
    query("SELECT COUNT(*) as c FROM orders WHERE status='pending'"),
  ]);
  bot.sendMessage(chatId,
    `📊 *Статистика Eclipse Exchange*\n\n` +
    `👥 Пользователей: *${tu.rows[0].c}*\n` +
    `📅 Активных за месяц: *${au.rows[0].c}*\n` +
    `📋 Заявок за месяц: *${mo.rows[0].c}*\n` +
    `⏳ Ожидают: *${pe.rows[0].c}*\n\n` +
    `💴 Оборот: *${Math.round(Number(tr.rows[0].s)).toLocaleString('ru-RU')} ₽*\n` +
    `💵 Оборот: *${Number(tu2.rows[0].s).toFixed(2)} USDT*`,
    { parse_mode: 'Markdown' }
  );
}

// ── Notify manager (пополнение / вывод; продажа и т.п. уведомляются в quotes.js) ──
async function notifyManager(order, user) {
  const managerChatId = process.env.MANAGER_CHAT_ID;
  if (!managerChatId) return;
  const typeLabel = { exchange:'🔄 Обмен', deposit:'📥 Пополнение', withdrawal:'📤 Вывод USDT' }[order.type] || '📋';
  const userTag = user.username ? `@${user.username}` : `#${user.tg_id}`;
  let text = `${typeLabel}\n\n👤 ${userTag} (${user.first_name||''})\n🆔 Заявка: #${order.id}\n`;
  if (order.type === 'exchange') {
    text += `💵 Отдаёт: ${Number(order.usdt)} USDT\n💴 Получает: ${Math.round(Number(order.rub)).toLocaleString('ru-RU')} ₽\n🏦 Реквизиты: ${order.requisites}\n`;
  } else if (order.type === 'deposit') {
    text += `💵 Сумма: ${Number(order.usdt)} USDT\n🔗 Чек: ${order.check_url}\n`;
  } else if (order.type === 'withdrawal') {
    text += `💵 Сумма: ${Number(order.usdt)} USDT\n📝 Отправьте чек пользователю в ЛС\n`;
  }
  text += `⏰ ${formatMsk(order.created_at)}`;
  try {
    await bot.sendMessage(managerChatId, text, { reply_markup: { inline_keyboard: [[
      { text: '✅ Выполнено', callback_data: `done_${order.id}` },
      { text: '❌ Отклонить', callback_data: `cancel_${order.id}` },
    ]]}});
  } catch(e) { console.error('Notify error:', e.message); }
}

// ── Callback queries ──────────────────────────────────────────────────────────
bot.on('callback_query', async (query_cb) => {
  try {
    const data = query_cb.data || '';
    const tgId = query_cb.from.id;

    if (data.startsWith('cap:')) return captcha.handle(bot, query_cb, async () => {
      await query('UPDATE users SET captcha_ok=1 WHERE tg_id=$1', [tgId]);
      return sendMainMenu(tgId, (await getUser(tgId)) || { tg_id: tgId });
    });

    if (data === 'agree') {
      await query('UPDATE users SET agreed=1 WHERE tg_id=$1', [tgId]);
      await bot.answerCallbackQuery(query_cb.id, { text: '✅ Соглашение принято!' });
      await bot.editMessageText('✅ Соглашение принято! Теперь вы можете пользоваться сервисом.',
        { chat_id: query_cb.message.chat.id, message_id: query_cb.message.message_id }).catch(()=>{});
      return sendMainMenu(tgId, (await getUser(tgId)) || { tg_id: tgId });
    }

    if (data.startsWith('done_') || data.startsWith('cancel_')) {
      const [action, orderId] = data.split('_');
      const orderRes = await query('SELECT * FROM orders WHERE id=$1', [Number(orderId)]);
      const order = orderRes.rows[0];
      if (!order) return bot.answerCallbackQuery(query_cb.id, { text: 'Заявка не найдена' });
      // Защита от повторного нажатия: обрабатываем только заявки в ожидании
      if (order.status !== 'pending') return bot.answerCallbackQuery(query_cb.id, { text: 'Заявка уже обработана' });

      if (action === 'done') {
        await query("UPDATE orders SET status='done' WHERE id=$1", [order.id]);
        const isCryptoDeposit = order.type === 'deposit' && order.check_url &&
            !['SIM','QR','СБП'].includes(order.requisites);
        if (isCryptoDeposit) {
          await query('UPDATE users SET balance=balance+$1 WHERE tg_id=$2', [order.usdt, order.tg_id]);
        }
        try {
          const n = quotes.doneNotice(order, isCryptoDeposit);
          await quotes.sendRich(bot, order.tg_id, n.html, n.plain);
        } catch(e) {}
        await bot.answerCallbackQuery(query_cb.id, { text: '✅ Выполнено' });
        await quotes.editStatus(bot, query_cb.message, '✅ ВЫПОЛНЕНО');
      }

      if (action === 'cancel') {
        await query("UPDATE orders SET status='cancelled' WHERE id=$1", [order.id]);
        // Возврат на баланс: только для старых заявок на обмен (баланс списывался при создании) и для выводов.
        // Новые продажи с чеком баланс не списывают — возвращать нечего.
        if ((order.type === 'exchange' && !order.check_url) || order.type === 'withdrawal') {
          await query('UPDATE users SET balance=balance+$1 WHERE tg_id=$2', [order.usdt, order.tg_id]);
        }
        // Отменяем начисление рефереру, если оно было
        if (order.ref_tg_id && Number(order.ref_earn_usdt) > 0) {
          await query('UPDATE users SET balance=balance-$1 WHERE tg_id=$2', [order.ref_earn_usdt, order.ref_tg_id]);
        }
        try {
          const n = quotes.rejectNotice(order);
          await quotes.sendRich(bot, order.tg_id, n.html, n.plain);
        } catch(e) {}
        await bot.answerCallbackQuery(query_cb.id, { text: '❌ Отклонено' });
        await quotes.editStatus(bot, query_cb.message, '❌ ОТКЛОНЕНО');
      }
    }
  } catch (e) {
    console.error('callback_query error:', e.message);
  }
});

// ── Middleware ────────────────────────────────────────────────────────────────
security.apply(app, { webAppUrl });
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));   // для пинга (UptimeRobot): базу не трогает
app.use('/api', (req, res, next) => { activity.touch(); next(); });
app.use(express.json({ limit: '200kb' }));
app.use(express.static(path.join(__dirname, '../public')));

async function authMiddleware(req, res, next) {
  try {
    const tgUser = verifyTelegramData(req.headers['x-telegram-init-data']);
    if (!tgUser) return res.status(401).json({ error: 'Unauthorized' });
    const user = await getUser(tgUser.id);
    if (user && user.blocked) return res.status(403).json({ error: 'Заблокирован' });
    if (!user || !user.captcha_ok) return res.status(403).json({ error: 'Сначала пройдите проверку: отправьте боту /start', code: 'CAPTCHA' });
    req.tgUser = tgUser;
    next();
  } catch (e) { console.error('auth error:', e.message); res.status(500).json({ error: 'Ошибка сервера' }); }
}

async function adminMiddleware(req, res, next) {
  const tgUser = verifyTelegramData(req.headers['x-telegram-init-data']);
  if (!tgUser || !isAdmin(tgUser.id)) return res.status(403).json({ error: 'Forbidden' });
  req.tgUser = tgUser;
  security.auditAdmin(query, req, res);
  next();
}

// Динамический курс, продажа USDT/TON с чеком, статус приёма, согласие, High-check
quotes.register({ app, query, authMiddleware, adminMiddleware, upsertUser, getEffectiveRate, notifyManager, formatMsk, bot, MIN_RUB, webAppUrl });
orders.register({ app, query, bot, authMiddleware, adminMiddleware, upsertUser, webAppUrl });
extras.register({ app, query, bot, authMiddleware, adminMiddleware, upsertUser, webAppUrl });

// Обёртка: ошибки в async-роутах не должны ронять процесс
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error(`${req.method} ${req.path} error:`, e.message);
  if (!res.headersSent) res.status(500).json({ error: 'Ошибка сервера' });
});

// ── API Routes ────────────────────────────────────────────────────────────────
app.get('/api/me', authMiddleware, wrap(async (req, res) => {
  const user = await upsertUser(req.tgUser);
  const stats = await query(`
    SELECT COUNT(*) as total_orders,
      SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) as done_orders,
      SUM(CASE WHEN type='exchange' AND status='done' THEN usdt ELSE 0 END) as total_usdt
    FROM orders WHERE tg_id=$1`, [user.tg_id]);
  const s = stats.rows[0];

  // Если пользователя пригласили по реф-ссылке — показываем, кто и какую комиссию установил
  let referral = null;
  if (user.referred_by) {
    const refUser = await getUser(user.referred_by);
    if (refUser && refUser.ref_code) {
      referral = {
        referrer_name: refUser.username ? `@${refUser.username}` : (refUser.first_name || 'пользователь'),
        delta: REFERRAL_PERCENT,
        delta_type: 'percent',
      };
    }
  }

  res.json({ id:user.tg_id, username:user.username, first_name:user.first_name,
    last_name:user.last_name, balance:Number(user.balance), agreed:user.agreed, notify_status: user.notify_status !== 0,
    avatar_url:user.avatar_url || null,
    created_at:user.created_at, stats:{
      total_orders:Number(s.total_orders)||0,
      done_orders:Number(s.done_orders)||0,
      total_usdt:Number(s.total_usdt)||0 },
    referral });
}));

app.get('/api/orders', authMiddleware, wrap(async (req, res) => {
  const user = await upsertUser(req.tgUser);
  const result = await query('SELECT * FROM orders WHERE tg_id=$1 ORDER BY created_at DESC LIMIT 50', [user.tg_id]);
  res.json(result.rows);
}));

// Реферальная ссылка создаётся автоматически; наценка фиксирована (REFERRAL_PERCENT)
async function ensureRefCode(user) {
  if (user.ref_code) return user.ref_code;
  const code = await generateRefCode();
  await query(`UPDATE users SET ref_code=$1, ref_delta=$2, ref_delta_type='percent' WHERE tg_id=$3`, [code, REFERRAL_PERCENT, user.tg_id]);
  return code;
}

// GET /api/referral — ссылка и статистика текущего пользователя
app.get('/api/referral', authMiddleware, wrap(async (req, res) => {
  const user = await upsertUser(req.tgUser);
  const code = await ensureRefCode(user);
  const [countRes, earnRes] = await Promise.all([
    query('SELECT COUNT(*) as c FROM users WHERE referred_by=$1', [user.tg_id]),
    query('SELECT COALESCE(SUM(ref_earn_usdt),0) as s FROM orders WHERE ref_tg_id=$1', [user.tg_id]),
  ]);
  const username = await getBotUsername();
  res.json({
    has_link: true,
    link: refLink(username, code),
    delta: REFERRAL_PERCENT,
    delta_type: 'percent',
    invited: Number(countRes.rows[0].c),
    earned: Number(earnRes.rows[0].s),
  });
}));

// POST /api/referral — оставлен для совместимости со старой версией приложения: значения из запроса игнорируются
app.post('/api/referral', authMiddleware, wrap(async (req, res) => {
  const user = await upsertUser(req.tgUser);
  const code = await ensureRefCode(user);
  const username = await getBotUsername();
  res.json({ success: true, link: refLink(username, code), delta: REFERRAL_PERCENT, delta_type: 'percent' });
}));

// POST /api/deposit/fiat — SIM deposit
// Общая проверка данных пополнения: числа, длина ссылки и только чеки xRocket
function checkDepositBody(body) {
  const rub = Number(body.total_rub), usdt = Number(body.usdt_amount), url = typeof body.check_url === 'string' ? body.check_url.trim() : '';
  if (!Number.isFinite(rub) || rub <= 0 || rub > 10000000) return 'Укажите сумму';
  if (!Number.isFinite(usdt) || usdt <= 0 || usdt > 1000000) return 'Некорректная сумма к зачислению';
  if (!url) return 'Ссылка на чек обязательна';
  if (url.length > 300 || !quotes.CHECK_RE.test(url)) return 'Принимаются только чеки xRocket';
  return null;
}

app.post('/api/deposit/fiat', authMiddleware, wrap(async (req, res) => {
  const user = await upsertUser(req.tgUser);
  const { dep_type, rub_per_number, phones, total_rub, usdt_amount, check_url } = req.body;

  if (!dep_type) return res.status(400).json({ error: 'Тип пополнения обязателен' });
  const bad = checkDepositBody(req.body); if (bad) return res.status(400).json({ error: bad });
  if (String(dep_type).length > 40) return res.status(400).json({ error: 'Некорректный тип пополнения' });

  const r = await query(
    `INSERT INTO orders (tg_id, type, usdt, rub, requisites, check_url) VALUES ($1, 'deposit', $2, $3, $4, $5) RETURNING *`,
    [user.tg_id, Number(usdt_amount), Number(total_rub), String(dep_type), check_url.trim()]
  );
  const order = r.rows[0];

  const managerChatId = process.env.MANAGER_CHAT_ID;
  if (managerChatId) {
    const userTag = user.username ? `@${user.username}` : `#${user.tg_id}`;
    let text = `📥 Пополнение (${dep_type})\n\n`;
    text += `👤 ${userTag} (${user.first_name || ''})\n`;
    text += `🆔 Заявка: #${order.id}\n`;
    text += `💵 К зачислению: ${Number(usdt_amount).toFixed(2)} USDT\n`;
    text += `💴 Сумма: ${total_rub} ₽\n`;
    text += `☎️ Номера: ${(phones || []).join(', ')}\n`;
    text += `💰 На номер: ${rub_per_number} ₽\n`;
    text += `🔗 Чек: ${check_url}\n`;
    text += `⏰ ${formatMsk(order.created_at)}`;
    try {
      await bot.sendMessage(managerChatId, text, { reply_markup: { inline_keyboard: [[
        { text: '✅ Выполнено', callback_data: `done_${order.id}` },
        { text: '❌ Отклонить', callback_data: `cancel_${order.id}` },
      ]]}});
    } catch(e) { console.error('SIM notify error:', e.message); }
  }
  res.json({ success: true, order });
}));

// POST /api/deposit/fiat-qr — QR deposit with image upload
app.post('/api/deposit/fiat-qr', authMiddleware, upload.single('qr_image_file'), wrap(async (req, res) => {
  const user = await upsertUser(req.tgUser);
  const { dep_type, total_rub, usdt_amount, check_url } = req.body;

  const bad = checkDepositBody(req.body); if (bad) return res.status(400).json({ error: bad });
  if (!req.file) return res.status(400).json({ error: 'QR-изображение обязательно' });

  const r = await query(
    `INSERT INTO orders (tg_id, type, usdt, rub, requisites, check_url) VALUES ($1, 'deposit', $2, $3, 'QR', $4) RETURNING *`,
    [user.tg_id, Number(usdt_amount), Number(total_rub), check_url.trim()]
  );
  const order = r.rows[0];

  const managerChatId = process.env.MANAGER_CHAT_ID;
  if (managerChatId) {
    const userTag = user.username ? `@${user.username}` : `#${user.tg_id}`;
    let text = `📥 Пополнение (QR)\n\n`;
    text += `👤 ${userTag} (${user.first_name || ''})\n`;
    text += `🆔 Заявка: #${order.id}\n`;
    text += `💵 К зачислению: ${Number(usdt_amount).toFixed(2)} USDT\n`;
    text += `💴 Сумма: ${total_rub} ₽\n`;
    text += `🔗 Чек: ${check_url}\n`;
    text += `⏰ ${formatMsk(order.created_at)}`;
    try {
      await bot.sendPhoto(managerChatId, req.file.buffer, {
        caption: text,
        reply_markup: { inline_keyboard: [[
          { text: '✅ Выполнено', callback_data: `done_${order.id}` },
          { text: '❌ Отклонить', callback_data: `cancel_${order.id}` },
        ]]}
      });
    } catch(e) { console.error('QR notify error:', e.message); }
  }
  res.json({ success: true, order });
}));

// Вывод остатка баланса (реферальные начисления и прежние пополнения)
app.post('/api/withdrawal', authMiddleware, wrap(async (req, res) => {
  const user = await upsertUser(req.tgUser);
  const { usdt } = req.body;
  if (!usdt || typeof usdt!=='number' || usdt<=0) return res.status(400).json({ error:'Некорректная сумма' });
  // атомарное списание
  const d = await query('UPDATE users SET balance=balance-$1 WHERE tg_id=$2 AND balance>=$1 RETURNING balance', [usdt, user.tg_id]);
  if (!d.rows[0]) return res.status(400).json({
    error:`Недостаточно средств. Баланс: ${Number(user.balance).toFixed(2)} USDT`, code:'INSUFFICIENT_BALANCE' });
  const r = await query(`INSERT INTO orders (tg_id,type,usdt) VALUES ($1,'withdrawal',$2) RETURNING *`,
    [user.tg_id, usdt]);
  notifyManager(r.rows[0], user);
  res.json({ success:true, order:r.rows[0], balance:Number(d.rows[0].balance) });
}));

// POST /api/avatar/me — обновить аватар при открытии приложения
app.post('/api/avatar/me', authMiddleware, wrap(async (req, res) => {
  const user = await upsertUser(req.tgUser);
  if (user.avatar_url) return res.json({ avatar_url: user.avatar_url });
  const avatarUrl = await getTelegramAvatarUrl(user.tg_id);
  if (avatarUrl) {
    await query('UPDATE users SET avatar_url=$1 WHERE tg_id=$2', [avatarUrl, user.tg_id]);
  }
  res.json({ avatar_url: avatarUrl });
}));

// ── Admin ─────────────────────────────────────────────────────────────────────
app.get('/api/admin/stats', adminMiddleware, wrap(async (req, res) => {
  const [tu, au, mo, tr, tu2, pe, nt] = await Promise.all([
    query("SELECT COUNT(*) as c FROM users WHERE agreed=1"),
    query("SELECT COUNT(DISTINCT tg_id) as c FROM orders WHERE created_at >= NOW() - INTERVAL '30 days'"),
    query("SELECT COUNT(*) as c FROM orders WHERE created_at >= NOW() - INTERVAL '30 days'"),
    query("SELECT COALESCE(SUM(rub),0) as s FROM orders WHERE type='exchange' AND status='done'"),
    query("SELECT COALESCE(SUM(usdt),0) as s FROM orders WHERE type='exchange' AND status='done'"),
    query("SELECT COUNT(*) as c FROM orders WHERE status='pending'"),
    query("SELECT COUNT(*) as c FROM users WHERE created_at >= CURRENT_DATE"),
  ]);
  const out = {
    totalUsers:Number(tu.rows[0].c), activeUsers:Number(au.rows[0].c),
    monthOrders:Number(mo.rows[0].c), totalRub:Number(tr.rows[0].s),
    totalUsdt:Number(tu2.rows[0].s), pending:Number(pe.rows[0].c),
    newToday:Number(nt.rows[0].c)
  };
  if (demo.on()) {                       // демо-режим (DEMO_STATS=1): к реальным цифрам добавляется симулируемый рост
    const d = demo.stats();
    out.totalUsers += d.users; out.newToday += d.newToday; out.activeUsers += d.active30; out.monthOrders += d.orders30;
    out.totalRub += d.rub; out.totalUsdt = Math.round((out.totalUsdt + d.usdt) * 100) / 100; out.demo = true;
  }
  res.json(out);
}));

app.get('/api/admin/users', adminMiddleware, wrap(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 100);
  const offset = Number(req.query.offset) || 0;
  const search = req.query.search ? `%${req.query.search}%` : null;
  const sort = req.query.sort === 'balance' ? 'u.balance' :
               req.query.sort === 'date' ? 'u.created_at' : 'order_count';

  const whereClause = search
    ? `WHERE (u.username ILIKE $3 OR u.first_name ILIKE $3 OR CAST(u.tg_id AS TEXT) LIKE $3)`
    : '';
  const params = search ? [limit, offset, search] : [limit, offset];

  const result = await query(`
    SELECT u.tg_id, u.username, u.first_name, u.last_name,
           u.balance, u.agreed, u.blocked, u.created_at, u.avatar_url,
           COUNT(o.id) as order_count,
           COALESCE(SUM(CASE WHEN o.type='exchange' AND o.status='done' THEN o.usdt ELSE 0 END),0) as volume_usdt
    FROM users u LEFT JOIN orders o ON u.tg_id=o.tg_id
    ${whereClause}
    GROUP BY u.tg_id
    ORDER BY ${sort} DESC
    LIMIT $1 OFFSET $2
  `, params);

  const total = await query(`SELECT COUNT(*) as c FROM users`);

  res.json({
    users: result.rows.map(u => ({
      ...u,
      balance: Number(u.balance),
      volume_usdt: Number(u.volume_usdt),
      order_count: Number(u.order_count)
    })),
    total: Number(total.rows[0].c),
    limit, offset
  });
}));

app.post('/api/admin/block', adminMiddleware, wrap(async (req, res) => {
  const { tg_id, blocked } = req.body;
  await query('UPDATE users SET blocked=$1 WHERE tg_id=$2', [blocked?1:0, tg_id]);
  bot.sendMessage(tg_id, blocked ? '🚫 Ваш аккаунт заблокирован администратором.' : '✅ Ваш аккаунт разблокирован.').catch(()=>{});
  res.json({ success:true });
}));

// Рассылка: всем, кто хоть раз запускал бота (кроме заблокированных администратором и тех, кто остановил бота)
app.get('/api/admin/broadcast-info', adminMiddleware, wrap(async (req, res) => {
  const r = await query("SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE blocked=0 AND COALESCE(bot_stopped,0)=0) AS reachable, COUNT(*) FILTER (WHERE COALESCE(bot_stopped,0)=1) AS stopped FROM users");
  res.json({ total: Number(r.rows[0].total), reachable: Number(r.rows[0].reachable), stopped: Number(r.rows[0].stopped), running: broadcast.isRunning() });
}));

app.post('/api/admin/broadcast', adminMiddleware, wrap(async (req, res) => {
  const { message } = req.body;
  if (!message || message.trim().length<2) return res.status(400).json({ error:'Пустое сообщение' });
  const r = await broadcast.start({ query, bot, adminId: req.tgUser.id, kind: 'text', message });
  res.json({ success:true, started:true, total:r.total });
}));

// POST /api/admin/broadcast-photo — рассылка с фото
app.post('/api/admin/broadcast-photo', adminMiddleware, upload.single('photo'), wrap(async (req, res) => {
  const { message } = req.body;
  if (!req.file) return res.status(400).json({ error: 'Фото обязательно' });
  const r = await broadcast.start({ query, bot, adminId: req.tgUser.id, kind: 'photo', message: message || '', photo: req.file.buffer });
  res.json({ success: true, started: true, total: r.total });
}));

// Импорт старых пользователей по списку Telegram ID (если базу пришлось пересоздать): им тоже пойдут рассылки
app.post('/api/admin/import-users', adminMiddleware, wrap(async (req, res) => {
  const ids = [...new Set(String((req.body && req.body.ids) || '').split(/[\s,;]+/).filter(x => /^\d{5,15}$/.test(x)))].slice(0, 50000);
  if (!ids.length) return res.status(400).json({ error: 'Не нашёл ни одного Telegram ID. Вставьте числа через пробел, запятую или с новой строки' });
  const r = await query('INSERT INTO users (tg_id) SELECT unnest($1::bigint[]) ON CONFLICT (tg_id) DO NOTHING', [ids]);
  res.json({ success: true, found: ids.length, added: r.rowCount });
}));

// Неизвестные /api-маршруты — JSON, а не страница приложения
app.all('/api/*', (req, res) => res.status(404).json({ error: `Маршрут не найден: ${req.method} ${req.path}` }));

app.get('*', (req, res) => res.sendFile(path.join(__dirname, '../public/index.html')));

app.use(security.errorHandler);

// ── Start ─────────────────────────────────────────────────────────────────────
initDB().then(() => {
  app.listen(PORT, () => console.log(`\n🌑 Eclipse Exchange on port ${PORT}\n`));
}).catch(e => { console.error('DB init failed:', e); process.exit(1); });
