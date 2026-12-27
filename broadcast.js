const fs = require('fs');
const path = require('path');
const pino = require('pino');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const cfg = require('./config');

const DATA = path.join(__dirname, 'data');
const MEDIA = path.join(DATA, 'media');
fs.mkdirSync(MEDIA, { recursive: true });
const F_SUBS = path.join(DATA, 'subscribers.json');
const F_STATE = path.join(DATA, 'state.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => Math.floor(a + Math.random() * (b - a + 1));
const norm = (t) =>
  String(t || '')
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
const today = () => new Date().toISOString().slice(0, 10);

function load(f, def) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; }
}
function save(f, obj) {
  const t = f + '.tmp';
  fs.writeFileSync(t, JSON.stringify(obj, null, 2));
  fs.renameSync(t, f);
}

let subs = load(F_SUBS, {});
let state = load(F_STATE, { draft: null, campaign: null, daily: { date: '', count: 0 } });
const subWords = cfg.subscribeWords.map(norm);
const unsubWords = cfg.unsubscribeWords.map(norm);

// إن أُعيد تشغيل البوت أثناء حملة، نوقفها مؤقتاً ولا نكملها تلقائياً
if (state.campaign && state.campaign.status === 'running') {
  state.campaign.status = 'paused';
  save(F_STATE, state);
}

let S = null;
let running = false;

const persist = () => save(F_STATE, state);
const persistSubs = () => save(F_SUBS, subs);
const say = (jid, text) => S.sendMessage(jid, { text });
const notify = (jid, text) => { try { S.sendMessage(jid, { text }).catch(() => {}); } catch {} };

