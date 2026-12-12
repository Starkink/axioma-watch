// ===== AXIOMA — наблюдатель снаружи =====
//
// Сайт axiomaschool.com и кабинет lk.axiomaschool.com живут на Amvera и
// следят друг за другом. Но если ляжет Amvera целиком, сообщить некому.
// GitHub запускает проверку по расписанию (.github/workflows/watch.yml).
// Две неудачи подряд открывают карточку. Дальше только правим её.
//
// Состояние между запусками — state.json (кэш GitHub Actions).
// Настройки — в закрытых секретах и переменных репозитория.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const STATE = process.env.WATCH_STATE || 'state.json';
const CONFIRM = 2;
const MAX_GAP_MS = 30 * 60_000;
const REMIND_MS = 60 * 60_000;
const token = String(process.env.ALERT_TELEGRAM_TOKEN || '').trim();
const chat = String(process.env.ALERT_TELEGRAM_CHAT || '').trim();

const TARGETS = [
  {
    key: 'site', name: 'Сайт', host: 'axiomaschool.com',
    probes: [{ url: 'https://axiomaschool.com/', html: 'Axioma' }],
    steps: ['Amvera → приложение сайта (Axioma) → «Журнал»: последняя ошибка.', 'Процесс не поднимается — «Перезапустить».', 'Шла выкладка — «Журнал сборки»: чем кончилась.'],
  },
  {
    key: 'cabinet', name: 'Кабинет', host: 'lk.axiomaschool.com',
    probes: [{ url: 'https://lk.axiomaschool.com/health', health: true }, { url: 'https://lk.axiomaschool.com/', html: 'Axioma' }],
    steps: ['Amvera → приложение кабинета (Axioma Lk) → «Журнал»: последняя ошибка.', 'Процесс не поднимается — «Перезапустить».', '503 — смотреть проект базы данных в Amvera.', 'Шла выкладка — «Журнал сборки»: обычно кабинет поднимается за 5–8 минут.'],
  },
];

const clock = (ms) => new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }).format(new Date(ms));
const pause = () => new Promise((resolve) => setTimeout(resolve, Number(process.env.WATCH_RETRY_MS ?? 20_000)));

/** Одна проба с причиной, понятной человеку. */
async function probeOnce(p) {
  try {
    const res = await fetch(p.url, { redirect: 'follow', signal: AbortSignal.timeout(15_000), headers: { 'user-agent': 'axioma-watch' } });
    const text = await res.text();
    if (p.health) {
      let body = {};
      try { body = JSON.parse(text); } catch {}
      if (res.ok && body.status === 'ok') return { ok: true };
    } else if (res.ok && text.includes(p.html)) return { ok: true };
    if (res.ok) return { ok: false, reason: `${p.url} открывается, но страница пустая или не та` };
    return { ok: false, reason: `${p.url} отвечает ${res.status}` };
  } catch (err) {
    const code = err?.cause?.code || err?.cause?.errors?.[0]?.code || err?.name;
    return { ok: false, reason: code === 'TimeoutError' ? `${p.url} не ответил за 15 с`
      : code === 'ENOTFOUND' ? 'адрес не находится (DNS)'
      : code === 'ECONNREFUSED' ? 'соединение отклонено'
      : /CERT|SSL|TLS/i.test(String(code)) ? `ошибка сертификата (${code})`
      : `нет связи (${code || err.message})` };
  }
}

/** Цель жива, если все её пробы прошли; неудачную пробу повторяем через 20 с. */
async function probe(t) {
  for (const p of t.probes) {
    let r = await probeOnce(p);
    if (!r.ok) { await pause(); r = await probeOnce(p); }
    if (!r.ok) return r;
  }
  return { ok: true };
}

async function telegram(method, body) {
  if (!token || !chat) { console.log(`[без бота] ${method}: ${body.text ?? ''}`); return null; }
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(data.description || `Telegram ${res.status}`);
  return data.result;
}

