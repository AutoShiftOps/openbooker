/* Stripe subscription billing, deployed as its own Firebase codebase
   ("billing") so the rest of the backend -- appointment reminders, in
   functions/ -- deploys without Stripe being set up.

   To turn billing on (once you have real Stripe keys and a Price id):
     gcloud services enable secretmanager.googleapis.com --project samakeovers-7326f
     firebase functions:secrets:set STRIPE_SECRET_KEY
     firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
     (set PRICE_ID in stripe.js)
     firebase deploy --only functions:billing */

const admin = require('firebase-admin');
admin.initializeApp();

Object.assign(exports, require('./stripe'));
