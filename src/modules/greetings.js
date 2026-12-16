const { InlineKeyboard } = require('grammy');
const { db, getSetting, setSetting, DEFAULTS } = require('../db');
const { say, mention, escapeHtml, fullName } = require('../helpers/format');
const {
  requireAdmin,
  parseToggle,
  parseDuration,
  formatDuration,
  isAdmin,
  botHasPerm,
} = require('../helpers/permissions');
const { mute, unmute, kick } = require('../helpers/actions');
const { alertsUrl } = require('./reminders');

const SWEEP_INTERVAL = 30 * 1000;

const stmt = {
  getPending: db.prepare('SELECT * FROM captcha_pending WHERE chat_id = ? AND user_id = ?'),
  isPendingMessage: db.prepare('SELECT 1 FROM captcha_pending WHERE chat_id = ? AND message_id = ?'),
  addPending: db.prepare(`
    INSERT INTO captcha_pending (chat_id, user_id, message_id, answer, expires_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (chat_id, user_id) DO UPDATE SET
      message_id = excluded.message_id, answer = excluded.answer, expires_at = excluded.expires_at
  `),
  setAnswer: db.prepare('UPDATE captcha_pending SET answer = ? WHERE chat_id = ? AND user_id = ?'),
  removePending: db.prepare('DELETE FROM captcha_pending WHERE chat_id = ? AND user_id = ?'),
  expired: db.prepare('SELECT * FROM captcha_pending WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT 50'),
};

function renderWelcome(template, user, chat) {
  const values = {
    first: escapeHtml(user.first_name),
    last: escapeHtml(user.last_name ?? ''),
    fullname: escapeHtml(fullName(user)),
    username: user.username ? `@${escapeHtml(user.username)}` : mention(user),
    mention: mention(user),
    id: String(user.id),
    chatname: escapeHtml(chat.title ?? ''),
  };
  return escapeHtml(template).replace(/\{(first|last|fullname|username|mention|id|chatname)\}/g, (_, key) => values[key]);
}

function makeMathQuestion() {
  const a = 1 + Math.floor(Math.random() * 20);
  const b = 1 + Math.floor(Math.random() * 20);
  const answer = a + b;
  const options = new Set([answer]);
  while (options.size < 4) {
    const wrong = answer + Math.floor(Math.random() * 11) - 5;
    if (wrong > 0) options.add(wrong);
  }
  return { a, b, answer, options: [...options].sort(() => Math.random() - 0.5) };
}

// Builds the welcome message, optionally with a captcha challenge. Returns { text, keyboard, answer }.
function buildGreeting(ctx, user, { withWelcome, captcha }) {
  const chatId = ctx.chat.id;
  const keyboard = new InlineKeyboard();
  let text = withWelcome ? renderWelcome(getSetting(chatId, 'welcome_text'), user, ctx.chat) : '';
  let answer = null;

  if (captcha) {
    const kickOn = getSetting(chatId, 'captcha_kick');
    const kickTime = getSetting(chatId, 'captcha_kick_time');
    text += `${text ? '\n\n' : ''}${mention(user)}, please verify you're human`;
    text += kickOn ? ` within <b>${formatDuration(kickTime)}</b> or you'll be removed.` : ' to start chatting.';

    if (getSetting(chatId, 'captcha_mode') === 'math') {
      const q = makeMathQuestion();
      answer = q.answer;
      text += `\n\nWhat is <b>${q.a} + ${q.b}</b>?`;
      for (const option of q.options) keyboard.text(String(option), `captcha:${user.id}:${option}`);
      keyboard.row();
    } else {
      keyboard.text("✅ I'm human", `captcha:${user.id}`).row();
    }
  }

  keyboard.url('🔔 Get mention alerts in DM', alertsUrl(ctx.me.username));
  return { text, keyboard, answer };
}

async function greet(ctx, user) {
  const chatId = ctx.chat.id;
  const withWelcome = getSetting(chatId, 'welcome');
  let captcha = getSetting(chatId, 'captcha')
    && !(await isAdmin(ctx, user.id))
    && (await botHasPerm(ctx, 'can_restrict_members'));

  if (captcha) {
    try {
      await mute(ctx.api, chatId, user.id);
    } catch {
      captcha = false;
    }
  }
  if (!withWelcome && !captcha) return;

  const { text, keyboard, answer } = buildGreeting(ctx, user, { withWelcome, captcha });

  if (getSetting(chatId, 'cleanwelcome')) {
    const previous = getSetting(chatId, 'last_welcome_id');
    if (previous && !stmt.isPendingMessage.get(chatId, previous)) {
      await ctx.api.deleteMessage(chatId, previous).catch(() => {});
    }
  }

  const sent = await say(ctx, text, { reply_markup: keyboard });
  setSetting(chatId, 'last_welcome_id', sent.message_id);

  if (captcha) {
    const expiresAt = getSetting(chatId, 'captcha_kick')
      ? Date.now() + getSetting(chatId, 'captcha_kick_time') * 1000
      : null;
    stmt.addPending.run(chatId, user.id, sent.message_id, answer, expiresAt);
  }
}