function unwrap(m) {
  while (m) {
    const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}
const getText = (m) => m?.conversation || m?.extendedTextMessage?.text || m?.imageMessage?.caption || '';

function isAdmin(jid) {
  const num = jid.split('@')[0].split(':')[0];
  return cfg.adminNumbers.includes(num);
}

function resetDaily() {
  const d = today();
  if (state.daily.date !== d) state.daily =7 { date: d, count: 0 };
}

function reportText(c) {
  if (!c) return 'لا توجد حملة بعد.';
  const names = { running: 'تعمل', paused: 'متوقفة مؤقتاً', completed: 'مكتملة' };
  return [
    `📊 تقرير الحملة (${names[c.status] || c.status})`,
    `الإجمالي: ${c.queue.length}`,
    `✅ نجح: ${c.sent}`,
    `❌ فشل: ${c.failed}`,
    `⏭️ تم تخطيه (ألغى اشتراكه): ${c.skipped}`,
    `المتبقي: ${Math.max(0, c.queue.length - c.idx)}`,
    `رسائل اليوم: ${state.daily.count}/${cfg.dailyLimit}`,
  ].join('\n');
}

async function sendAd(to, c) {
  const text = `${c.text}\n\n${cfg.footer}`;
  if (c.image) await S.sendMessage(to, { image: fs.readFileSync(c.image), caption: text });
  else await S.sendMessage(to, { text });
}

async function runCampaign() {
  if (running) return;
  running = true;
  const c = state.campaign;
  try {
    let consecutive = 0;
    while (c && c.status === 'running' && c.idx < c.queue.length) {
      resetDaily();
      if (state.daily.count >= cfg.dailyLimit) {
        c.status = 'paused'; persist();
        notify(c.admin, `⏸️ وصلنا الحد اليومي (${cfg.dailyLimit}). أرسل !استئناف غداً.\n\n${reportText(c)}`);
        break;
      }
      const to = c.queue[c.idx];
      if (!subs[to]) {
        c.skipped++; c.idx++; persist();
        continue;
      }
      try {
        await sendAd(to, c);
        c.sent++; consecutive = 0; state.daily.count++;
      } catch (e) {
        c.failed++; consecutive++;
        console.log('Broadcast send failed:', e.message);
      }
      c.idx++; persist();

      if (consecutive >= cfg.maxConsecutiveFails) {
        c.status = 'paused'; persist();
        notify(c.admin, `🚨 أوقفت الحملة تلقائياً بعد ${consecutive} فشل متتالي. افحص الاتصال ثم أرسل !استئناف.\n\n${reportText(c)}`);
        break;
      }
      if (c.idx >= c.queue.length) break;
      await sleep(rand(cfg.minDelaySec, cfg.maxDelaySec) * 1000);
      if ((c.sent + c.failed) % cfg.batchSize === 0) {
        await sleep(rand(cfg.batchPauseMinSec, cfg.batchPauseMaxSec) * 1000);
      }
    }
    if (c && c.status === 'running' && c.idx >= c.queue.length) {
      c.status = 'completed'; persist();
      notify(c.admin, `🏁 انتهت الحملة.\n\n${reportText(c)}`);
    }
  } finally {
    running = false;
  }
}
const F_ASKED = path.join(DATA, 'asked.json');
let asked = load(F_ASKED, {});
function askConsent(jid, text) {
  try {
    if (!text || asked[jid] || subs[jid] || isAdmin(jid)) return;
    asked[jid] = new Date().toISOString();
    save(F_ASKED, asked);
    setTimeout(() => {
      notify(jid, '🔔 هل تودّ استقبال إعلانات وعروض مستشفى الأنهار التخصصي؟\n\nللموافقة أرسل كلمة: *اشتراك*\n\nلن نرسل لك شيئاً دون موافقتك، ويمكنك الإلغاء في أي وقت بإرسال: *إلغاء الاشتراك*');
    }, 6000);
  } catch (e) {}
}
async function handle(sock, msg) {
  S = sock;
  if (!msg || !msg.message || msg.key.fromMe) return false;
  const jid = msg.key.remoteJid;
  if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') return false;

  const m = unwrap(msg.message);
  const text = getText(m).trim();
  const n = norm(text);

  // ---- اشتراك / إلغاء اشتراك (لأي شخص) ----
  if (subWords.includes(n)) {
    if (!subs[jid]) { subs[jid] = { date: new Date().toISOString() }; persistSubs(); }
    await say(jid, '✅ تم اشتراكك في قائمة إعلانات مستشفى الأنهار التخصصي.\nلإلغاء الاشتراك في أي وقت أرسل: إلغاء الاشتراك');
    return true;
  }
  if (unsubWords.includes(n)) {
    if (subs[jid]) { delete subs[jid]; persistSubs(); }
    await say(jid, 'تم إلغاء اشتراكك ولن تصلك إعلانات بعد الآن.');
    return true;
  }

  // ---- أوامر ----
 if (!text.startsWith('!')) { askConsent(jid, text); return false; }
  const mt = text.match(/^!(\S+)\s*([\s\S]*)$/);
  if (!mt) return false;
  const cmd = norm(mt[1]);
  const body = mt[2].trim();

  if (cmd === 'myid') { await say(jid, 'معرّفك: ' + jid); return true; }
  if (!isAdmin(jid)) return false;

  const count = Object.keys(subs).length;

  if (cmd === 'مساعدة') {
    await say(jid, [
      'أوامر المدير:',
      '!اعلان نص الإعلان  (يمكن إرفاقه بصورة)',
      '!تجربة  ← يرسل المسودة لك فقط',
      '!ارسال  ← يبدأ الإرسال للمشتركين',
      '!ايقاف  ← إيقاف مؤقت',
      '!استئناف  ← متابعة الحملة',
      '!تقرير  ← النتائج',
      '!مشتركين  ← عدد المشتركين',
    ].join('\n'));
    return true;
  }

  if (cmd === 'مشتركين') { await say(jid, `عدد المشتركين: ${count}`); return true; }

  if (cmd === 'اعلان') {
    if (!m.imageMessage && !body) {
      await say(jid, 'اكتب: !اعلان ثم نص الإعلان، أو أرسل صورة وفي تعليقها !اعلان ثم النص.');
      return true;
    }
    let image = null;
    if (m.imageMessage) {
      const buf = await downloadMediaMessage(msg, 'buffer', {}, {
        logger: pino({ level: 'silent' }),
        reuploadRequest: sock.updateMediaMessage,
      });
      image = path.join(MEDIA, `draft_${Date.now()}.jpg`);
      fs.writeFileSync(image, buf);
    }
    if (state.draft?.image) { try { fs.unlinkSync(state.draft.image); } catch {} }
    state.draft = { text: body, image };
    persist();
    let note = '';
    if (image && body.length > 900) note = '\n⚠️ النص طويل، وتعليق الصورة قد يُقصّ. الأفضل اختصاره.';
    await say(jid, `📝 تم حفظ المسودة${image ? ' (مع صورة)' : ''}.\nالمشتركون الحاليون: ${count}\nأرسل !تجربة لتصلك نسخة أولاً، ثم !ارسال للبدء.${note}`);
    return true;
  }

  if (cmd === 'تجربة') {
    if (!state.draft) { await say(jid, 'لا توجد مسودة. استخدم !اعلان أولاً.'); return true; }
    await sendAd(jid, state.draft);
    return true;
  }

  if (cmd === 'ارسال') {
    if (!state.draft) { await say(jid, 'لا توجد مسودة. استخدم !اعلان أولاً.'); return true; }
    if (state.campaign && state.campaign.status !== 'completed') {
      await say(jid, 'توجد حملة غير مكتملة. أرسل !تقرير أو !استئناف.');
      return true;
    }
    if (count === 0) { await say(jid, 'لا يوجد مشتركون بعد.'); return true; }
    state.campaign = {
      id: Date.now(), status: 'running', admin: jid,
      text: state.draft.text, image: state.draft.image,
      queue: Object.keys(subs), idx: 0, sent: 0, failed: 0, skipped: 0,
    };
    state.draft = null;
    persist();
    await say(jid, `🚀 بدأت الحملة إلى ${count} مشترك. الإرسال بطيء عمداً لحماية الرقم.\n!تقرير للمتابعة، !ايقاف للإيقاف.`);
    runCampaign();
    return true;
  }

  if (cmd === 'ايقاف') {
    if (state.campaign?.status === 'running') {
      state.campaign.status = 'paused'; persist();
      await say(jid, '⏸️ تم الإيقاف. أرسل !استئناف للمتابعة.\n\n' + reportText(state.campaign));
    } else await say(jid, 'لا توجد حملة تعمل.');
    return true;
  }

  if (cmd === 'استئناف' || cmd === 'استمرار') {
    if (state.campaign?.status === 'paused') {
      state.campaign.status = 'running'; state.campaign.admin = jid; persist();
      await say(jid, '▶️ تمت متابعة الحملة.');
      runCampaign();
    } else await say(jid, 'لا توجد حملة متوقفة.');
    return true;
  }

  if (cmd === 'تقرير') { await say(jid, reportText(state.campaign)); return true; }

  return false;
}

function init(sock) { S = sock; }

module.exports = { init, handle };