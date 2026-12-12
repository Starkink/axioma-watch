import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

process.env.ALERT_TELEGRAM_TOKEN = 'test';
process.env.ALERT_TELEGRAM_CHAT = '101';
process.env.WATCH_RETRY_MS = '0';
process.env.WATCH_STATE = '.watch-test-' + randomUUID() + '.json';
const read = () => JSON.parse(fs.readFileSync(process.env.WATCH_STATE, 'utf8')).targets;
const realNow = Date.now;
const realFetch = globalThis.fetch;
let now = Date.parse('2026-12-09T05:00:00Z');
const calls = [];
const sends = () => calls.filter((c) => c.method === 'sendMessage');
const edits = () => calls.filter((c) => c.method === 'editMessageText');
let failMethod = '';
let cabinet = true;
let answers = [], probes = 0;
Date.now = () => now;
globalThis.fetch = async (url, opts) => {
  if (url.startsWith('https://api.telegram.org/')) {
    const method = url.split('/').at(-1);
    calls.push({ method, ...JSON.parse(opts.body) });
    return { json: async () => method === failMethod
      ? { ok: false, description: 'simulated temporary error' }
      : { ok: true, result: { message_id: 100 + calls.length } } };
  }
  if (url.endsWith('/api/public/status')) return { json: async () => ({ topics: { urgent: 7 } }) };
  const ok = url === 'https://axiomaschool.com/' ? answers[probes++] : cabinet;
  if (!ok) throw new Error('simulated network error');
  return { ok, text: async () => url.endsWith('/health') ? '{"status":"ok"}' : 'Axioma' };
};

try {
  const { main } = await import('./watch.mjs');
  const run = async (responses, minutes = 5) => {
    answers = responses;
    probes = 0;
    now += minutes * 60_000;
    await main();
    assert.equal(probes, answers.length, 'expected number of probes');
  };
  const down = [false, false]; // Проба и повтор.
  await run([true]);
  await run(down, 900);
  assert.equal(calls.length, 0, 'one failure after a long gap stays silent');
  await run([...down, true], 900);
  assert.equal(calls.length, 0, 'a stale failure needs fresh confirmation');
  await run(down);
  await run([...down, ...down], 900);
  assert.equal(read().site.downSince, now, 'no hours of assumed downtime');
  const id = read().site.msgId;
  assert.ok(id);
  assert.equal(sends()[0].message_thread_id, undefined);
  await run(down, 900);
  assert.equal(edits()[0].message_id, id);
  await run([true, ...down]);
  assert.equal(read().site.msgId, id, 'a single success cannot close the incident');
  failMethod = 'editMessageText';
  await run([true, true]);
  assert.equal(read().site.msgId, id);
  failMethod = '';
  await run([true, true]);
  assert.equal(read().site.msgId, undefined);
  assert.equal(edits().at(-1).message_id, id);
  assert.match(edits().at(-1).text, /РЕШЕНО/);
  assert.equal(sends().length, 1, 'refresh and recovery only edit the card');

  failMethod = 'sendMessage';
  await run(down);
  await run(down);
  const count = calls.length;
  await run([true]);
  assert.equal(calls.length, count, 'no recovery if initial delivery failed');
  await run(down);
  await run(down);
  assert.equal(read().site.msgId, null);
  failMethod = '';
  cabinet = false;
  await run(down);
  assert.ok(read().site.msgId, 'failed initial delivery retried');
  assert.match(sends().at(-1).text, /Оба адреса недоступны из GitHub/);
  assert.doesNotMatch(sends().at(-1).text, /сбой у самой Amvera|у всех|Простой/);
  console.log('Проверены повторы, длинные паузы, восстановление и ошибки доставки.');
} finally {
  Date.now = realNow;
  globalThis.fetch = realFetch;
  fs.rmSync(process.env.WATCH_STATE, { force: true });
}
