import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, badgeFor, detectLimit, nextAction, parseReset, pickReset, showsLimitMenu } from '../services/auto-continue.mjs';

const entry = fileURLToPath(new URL('../services/auto-continue.mjs', import.meta.url));
const MENU = "⎿  You've hit your limit · resets 3am (Asia/Novosibirsk)\n What do you want to do?\n ❯ 1. Upgrade your plan\n   2. Stop and wait for limit to reset\n Enter to confirm · Esc to cancel";
// The menu without a reset time: the scenarios take it from CanvasTTY limits.
const MENU_UNTIMED = MENU.replace(' · resets 3am (Asia/Novosibirsk)', '');
const CLAUDE_BANNER = "● Working on the parser…\n⎿  5-hour limit reached ∙ resets 3am\n   /upgrade to increase your usage limit.\n\n❯ ";
const CODEX_BANNER = "■ You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again at 9:12 PM.\n\n› ";
const options = { ...DEFAULTS, graceMs: 0, verifyMs: 1_000, retryMs: 5_000, maxAttempts: 3, maxLookups: 4 };

test('limit stops are recognised at the end of the screen, for Claude and Codex', () => {
  assert.equal(showsLimitMenu(MENU), true);
  assert.equal(detectLimit(MENU, 'claude'), 'reset');
  assert.equal(detectLimit(CLAUDE_BANNER, 'claude'), 'reset');
  assert.equal(detectLimit(CODEX_BANNER, 'codex'), 'reset');
  assert.equal(detectLimit("You've reached your Fable 5 limit. Run /usage-credits to continue or switch models with /model.\n❯ ", 'claude'), 'model');
  assert.equal(detectLimit('API Error: Server is temporarily limiting requests (not your usage limit) · resets 3pm\n❯ ', 'claude'), null);
  assert.equal(detectLimit('If you keep going you could hit your limit; it resets 3pm.\n❯ ', 'claude'), null);
  assert.equal(detectLimit(`${CLAUDE_BANNER}\n${'output line\n'.repeat(30)}❯ `, 'claude'), null, 'an old banner scrolled away');
  assert.equal(detectLimit('❯ ', 'claude'), null);
});

test('the reset time is the exhausted window in CanvasTTY limits, weekly over 5-hour', () => {
  const at = (hours) => Date.UTC(2026, 10, 6, hours);
  const snapshot = (claude) => ({ fetchedAt: 1, providers: [
    { provider: 'codex', state: 'available', windows: [{ usedPercent: 100, resetsAt: at(1) }] },
    { provider: 'claude', state: 'available', windows: claude }
  ] });
  assert.equal(pickReset(snapshot([{ usedPercent: 100, resetsAt: at(3) }, { usedPercent: 40, resetsAt: at(90) }]), 'claude'), at(3));
  assert.equal(pickReset(snapshot([{ usedPercent: 100, resetsAt: at(3) }, { usedPercent: 100, resetsAt: at(90) }]), 'claude'), at(90));
  assert.equal(pickReset(snapshot([{ usedPercent: 97, resetsAt: at(3) }]), 'claude'), null, 'not full yet: maybe a stale cache');
  assert.equal(pickReset(snapshot([{ usedPercent: 97, resetsAt: at(3) }]), 'claude', true), at(3), 'after retries 95 % counts');
  assert.equal(pickReset(snapshot([{ usedPercent: null, resetsAt: at(3) }]), 'claude', true), null);
  assert.equal(pickReset({ providers: [{ provider: 'claude', state: 'unavailable', reason: 'x' }] }, 'claude'), null);
  assert.equal(pickReset(null, 'claude'), null);
});

test('the default resume message is the plugin own English text', () => {
  assert.equal(DEFAULTS.resumeMessage, 'The usage limit has reset. Continue the task from where you stopped and finish it.');
});

test('badges fit 24 characters', () => {
  const now = new Date('2026-11-05T10:00:00Z').getTime();
  for (const locale of ['ru', 'en']) {
    for (const resetAt of [now + 3_600_000, now + 3 * 86_400_000, null]) assert.ok(badgeFor(resetAt, locale, now).text.length <= 24);
  }
  assert.match(badgeFor(now + 3_600_000, 'ru', now).text, /^⏸ до \d\d:\d\d$/u);
});

