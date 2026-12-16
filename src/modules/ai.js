const { say, truncate } = require('../helpers/format');

const COOLDOWN_MS = 30 * 1000;
const MAX_REPLY = 4000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const SYSTEM_PROMPT = 'You are ISHWAR, a helpful assistant inside a Telegram group. Answer clearly and concisely in plain text (no Markdown tables). Keep answers under 3000 characters.';

const DEFAULT_MODELS = {
  groq: 'llama-3.3-70b-versatile',
  gemini: 'gemini-flash-lite-latest',
};

const lastAsked = new Map(); // userId -> timestamp

// AI_PROVIDER wins when set; otherwise infer it from the key (Groq keys start with "gsk_").
function aiProvider() {
  if (process.env.AI_PROVIDER) return process.env.AI_PROVIDER.trim().toLowerCase();
  return (process.env.AI_API_KEY ?? '').startsWith('gsk_') ? 'groq' : 'gemini';
}

async function askGroq(question, apiKey, model, signal) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: question },
      ],
      max_tokens: 1024,
      temperature: 0.6,
    }),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message ?? `Groq API returned ${res.status}`);
  return data.choices?.[0]?.message?.content ?? '';
}

async function askGemini(question, apiKey, model, signal) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: question }] }],
      // Newer Gemini models spend part of this budget on internal "thinking", so keep it generous.
      generationConfig: { maxOutputTokens: 4096, temperature: 0.6 },
    }),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message ?? `Gemini API returned ${res.status}`);
  if (data.promptFeedback?.blockReason) throw new Error(`Gemini blocked the prompt (${data.promptFeedback.blockReason})`);
  return (data.candidates?.[0]?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('');
}

const NSFW_PROMPT = 'You are a strict content moderator for a Telegram group. Look at this sticker image. '
  + 'Does it show pornography, nudity, exposed genitals or breasts, sexual acts, or sexually explicit content? '
  + 'Answer with exactly one word: YES or NO.';
const SEXUAL_BLOCK_REASONS = ['PROHIBITED_CONTENT', 'IMAGE_SAFETY'];

function isSexualRating(ratings) {
  return (ratings ?? []).some((r) => r.category === 'HARM_CATEGORY_SEXUALLY_EXPLICIT' && ['MEDIUM', 'HIGH'].includes(r.probability));
}

// Asks Gemini whether an image is pornographic. Returns true/false, or null when it can't tell
// (AI not configured as Gemini, API error, or an unclear answer) — callers must not punish on null.
async function detectNsfwImage(base64, mimeType) {
  const apiKey = process.env.AI_API_KEY;
  if (!apiKey || aiProvider() !== 'gemini') return null;
  const model = process.env.AI_MODEL || DEFAULT_MODELS.gemini;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: NSFW_PROMPT }, { inlineData: { mimeType, data: base64 } }] }],
      safetySettings: ['HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_DANGEROUS_CONTENT']
        .map((category) => ({ category, threshold: 'BLOCK_NONE' })),
      generationConfig: { maxOutputTokens: 1024, temperature: 0 },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message ?? `Gemini API returned ${res.status}`);

  // Gemini refusing to look at the image on sexual-safety grounds is itself a positive signal.
  const blockReason = data.promptFeedback?.blockReason;
  if (blockReason) return SEXUAL_BLOCK_REASONS.includes(blockReason) || isSexualRating(data.promptFeedback.safetyRatings) ? true : null;
  const candidate = data.candidates?.[0];
  if (SEXUAL_BLOCK_REASONS.includes(candidate?.finishReason)) return true;
  if (candidate?.finishReason === 'SAFETY') return isSexualRating(candidate.safetyRatings) ? true : null;

  const answer = (candidate?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('').trim();
  if (/^\W*yes\b/i.test(answer)) return true;
  if (/^\W*no\b/i.test(answer)) return false;
  return null;
}

function geminiConfigured() {
  return Boolean(process.env.AI_API_KEY) && aiProvider() === 'gemini';
}

// One-shot Gemini prompt for internal features. Returns the reply text, or null when Gemini isn't configured.
async function geminiText(prompt, { json = false } = {}) {
  if (!geminiConfigured()) return null;
  const model = process.env.AI_MODEL || DEFAULT_MODELS.gemini;
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.AI_API_KEY },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 1024, temperature: 0, ...(json ? { responseMimeType: 'application/json' } : {}) },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message ?? `Gemini API returned ${res.status}`);
  return (data.candidates?.[0]?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('').trim();
}

function register(bot) {
  bot.command('ask', async (ctx) => {
    const apiKey = process.env.AI_API_KEY;
    const provider = aiProvider();
    if (!apiKey) return say(ctx, 'AI is not configured — the bot owner needs to set <code>AI_API_KEY</code>.');
    if (!DEFAULT_MODELS[provider]) return say(ctx, 'AI_PROVIDER must be <code>groq</code> or <code>gemini</code>.');

    let question = ctx.match.trim();
    const reply = ctx.msg.reply_to_message;
    const quoted = reply && !reply.forum_topic_created ? reply.text ?? reply.caption : null;
    if (quoted) question = question ? `${question}\n\nContext:\n${quoted}` : quoted;
    if (!question) return say(ctx, 'Usage: <code>/ask &lt;question&gt;</code> (or reply to a message with /ask).');

    const now = Date.now();
    const last = lastAsked.get(ctx.from.id) ?? 0;
    if (now - last < COOLDOWN_MS) {
      return say(ctx, `⏳ Please wait ${Math.ceil((COOLDOWN_MS - (now - last)) / 1000)}s before asking again.`);
    }
    lastAsked.set(ctx.from.id, now);

    const threadId = ctx.msg.is_topic_message ? ctx.msg.message_thread_id : undefined;
    const sendTyping = () => ctx.api.sendChatAction(ctx.chat.id, 'typing', { message_thread_id: threadId }).catch(() => {});
    sendTyping();
    const typingTimer = setInterval(sendTyping, 4500);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const model = process.env.AI_MODEL || DEFAULT_MODELS[provider];
      const ask = provider === 'gemini' ? askGemini : askGroq;
      const answer = (await ask(truncate(question, 6000), apiKey, model, controller.signal)).trim();
      await ctx.reply(truncate(answer || "I couldn't come up with an answer.", MAX_REPLY), {
        reply_parameters: { message_id: ctx.msg.message_id, allow_sending_without_reply: true },
        message_thread_id: threadId,
        link_preview_options: { is_disabled: true },
      });
    } catch (err) {
      lastAsked.delete(ctx.from.id);
      const timedOut = err.name === 'AbortError';
      const busy = timedOut || /high demand|overloaded|rate limit|quota|exhausted/i.test(err.message);
      console.warn(`[ai] ${provider} request failed: ${timedOut ? 'timed out' : err.message}`);
      await say(ctx, busy
        ? 'The AI is busy right now. Please try again in a minute.'
        : "Sorry, I couldn't get an answer right now. Please try again later.");
    } finally {
      clearInterval(typingTimer);
      clearTimeout(timeout);
    }
  });
}

module.exports = { register, detectNsfwImage, geminiText, geminiConfigured };
