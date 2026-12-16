const { db, getSetting, setSetting } = require('../db');
const { say, escapeHtml, containsWord } = require('../helpers/format');
const { requireAdmin, groupOnly } = require('../helpers/permissions');

const NAME_RE = /^[\w-]{1,64}$/;

const stmt = {
  saveNote: db.prepare(`
    INSERT INTO notes (chat_id, name, type, text, file_id) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (chat_id, name) DO UPDATE SET type = excluded.type, text = excluded.text, file_id = excluded.file_id
  `),
  getNote: db.prepare('SELECT * FROM notes WHERE chat_id = ? AND name = ?'),
  listNotes: db.prepare('SELECT name FROM notes WHERE chat_id = ? ORDER BY name'),
  clearNote: db.prepare('DELETE FROM notes WHERE chat_id = ? AND name = ?'),

  saveFilter: db.prepare(`
    INSERT INTO filters (chat_id, trigger, type, text, file_id) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (chat_id, trigger) DO UPDATE SET type = excluded.type, text = excluded.text, file_id = excluded.file_id
  `),
  listFilters: db.prepare('SELECT * FROM filters WHERE chat_id = ? ORDER BY trigger'),
  stopFilter: db.prepare('DELETE FROM filters WHERE chat_id = ? AND trigger = ?'),
};

// Pulls a storable { type, text, file_id } out of a message (text or any common media).
function extractContent(msg) {
  if (!msg) return null;
  const caption = msg.caption ?? null;
  if (msg.photo) return { type: 'photo', file_id: msg.photo[msg.photo.length - 1].file_id, text: caption };
  for (const type of ['video', 'animation', 'document', 'audio', 'voice', 'sticker', 'video_note']) {
    if (msg[type]) return { type, file_id: msg[type].file_id, text: caption };
  }
  if (msg.text) return { type: 'text', file_id: null, text: msg.text };
  return null;
}

async function sendContent(ctx, content, extra = {}) {
  const caption = content.text ? escapeHtml(content.text) : undefined;
  const opts = { parse_mode: 'HTML', ...extra };
  if (ctx.msg?.is_topic_message && ctx.msg.message_thread_id) opts.message_thread_id = ctx.msg.message_thread_id;
  switch (content.type) {
    case 'text': return say(ctx, caption, extra);
    case 'photo': return ctx.replyWithPhoto(content.file_id, { caption, ...opts });
    case 'video': return ctx.replyWithVideo(content.file_id, { caption, ...opts });
    case 'animation': return ctx.replyWithAnimation(content.file_id, { caption, ...opts });
    case 'document': return ctx.replyWithDocument(content.file_id, { caption, ...opts });
    case 'audio': return ctx.replyWithAudio(content.file_id, { caption, ...opts });
    case 'voice': return ctx.replyWithVoice(content.file_id, { caption, ...opts });
    case 'sticker': return ctx.replyWithSticker(content.file_id, opts);
    case 'video_note': return ctx.replyWithVideoNote(content.file_id, opts);
    default: return undefined;
  }
}

// Content from "/cmd <key> [text]": inline text wins for text replies, and becomes the caption for media replies.
function contentFromCommand(ctx, inlineText) {
  const reply = ctx.msg.reply_to_message;
  const replied = reply && !reply.forum_topic_created ? extractContent(reply) : null;
  if (replied) {
    if (inlineText) replied.text = inlineText;
    return replied;
  }
  return inlineText ? { type: 'text', file_id: null, text: inlineText } : null;
}

