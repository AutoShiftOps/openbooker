// Covers the reminder job (functions/reminders.js) with fakes, plus the app's
// cloud save:
//  - only the owner's registered devices get a push; nothing goes to clients;
//  - the message names every service ("Facial + Threading at 2:30 PM");
//  - done / far-off / already-reminded bookings are skipped;
//  - a second run doesn't repeat a reminder, but a rescheduled booking gets one;
//  - the job never writes the appointments list (no lost edits);
//  - dead device tokens are removed with an atomic arrayRemove;
//  - old sent-keys are pruned;
//  - the app's save uses mergeFields, so it no longer wipes fcmTokens.
const assert = require('assert');
const path = require('path');
const { runReminders } = require(path.join(__dirname, '..', 'functions', 'reminders.js'));

function fakeWorld(users) {
  const sentStore = {};
  const log = { sends: [], writes: [], removed: [] };
  const deps = {
    listUsers: async () => users.map(u => ({ uid: u.uid, data: JSON.parse(JSON.stringify(u.data)) })),
    readSent: async uid => ({ ...(sentStore[uid] || {}) }),
    writeSent: async (uid, map) => { sentStore[uid] = { ...map }; log.writes.push(uid); },
    removeTokens: async (uid, tokens) => { log.removed.push({ uid, tokens }); },
    send: async (tokens, notification) => {
      log.sends.push({ tokens, notification });
      return tokens.map(t => (t === 'dead-token' ? { success: false, errorCode: 'messaging/registration-token-not-registered' } : { success: true }));
    },
    // UTC "YYYY-MM-DD HH:mm" -- the real job uses luxon with the business time zone
    startMillis: a => (a.date && a.time ? Date.parse(`${a.date}T${a.time}:00Z`) : null)
  };
  return { deps, sentStore, log };
}
const iso = ms => new Date(ms).toISOString();
const dateOf = ms => iso(ms).slice(0, 10);
const timeOf = ms => iso(ms).slice(11, 16);

(async () => {
  // Fixed "now" on a minute boundary so HH:mm round-trips exactly.
  const now = Date.parse('2026-12-11T14:00:00Z');
  const in30 = now + 30 * 60000, in2h = now + 120 * 60000;
  const appts = [
    { id: 'a1', name: 'Priya Sharma', phone: '416-555-0199', services: ['Facial', 'Threading'], date: dateOf(in30), time: timeOf(in30), status: 'upcoming' },
    { id: 'a2', name: 'Done Client', services: ['Facial'], date: dateOf(in30), time: timeOf(in30), status: 'done' },
    { id: 'a3', name: 'Later Client', services: ['Facial'], date: dateOf(in2h), time: timeOf(in2h), status: 'upcoming' },
    { id: 'a4', name: 'Old Flag', service: 'Hair spa', date: dateOf(in30), time: timeOf(in30), status: 'upcoming', reminderSent: true }
  ];
  const users = [
    { uid: 'owner', data: { fcmTokens: ['phone-token', 'dead-token'], businessProfile: { timezone: 'UTC' }, appointments: appts } },
    { uid: 'no-devices', data: { appointments: appts } }
  ];
  const w = fakeWorld(users);
  w.sentStore.owner = { 'ancient|2026-01-01|10:00': now - 10 * 86400000 };

  // Run 1
  let r = await runReminders({ ...w.deps, now });
  assert.strictEqual(r.sent, 1, 'exactly one reminder (a1)');
  assert.strictEqual(w.log.sends.length, 1);
  const n = w.log.sends[0].notification;
  assert.strictEqual(n.title, 'Upcoming: Priya Sharma');
  assert.ok(n.body.startsWith('Facial + Threading at 2:30 PM'), n.body);
  assert.deepStrictEqual(w.log.sends[0].tokens, ['phone-token', 'dead-token'], "only the owner's own devices");
  assert.ok(!JSON.stringify(w.log.sends).includes('416-555-0199'), 'never sent to the client number');
  assert.deepStrictEqual(w.log.removed, [{ uid: 'owner', tokens: ['dead-token'] }], 'dead token removed atomically');
  assert.ok(w.sentStore.owner['a1|' + dateOf(in30) + '|' + timeOf(in30)], 'sent key recorded');
  assert.ok(!w.sentStore.owner['ancient|2026-01-01|10:00'], 'old keys pruned');
  assert.ok(!w.sentStore['no-devices'], 'user without devices skipped');

  // Run 2, five minutes later: a1 still in the window but already sent
  r = await runReminders({ ...w.deps, now: now + 5 * 60000 });
  assert.strictEqual(r.sent, 0, 'no repeat');

  // Rescheduled 3 minutes later -> new key -> fresh reminder
  const moved = now + 33 * 60000;
  users[0].data.appointments[0] = { ...appts[0], date: dateOf(moved), time: timeOf(moved) };
  r = await runReminders({ ...w.deps, now: now + 5 * 60000 });
  assert.strictEqual(r.sent, 1, 'rescheduled booking gets a new reminder');

  // The job has no way to write appointments: its only writes are the sent
  // map (private doc) and token removal.
  assert.ok(w.log.writes.every(uid => uid === 'owner'));

  // App side: the cloud save must use mergeFields (keeps fcmTokens).
  const { chromium } = require('playwright');
  const { bypassGate } = require('./lib/bypassGate');
  const BASE_URL = process.env.BASE_URL || 'http://localhost:8888';
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(BASE_URL + '/index.html', { waitUntil: 'load' });
  await bypassGate(page);
  const call = await page.evaluate(() => {
    let captured = null;
    db = { collection: () => ({ doc: () => ({ set: (data, opts) => { captured = { keys: Object.keys(data), opts }; return Promise.resolve(); } }) }) };
    auth = { currentUser: { uid: 'u1' } };
    pushToCloud();
    return captured;
  });
  assert.ok(call && call.opts && Array.isArray(call.opts.mergeFields), 'save uses mergeFields');
  assert.ok(!call.opts.mergeFields.includes('fcmTokens') && call.opts.mergeFields.includes('appointments'), JSON.stringify(call.opts));
  await browser.close();

  console.log('PASS: 35-reminders-job');
})().catch(e => { console.error('FAIL: 35-reminders-job —', e.message || e); process.exit(1); });
