// Vercel serverless function: send a "a seat opened up" push notification
// to the first person waiting in a Euchre table's join queue.
// Called fire-and-forget by the driving host's client right after it writes
// a queueHold for that person. The Firebase service account JSON lives in
// the FIREBASE_SERVICE_ACCOUNT environment variable (set in the Vercel
// dashboard). It is never committed to the repo, and the key value never
// appears in logs or responses.
//
// Queue shape: euchreRooms/{code}/queue/{uid} = {name, ts} (first in line = lowest
// ts, uid tiebreak). Hold shape: euchreRooms/{code}/queueHold = {uid, seat, until}.
// Tokens shape: pushTokens/{uid}/{pushKey} = {token, at}.
// All responses are HTTP 200 JSON so the client never retries.
const admin = require('firebase-admin');

let app = null;
function getApp() {
  if (app) return app;
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    const err = new Error('FIREBASE_SERVICE_ACCOUNT not configured');
    err.code = 'push/not-configured';
    throw err;
  }
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  app = admin.initializeApp({
    credential: admin.credential.cert(sa),
    databaseURL: 'https://spades-multiplayer-65d6c-default-rtdb.firebaseio.com',
  });
  return app;
}

// Count human seats currently held. players node: euchreRooms/{code}/players/{seat}
// = {uid, name, ...}; be tolerant of a uid-keyed map too.
function playersCount(roomData) {
  const players = roomData.players || {};
  return Object.keys(players).length;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const body = req.body || {};
    const room = body.room;
    const uid = body.uid;
    if (!room || !uid) return res.status(200).json({ sent: 0, reason: 'bad-request' });

    const db = getApp().database();
    const roomSnap = await db.ref('euchreRooms/' + room).get();
    if (!roomSnap.exists()) return res.status(200).json({ sent: 0, reason: 'no-room' });
    const roomData = roomSnap.val();
    if (!roomData.meta) return res.status(200).json({ sent: 0, reason: 'no-room' });

    // The person being notified must actually be first in the queue.
    const queue = roomData.queue || {};
    const entries = Object.keys(queue)
      .map((k) => ({ uid: k, ts: (queue[k] && queue[k].ts) || 0 }))
      .sort((a, b) => (a.ts - b.ts) || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
    if (!entries.length || entries[0].uid !== uid) {
      return res.status(200).json({ sent: 0, reason: 'not-first' });
    }

    // And a seat must genuinely be open/held for them: either the hold names
    // them and is still live, or a seat is actually free.
    const hold = roomData.queueHold || null;
    const tableSize = Number(roomData.meta.count) || 0;
    const heldSeatFree = hold && hold.seat != null &&
      !(roomData.players && roomData.players[String(hold.seat)]);
    const holdLive = hold && hold.uid === uid && Number(hold.until) > Date.now();
    const seatOpen = tableSize > 0 && playersCount(roomData) < tableSize && heldSeatFree;
    if (!holdLive && !seatOpen) {
      return res.status(200).json({ sent: 0, reason: 'no-seat' });
    }

    const code = roomData.meta.code || room;
    const url = 'https://euchre-omega.vercel.app/?room=' + code;

    // Collect this person's tokens, keeping their push keys so dead tokens
    // can be removed afterwards.
    const tokSnap = await db.ref('pushTokens/' + uid).get();
    const byToken = new Map();
    const addToken = (key, token) => {
      if (!byToken.has(token)) byToken.set(token, []);
      byToken.get(token).push([uid, key]);
    };
    if (tokSnap.exists()) {
      const val = tokSnap.val();
      if (typeof val === 'string') addToken(null, val);
      else if (val && typeof val === 'object') {
        for (const k of Object.keys(val)) {
          const t = val[k];
          if (typeof t === 'string') addToken(k, t);
          else if (t && typeof t.token === 'string') addToken(k, t.token);
        }
      }
    }
    const tokens = [...byToken.keys()];
    if (!tokens.length) {
      return res.status(200).json({ sent: 0, failed: 0, tokens: 0, reason: 'no-tokens' });
    }
    const result = await admin.messaging().sendEachForMulticast({
      tokens,
      // Data-only on purpose: a notification payload is auto-displayed by
      // FCM in the background AND shown again by firebase-messaging-sw.js,
      // which buzzed players twice for one event. Title/body ride in data;
      // the service worker shows the single notification.
      data: { title: 'A seat opened at your table', body: 'Tap to take your seat.', room: code, url, type: 'queue', tag: 'euchre-queue' },
    });

    // Drop tokens FCM says are dead (every saved copy) so the next
    // notify doesn't keep trying them.
    const dead = [];
    (result.responses || []).forEach((r, i) => {
      const code = r.error && r.error.code;
      if (code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token') {
        for (const [u, key] of byToken.get(tokens[i]) || []) {
          dead.push(db.ref('pushTokens/' + u + (key ? '/' + key : ''))
            .remove().catch(() => {}));
        }
      }
    });
    await Promise.all(dead);
    const firstErr = ((result.responses || []).find((r) => r.error) || {}).error;
    return res.status(200).json({
      sent: result.successCount, failed: result.failureCount, tokens: tokens.length,
      ...(firstErr ? { reason: firstErr.code || 'send error' } : {}),
    });
  } catch (e) {
    console.error('queue-notify error', e && (e.code || e.message) ? (e.code || e.message) : e);
    return res.status(500).json({
      error: 'queue-notify failed: ' + ((e && (e.code || e.message)) || 'unknown'),
    });
  }
};
