const { getSetting, setSetting } = require('../db');
const { say, mention, escapeHtml } = require('../helpers/format');
const {
  requireAdmin,
  groupOnly,
  resolveTarget,
  isAdmin,
  getChatAdmin,
  hasPerm,
  parseDuration,
  formatDuration,
  parseActionArgs,
  describeAction,
} = require('../helpers/permissions');
const actions = require('../helpers/actions');

// Resolves and validates the target of a moderation command. Returns null (after replying) when invalid.
async function getTarget(ctx, verb, { allowAdmins = false } = {}) {
  const { user, rest, error } = await resolveTarget(ctx);
  if (!user) {
    await say(ctx, error ?? `Reply to a user, or give their @username or ID, to ${verb} them.`);
    return null;
  }
  if (user.id === ctx.me.id) {
    await say(ctx, `I'm not going to ${verb} myself.`);
    return null;
  }
  if (!allowAdmins && (await isAdmin(ctx, user.id))) {
    await say(ctx, `I can't ${verb} an admin.`);
    return null;
  }
  return { user, rest };
}

async function attempt(ctx, fn) {
  try {
    await fn();
    return true;
  } catch (err) {
    await say(ctx, `That failed: ${escapeHtml(err.description ?? err.message)}`);
    return false;
  }
}

function withReason(text, reason) {
  return reason ? `${text}\n<b>Reason:</b> ${escapeHtml(reason)}` : text;
}

// Splits "<duration> [reason]" for timed commands.
function splitDuration(rest) {
  const [first = '', ...others] = rest.split(/\s+/);
  return { duration: parseDuration(first), reason: others.join(' ').trim() };
}

