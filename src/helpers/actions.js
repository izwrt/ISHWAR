const { InlineKeyboard } = require('grammy');
const { db, getSetting } = require('../db');
const { mention, escapeHtml } = require('./format');
const { formatDuration } = require('./permissions');

const MUTED = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
};

const UNMUTED = Object.fromEntries(Object.keys(MUTED).map((k) => [k, true]));

const stmt = {
  addWarn: db.prepare('INSERT INTO warns (chat_id, user_id, reason, by_id, created_at) VALUES (?, ?, ?, ?, ?)'),
  countWarns: db.prepare('SELECT COUNT(*) AS n FROM warns WHERE chat_id = ? AND user_id = ?'),
  listWarns: db.prepare('SELECT reason FROM warns WHERE chat_id = ? AND user_id = ? ORDER BY id'),
  resetWarns: db.prepare('DELETE FROM warns WHERE chat_id = ? AND user_id = ?'),
  removeLastWarn: db.prepare(
    'DELETE FROM warns WHERE id = (SELECT id FROM warns WHERE chat_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1)',
  ),
};

function untilDate(seconds) {
  return seconds ? Math.floor(Date.now() / 1000) + seconds : undefined;
}

async function mute(api, chatId, userId, seconds) {
  await api.restrictChatMember(chatId, userId, MUTED, {
    use_independent_chat_permissions: true,
    until_date: untilDate(seconds),
  });
}

// Lifts a restriction by giving the user the chat's default permissions back.
async function unmute(api, chatId, userId) {
  let permissions = UNMUTED;
  try {
    const chat = await api.getChat(chatId);
    if (chat.permissions) permissions = chat.permissions;
  } catch {
    // fall back to full permissions
  }
  await api.restrictChatMember(chatId, userId, permissions, { use_independent_chat_permissions: true });
}

async function ban(api, chatId, userId, seconds) {
  await api.banChatMember(chatId, userId, { until_date: untilDate(seconds) });
}

async function kick(api, chatId, userId) {
  await api.banChatMember(chatId, userId);
  await api.unbanChatMember(chatId, userId, { only_if_banned: true });
}

function actionVerb({ action, duration }) {
  switch (action) {
    case 'ban': return 'banned';
    case 'tban': return `banned for ${formatDuration(duration)}`;
    case 'kick': return 'kicked';
    case 'mute': return 'muted';
    case 'tmute': return `muted for ${formatDuration(duration)}`;
    case 'warn': return 'warned';
    default: return 'removed';
  }
}

// Executes a punishment mode ({ action, duration }) against a user. 'delete' and 'warn' are handled by callers.
async function applyAction(api, chatId, userId, { action, duration }) {
  switch (action) {
    case 'ban': return ban(api, chatId, userId);
    case 'tban': return ban(api, chatId, userId, duration);
    case 'kick': return kick(api, chatId, userId);
    case 'mute': return mute(api, chatId, userId);
    case 'tmute': return mute(api, chatId, userId, duration);
    default: return undefined;
  }
}

function warnCount(chatId, userId) {
  return stmt.countWarns.get(chatId, userId).n;
}

// Adds a warning and escalates to the chat's warn mode once the limit is hit.
// Returns { text, reply_markup } ready to be sent.
async function warnUser(api, chatId, user, reason, byId) {
  stmt.addWarn.run(chatId, user.id, reason || null, byId ?? null, Date.now());
  const count = warnCount(chatId, user.id);
  const limit = getSetting(chatId, 'warn_limit');

  if (count >= limit) {
    const mode = getSetting(chatId, 'warn_mode');
    const reasons = stmt.listWarns.all(chatId, user.id).map((r) => r.reason).filter(Boolean);
    await applyAction(api, chatId, user.id, mode);
    stmt.resetWarns.run(chatId, user.id);
    let text = `That's ${count}/${limit} warnings — ${mention(user)} has been <b>${actionVerb(mode)}</b>!`;
    if (reasons.length) text += `\n\n<b>Reasons:</b>\n${reasons.map((r) => `• ${escapeHtml(r)}`).join('\n')}`;
    return { text };
  }

  let text = `${mention(user)} has been warned (${count}/${limit}).`;
  if (reason) text += `\n<b>Reason:</b> ${escapeHtml(reason)}`;
  return { text, reply_markup: new InlineKeyboard().text('Remove warn (admin only)', `unwarn:${user.id}`) };
}

module.exports = {
  MUTED,
  mute,
  unmute,
  ban,
  kick,
  applyAction,
  actionVerb,
  warnUser,
  warnCount,
  listWarns: (chatId, userId) => stmt.listWarns.all(chatId, userId),
  resetWarns: (chatId, userId) => stmt.resetWarns.run(chatId, userId).changes,
  removeLastWarn: (chatId, userId) => stmt.removeLastWarn.run(chatId, userId).changes,
};