async function sweepExpiredCaptchas(api) {
  for (const row of stmt.expired.all(Date.now())) {
    stmt.removePending.run(row.chat_id, row.user_id);
    if (!getSetting(row.chat_id, 'captcha_kick')) continue;
    try {
      await kick(api, row.chat_id, row.user_id);
    } catch (err) {
      console.warn(`[captcha] could not kick ${row.user_id} in ${row.chat_id}: ${err.description ?? err.message}`);
    }
    if (row.message_id) await api.deleteMessage(row.chat_id, row.message_id).catch(() => {});
  }
}

function pre(bot) {
  bot.on('message:new_chat_members', async (ctx, next) => {
    for (const member of ctx.msg.new_chat_members) {
      if (member.id === ctx.me.id) {
        await say(ctx, [
          `Thanks for adding me! I'm <b>${escapeHtml(ctx.me.first_name)}</b>.`,
          'Make me an admin with <b>Delete Messages</b>, <b>Ban Users</b>, <b>Pin Messages</b>, <b>Change Group Info</b> and <b>Add New Admins</b> to unlock everything.',
          'Send /help to see what I can do.',
        ].join('\n'));
        continue;
      }
      if (member.is_bot) continue;
      try {
        await greet(ctx, member);
      } catch (err) {
        console.warn(`[greetings] failed for ${member.id} in ${ctx.chat.id}: ${err.description ?? err.message}`);
      }
    }
    await next();
  });

  bot.on('message:left_chat_member', async (ctx, next) => {
    stmt.removePending.run(ctx.chat.id, ctx.msg.left_chat_member.id);
    await next();
  });
}

