const { db, getSetting, setSetting } = require('../db');
const { say, mention, escapeHtml, truncate } = require('../helpers/format');
const { requireAdmin, parseToggle, isSenderPrivileged } = require('../helpers/permissions');
const { geminiText, geminiConfigured } = require('./ai');

const REMINDER_EN = 'Please speak English only in this group, otherwise you will get a warning if an admin sees it.';
const REMIND_COOLDOWN_MS = 10 * 60 * 1000;
const AI_CALLS_PER_MINUTE = 10;
const MIN_LETTERS = 6;
const MIN_LATIN_WORDS = 3;

// Romanised Hindi words that rarely appear in English sentences.
const HINGLISH = new Set(`
  hai hain kya kyu kyun kyon nahi nahin nhi bhai bhaiya kaise kaisa kaisi mera meri mere tera teri tere tum tumhe tumko
  tumhara tumhari aap aapka aapki apna apni mujhe mujhko tujhe raha rahi rahe rha rhi rhe karo karna karta karti karte
  kiya kia gaya gayi gya yaar acha accha achha theek thik kuch kuchh bhi abhi kab kaha kahan yaha yahan waha wahan
  matlab bahut bohot bahot bht haan chal chalo dekh dekho bolo batao bata samajh pata wala wali wale aaj toh phir fir
  kitna kitne kaun kon koi jab lekin aur yeh woh hoga hogi tha thi hu hoon hun karunga karungi sahi galat pyaar dost
  ladka ladki ghar kaam paisa paise khana sabko kar ho ka ki ke ko se ye wo mai mein hum humko humara
`.trim().split(/\s+/));

const ENGLISH = new Set(`
  the be to of and a in that have i it for not on with he as you do at this but his by from they we say her she or an
  will my one all would there their what so up out if about who get which go me when make can like time no just him
  know take people into year your good some could them see other than then now look only come its over think also back
  after use two how our work first well way even new want because any these give day most us is are was were am been
  has had did does doing going im dont cant wont didnt isnt yes yeah ok okay please thanks thank hello hi hey bro guys
  why where here very really much more sure right sorry need help anyone someone everyone today tomorrow morning night
  love nice great got let lets still too should u ur pls plz lol whats thats its
`.trim().split(/\s+/));

const SCRIPT_LANGUAGES = {
  Devanagari: 'Hindi', Bengali: 'Bengali', Gurmukhi: 'Punjabi', Gujarati: 'Gujarati', Oriya: 'Odia', Tamil: 'Tamil',
  Telugu: 'Telugu', Kannada: 'Kannada', Malayalam: 'Malayalam', Sinhala: 'Sinhala', Thai: 'Thai', Lao: 'Lao',
  Khmer: 'Khmer', Myanmar: 'Burmese', Hebrew: 'Hebrew', Greek: 'Greek', Armenian: 'Armenian', Georgian: 'Georgian',
  Ethiopic: 'Amharic', Hangul: 'Korean', Hiragana: 'Japanese', Katakana: 'Japanese', Han: 'Chinese',
  Arabic: 'Arabic', Cyrillic: 'Russian',
};
// Scripts shared by several languages (e.g. Arabic/Urdu/Persian) — ask the AI which one when possible.
const AMBIGUOUS_SCRIPTS = new Set(['Arabic', 'Cyrillic', 'Devanagari']);
const SCRIPT_REGEXES = Object.keys(SCRIPT_LANGUAGES).map((s) => [s, new RegExp(`\\p{Script=${s}}`, 'gu')]);

const STATIC_REMINDERS = {
  hinglish: 'Bhai, is group mein sirf English mein baat karo, warna admin dekhega toh warning milegi.',
  hindi: 'कृपया इस ग्रुप में सिर्फ़ अंग्रेज़ी में बात करें, वरना एडमिन देखेंगे तो आपको चेतावनी मिलेगी।',
};

const stmt = {
  getReminder: db.prepare('SELECT text FROM language_reminders WHERE language = ?'),
  saveReminder: db.prepare('INSERT OR REPLACE INTO language_reminders (language, text) VALUES (?, ?)'),
};

const lastReminded = new Map(); // `${chatId}:${userId}` -> timestamp
const checking = new Set();
let aiWindow = { start: 0, count: 0 };

function takeAiSlot() {
  if (!geminiConfigured()) return false;
  const now = Date.now();
  if (now - aiWindow.start > 60 * 1000) aiWindow = { start: now, count: 0 };
  if (aiWindow.count >= AI_CALLS_PER_MINUTE) return false;
  aiWindow.count++;
  return true;
}