test('job steps: locate, wait, send through the menu, confirm, retry, drop', () => {
  const job = { cardId: 'c', agent: 'claude', resetAt: 100, attempts: 0, lookups: 0, phase: 'waiting', due: 100 };
  const idle = { id: 'c', status: 'idle', exitCode: null };
  assert.equal(nextAction({ ...job, phase: 'locating', due: 0 }, idle, '', 50, options).kind, 'locate');
  assert.equal(nextAction({ ...job, phase: 'locating', due: 0, lookups: options.maxLookups }, idle, '', 50, options).kind, 'drop',
    'no full window after every lookup: not a real stop');
  assert.equal(nextAction({ ...job, phase: 'sending' }, { ...idle, status: 'working' }, '', 100, options).kind, 'wait',
    'the turn its own resume starts is not the person continuing');
  assert.equal(nextAction(job, idle, MENU, 50, options).kind, 'wait');
  assert.equal(nextAction(job, idle, MENU, 100, options).kind, 'dismiss-and-send');
  assert.equal(nextAction(job, idle, '❯ ', 100, options).kind, 'send');
  assert.equal(nextAction(job, { ...idle, status: 'needs_approval' }, '', 100, options).kind, 'retry');
  assert.equal(nextAction(job, { ...idle, status: 'working' }, '', 50, options).kind, 'drop', 'the person continued');
  assert.equal(nextAction(job, null, '', 100, options).kind, 'drop');
  assert.equal(nextAction({ ...job, attempts: 3 }, idle, '', 100, options).kind, 'give-up');
  const sent = { ...job, phase: 'sent', sentAt: 1_000 };
  assert.equal(nextAction(sent, { ...idle, status: 'working' }, '', 1_100, options).kind, 'wait', 'a turn that starts may still fail');
  assert.equal(nextAction(sent, idle, MENU, 1_500, options).kind, 'retry');
  assert.equal(nextAction(sent, idle, '❯ ', 2_500, options).kind, 'done');
  // Codex: the old banner stays above the resume; only one after it means still limited.
  const codex = { ...sent, agent: 'codex' };
  const resumed = `${CODEX_BANNER}${options.resumeMessage}\n• Working (3s)\n`;
  assert.equal(nextAction(codex, { ...idle, status: 'working' }, resumed, 1_500, options).kind, 'wait');
  assert.equal(nextAction(codex, { ...idle, status: 'working' }, resumed, 2_500, options).kind, 'done');
  assert.equal(nextAction(codex, { ...idle, status: 'working' }, `${resumed}${CODEX_BANNER}`, 1_500, options).kind, 'retry');
  // Codex keeps a stopped card `working`: that is no turn of the person's while the banner ends the screen.
  assert.equal(nextAction({ ...job, agent: 'codex' }, { ...idle, status: 'working' }, CODEX_BANNER, 50, options).kind, 'wait');
});

test('the reset time a banner names: wrapped, nearest occurrence, other zones left to limits', () => {
  const now = new Date(2026, 10, 13, 18, 11).getTime();
  const at = (hours, minutes, day = 13) => new Date(2026, 10, day, hours, minutes).getTime();
  assert.equal(parseReset(CODEX_BANNER, now), at(21, 12));
  assert.equal(parseReset("■ You've hit your usage limit. Upgrade to Pro, visit https://chatgpt.com/settings/usage or try again at\n7:31 PM.\n\n› ", now), at(19, 31));
  assert.equal(parseReset('⎿  5-hour limit reached ∙ resets 3am', now), at(3, 0, 14), 'tomorrow night');
  assert.equal(parseReset('⎿  limit reached ∙ resets 5pm', now), at(17, 0), 'just passed: due at once');
  assert.equal(parseReset(MENU, now, 'Europe/Berlin'), null);
  assert.equal(parseReset(MENU, now, 'Asia/Novosibirsk'), at(3, 0, 14));
  assert.equal(parseReset("You've hit your usage limit. Try again at Nov 14th, 2026 3:05 PM.", now), null);
  assert.equal(parseReset('❯ ', now), null);
});

