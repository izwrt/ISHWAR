const { InlineKeyboard, InputFile } = require('grammy');
const { db, DEFAULTS, getSetting, setSetting, getAllSettings, getUser } = require('../db');
const { say, mention, escapeHtml, fullName } = require('../helpers/format');
const { requireAdmin, resolveTarget, parseToggle, getChatAdmin, botHasPerm } = require('../helpers/permissions');
const { commandCategory } = require('../helpers/commands');
const { warnCount } = require('../helpers/actions');
const { inviteCount } = require('./invites');

const CLEAN_TYPES = ['all', 'admin', 'user', 'other'];
const CONTENT_TYPES = ['text', 'photo', 'video', 'animation', 'document', 'audio', 'voice', 'sticker', 'video_note'];
const MAX_IMPORT_BYTES = 1024 * 1024;

const stmt = {
  notes: db.prepare('SELECT name, type, text, file_id FROM notes WHERE chat_id = ? ORDER BY name'),
  filters: db.prepare('SELECT trigger, type, text, file_id FROM filters WHERE chat_id = ? ORDER BY trigger'),
  blocklist: db.prepare('SELECT word FROM blocklist WHERE chat_id = ? ORDER BY word'),
  insertNote: db.prepare('INSERT OR REPLACE INTO notes (chat_id, name, type, text, file_id) VALUES (?, ?, ?, ?, ?)'),
  insertFilter: db.prepare('INSERT OR REPLACE INTO filters (chat_id, trigger, type, text, file_id) VALUES (?, ?, ?, ?, ?)'),
  insertWord: db.prepare('INSERT OR IGNORE INTO blocklist (chat_id, word) VALUES (?, ?)'),
  stickerSets: db.prepare('SELECT set_name FROM blocked_sticker_sets WHERE chat_id = ? ORDER BY created_at'),
  insertStickerSet: db.prepare('INSERT OR IGNORE INTO blocked_sticker_sets (chat_id, set_name, created_at) VALUES (?, ?, ?)'),
};

const RESET_TABLES = ['settings', 'notes', 'filters', 'blocklist', 'blocked_sticker_sets', 'warns', 'captcha_pending', 'reminders'];
const clearStmts = Object.fromEntries(
  [...RESET_TABLES].map((t) => [t, db.prepare(`DELETE FROM ${t} WHERE chat_id = ?`)]),
);

const HELP = `<b>ISHWAR — group management bot</b>

<b>Admin:</b> /promote, /demote, /adminlist, /adminerror on|off, /admincache
<b>Moderation:</b> /ban, /tban &lt;time&gt;, /unban, /kick, /mute, /tmute &lt;time&gt;, /unmute, /purge, /del
<b>Warns:</b> /warn, /resetwarn, /warns, /setwarnlimit &lt;n&gt;, /setwarnmode &lt;mode&gt;
<b>Welcome:</b> /welcome on|off, /setwelcome &lt;text&gt;, /resetwelcome, /cleanwelcome on|off
<b>Captcha:</b> /captcha on|off, /captchamode button|math, /captchakick on|off, /captchakicktime &lt;time&gt;
<b>Rules &amp; notes:</b> /rules, /setrules, /save, /get, #name, /notes, /clear
<b>Filters:</b> /filter &lt;trigger&gt; &lt;reply&gt;, /stop, /filters
<b>Protection:</b> /lock, /unlock, /locks, /addblocklist, /rmblocklist, /blocklist, /blocklistmode, /setflood, /setfloodmode, /flood, /antiraid, /autoantiraid
<b>Anti-porn stickers:</b> /antiporn on|off, /blocksticker (reply), /unblocksticker, /blockedstickers
<b>Language:</b> /englishonly on|off — remind non-English speakers (in their language) to use English
<b>Cleaning:</b> /cleancommand, /keepcommand, /cleanservice on|off
<b>Utilities:</b> /pin, /unpin, /id, /info, /export, /import, /reset
<b>Invites:</b> /invites, /leaderboard
<b>Mention alerts:</b> /alerts on|off, /remindtime &lt;minutes&gt;
<b>AI:</b> /ask &lt;question&gt;

Users can be targeted by replying to their message, or with @username / user ID.
Times look like <code>30m</code>, <code>6h</code>, <code>2d</code>, <code>1w</code>. Toggles accept on/off, yes/no, true/false.`;

