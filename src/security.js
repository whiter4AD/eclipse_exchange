// Защита: заголовки, CORS, ограничение частоты запросов, журнал действий администраторов, обработчик ошибок.
const crypto = require('crypto');

function originOf(u) { try { return new URL(u).origin; } catch (e) { return null; } }

// Данные пользователя из заголовка Telegram без проверки подписи — только как ключ для лимитов
function rawUid(req) {
  try { const u = new URLSearchParams(String(req.headers['x-telegram-init-data'] || '')).get('user'); return u ? String(JSON.parse(u).id || '') : ''; }
  catch (e) { return ''; }
}

// Ограничитель частоты в памяти (достаточно для одного экземпляра на Railway)
function limiter({ name, windowMs, max }) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset <= now) hits.delete(k); }, 60 * 1000).unref();
  return (req, res, next) => {
    const key = name + ':' + (req.ip || '') + ':' + rawUid(req), now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset <= now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
    if (++h.n > max) {
      res.setHeader('Retry-After', Math.ceil((h.reset - now) / 1000));
      return res.status(429).json({ error: 'Слишком много запросов. Попробуйте чуть позже.', code: 'RATE_LIMIT' });
    }
    next();
  };
}

function apply(app, { webAppUrl }) {
  app.disable('x-powered-by');
  app.set('trust proxy', 1);                                   // Railway стоит за прокси: берём реальный IP клиента

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'geolocation=(), payment=()');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://*.telegram.org https://telegram.org https://t.me");
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Запросы с чужих сайтов браузер не пропустит: разрешаем только адрес самого приложения
  const own = originOf(webAppUrl());
  const cors = require('cors');
  app.use(cors({ origin: (origin, cb) => cb(null, !origin || origin === own) }));

  const rule = (method, pattern, opts) => { const l = limiter(opts); app.use(pattern, (req, res, next) => (req.method === method ? l(req, res, next) : next())); };
  app.use('/api', limiter({ name: 'all', windowMs: 60 * 1000, max: 300 }));
  rule('POST', '/api/promo/activate', { name: 'promo', windowMs: 10 * 60 * 1000, max: 8 });      // против подбора промокодов
  for (const p of ['/api/exchange', '/api/exchange/buy', '/api/deposit', '/api/deposit/fiat', '/api/deposit/fiat-qr', '/api/withdrawal'])
    rule('POST', p, { name: 'order', windowMs: 10 * 60 * 1000, max: 12 });                          // против спама заявками
  rule('POST', '/api/alerts', { name: 'alerts', windowMs: 60 * 60 * 1000, max: 20 });
  rule('POST', '/api/requisites', { name: 'req', windowMs: 60 * 60 * 1000, max: 30 });
  app.use('/api/admin', limiter({ name: 'admin', windowMs: 60 * 1000, max: 240 }));
}

// Журнал изменяющих действий в админке: кто, что и с какого адреса
let auditReady = null;
function auditAdmin(query, req, res) {
  if (req.method === 'GET') return;
  res.on('finish', async () => {
    if (res.statusCode >= 400) return;
    try {
      if (!auditReady) auditReady = query(`CREATE TABLE IF NOT EXISTS admin_audit (id SERIAL PRIMARY KEY, admin_id BIGINT, method TEXT, path TEXT, ip TEXT, created_at TIMESTAMPTZ DEFAULT NOW())`).catch(e => { auditReady = null; throw e; });
      await auditReady;
      await query('INSERT INTO admin_audit (admin_id, method, path, ip) VALUES ($1,$2,$3,$4)', [req.tgUser.id, req.method, String(req.originalUrl).split('?')[0].slice(0, 200), req.ip || '']);
    } catch (e) { console.warn('[audit]', e.message); }
  });
}

// Единый обработчик ошибок: без трассировок и внутренних деталей в ответе
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error('error:', req.method, req.path, err.message);
  const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Файл слишком большой' : (status < 500 && err.expose !== false && err.message ? err.message : 'Ошибка сервера');
  res.status(status).json({ error: msg });
}

module.exports = { apply, auditAdmin, errorHandler, limiter };