test('manifest passes the CanvasTTY validator', async (t) => {
  let validatePluginManifest;
  try {
    ({ validatePluginManifest } = await import(new URL('../../CanvasTTY/src/main/services/PluginManager.ts', import.meta.url)));
  } catch {
    t.skip('CanvasTTY checkout not found next to this plugin');
    return;
  }
  const manifest = JSON.parse(await readFile(new URL('../canvastty.plugin.json', import.meta.url), 'utf8'));
  assert.doesNotThrow(() => validatePluginManifest(manifest));
});

/** Runs the real service against a scripted host: one Claude card the person opened runs into its limit. */
test('the service sees the stop, takes the reset from CanvasTTY limits and resumes in the same card', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'auto-continue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDir = dir;
  await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ graceMs: 0, tickMs: 100, verifyMs: 300, resumeMessage: 'continue please' }));

  const resetAt = Date.now() + 700;
  const card = { id: 'card-1', provider: 'claude', role: 'agent', title: 'Mine', status: 'working', exitCode: null };
  const calls = [];
  const logs = [];
  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const event = (screen) => send({ method: 'canvastty.sessions.event', params: { type: 'status', session: { ...card }, owned: false, screen } });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method === 'log') { logs.push(message.params.message); return; }
    calls.push(message);
    const reply = (result) => send({ id: message.id, result });
    switch (message.method) {
      case 'storage.get': case 'storage.set': case 'cards.setBadge': return reply(null);
      case 'sessions.subscribe':
        reply({ sessions: [{ ...card }] });
        // The turn ends at the limit: Claude shows its usage-limit options.
        card.status = 'idle';
        return event(MENU_UNTIMED);
      case 'sessions.list': return reply({ sessions: [{ ...card }] });
      case 'limits.get': return reply({ state: 'ready', snapshot: { fetchedAt: Date.now(), providers: [
        { provider: 'claude', state: 'available', windows: [{ usedPercent: 100, resetsAt: resetAt }, { usedPercent: 60, resetsAt: resetAt + 86_400_000 }] }
      ] } });
      case 'sessions.dismiss': return reply({ sessionId: card.id, dismissed: true });
      case 'sessions.send':
        reply({ sessionId: card.id, sent: true, delivery: { stage: 'submitted', acceptance: 'confirmed' } });
        card.status = 'working';
        return event('❯ continue please');
      default:
        if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'no' } });
    }
  });
  let check;
  const finished = new Promise((resolve) => {
    check = setInterval(() => {
      if (calls.some((call) => call.method === 'cards.setBadge' && call.params.badge === null)) resolve();
    }, 20);
  });
  t.after(() => clearInterval(check));
  send({ method: 'canvastty.initialize', params: { apiVersion: 2, pluginId: 'dev.tab11pm.auto-continue', serviceId: 'continue', dataDir, locale: 'ru' } });
  await Promise.race([finished, new Promise((_, reject) => setTimeout(() =>
    reject(new Error(`scenario timed out: ${JSON.stringify({ logs, calls: calls.map((call) => call.method) })}`)), 8_000).unref())]);

  const methods = calls.map((call) => call.method).filter((method) => !method.startsWith('storage.') && method !== 'sessions.list' && method !== 'sessions.screen');
  assert.deepEqual(methods, ['sessions.subscribe', 'cards.setBadge', 'limits.get', 'cards.setBadge', 'sessions.dismiss', 'sessions.send', 'cards.setBadge', 'cards.setBadge']);
  const badges = calls.filter((call) => call.method === 'cards.setBadge').map((call) => call.params.badge);
  assert.equal(badges[0].text, '⏸ лимит', 'reset not known before limits answer');
  assert.match(badges[1].text, /^⏸ до \d\d:\d\d$/u);
  assert.equal(badges.at(-1), null);
  assert.deepEqual(calls.find((call) => call.method === 'sessions.send').params, { sessionId: 'card-1', text: 'continue please', submit: true });
});