function cleanText(text) {
  return text
    .replace(/https?:\/\/\S+|www\.\S+|t\.me\/\S+/gi, ' ')
    .replace(/[@#]\w+/g, ' ')
    .replace(/[\d_]+/g, ' ');
}

// Cheap local language check. Returns { verdict: 'english' | 'foreign' | 'unknown', language?, ambiguous? }.
function analyze(rawText) {
  const text = cleanText(rawText);
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length < MIN_LETTERS) return { verdict: 'english' };

  let best = null;
  let foreignLetters = 0;
  for (const [script, re] of SCRIPT_REGEXES) {
    const n = (text.match(re) ?? []).length;
    foreignLetters += n;
    if (n && (!best || n > best.n)) best = { script, n };
  }
  if (foreignLetters / letters.length > 0.3) {
    const hasKana = /\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text);
    const script = hasKana ? 'Hiragana' : best.script;
    return { verdict: 'foreign', language: SCRIPT_LANGUAGES[script], ambiguous: AMBIGUOUS_SCRIPTS.has(script) };
  }

  const words = (text.toLowerCase().replace(/[’']/g, '').match(/\p{L}+/gu) ?? []);
  if (words.length < MIN_LATIN_WORDS) return { verdict: 'english' };

  const hinglish = words.filter((w) => HINGLISH.has(w)).length;
  if (hinglish >= 2 && hinglish / words.length >= 0.25) return { verdict: 'foreign', language: 'Hinglish' };

  const english = words.filter((w) => ENGLISH.has(w)).length;
  if (english / words.length >= 0.25) return { verdict: 'english' };
  return { verdict: 'unknown' };
}

async function classifyWithAi(text) {
  const prompt = [
    'Identify the language of this Telegram group message.',
    'Reply with JSON only: {"english": true or false, "language": "<language name in English>"}.',
    'Use "Hinglish" for Hindi written in Latin letters. Messages that are mainly English with a little slang count as English.',
    '',
    `Message: """${truncate(text, 500)}"""`,
  ].join('\n');
  const reply = await geminiText(prompt, { json: true });
  if (!reply) return null;
  const parsed = JSON.parse(reply.replace(/^```(?:json)?|```$/g, '').trim());
  return typeof parsed.english === 'boolean' ? { english: parsed.english, language: String(parsed.language || '').slice(0, 40) } : null;
}

// The reminder in the user's own language (cached), or null when only English is available.
async function localizedReminder(language) {
  const key = (language || '').trim().toLowerCase();
  if (!key || key === 'english') return null;
  if (STATIC_REMINDERS[key]) return STATIC_REMINDERS[key];
  const cached = stmt.getReminder.get(key);
  if (cached) return cached.text;
  if (!takeAiSlot()) return null;

  const prompt = `Translate this sentence into ${language}. Reply with only the translation, no quotes or notes.\n\n${REMINDER_EN}`;
  const translated = truncate((await geminiText(prompt)) ?? '', 400);
  if (!translated) return null;
  stmt.saveReminder.run(key, translated);
  return translated;
}

async function checkMessage(ctx, text) {
  let result = analyze(text);
  if (result.verdict === 'english') return;

  if (result.verdict === 'unknown' || result.ambiguous) {
    if (takeAiSlot()) {
      const ai = await classifyWithAi(text).catch((err) => {
        console.warn(`[language] AI check failed: ${err.message}`);
        return null;
      });
      if (ai?.english) return;
      if (ai) result = { verdict: 'foreign', language: ai.language || result.language };
    }
    if (result.verdict === 'unknown') return; // never nag on a guess
  }

  const key = `${ctx.chat.id}:${ctx.from.id}`;
  if (Date.now() - (lastReminded.get(key) ?? 0) < REMIND_COOLDOWN_MS) return;
  lastReminded.set(key, Date.now());

  const local = await localizedReminder(result.language).catch(() => null);
  const lines = [`${mention(ctx.from)} ⚠️ ${REMINDER_EN}`];
  if (local) lines.push(`🗣 <i>${escapeHtml(local)}</i>`);
  console.log(`[language] reminded ${ctx.from.id} in ${ctx.chat.id} (${result.language})`);
  await say(ctx, lines.join('\n'), { reply_parameters: { message_id: ctx.msg.message_id, allow_sending_without_reply: true } });
}

function pre(bot) {
  bot.chatType(['group', 'supergroup']).on(['message:text', 'message:caption'], async (ctx, next) => {
    const text = ctx.msg.text ?? ctx.msg.caption;
    const key = ctx.from && `${ctx.chat.id}:${ctx.from.id}`;
    const eligible = getSetting(ctx.chat.id, 'english_only')
      && key && !ctx.from.is_bot && !text.startsWith('/')
      && !checking.has(key)
      && Date.now() - (lastReminded.get(key) ?? 0) >= REMIND_COOLDOWN_MS
      && !(await isSenderPrivileged(ctx));

    if (eligible) {
      checking.add(key);
      checkMessage(ctx, text)
        .catch((err) => console.error('[language] check failed:', err))
        .finally(() => checking.delete(key));
    }
    return next();
  });
}

function register(bot) {
  bot.command('englishonly', requireAdmin('can_change_info', { botPerm: null }), async (ctx) => {
    const value = parseToggle(ctx.match);
    if (value === null) {
      return say(ctx, [
        `English-only mode is <b>${getSetting(ctx.chat.id, 'english_only') ? 'on' : 'off'}</b>. Usage: <code>/englishonly on|off</code>`,
        `AI language detection: <b>${geminiConfigured() ? 'active (Gemini)' : 'off — only Hinglish and non-Latin scripts are detected'}</b>.`,
      ].join('\n'));
    }
    setSetting(ctx.chat.id, 'english_only', value);
    return say(ctx, value
      ? '🇬🇧 English-only mode is <b>on</b>. Members writing in Hinglish or other languages will be reminded (in their language) to speak English.'
      : 'English-only mode is <b>off</b>.');
  });
}

module.exports = { pre, register, analyze };