// Returns the category ('admin' | 'user' | 'other') of a command message, or null if it isn't one.
function commandMessageCategory(msg, botUsername) {
  const first = msg.entities?.[0];
  if (!first || first.type !== 'bot_command' || first.offset !== 0) return null;
  const [name, target] = msg.text.slice(1, first.length).split('@');
  if (target && target.toLowerCase() !== botUsername.toLowerCase()) return 'other';
  return commandCategory(name.toLowerCase());
}

function isValidSetting(key, value) {
  if (!(key in DEFAULTS)) return false;
  const def = DEFAULTS[key];
  if (Array.isArray(def)) return Array.isArray(value) && value.every((v) => typeof v === 'string');
  if (def && typeof def === 'object') {
    return value && typeof value.action === 'string' && (value.duration === null || Number.isInteger(value.duration));
  }
  return typeof value === typeof def;
}

function isValidContent(item, keyField) {
  return item
    && typeof item[keyField] === 'string' && item[keyField].length > 0 && item[keyField].length <= 100
    && CONTENT_TYPES.includes(item.type)
    && (item.text == null || typeof item.text === 'string')
    && (item.file_id == null || typeof item.file_id === 'string');
}

const applyImport = db.transaction((chatId, data) => {
  let settings = 0;
  for (const [key, value] of Object.entries(data.settings ?? {})) {
    if (isValidSetting(key, value)) {
      setSetting(chatId, key, value);
      settings++;
    }
  }
  const notes = (Array.isArray(data.notes) ? data.notes : []).filter((n) => isValidContent(n, 'name'));
  const filters = (Array.isArray(data.filters) ? data.filters : []).filter((f) => isValidContent(f, 'trigger'));
  const words = (Array.isArray(data.blocklist) ? data.blocklist : []).filter((w) => typeof w === 'string' && w.trim());
  const stickerSets = (Array.isArray(data.blocked_sticker_sets) ? data.blocked_sticker_sets : [])
    .filter((s) => typeof s === 'string' && /^\w{1,64}$/.test(s));

  clearStmts.notes.run(chatId);
  clearStmts.filters.run(chatId);
  clearStmts.blocklist.run(chatId);
  clearStmts.blocked_sticker_sets.run(chatId);
  notes.forEach((n) => stmt.insertNote.run(chatId, n.name.toLowerCase(), n.type, n.text ?? null, n.file_id ?? null));
  filters.forEach((f) => stmt.insertFilter.run(chatId, f.trigger.toLowerCase(), f.type, f.text ?? null, f.file_id ?? null));
  words.forEach((w) => stmt.insertWord.run(chatId, w.trim().toLowerCase()));
  stickerSets.forEach((s) => stmt.insertStickerSet.run(chatId, s, Date.now()));
  return { settings, notes: notes.length, filters: filters.length, blocklist: words.length, stickerSets: stickerSets.length };
});

const resetChat = db.transaction((chatId) => {
  for (const table of RESET_TABLES) clearStmts[table].run(chatId);
});

function pre(bot) {
  // Deletes service messages and configured command types *after* the rest of the chain has handled them.
  bot.chatType(['group', 'supergroup']).on('message', async (ctx, next) => {
    const msg = ctx.msg;
    const chatId = ctx.chat.id;
    let shouldDelete = false;

    if (msg.new_chat_members || msg.left_chat_member) {
      shouldDelete = getSetting(chatId, 'cleanservice');
    } else if (msg.text) {
      const category = commandMessageCategory(msg, ctx.me.username);
      if (category) {
        const types = getSetting(chatId, 'cleancommand');
        shouldDelete = types.includes('all') || types.includes(category);
      }
    }

    await next();
    if (shouldDelete) await ctx.api.deleteMessage(chatId, msg.message_id).catch(() => {});
  });
}