/** The person continues by hand before the reset with a turn shorter than a tick: the plugin never types. */
test('a short turn the person starts before the reset drops the job even between ticks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'auto-continue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ graceMs: 0, tickMs: 60_000 }));

  const card = { id: 'card-1', provider: 'claude', role: 'agent', title: 'Mine', status: 'working', exitCode: null };
  const calls = [];
  const logs = [];
  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const event = (screen) => send({ method: 'canvastty.sessions.event', params: { type: 'status', session: { ...card }, owned: false, screen } });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method === 'log') { logs.push(message.params.message); return; }
    calls.push(message);
    const reply = (result) => send({ id: message.id, result });
    switch (message.method) {
      case 'storage.get': case 'storage.set': case 'cards.setBadge': return reply(null);
      case 'sessions.subscribe':
        reply({ sessions: [{ ...card }] });
        card.status = 'idle';
        return event(MENU_UNTIMED);
      case 'sessions.list': return reply({ sessions: [{ ...card }] });
      case 'limits.get':
        reply({ state: 'ready', snapshot: { fetchedAt: Date.now(), providers: [
          { provider: 'claude', state: 'available', windows: [{ usedPercent: 100, resetsAt: Date.now() + 60_000 }] }
        ] } });
        // Before any further tick: the person types, the turn runs and ends.
        return setTimeout(() => {
          card.status = 'working';
          event('❯ go on');
          card.status = 'idle';
          event('Done.\n❯ ');
        }, 100);
      default:
        if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'no' } });
    }
  });
  send({ method: 'canvastty.initialize', params: { apiVersion: 2, pluginId: 'dev.tab11pm.auto-continue', serviceId: 'continue', dataDir: dir, locale: 'en' } });
  const deadline = Date.now() + 8_000;
  while (!logs.some((message) => message.includes('continued before the reset')) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(logs.some((message) => message.includes('continued before the reset')), JSON.stringify(logs));
  assert.equal(calls.filter((call) => call.method === 'cards.setBadge').at(-1)?.params.badge, null);
  assert.ok(!calls.some((call) => call.method === 'sessions.send' || call.method === 'sessions.dismiss'));
});

/** Codex at its limit keeps the card `working` and sends no event: the banner is read each tick, its time used. */
test('a Codex card stuck working at its limit is found on screen and resumed at the banner time', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'auto-continue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ graceMs: 0, tickMs: 100, verifyMs: 300 }));

  const now = new Date();
  const clock = `${now.getHours() % 12 || 12}:${String(now.getMinutes()).padStart(2, '0')} ${now.getHours() < 12 ? 'AM' : 'PM'}`;
  const card = { id: 'card-1', provider: 'codex', role: 'agent', title: 'mac-code · Codex', status: 'working', exitCode: null };
  let screen = `› ok go\n■ You've hit your usage limit. Upgrade to Pro, visit https://chatgpt.com/settings/usage or try again at\n${clock}.\n\n› Ask Codex to do anything\n`;
  const calls = [];
  const logs = [];
  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method === 'log') { logs.push(message.params.message); return; }
    calls.push(message);
    const reply = (result) => send({ id: message.id, result });
    switch (message.method) {
      case 'storage.get': case 'storage.set': case 'cards.setBadge': return reply(null);
      case 'sessions.subscribe': case 'sessions.list': return reply({ sessions: [{ ...card }] });
      case 'sessions.screen': return reply({ sessionId: card.id, screen });
      case 'sessions.send':
        screen += `› ${message.params.text}\n• Working (1s • esc to interrupt)\n`;
        return reply({ sessionId: card.id, sent: true, delivery: { stage: 'submitted' } });
      default:
        if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'no' } });
    }
  });
  send({ method: 'canvastty.initialize', params: { apiVersion: 2, pluginId: 'dev.tab11pm.auto-continue', serviceId: 'continue', dataDir: dir, locale: 'en' } });
  const deadline = Date.now() + 8_000;
  while (!logs.some((message) => message.endsWith(': done')) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(logs.some((message) => message.endsWith(': done')), JSON.stringify(logs));
  assert.ok(!calls.some((call) => call.method === 'limits.get'), 'the banner names the reset');
  assert.equal(calls.filter((call) => call.method === 'sessions.send').length, 1);
  assert.equal(calls.filter((call) => call.method === 'cards.setBadge').at(-1)?.params.badge, null);
});