function register(bot) {
  const settingsAdmin = requireAdmin('can_change_info', { botPerm: null });

  // ---------- rules ----------

  bot.command('rules', groupOnly, async (ctx) => {
    const rules = getSetting(ctx.chat.id, 'rules');
    if (!rules) return say(ctx, 'No rules have been set for this group yet.');
    return say(ctx, `<b>Rules for ${escapeHtml(ctx.chat.title)}:</b>\n\n${escapeHtml(rules)}`);
  });

  bot.command('setrules', settingsAdmin, async (ctx) => {
    const reply = ctx.msg.reply_to_message;
    const text = ctx.match.trim() || (reply && !reply.forum_topic_created ? reply.text ?? reply.caption ?? '' : '');
    if (!text) return say(ctx, 'Usage: <code>/setrules &lt;text&gt;</code> (or reply to a message).');
    setSetting(ctx.chat.id, 'rules', text.slice(0, 4000));
    return say(ctx, 'Rules updated.');
  });

  bot.command('clearrules', settingsAdmin, async (ctx) => {
    setSetting(ctx.chat.id, 'rules', '');
    return say(ctx, 'Rules cleared.');
  });

  // ---------- notes ----------

  bot.command('save', settingsAdmin, async (ctx) => {
    const args = ctx.match.trim();
    const name = (args.split(/\s+/)[0] ?? '').toLowerCase();
    if (!NAME_RE.test(name)) return say(ctx, 'Usage: <code>/save &lt;name&gt; &lt;text&gt;</code>, or reply to a message with <code>/save &lt;name&gt;</code>.');
    const content = contentFromCommand(ctx, args.slice(name.length).trim());
    if (!content) return say(ctx, 'Give me some text, or reply to the message/media you want to save.');
    stmt.saveNote.run(ctx.chat.id, name, content.type, content.text, content.file_id);
    return say(ctx, `Saved note <code>${escapeHtml(name)}</code>. Get it with <code>/get ${escapeHtml(name)}</code> or <code>#${escapeHtml(name)}</code>.`);
  });

  bot.command('get', groupOnly, async (ctx) => {
    const name = ctx.match.trim().split(/\s+/)[0]?.toLowerCase();
    if (!name) return say(ctx, 'Usage: <code>/get &lt;name&gt;</code>');
    const note = stmt.getNote.get(ctx.chat.id, name);
    if (!note) return say(ctx, `No note called <code>${escapeHtml(name)}</code>.`);
    return sendContent(ctx, note);
  });

  bot.command(['notes', 'saved'], groupOnly, async (ctx) => {
    const notes = stmt.listNotes.all(ctx.chat.id);
    if (!notes.length) return say(ctx, 'No notes saved in this group.');
    return say(ctx, `<b>Notes in ${escapeHtml(ctx.chat.title)}:</b>\n${notes.map((n) => `• <code>#${escapeHtml(n.name)}</code>`).join('\n')}`);
  });

  bot.command('clear', settingsAdmin, async (ctx) => {
    const name = ctx.match.trim().split(/\s+/)[0]?.toLowerCase();
    if (!name) return say(ctx, 'Usage: <code>/clear &lt;name&gt;</code>');
    const { changes } = stmt.clearNote.run(ctx.chat.id, name);
    return say(ctx, changes ? `Note <code>${escapeHtml(name)}</code> deleted.` : `No note called <code>${escapeHtml(name)}</code>.`);
  });

  // ---------- filters ----------

  bot.command('filter', settingsAdmin, async (ctx) => {
    const args = ctx.match.trim();
    let trigger;
    let rest;
    const quoted = /^"([^"]+)"\s*([\s\S]*)$/.exec(args);
    if (quoted) {
      [, trigger, rest] = quoted;
    } else {
      trigger = args.split(/\s+/)[0] ?? '';
      rest = args.slice(trigger.length).trim();
    }
    trigger = trigger.trim().toLowerCase();
    if (!trigger) return say(ctx, 'Usage: <code>/filter &lt;trigger&gt; &lt;reply&gt;</code> — use "quotes" for multi-word triggers, or reply to a message/media.');

    const content = contentFromCommand(ctx, rest);
    if (!content) return say(ctx, 'Give me a reply text, or reply to the message/media the filter should send.');
    stmt.saveFilter.run(ctx.chat.id, trigger.slice(0, 100), content.type, content.text, content.file_id);
    return say(ctx, `Filter saved for <code>${escapeHtml(trigger)}</code>.`);
  });

  bot.command('stop', settingsAdmin, async (ctx) => {
    let trigger = ctx.match.trim();
    trigger = (/^"([^"]+)"$/.exec(trigger)?.[1] ?? trigger).toLowerCase();
    if (!trigger) return say(ctx, 'Usage: <code>/stop &lt;trigger&gt;</code>');
    const { changes } = stmt.stopFilter.run(ctx.chat.id, trigger);
    return say(ctx, changes ? `Stopped filter <code>${escapeHtml(trigger)}</code>.` : `No filter for <code>${escapeHtml(trigger)}</code>.`);
  });

  bot.command('filters', groupOnly, async (ctx) => {
    const filters = stmt.listFilters.all(ctx.chat.id);
    if (!filters.length) return say(ctx, 'No filters in this group.');
    return say(ctx, `<b>Filters in ${escapeHtml(ctx.chat.title)}:</b>\n${filters.map((f) => `• <code>${escapeHtml(f.trigger)}</code>`).join('\n')}`);
  });
}

// Runs after all commands: #note shortcuts and keyword filters.
function post(bot) {
  const group = bot.chatType(['group', 'supergroup']);

  group.on(['message:text', 'message:caption'], async (ctx, next) => {
    const text = ctx.msg.text ?? ctx.msg.caption;
    if (text.startsWith('/')) return next();

    const hashtag = /^#([\w-]{1,64})/.exec(text);
    if (hashtag) {
      const note = stmt.getNote.get(ctx.chat.id, hashtag[1].toLowerCase());
      if (note) return sendContent(ctx, note, { reply_parameters: { message_id: ctx.msg.message_id } });
    }

    const filter = stmt.listFilters.all(ctx.chat.id).find((f) => containsWord(text, f.trigger));
    if (filter) return sendContent(ctx, filter, { reply_parameters: { message_id: ctx.msg.message_id } });

    return next();
  });
}

module.exports = { register, post };
