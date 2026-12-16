const { InlineKeyboard, GrammyError } = require('grammy');
const { db, getSetting, setSetting, getUser, getUserByUsername } = require('../db');
const { say, escapeHtml, fullName, truncate } = require('../helpers/format');
const { requireAdmin, parseToggle } = require('../helpers/permissions');

const SWEEP_INTERVAL = 15 * 1000;
const PREVIEW_LENGTH = 200;

const stmt = {
  optIn: db.prepare(`
    INSERT INTO users (user_id, dm_started, dm_alerts, updated_at) VALUES (?, 1, 1, ?)
    ON CONFLICT (user_id) DO UPDATE SET dm_started = 1, dm_alerts = 1
  `),
  setAlerts: db.prepare('UPDATE users SET dm_alerts = ? WHERE user_id = ?'),
  blocked: db.prepare('UPDATE users SET dm_started = 0, dm_alerts = 0 WHERE user_id = ?'),
  add: db.prepare(`
    INSERT OR IGNORE INTO reminders
      (chat_id, chat_title, chat_username, message_id, target_id, from_id, from_name, preview, fire_at)
    VALUES (@chat_id, @chat_title, @chat_username, @message_id, @target_id, @from_id, @from_name, @preview, @fire_at)
  `),
  cancelInChat: db.prepare('DELETE FROM reminders WHERE chat_id = ? AND target_id = ?'),
  cancelAll: db.prepare('DELETE FROM reminders WHERE target_id = ?'),
  due: db.prepare('SELECT * FROM reminders WHERE fire_at <= ? ORDER BY fire_at LIMIT 50'),
  remove: db.prepare('DELETE FROM reminders WHERE id = ?'),
};

function alertsUrl(botUsername) {
  return `https://t.me/${botUsername}?start=alerts`;
}

function messageLink(chatId, chatUsername, messageId) {
  if (chatUsername) return `https://t.me/${chatUsername}/${messageId}`;
  const id = String(chatId);
  return id.startsWith('-100') ? `https://t.me/c/${id.slice(4)}/${messageId}` : null;
}

function mediaLabel(msg) {
  for (const type of ['photo', 'video', 'animation', 'document', 'audio', 'voice', 'sticker', 'video_note']) {
    if (msg[type]) return `[${type.replace('_', ' ')}]`;
  }
  return '[message]';
}

// Collects the IDs of users a group message pings: @mentions, text mentions and direct replies.
function mentionedUserIds(msg) {
  const ids = new Set();
  const text = msg.text ?? msg.caption ?? '';
  for (const e of msg.entities ?? msg.caption_entities ?? []) {
    if (e.type === 'mention') {
      const row = getUserByUsername(text.slice(e.offset + 1, e.offset + e.length));
      if (row && !row.is_bot) ids.add(row.user_id);
    } else if (e.type === 'text_mention' && e.user && !e.user.is_bot) {
      ids.add(e.user.id);
    }
  }
  const reply = msg.reply_to_message;
  if (reply && !reply.forum_topic_created && !reply.sender_chat && reply.from && !reply.from.is_bot) {
    ids.add(reply.from.id);
  }
  return ids;
}

function trackMessage(ctx) {
  const msg = ctx.msg;
  const chatId = ctx.chat.id;
  const isRealUser = ctx.from && !msg.sender_chat && !ctx.from.is_bot;

  // Any message from a user means they're active, so their pending reminders here are no longer needed.
  if (isRealUser) stmt.cancelInChat.run(chatId, ctx.from.id);

  const targets = mentionedUserIds(msg);
  if (ctx.from) targets.delete(ctx.from.id);
  if (!targets.size) return;

  const fireAt = Date.now() + getSetting(chatId, 'remind_minutes') * 60 * 1000;
  const fromName = msg.sender_chat ? msg.sender_chat.title : fullName(ctx.from);
  const preview = truncate(msg.text ?? msg.caption ?? mediaLabel(msg), PREVIEW_LENGTH);

  for (const targetId of targets) {
    if (!getUser(targetId)?.dm_alerts) continue;
    stmt.add.run({
      chat_id: chatId,
      chat_title: ctx.chat.title ?? '',
      chat_username: ctx.chat.username ?? null,
      message_id: msg.message_id,
      target_id: targetId,
      from_id: msg.sender_chat?.id ?? ctx.from.id,
      from_name: fromName,
      preview,
      fire_at: fireAt,
    });
  }
}