function register(bot) {
  const restrict = requireAdmin('can_restrict_members');

  bot.command('ban', restrict, async (ctx) => {
    const t = await getTarget(ctx, 'ban');
    if (!t) return;
    if (await attempt(ctx, () => actions.ban(ctx.api, ctx.chat.id, t.user.id))) {
      await say(ctx, withReason(`Banned ${mention(t.user)}.`, t.rest));
    }
  });

  bot.command('tban', restrict, async (ctx) => {
    const t = await getTarget(ctx, 'ban');
    if (!t) return;
    const { duration, reason } = splitDuration(t.rest);
    if (!duration) return say(ctx, 'Usage: <code>/tban &lt;time&gt; [reason]</code> — time like 30m, 6h, 2d, 1w.');
    if (await attempt(ctx, () => actions.ban(ctx.api, ctx.chat.id, t.user.id, duration))) {
      await say(ctx, withReason(`Banned ${mention(t.user)} for ${formatDuration(duration)}.`, reason));
    }
  });

  bot.command('unban', restrict, async (ctx) => {
    const t = await getTarget(ctx, 'unban', { allowAdmins: true });
    if (!t) return;
    if (await attempt(ctx, () => ctx.api.unbanChatMember(ctx.chat.id, t.user.id, { only_if_banned: true }))) {
      await say(ctx, `Unbanned ${mention(t.user)}. They can join again.`);
    }
  });

  bot.command('kick', restrict, async (ctx) => {
    const t = await getTarget(ctx, 'kick');
    if (!t) return;
    if (await attempt(ctx, () => actions.kick(ctx.api, ctx.chat.id, t.user.id))) {
      await say(ctx, withReason(`Kicked ${mention(t.user)}.`, t.rest));
    }
  });

  bot.command('mute', restrict, async (ctx) => {
    const t = await getTarget(ctx, 'mute');
    if (!t) return;
    if (await attempt(ctx, () => actions.mute(ctx.api, ctx.chat.id, t.user.id))) {
      await say(ctx, withReason(`Muted ${mention(t.user)}.`, t.rest));
    }
  });

  bot.command('tmute', restrict, async (ctx) => {
    const t = await getTarget(ctx, 'mute');
    if (!t) return;
    const { duration, reason } = splitDuration(t.rest);
    if (!duration) return say(ctx, 'Usage: <code>/tmute &lt;time&gt; [reason]</code> — time like 30m, 6h, 2d, 1w.');
    if (await attempt(ctx, () => actions.mute(ctx.api, ctx.chat.id, t.user.id, duration))) {
      await say(ctx, withReason(`Muted ${mention(t.user)} for ${formatDuration(duration)}.`, reason));
    }
  });

  bot.command('unmute', restrict, async (ctx) => {
    const t = await getTarget(ctx, 'unmute', { allowAdmins: true });
    if (!t) return;
    if (await attempt(ctx, () => actions.unmute(ctx.api, ctx.chat.id, t.user.id))) {
      await say(ctx, `Unmuted ${mention(t.user)}.`);
    }
  });

  // ---------- message deletion ----------

  bot.command('purge', requireAdmin('can_delete_messages'), async (ctx) => {
    const reply = ctx.msg.reply_to_message;
    if (!reply || reply.forum_topic_created) return say(ctx, 'Reply to the message you want to start purging from.');

    const ids = [];
    for (let id = reply.message_id; id <= ctx.msg.message_id; id++) ids.push(id);

    let failed = false;
    for (let i = 0; i < ids.length; i += 100) {
      try {
        await ctx.api.deleteMessages(ctx.chat.id, ids.slice(i, i + 100));
      } catch {
        failed = true;
      }
    }

    const note = await say(ctx, failed
      ? 'Purge finished, but some messages could not be deleted (Telegram only allows deleting messages under 48h old).'
      : `Purge complete — up to ${ids.length} message(s) removed.`);
    setTimeout(() => ctx.api.deleteMessage(ctx.chat.id, note.message_id).catch(() => {}), 5000);
  });

  bot.command('del', requireAdmin('can_delete_messages'), async (ctx) => {
    const reply = ctx.msg.reply_to_message;
    if (!reply || reply.forum_topic_created) return say(ctx, 'Reply to the message you want to delete.');
    await ctx.api.deleteMessages(ctx.chat.id, [reply.message_id, ctx.msg.message_id]).catch(() => {});
  });

  // ---------- warnings ----------

  bot.command('warn', restrict, async (ctx) => {
    const t = await getTarget(ctx, 'warn');
    if (!t) return;
    try {
      const { text, reply_markup } = await actions.warnUser(ctx.api, ctx.chat.id, t.user, t.rest, ctx.from.id);
      await say(ctx, text, reply_markup ? { reply_markup } : {});
    } catch (err) {
      await say(ctx, `Warn saved, but the punishment failed: ${escapeHtml(err.description ?? err.message)}`);
    }
  });

  bot.command('resetwarn', requireAdmin('can_restrict_members', { botPerm: null }), async (ctx) => {
    const t = await getTarget(ctx, 'reset warnings for', { allowAdmins: true });
    if (!t) return;
    const removed = actions.resetWarns(ctx.chat.id, t.user.id);
    await say(ctx, removed ? `Reset ${removed} warning(s) for ${mention(t.user)}.` : `${mention(t.user)} has no warnings.`);
  });

  bot.command('warns', groupOnly, async (ctx) => {
    const { user: target } = await resolveTarget(ctx);
    const user = target ?? ctx.from;
    const warns = actions.listWarns(ctx.chat.id, user.id);
    const limit = getSetting(ctx.chat.id, 'warn_limit');
    if (!warns.length) return say(ctx, `${mention(user)} has no warnings.`);
    const reasons = warns.map((w, i) => `${i + 1}. ${w.reason ? escapeHtml(w.reason) : '<i>no reason</i>'}`);
    await say(ctx, `${mention(user)} has ${warns.length}/${limit} warnings:\n${reasons.join('\n')}`);
  });

  bot.command('setwarnlimit', requireAdmin('can_change_info', { botPerm: null }), async (ctx) => {
    const n = Number.parseInt(ctx.match, 10);
    if (!Number.isInteger(n) || n < 1 || n > 100) {
      return say(ctx, `Current warn limit: <b>${getSetting(ctx.chat.id, 'warn_limit')}</b>. Usage: <code>/setwarnlimit &lt;1-100&gt;</code>`);
    }
    setSetting(ctx.chat.id, 'warn_limit', n);
    await say(ctx, `Warn limit set to <b>${n}</b>.`);
  });

  bot.command('setwarnmode', requireAdmin('can_change_info', { botPerm: null }), async (ctx) => {
    if (!ctx.match.trim()) {
      return say(ctx, `Current warn mode: <b>${describeAction(getSetting(ctx.chat.id, 'warn_mode'))}</b>.\nUsage: <code>/setwarnmode ban|kick|mute|tban &lt;time&gt;|tmute &lt;time&gt;</code>`);
    }
    const mode = parseActionArgs(ctx.match, ['ban', 'kick', 'mute', 'tban', 'tmute']);
    if (mode.error) return say(ctx, mode.error);
    setSetting(ctx.chat.id, 'warn_mode', mode);
    await say(ctx, `Users reaching the warn limit will now be <b>${actions.actionVerb(mode)}</b>.`);
  });

  bot.callbackQuery(/^unwarn:(\d+)$/, async (ctx) => {
    const member = await getChatAdmin(ctx, ctx.from.id);
    if (!hasPerm(member, 'can_restrict_members')) {
      return ctx.answerCallbackQuery({ text: 'Only admins who can ban users can remove warns.', show_alert: true });
    }
    const userId = Number(ctx.match[1]);
    const removed = actions.removeLastWarn(ctx.chat.id, userId);
    await ctx.answerCallbackQuery({ text: removed ? 'Warn removed.' : 'No warns to remove.' });
    if (removed) {
      await ctx.editMessageText(`Warn removed by ${mention(ctx.from)}.`, { parse_mode: 'HTML' }).catch(() => {});
    }
  });
}

module.exports = { register };