function register(bot) {
  const settingsAdmin = requireAdmin('can_change_info', { botPerm: null });
  const cleanAdmin = requireAdmin('can_change_info', { botPerm: 'can_delete_messages' });
  const creatorOnly = requireAdmin(null, { creatorOnly: true, botPerm: null });

  bot.command('help', (ctx) => say(ctx, HELP));

  // ---------- cleaning ----------

  const parseCleanTypes = (text) => text.toLowerCase().split(/[\s,]+/).filter(Boolean);

  bot.command('cleancommand', cleanAdmin, async (ctx) => {
    const types = parseCleanTypes(ctx.match);
    const current = getSetting(ctx.chat.id, 'cleancommand');
    if (!types.length || types.some((t) => !CLEAN_TYPES.includes(t))) {
      return say(ctx, `Currently deleting: <b>${current.join(', ') || 'nothing'}</b>.\nUsage: <code>/cleancommand all|admin|user|other</code>`);
    }
    const next = types.includes('all') ? ['all'] : [...new Set([...current.filter((t) => t !== 'all'), ...types])];
    setSetting(ctx.chat.id, 'cleancommand', next);
    return say(ctx, `I'll now delete these command types: <b>${next.join(', ')}</b>.`);
  });

  bot.command('keepcommand', settingsAdmin, async (ctx) => {
    const types = parseCleanTypes(ctx.match);
    if (!types.length || types.some((t) => !CLEAN_TYPES.includes(t))) {
      return say(ctx, 'Usage: <code>/keepcommand all|admin|user|other</code>');
    }
    let current = getSetting(ctx.chat.id, 'cleancommand');
    if (types.includes('all')) {
      current = [];
    } else {
      if (current.includes('all')) current = ['admin', 'user', 'other'];
      current = current.filter((t) => !types.includes(t));
    }
    setSetting(ctx.chat.id, 'cleancommand', current);
    return say(ctx, `Now deleting: <b>${current.join(', ') || 'nothing'}</b>.`);
  });

  bot.command('cleanservice', settingsAdmin, async (ctx) => {
    const value = parseToggle(ctx.match);
    if (value === null) {
      return say(ctx, `Clean service is <b>${getSetting(ctx.chat.id, 'cleanservice') ? 'on' : 'off'}</b>. Usage: <code>/cleanservice on|off</code>`);
    }
    if (value && !(await botHasPerm(ctx, 'can_delete_messages'))) {
      return say(ctx, 'I need the <b>Delete Messages</b> permission to remove join/leave messages.');
    }
    setSetting(ctx.chat.id, 'cleanservice', value);
    return say(ctx, value ? 'I will delete join/leave service messages.' : 'I will keep join/leave service messages.');
  });

  // ---------- pins ----------

  bot.command('pin', requireAdmin('can_pin_messages'), async (ctx) => {
    const reply = ctx.msg.reply_to_message;
    if (!reply || reply.forum_topic_created) return say(ctx, 'Reply to the message you want to pin. Add <code>loud</code> to notify everyone.');
    const loud = ['loud', 'notify'].includes(ctx.match.trim().toLowerCase());
    try {
      await ctx.api.pinChatMessage(ctx.chat.id, reply.message_id, { disable_notification: !loud });
    } catch (err) {
      return say(ctx, `Couldn't pin: ${escapeHtml(err.description ?? err.message)}`);
    }
  });

  bot.command('unpin', requireAdmin('can_pin_messages'), async (ctx) => {
    const reply = ctx.msg.reply_to_message;
    const messageId = reply && !reply.forum_topic_created ? reply.message_id : undefined;
    try {
      await ctx.api.unpinChatMessage(ctx.chat.id, messageId);
      return say(ctx, messageId ? 'Unpinned that message.' : 'Unpinned the latest pinned message.');
    } catch (err) {
      return say(ctx, `Couldn't unpin: ${escapeHtml(err.description ?? err.message)}`);
    }
  });

  // ---------- info ----------

  bot.command('id', async (ctx) => {
    const lines = [`Your ID: <code>${ctx.from.id}</code>`];
    if (ctx.chat.type !== 'private') lines.unshift(`Chat ID: <code>${ctx.chat.id}</code>`);
    const reply = ctx.msg.reply_to_message;
    if (reply && !reply.forum_topic_created) {
      if (reply.from) lines.push(`${escapeHtml(fullName(reply.from))}'s ID: <code>${reply.from.id}</code>`);
      const origin = reply.forward_origin;
      if (origin?.type === 'user') lines.push(`Forwarded from user ID: <code>${origin.sender_user.id}</code>`);
      if (origin?.type === 'chat') lines.push(`Forwarded from chat ID: <code>${origin.sender_chat.id}</code>`);
      if (origin?.type === 'channel') lines.push(`Forwarded from channel ID: <code>${origin.chat.id}</code>`);
    }
    return say(ctx, lines.join('\n'));
  });

  bot.command('info', async (ctx) => {
    const { user: target, error } = await resolveTarget(ctx);
    if (error) return say(ctx, error);
    const user = target ?? ctx.from;
    const stored = getUser(user.id);
    const lines = [
      '<b>User info</b>',
      `ID: <code>${user.id}</code>`,
      `First name: ${escapeHtml(user.first_name)}`,
    ];
    if (user.last_name) lines.push(`Last name: ${escapeHtml(user.last_name)}`);
    if (user.username) lines.push(`Username: @${escapeHtml(user.username)}`);
    lines.push(`Link: ${mention(user)}`);
    if (user.is_bot) lines.push('🤖 This is a bot.');

    if (ctx.chat.type !== 'private') {
      try {
        const member = await ctx.getChatMember(user.id);
        lines.push(`Status here: <b>${member.status}</b>${member.custom_title ? ` (${escapeHtml(member.custom_title)})` : ''}`);
      } catch {
        // unknown to this chat
      }
      lines.push(`Warnings: ${warnCount(ctx.chat.id, user.id)}/${getSetting(ctx.chat.id, 'warn_limit')}`);
      lines.push(`Members added: ${inviteCount(ctx.chat.id, user.id)}`);
    }
    lines.push(`DM mention alerts: ${stored?.dm_alerts ? 'on' : 'off'}`);
    return say(ctx, lines.join('\n'));
  });

  // ---------- export / import / reset ----------

  bot.command('export', settingsAdmin, async (ctx) => {
    const chatId = ctx.chat.id;
    const data = {
      bot: 'ISHWAR',
      version: 1,
      chat_id: chatId,
      chat_title: ctx.chat.title,
      exported_at: new Date().toISOString(),
      settings: getAllSettings(chatId),
      notes: stmt.notes.all(chatId),
      filters: stmt.filters.all(chatId),
      blocklist: stmt.blocklist.all(chatId).map((r) => r.word),
      blocked_sticker_sets: stmt.stickerSets.all(chatId).map((r) => r.set_name),
    };
    const file = new InputFile(Buffer.from(JSON.stringify(data, null, 2)), `ishwar-settings-${chatId}.json`);
    return ctx.replyWithDocument(file, {
      caption: 'Chat settings exported. Reply to this file with /import (creator only) to restore it.',
      message_thread_id: ctx.msg.is_topic_message ? ctx.msg.message_thread_id : undefined,
    });
  });

  bot.command('import', creatorOnly, async (ctx) => {
    const doc = ctx.msg.reply_to_message?.document;
    if (!doc) return say(ctx, 'Reply to an exported JSON settings file with /import.');
    if (doc.file_size && doc.file_size > MAX_IMPORT_BYTES) return say(ctx, 'That file is too big to be an ISHWAR export.');

    let data;
    try {
      const file = await ctx.api.getFile(doc.file_id);
      const res = await fetch(`https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`);
      if (!res.ok) throw new Error(`download failed (${res.status})`);
      data = JSON.parse(await res.text());
    } catch (err) {
      return say(ctx, `Couldn't read that file: ${escapeHtml(err.message)}`);
    }
    if (!data || typeof data !== 'object' || data.bot !== 'ISHWAR' || typeof data.settings !== 'object') {
      return say(ctx, "That doesn't look like an ISHWAR settings export.");
    }

    const result = applyImport(ctx.chat.id, data);
    return say(ctx, `✅ Import complete: ${result.settings} setting(s), ${result.notes} note(s), ${result.filters} filter(s), ${result.blocklist} blocklist entr${result.blocklist === 1 ? 'y' : 'ies'}, ${result.stickerSets} blocked sticker pack(s).`);
  });

  bot.command('reset', creatorOnly, async (ctx) => {
    const keyboard = new InlineKeyboard()
      .text('⚠️ Yes, reset everything', `reset:yes:${ctx.from.id}`)
      .text('Cancel', `reset:no:${ctx.from.id}`);
    return say(ctx, 'This will delete <b>all</b> settings, rules, notes, filters, blocklist entries, blocked sticker packs and warnings for this chat. Invite counts are kept.\n\nAre you sure?', { reply_markup: keyboard });
  });

  bot.callbackQuery(/^reset:(yes|no):(\d+)$/, async (ctx) => {
    const member = await getChatAdmin(ctx, ctx.from.id);
    if (Number(ctx.match[2]) !== ctx.from.id || member?.status !== 'creator') {
      return ctx.answerCallbackQuery({ text: 'Only the group creator who ran /reset can confirm this.', show_alert: true });
    }
    if (ctx.match[1] === 'no') {
      await ctx.answerCallbackQuery({ text: 'Cancelled.' });
      return ctx.editMessageText('Reset cancelled.').catch(() => {});
    }
    resetChat(ctx.chat.id);
    await ctx.answerCallbackQuery({ text: 'Chat reset.' });
    return ctx.editMessageText('✅ All chat data has been reset to defaults.').catch(() => {});
  });
}

module.exports = { pre, register };