async function sendDueReminders(api) {
  for (const r of stmt.due.all(Date.now())) {
    stmt.remove.run(r.id);
    if (!getUser(r.target_id)?.dm_alerts) continue;

    const link = messageLink(r.chat_id, r.chat_username, r.message_id);
    const text = [
      `🔔 <b>${escapeHtml(r.from_name)}</b> mentioned you in <b>${escapeHtml(r.chat_title)}</b> and you haven't replied yet:`,
      '',
      `<i>${escapeHtml(r.preview)}</i>`,
    ].join('\n');

    try {
      await api.sendMessage(r.target_id, text, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: link ? new InlineKeyboard().url('↗️ Open message', link) : undefined,
      });
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 403) {
        stmt.blocked.run(r.target_id);
      } else {
        console.warn(`[reminders] DM to ${r.target_id} failed: ${err.description ?? err.message}`);
      }
    }
  }
}

function pre(bot) {
  bot.chatType(['group', 'supergroup']).on('message', async (ctx, next) => {
    try {
      trackMessage(ctx);
    } catch (err) {
      console.error('[reminders] tracking failed:', err);
    }
    await next();
  });
}

function register(bot) {
  bot.command('start', async (ctx) => {
    if (ctx.chat.type !== 'private') return say(ctx, "I'm up and running! Send /help to see what I can do.");
    stmt.optIn.run(ctx.from.id, Date.now());
    const lines = [
      `Hi ${escapeHtml(ctx.from.first_name)}! I'm <b>${escapeHtml(ctx.me.first_name)}</b>, a group management bot.`,
      '',
      "✅ <b>Mention alerts are on.</b> If someone tags you or replies to you in a group I manage and you don't respond there in time, I'll DM you a reminder with a link to the message.",
      '',
      'Turn them off any time with /alerts off. Send /help for all commands.',
    ];
    return say(ctx, lines.join('\n'), {
      reply_markup: new InlineKeyboard().url('➕ Add me to a group', `https://t.me/${ctx.me.username}?startgroup=true`),
    });
  });

  bot.command('alerts', async (ctx) => {
    const value = parseToggle(ctx.match);
    const user = getUser(ctx.from.id);

    if (value === null) {
      return say(ctx, `DM mention alerts are <b>${user?.dm_alerts ? 'on' : 'off'}</b> for you. Use <code>/alerts on</code> or <code>/alerts off</code>.`);
    }
    if (!value) {
      stmt.setAlerts.run(0, ctx.from.id);
      stmt.cancelAll.run(ctx.from.id);
      return say(ctx, "🔕 DM mention alerts are off. I won't message you about missed mentions.");
    }
    if (!user?.dm_started) {
      return say(ctx, 'I can only DM you after you start a private chat with me. Tap below, then press <b>Start</b>.', {
        reply_markup: new InlineKeyboard().url('🔔 Enable alerts', alertsUrl(ctx.me.username)),
      });
    }
    stmt.setAlerts.run(1, ctx.from.id);
    return say(ctx, "🔔 DM mention alerts are on. I'll remind you about mentions you miss.");
  });

  bot.command('remindtime', requireAdmin('can_change_info', { botPerm: null }), async (ctx) => {
    const minutes = Number.parseInt(ctx.match, 10);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      return say(ctx, `Mention reminders fire after <b>${getSetting(ctx.chat.id, 'remind_minutes')}</b> minute(s). Usage: <code>/remindtime &lt;1-1440&gt;</code>`);
    }
    setSetting(ctx.chat.id, 'remind_minutes', minutes);
    return say(ctx, `Missed-mention reminders will now be sent after <b>${minutes}</b> minute(s).`);
  });

  setInterval(() => {
    sendDueReminders(bot.api).catch((err) => console.error('[reminders] sweep failed:', err));
  }, SWEEP_INTERVAL).unref();
}

module.exports = { pre, register, alertsUrl };
