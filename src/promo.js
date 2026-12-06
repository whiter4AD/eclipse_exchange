// Промокоды: бонус в ₽ к курсу продажи за 1 USDT. Один код — один раз на пользователя.
let ready = null;
function ensure(query) {
  if (!ready) ready = (async () => {
    const stmts = [
      `CREATE TABLE IF NOT EXISTS promos (
        code TEXT PRIMARY KEY, bonus_rub NUMERIC NOT NULL, uses_limit INTEGER, used_count INTEGER NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ, active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ DEFAULT NOW())`,
      `CREATE TABLE IF NOT EXISTS promo_uses (
        code TEXT NOT NULL, tg_id BIGINT NOT NULL, order_id INTEGER, used_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (code, tg_id))`,
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS active_promo TEXT',
      'ALTER TABLE orders ADD COLUMN IF NOT EXISTS promo_code TEXT',
      'ALTER TABLE orders ADD COLUMN IF NOT EXISTS promo_bonus NUMERIC',
    ];
    for (const sql of stmts) {
      try { await query(sql); } catch (e) { if (!/already exists|duplicate column/i.test(e.message)) throw e; }
    }
  })().catch(e => { ready = null; throw e; });
  return ready;
}

const normalize = c => String(c || '').trim().toUpperCase();
const CODE_RE = /^[A-Z0-9_-]{3,32}$/;

// Почему код нельзя применить (null — можно)
function problem(p, used) {
  if (!p) return 'Такого промокода нет';
  if (!p.active) return 'Промокод отключён';
  if (p.expires_at && new Date(p.expires_at) <= new Date()) return 'Срок действия промокода истёк';
  if (p.uses_limit != null && p.used_count >= p.uses_limit) return 'Промокод уже использован максимальное число раз';
  if (used) return 'Вы уже использовали этот промокод';
  return null;
}

// Активный промокод пользователя (или null, если его нет или он уже недействителен)
async function activePromo(query, tgId) {
  await ensure(query);
  const u = (await query('SELECT active_promo FROM users WHERE tg_id=$1', [tgId])).rows[0];
  if (!u || !u.active_promo) return null;
  const p = (await query('SELECT * FROM promos WHERE code=$1', [u.active_promo])).rows[0];
  const used = !!(await query('SELECT 1 FROM promo_uses WHERE code=$1 AND tg_id=$2', [u.active_promo, tgId])).rows[0];
  if (problem(p, used)) return null;
  return { code: p.code, bonus_rub: Number(p.bonus_rub) };
}

// Закрепляет использование за пользователем: счётчик +1, запись об использовании, активный код сбрасывается
async function claim(query, code, tgId) {
  await ensure(query);
  const r = await query(`UPDATE promos SET used_count=used_count+1 WHERE code=$1 AND active
    AND (expires_at IS NULL OR expires_at > NOW()) AND (uses_limit IS NULL OR used_count < uses_limit) RETURNING code`, [code]);
  if (!r.rows[0]) return false;
  const ins = await query('INSERT INTO promo_uses (code, tg_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING code', [code, tgId]);
  if (!ins.rows[0]) { await query('UPDATE promos SET used_count=GREATEST(0, used_count-1) WHERE code=$1', [code]); return false; }
  await query('UPDATE users SET active_promo=NULL WHERE tg_id=$1', [tgId]);
  return true;
}

// Откат, если заявку создать не удалось
async function release(query, code, tgId) {
  await query('DELETE FROM promo_uses WHERE code=$1 AND tg_id=$2 AND order_id IS NULL', [code, tgId]);
  await query('UPDATE promos SET used_count=GREATEST(0, used_count-1) WHERE code=$1', [code]);
  await query('UPDATE users SET active_promo=$1 WHERE tg_id=$2', [code, tgId]);
}

async function attach(query, code, bonus, tgId, orderId) {
  await query('UPDATE orders SET promo_code=$2, promo_bonus=$3 WHERE id=$1', [orderId, code, bonus]);
  await query('UPDATE promo_uses SET order_id=$3 WHERE code=$1 AND tg_id=$2', [code, tgId, orderId]);
}

module.exports = { ensure, normalize, CODE_RE, problem, activePromo, claim, release, attach };
