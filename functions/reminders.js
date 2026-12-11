/* Core of the "30 minutes before" reminder job, kept free of firebase-admin
   and luxon so it can be tested with fakes (tests/35-reminders-job.test.js).
   index.js wires in the real Firestore, Messaging and time zone handling.

   Two rules this file exists to enforce:
   1. It never writes the appointments list. The app owns that list; writing
      it back from here could overwrite a change she saved at the same moment.
   2. What has been sent is recorded in users/{uid}/private/reminders, a
      document the app never writes, keyed by appointment id + date + time.
      A rescheduled booking gets a new key, so it gets a fresh reminder. */

const REMINDER_MINUTES_BEFORE = 30;
// Runs every 5 minutes; the window is wider than that so a late run never
// skips a booking. The sent-keys record stops a second send.
const WINDOW_MINUTES = 10;
const KEEP_SENT_KEYS_MS = 3 * 24 * 60 * 60 * 1000;

function serviceLabel(appt) {
  if (Array.isArray(appt.services) && appt.services.length) return appt.services.join(' + ');
  return appt.service || 'Appointment';
}

function reminderKey(appt) {
  return `${appt.id}|${appt.date}|${appt.time}`;
}

function fmtTime12(hhmm) {
  const [h, m] = String(hhmm || '').split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm || '';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

function buildNotification(appt) {
  return {
    title: `Upcoming: ${appt.name || 'Appointment'}`,
    body: `${serviceLabel(appt)} at ${fmtTime12(appt.time)} — leave soon if you're travelling.`
  };
}

/**
 * @param deps.listUsers      async () => [{ uid, data }]
 * @param deps.readSent       async (uid) => { [key]: sentAtMs }
 * @param deps.writeSent      async (uid, map) => void      (replaces the map)
 * @param deps.removeTokens   async (uid, tokens[]) => void (atomic arrayRemove)
 * @param deps.send           async (tokens[], notification) => [{ success, errorCode }]
 * @param deps.startMillis    (appt, tz) => ms | null
 * @param deps.now            ms
 * @returns summary { sent, users }
 */
async function runReminders(deps) {
  const { listUsers, readSent, writeSent, removeTokens, send, startMillis, now } = deps;
  const windowCenter = now + REMINDER_MINUTES_BEFORE * 60000;
  const windowStart = windowCenter - (WINDOW_MINUTES / 2) * 60000;
  const windowEnd = windowCenter + (WINDOW_MINUTES / 2) * 60000;
  let sentCount = 0;

  for (const { uid, data } of await listUsers()) {
    const tokens = Array.isArray(data.fcmTokens) ? data.fcmTokens : [];
    if (!tokens.length) continue;
    const tz = (data.businessProfile && data.businessProfile.timezone) || 'UTC';
    const due = (Array.isArray(data.appointments) ? data.appointments : []).filter(a => {
      if (a.status !== 'upcoming' || a.reminderSent) return false; // reminderSent: set by the old version of this job
      const t = startMillis(a, tz);
      return t != null && t >= windowStart && t <= windowEnd;
    });
    if (!due.length) continue;

    const sent = { ...(await readSent(uid)) };
    const stale = new Set();
    let wrote = false;
    for (const appt of due) {
      const key = reminderKey(appt);
      if (sent[key]) continue;
      const live = tokens.filter(t => !stale.has(t));
      if (!live.length) break;
      const results = await send(live, buildNotification(appt));
      results.forEach((r, i) => {
        if (!r.success && (r.errorCode === 'messaging/registration-token-not-registered' || r.errorCode === 'messaging/invalid-registration-token')) {
          stale.add(live[i]);
        }
      });
      sent[key] = now;
      wrote = true;
      sentCount++;
    }
    if (wrote) {
      Object.keys(sent).forEach(k => { if (now - sent[k] > KEEP_SENT_KEYS_MS) delete sent[k]; });
      await writeSent(uid, sent);
    }
    if (stale.size) await removeTokens(uid, [...stale]);
  }
  return { sent: sentCount };
}

module.exports = { runReminders, buildNotification, reminderKey, serviceLabel, REMINDER_MINUTES_BEFORE, WINDOW_MINUTES };
