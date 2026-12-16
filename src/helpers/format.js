function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function fullName(user) {
  if (!user) return 'Unknown';
  return [user.first_name, user.last_name].filter(Boolean).join(' ') || String(user.id);
}

function mention(user) {
  return `<a href="tg://user?id=${user.id}">${escapeHtml(fullName(user))}</a>`;
}

// Sends an HTML reply in the same forum topic (if any) as the triggering message.
function say(ctx, html, extra = {}) {
  const options = { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra };
  if (ctx.msg?.is_topic_message && ctx.msg.message_thread_id && options.message_thread_id === undefined) {
    options.message_thread_id = ctx.msg.message_thread_id;
  }
  return ctx.reply(html, options);
}

function truncate(text, max) {
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Case-insensitive whole-word/phrase match that works for non-Latin scripts.
function containsWord(text, word) {
  if (!text || !word) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(word)}(?![\\p{L}\\p{N}_])`, 'iu').test(text);
}

module.exports = { escapeHtml, fullName, mention, say, truncate, containsWord };
