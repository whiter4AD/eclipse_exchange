// Рассылка в фоне: получатели — все, кто хоть раз запускал бота и не заблокирован администратором.
// Тех, кто остановил бота или удалил аккаунт, помечаем (bot_stopped) и пропускаем в следующих рассылках.
// Итог (сколько доставлено) приходит администратору сообщением от бота.
let running = false;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const body = e => (e && e.response && e.response.body) || {};
const gone = e => { const b = body(e), d = String(b.description || (e && e.message) || ''); return b.error_code === 403 || /bot was blocked|user is deactivated|chat not found|can't initiate conversation/i.test(d); };
const badMarkup = e => /can't parse entities|parse entities/i.test(String(body(e).description || (e && e.message) || ''));

// Одна отправка: разметка Markdown сломана → шлём простым текстом; лимит Telegram (429) → ждём и повторяем
async function sendOne(fn) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await fn(true); }
    catch (e) {
      if (badMarkup(e)) return fn(false);
      const wait = body(e).parameters && body(e).parameters.retry_after;
      if (wait !== undefined && attempt < 2) { await sleep((Number(wait) + 1) * 1000); continue; }
      throw e;
    }
  }
}

async function recipients(query) {
  return (await query('SELECT tg_id FROM users WHERE blocked=0 AND COALESCE(bot_stopped,0)=0')).rows.map(r => r.tg_id);
}

// kind: 'text' | 'photo'. Возвращает { total } сразу, рассылка идёт в фоне.
async function start({ query, bot, adminId, kind, message, photo, delayMs = 50 }) {
  if (running) { const e = new Error('Рассылка уже идёт — дождитесь итога'); e.status = 409; throw e; }
  const ids = await recipients(query);
  running = true;
  (async () => {
    let sent = 0, failed = 0, stopped = 0, fileId = null;
    try {
      for (const id of ids) {
        try {
          if (kind === 'photo') {
            const m = await sendOne(md => bot.sendPhoto(id, fileId || photo, { caption: message || undefined, ...(message && md ? { parse_mode: 'Markdown' } : {}) }));
            if (!fileId && m && m.photo && m.photo.length) fileId = m.photo[m.photo.length - 1].file_id;   // дальше шлём по file_id, не загружая файл заново
          } else await sendOne(md => bot.sendMessage(id, message, md ? { parse_mode: 'Markdown' } : {}));
          sent++;
        } catch (e) {
          failed++;
          if (gone(e)) { stopped++; query('UPDATE users SET bot_stopped=1 WHERE tg_id=$1', [id]).catch(() => {}); }
        }
        await sleep(delayMs);
      }
    } finally {
      running = false;
      const text = `📢 Рассылка завершена\nДоставлено: ${sent} из ${ids.length}` + (failed ? `\nНе доставлено: ${failed}` + (stopped ? ` (остановили бота: ${stopped})` : '') : '');
      console.log('[broadcast]', text.replace(/\n/g, ' · '));
      if (adminId) bot.sendMessage(adminId, text).catch(() => {});
    }
  })();
  return { total: ids.length };
}

module.exports = { start, isRunning: () => running, _gone: gone, _sendOne: sendOne };
