// iamearth push notifications — runs on GitHub Actions every 5 minutes (free).
// Needs the repository secret FIREBASE_SERVICE_ACCOUNT (the JSON key from Firebase).
const admin = require('firebase-admin');

// Read the secret, forgiving common copy-paste problems (extra spaces, curly quotes from TextEdit,
// quotes around the whole thing, or a base64 copy). Never prints the secret itself.
function readServiceAccount(raw) {
  let t = String(raw || '').replace(/^\uFEFF/, '').trim();
  const checks = { length: t.length, startsWithBrace: t.startsWith('{'), curlyQuotes: /[\u201C\u201D\u2018\u2019]/.test(t),
    hasPrivateKey: t.includes('private_key'), looksLikeWebConfig: /apiKey|authDomain/.test(t) };
  if (!t) return { error: 'The secret is empty.', checks };
  if (/^['"].*['"]$/s.test(t) && !t.startsWith('{')) t = t.slice(1, -1).trim();
  if (!t.startsWith('{')) {
    try { const d = Buffer.from(t, 'base64').toString('utf8').trim(); if (d.startsWith('{')) t = d; } catch (e) { /* not base64 */ }
  }
  t = t.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");
  let j;
  try { j = JSON.parse(t); } catch (e) { if (checks.looksLikeWebConfig && !checks.hasPrivateKey) return { error: 'This is the web app config (apiKey…), not the service account key file.', checks }; return { error: 'The secret is not valid JSON (' + String(e.message).replace(/".*"/s, '…').slice(0, 80) + ').', checks }; }
  if (!j.project_id || !j.private_key || !j.client_email) {
    return { error: checks.looksLikeWebConfig ? 'This is the web app config (apiKey…), not the service account key file.' : 'JSON is missing project_id / private_key / client_email.', checks };
  }
  return { sa: j, checks };
}
const parsed = readServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT);
const sa = parsed.sa;
if (!sa) {
  console.error('FIREBASE_SERVICE_ACCOUNT secret problem: ' + parsed.error);
  console.error('Checks: ' + JSON.stringify(parsed.checks));
  console.error('Fix: paste the WHOLE .json key file from Firebase › Project settings › Service accounts › Generate new private key.');
  process.exit(1);
}
console.log(`Secret OK · project ${sa.project_id}`);
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const FV = admin.firestore.FieldValue;

const TZ = 'Asia/Bangkok';
const OFFSET = '+07:00';
const NAMES = { earth: 'Earth', am: 'Am' }; // keep in sync with public/config.js
const DEFAULTS = { remind: true, daily: true, partnerPlans: true, buy: true, goals: true, quiet: false };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const targets = (who) => (who === 'both' ? ['earth', 'am'] : [who]);
const other = (k) => (k === 'earth' ? 'am' : 'earth');
const toMin = (t) => { const [h, m] = String(t || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const inQuiet = (time) => time >= '22:00' || time < '07:00';

function bkkNow() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(now);
  const g = (t) => parts.find((p) => p.type === t).value;
  const date = `${g('year')}-${g('month')}-${g('day')}`;
  return { date, time: `${g('hour')}:${g('minute')}`, ms: now.getTime(), weekday: new Date(date + 'T00:00:00Z').getUTCDay() };
}
const NOW = bkkNow();
function addDays(ymd, n) { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
// Multi-day / all-day helpers (an all-day activity counts as starting at 08:00 for reminders)
const evEnd = (e) => (e.endDate && e.endDate > e.date ? e.endDate : e.date);
const baseTime = (e) => (e.allDay || !e.start ? '08:00' : e.start);
function shortDate(ymd) { const d = new Date(ymd + 'T00:00:00Z'); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; }
function whenText(e) {
  const multi = evEnd(e) !== e.date;
  if (e.allDay) return multi ? `All day · ${shortDate(e.date)} – ${shortDate(evEnd(e))}` : 'All day';
  return multi ? `${shortDate(e.date)} ${e.start} – ${shortDate(evEnd(e))} ${e.end}` : `${e.start} – ${e.end}`;
}
function spanLabel(e, day) {
  const n = Math.round((Date.parse(evEnd(e)) - Date.parse(e.date)) / 864e5) + 1;
  const k = Math.round((Date.parse(day) - Date.parse(e.date)) / 864e5) + 1;
  return `day ${k} of ${n}`;
}
function fmtDate(ymd) { const d = new Date(ymd + 'T00:00:00Z'); return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; }

let sentCount = 0;
const APP_URL = `https://${sa.project_id}.web.app/`;
const TEST = process.env.TEST_PUSH === 'true';

async function notify(key, kind, msg) {
  const snap = await db.doc(`people/${key}`).get();
  if (!snap.exists) { console.log(`- ${key}: hasn't opened the app yet, skipped`); return; }
  const p = snap.data();
  const s = { ...DEFAULTS, ...(p.settings || {}) };
  if (!TEST && kind && s[kind] === false) { console.log(`- ${key}: "${kind}" is turned off in settings, skipped`); return; }
  if (!TEST && s.quiet && inQuiet(NOW.time)) { console.log(`- ${key}: quiet hours, skipped`); return; }
  const tokens = (p.tokens || []).filter(Boolean);
  if (!tokens.length) { console.log(`- ${key}: NO DEVICE REGISTERED. Open the app › bell › Turn on notifications.`); return; }
  const link = new URL(msg.link || './', APP_URL).href;
  const res = await admin.messaging().sendEachForMulticast({
    tokens,
    // `notification` lets iPhone and Android show it even when the app is fully closed.
    webpush: {
      headers: { Urgency: 'high', TTL: '3600' },
      notification: { title: String(msg.title), body: String(msg.body || ''), icon: APP_URL + 'icons/icon-192.png', badge: APP_URL + 'icons/badge-72.png', tag: msg.tag || kind || 'iamearth' },
      fcmOptions: { link }
    },
    data: { title: String(msg.title), body: String(msg.body || ''), link }
  });
  sentCount += res.successCount;
  console.log(`- ${kind} → ${key}: "${msg.title}" (${res.successCount}/${tokens.length} devices)`);
  const dead = [];
  res.responses.forEach((r, i) => {
    if (r.success) return;
    const code = (r.error && r.error.code) || 'unknown';
    console.log(`    device ${i + 1} failed: ${code} ${(r.error && r.error.message) || ''}`);
    if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') dead.push(tokens[i]);
  });
  if (dead.length) { await snap.ref.update({ tokens: FV.arrayRemove(...dead) }); console.log(`    removed ${dead.length} expired device(s): open the app on that phone to register again`); }
}

function progress(g) {
  if (g.type === 'count') { const t = Math.max(1, Number(g.target) || 1); return Math.min(100, Math.round(((Number(g.current) || 0) / t) * 100)); }
  const st = g.steps || [];
  return st.length ? Math.round((st.filter((s) => s.done).length / st.length) * 100) : 0;
}

// 1) Activity reminders
async function reminders() {
  const snap = await db.collection('events').where('date', 'in', [NOW.date, addDays(NOW.date, 1)]).get();
  for (const doc of snap.docs) {
    const e = doc.data();
    if (e.remind === null || e.remind === undefined || e.notified) continue;
    const startMs = Date.parse(`${e.date}T${baseTime(e)}:00${OFFSET}`);
    const remindAt = startMs - Number(e.remind) * 60000;
    if (NOW.ms < remindAt) { console.log(`· "${e.title}": reminder due in ${Math.round((remindAt - NOW.ms) / 60000)} min`); continue; }
    await doc.ref.update({ notified: true });
    // GitHub can start a run late; still remind up to 1 hour after the start.
    if (NOW.ms > startMs + 60 * 60000) { console.log(`· "${e.title}": started over an hour ago, reminder skipped`); continue; }
    const left = Math.round((startMs - NOW.ms) / 60000);
    const when = e.allDay
      ? (e.date !== NOW.date ? 'Tomorrow' : 'Today')
      : e.date !== NOW.date ? `Tomorrow ${e.start}` : left < -1 ? `Started ${-left} min ago` : left <= 1 ? 'Starting now' : left < 60 ? `In ${left} min` : `Today ${e.start}`;
    const body = [whenText(e), e.place].filter(Boolean).join(' · ');
    for (const k of targets(e.who)) await notify(k, 'remind', { title: `${when}: ${e.title}`, body, link: `./#/day/${e.date}`, tag: 'ev-' + doc.id });
  }
}

// 2) Morning summary — once a day, at or soon after each person's chosen time
async function dailySummary() {
  const people = await db.collection('people').get();
  let evs = null;
  for (const p of people.docs) {
    const d = p.data(), key = p.id;
    if (!NAMES[key] || d.lastDaily === NOW.date) continue;
    const t = d.dailyTime || '07:30';
    const diff = toMin(NOW.time) - toMin(t);
    if (diff < 0 || diff > 180) continue;
    await p.ref.set({ lastDaily: NOW.date }, { merge: true });
    if (!evs) {
      // `days` lists every date of an activity (multi-day support); `date` catches older activities.
      const [a, b] = await Promise.all([
        db.collection('events').where('days', 'array-contains', NOW.date).get(),
        db.collection('events').where('date', '==', NOW.date).get()
      ]);
      const byId = new Map();
      for (const x of [...a.docs, ...b.docs]) byId.set(x.id, x.data());
      evs = [...byId.values()].sort((x, y) => String(x.allDay ? '' : x.start).localeCompare(String(y.allDay ? '' : y.start)));
    }
    const mine = evs.filter((e) => e.who === key || e.who === 'both');
    const body = mine.length
      ? mine.slice(0, 2).map((e) => (evEnd(e) !== e.date ? `${e.title} (${spanLabel(e, NOW.date)})` : e.allDay || !e.start ? `${e.title} (all day)` : `${e.title} at ${e.start}`)).join(', ') + (mine.length > 2 ? `, and ${mine.length - 2} more.` : '.')
      : 'Nothing planned today.';
    await notify(key, 'daily', { title: `Good morning, ${NAMES[key]} · ${mine.length} plan${mine.length === 1 ? '' : 's'} today`, body, link: `./#/day/${NOW.date}`, tag: 'daily' });
  }
}

// 3) Weekly goal check-in — Sunday from 19:00
async function weeklyGoals() {
  if (NOW.weekday !== 0 || NOW.time < '19:00') return;
  const meta = db.doc('meta/notifier');
  const m = await meta.get();
  if (m.exists && m.data().lastWeekly === NOW.date) return;
  await meta.set({ lastWeekly: NOW.date }, { merge: true });
  const goals = (await db.collection('goals').get()).docs.map((d) => d.data());
  for (const key of Object.keys(NAMES)) {
    const mine = goals.filter((g) => g.who === key || g.who === 'both');
    if (!mine.length) continue;
    const open = mine.filter((g) => progress(g) < 100).sort((a, b) => progress(a) - progress(b));
    const body = open.length
      ? `${mine.length - open.length} of ${mine.length} done. Next up: ${open[0].title} (${progress(open[0])}%).`
      : `All ${mine.length} goals done. Amazing year!`;
    await notify(key, 'goals', { title: 'Weekly goal check-in', body, link: './#/goals', tag: 'goals' });
  }
}

// 4) + 5) Partner updates — plans and To buy items the app marked as "pending"
async function partnerUpdates() {
  const evs = await db.collection('events').where('pending', 'in', ['added', 'changed']).get();
  for (const doc of evs.docs) {
    const e = { ...doc.data() };
    await doc.ref.update({ pending: FV.delete() });
    const by = e.pending === 'added' ? e.createdBy : e.updatedBy;
    if (!NAMES[by]) continue;
    await notify(other(by), 'partnerPlans', {
      title: `${NAMES[by]} ${e.pending === 'added' ? 'added' : 'changed'} a plan`, body: `${e.title} · ${evEnd(e) !== e.date ? `${shortDate(e.date)} – ${shortDate(evEnd(e))}` : `${fmtDate(e.date)}${e.allDay || !e.start ? ', all day' : ', ' + e.start}`}`, link: `./#/day/${e.date}`, tag: 'plan-' + doc.id
    });
  }
  const items = await db.collection('buy').where('pending', 'in', ['added', 'bought']).get();
  for (const doc of items.docs) {
    const i = { ...doc.data() };
    await doc.ref.update({ pending: FV.delete() });
    const by = i.pending === 'added' ? i.createdBy : i.updatedBy;
    if (!NAMES[by]) continue;
    const msg = i.pending === 'added'
      ? { title: `${NAMES[by]} added to To buy`, body: [i.name, i.qty].filter(Boolean).join(' ') }
      : { title: `${NAMES[by]} bought ${i.name}`, body: 'Crossed off the To buy list.' };
    await notify(other(by), 'buy', { ...msg, link: './#/buy', tag: 'buy' });
  }
}

(async () => {
  console.log(`iamearth notifier · Bangkok ${NOW.date} ${NOW.time}`);
  if (TEST) {
    console.log('TEST MODE: sending a test notification to everyone');
    for (const key of Object.keys(NAMES)) await notify(key, 'test', { title: 'Test from iamearth', body: `Push notifications work for ${NAMES[key]}.`, link: './#/settings', tag: 'test' });
    console.log(`done · ${sentCount} notification(s) delivered`);
    return;
  }
  for (const [name, job] of [['reminders', reminders], ['partner updates', partnerUpdates], ['daily summary', dailySummary], ['weekly goals', weeklyGoals]]) {
    try { await job(); } catch (e) { console.error(`${name} failed:`, e.message || e); process.exitCode = 1; }
  }
  console.log(`done · ${sentCount} notification(s) delivered`);
})();