function register(bot) {
  const settingsAdmin = requireAdmin('can_change_info', { botPerm: null });

  bot.command('welcome', settingsAdmin, async (ctx) => {
    const value = parseToggle(ctx.match);
    if (value === null) {
      const s = (k) => getSetting(ctx.chat.id, k);
      return say(ctx, [
        `Welcome: <b>${s('welcome') ? 'on' : 'off'}</b> · Clean welcome: <b>${s('cleanwelcome') ? 'on' : 'off'}</b>`,
        `Captcha: <b>${s('captcha') ? 'on' : 'off'}</b> (${s('captcha_mode')}) · Captcha kick: <b>${s('captcha_kick') ? `on, ${formatDuration(s('captcha_kick_time'))}` : 'off'}</b>`,
        '',
        '<b>Welcome preview:</b>',
        renderWelcome(s('welcome_text'), ctx.from, ctx.chat),
      ].join('\n'));
    }
    setSetting(ctx.chat.id, 'welcome', value);
    return say(ctx, `Welcome messages are now <b>${value ? 'on' : 'off'}</b>.`);
  });

  bot.command('setwelcome', settingsAdmin, async (ctx) => {
    const reply = ctx.msg.reply_to_message;
    const text = ctx.match.trim() || (reply && !reply.forum_topic_created ? reply.text ?? reply.caption ?? '' : '');
    if (!text) {
      return say(ctx, 'Usage: <code>/setwelcome &lt;text&gt;</code> (or reply to a message).\nPlaceholders: <code>{first}</code> <code>{last}</code> <code>{fullname}</code> <code>{username}</code> <code>{mention}</code> <code>{id}</code> <code>{chatname}</code>');
    }
    setSetting(ctx.chat.id, 'welcome_text', text.slice(0, 3000));
    return say(ctx, `Welcome message saved. Preview:\n\n${renderWelcome(text, ctx.from, ctx.chat)}`);
  });

  bot.command('resetwelcome', settingsAdmin, async (ctx) => {
    setSetting(ctx.chat.id, 'welcome_text', DEFAULTS.welcome_text);
    return say(ctx, 'Welcome message reset to the default.');
  });

  bot.command('cleanwelcome', settingsAdmin, async (ctx) => {
    const value = parseToggle(ctx.match);
    if (value === null) return say(ctx, 'Usage: <code>/cleanwelcome on|off</code> — delete the previous welcome when someone new joins.');
    setSetting(ctx.chat.id, 'cleanwelcome', value);
    let text = `Clean welcome is now <b>${value ? 'on' : 'off'}</b>.`;
    if (value && !(await botHasPerm(ctx, 'can_delete_messages'))) text += '\n⚠️ I need the <b>Delete Messages</b> permission for this to work.';
    return say(ctx, text);
  });

  bot.command('captcha', settingsAdmin, async (ctx) => {
    const value = parseToggle(ctx.match);
    if (value === null) return say(ctx, `Captcha is <b>${getSetting(ctx.chat.id, 'captcha') ? 'on' : 'off'}</b>. Usage: <code>/captcha on|off</code>`);
    if (value && !(await botHasPerm(ctx, 'can_restrict_members'))) {
      return say(ctx, 'I need the <b>Ban Users</b> permission to mute new members until they verify.');
    }
    setSetting(ctx.chat.id, 'captcha', value);
    return say(ctx, `Captcha is now <b>${value ? 'on' : 'off'}</b>.`);
  });

  bot.command('captchamode', settingsAdmin, async (ctx) => {
    const mode = ctx.match.trim().toLowerCase();
    if (!['button', 'math'].includes(mode)) {
      return say(ctx, `Captcha mode is <b>${getSetting(ctx.chat.id, 'captcha_mode')}</b>. Usage: <code>/captchamode button|math</code>`);
    }
    setSetting(ctx.chat.id, 'captcha_mode', mode);
    return say(ctx, `Captcha mode set to <b>${mode}</b>.`);
  });

  bot.command('captchakick', settingsAdmin, async (ctx) => {
    const value = parseToggle(ctx.match);
    const time = formatDuration(getSetting(ctx.chat.id, 'captcha_kick_time'));
    if (value === null) return say(ctx, `Usage: <code>/captchakick on|off</code> — kick users who don't verify within ${time} (change with <code>/captchakicktime</code>).`);
    setSetting(ctx.chat.id, 'captcha_kick', value);
    return say(ctx, value ? `Unverified users will be kicked after <b>${time}</b>.` : 'Unverified users will no longer be kicked.');
  });

  bot.command('captchakicktime', settingsAdmin, async (ctx) => {
    const seconds = parseDuration(ctx.match);
    if (!seconds || seconds > 86400) return say(ctx, 'Usage: <code>/captchakicktime &lt;time&gt;</code> — between 1m and 1d, e.g. <code>5m</code>.');
    setSetting(ctx.chat.id, 'captcha_kick_time', seconds);
    return say(ctx, `Captcha kick time set to <b>${formatDuration(seconds)}</b>.`);
  });

  bot.callbackQuery(/^captcha:(\d+)(?::(\d+))?$/, async (ctx) => {
    const userId = Number(ctx.match[1]);
    if (ctx.from.id !== userId) return ctx.answerCallbackQuery({ text: "This button isn't for you." });

    const chatId = ctx.chat.id;
    const pending = stmt.getPending.get(chatId, userId);
    if (!pending) {
      await ctx.answerCallbackQuery({ text: 'Nothing to verify.' });
      return ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    }

    if (pending.answer !== null && Number(ctx.match[2]) !== pending.answer) {
      const { text, keyboard, answer } = buildGreeting(ctx, ctx.from, { withWelcome: getSetting(chatId, 'welcome'), captcha: true });
      stmt.setAnswer.run(answer, chatId, userId);
      await ctx.answerCallbackQuery({ text: 'Wrong answer — here is a new question.', show_alert: true });
      return ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard }).catch(() => {});
    }

    try {
      await unmute(ctx.api, chatId, userId);
    } catch (err) {
      return ctx.answerCallbackQuery({ text: `Couldn't unmute you: ${err.description ?? err.message}`, show_alert: true });
    }
    stmt.removePending.run(chatId, userId);
    await ctx.answerCallbackQuery({ text: 'Verified — welcome!' });

    if (getSetting(chatId, 'welcome')) {
      const { text, keyboard } = buildGreeting(ctx, ctx.from, { withWelcome: true, captcha: false });
      await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard }).catch(() => {});
    } else {
      await ctx.deleteMessage().catch(() => {});
    }
  });

  setInterval(() => {
    sweepExpiredCaptchas(bot.api).catch((err) => console.error('[captcha] sweep failed:', err));
  }, SWEEP_INTERVAL).unref();
}

module.exports = { pre, register, renderWelcome };