async function say(text, thread) {
  if (/^\d+$/.test(chat)) thread = null;
  const send = (t) => telegram('sendMessage', {
    chat_id: chat, text, parse_mode: 'HTML',
    ...(t ? { message_thread_id: t } : {}),
  });
  try {
    return (await send(thread))?.message_id ?? null;
  } catch (err) {
    // Тема могла пропасть — тогда в общий чат, лишь бы дошло.
    if (thread && /thread not found/i.test(err.message)) try { return (await send(null))?.message_id ?? null; } catch {}
    console.error('В Telegram не ушло:', err.message);
    return null;
  }
}

async function updateCard(messageId, text) {
  try {
    await telegram('editMessageText', { chat_id: chat, message_id: messageId, text, parse_mode: 'HTML' });
    return true;
  } catch (err) {
    if (/not modified|message to edit not found/i.test(err.message)) return true;
    console.error('Ошибка обновления карточки:', err.message);
    return false;
  }
}

function load() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; }
}

export async function main() {
  const state = load();
  state.targets ??= {};
  const results = {};
  await Promise.all(TARGETS.map(async (t) => {
    const s = state.targets[t.key];
    let r = await probe(t);
    // GitHub иногда запускает проверки с перерывом в несколько часов.
    // После паузы подтверждаем повторный сбой заново прямо в этом запуске.
    const stale = !r.ok && s?.fails && !s.downSince && Date.now() - s.firstFail > MAX_GAP_MS;
    if (stale || (r.ok && s?.msgId)) {
      if (stale) s.firstFail = Date.now();
      await pause();
      r = await probe(t);
    }
    results[t.key] = r;
  }));

  // Номера тем группы службы узнаём у кабинета, пока он жив.
  if (results.cabinet.ok) {
    try {
      const s = await (await fetch('https://lk.axiomaschool.com/api/public/status', { signal: AbortSignal.timeout(10_000) })).json();
      if (s.topics) state.topics = s.topics;
    } catch {}
  }
  const urgent = state.topics?.urgent;
  const allDown = TARGETS.every((t) => !results[t.key].ok);
  const now = Date.now();

  for (const t of TARGETS) {
    const r = results[t.key];
    const s = (state.targets[t.key] ??= { fails: 0 });
    const thread = state.topics?.[t.key === 'site' ? 'site' : 'cabinet'];
    console.log(`${t.name}: ${r.ok ? 'работает' : `не работает — ${r.reason}`}`);

    if (r.ok) {
      if (s.msgId) {
        const text = `<b>РЕШЕНО · ${t.name}</b>\nGitHub дважды открыл ${t.host}. Последняя проверка ${clock(now)} МСК.`;
        if (!await updateCard(s.msgId, text)) continue;
        await telegram('unpinChatMessage', { chat_id: chat, message_id: s.msgId }).catch(() => {});
      }
      state.targets[t.key] = { fails: 0 };
      continue;
    }

    s.fails += 1;
    s.firstFail ??= now;
    if (s.fails < CONFIRM) continue;
    if (!s.msgId || now - (s.lastRemind ?? 0) > REMIND_MS) {
      s.downSince ??= s.firstFail;
      const text = [
        `<b>КРИТИЧНО · ${t.name}</b>`,
        `GitHub не смог открыть ${t.host}. ${r.reason}.`,
        ...(allDown ? ['Оба адреса недоступны из GitHub. Возможна проблема с сетью самой проверки.'] : []),
        ...[`Проверить ${t.host} из другой сети.`, ...t.steps].map((step, i) => `${i + 1}. ${step}`),
        `<i>Проверка ${clock(now)} МСК</i>`,
      ].join('\n');
      if (s.msgId) {
        if (await updateCard(s.msgId, text)) s.lastRemind = now;
      } else {
        s.msgId = await say(text, urgent ?? thread);
        if (s.msgId) {
          s.lastRemind = now;
          await telegram('pinChatMessage', { chat_id: chat, message_id: s.msgId, disable_notification: true }).catch(() => {});
        }
      }
    }
  }

  fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.WATCH_TEST === 'true') await say('<b>Проверка связи</b>\nВнешняя проверка сайта и кабинета настроена.');
  await main();
}
