/* Scheduled Cloud Function: sends a push notification ~30 minutes before each
   upcoming appointment. Runs server-side so it fires even if the PWA isn't
   open -- the client only needs to have registered an FCM token once
   (Settings -> "Enable automatic reminders"). */

const { onSchedule } = require('firebase-functions/v2/scheduler');
const admin = require('firebase-admin');
const { DateTime } = require('luxon');

admin.initializeApp();

// Stripe billing functions live in their own file (stripe.js) -- required
// after initializeApp() since they call admin.firestore() at request time.
Object.assign(exports, require('./stripe'));

const { runReminders } = require('./reminders');

// Neutral fallback for any tenant doc that predates the timezone field --
// deliberately not a real-world zone like America/Toronto, since that would
// just be Asha's default leaking into every other tenant's fallback too.
const FALLBACK_TZ = 'UTC';

function apptStartMillis(appt, tz) {
  if (!appt.date || !appt.time) return null;
  const dt = DateTime.fromFormat(`${appt.date} ${appt.time}`, 'yyyy-MM-dd HH:mm', { zone: tz || FALLBACK_TZ });
  return dt.isValid ? dt.toMillis() : null;
}

// Push reminder to the business owner's own devices (never to clients),
// ~30 minutes before each upcoming booking. Logic lives in reminders.js.
exports.sendAppointmentReminders = onSchedule('every 5 minutes', async () => {
  const db = admin.firestore();
  const messaging = admin.messaging();
  const sentDoc = uid => db.collection('users').doc(uid).collection('private').doc('reminders');
  const result = await runReminders({
    now: Date.now(),
    startMillis: apptStartMillis,
    listUsers: async () => (await db.collection('users').get()).docs.map(d => ({ uid: d.id, data: d.data() })),
    readSent: async uid => { const d = await sentDoc(uid).get(); return d.exists ? (d.data().sent || {}) : {}; },
    // Only this job writes that document, so replacing the map is safe.
    writeSent: (uid, sent) => sentDoc(uid).set({ sent }),
    // Atomic remove of dead device tokens -- touches nothing else on the doc.
    removeTokens: (uid, tokens) => db.collection('users').doc(uid).update({ fcmTokens: admin.firestore.FieldValue.arrayRemove(...tokens) }),
    send: async (tokens, notification) => {
      const res = await messaging.sendEachForMulticast({ tokens, notification });
      return res.responses.map(r => ({ success: r.success, errorCode: r.error && r.error.code }));
    }
  });
  if (result.sent) console.log(`Sent ${result.sent} reminder(s)`);
});
