const { getSetting, setSetting } = require('../db');
const { say, mention, escapeHtml } = require('../helpers/format');
const {
  PERM_LABELS,
  requireAdmin,
  groupOnly,
  resolveTarget,
  getAdmins,
  getChatAdmin,
  invalidateAdmins,
  parseToggle,
} = require('../helpers/permissions');

// Rights handed out by /promote. Adding admins is deliberately never delegated.
const PROMOTE_RIGHTS = [
  'can_change_info',
  'can_delete_messages',
  'can_restrict_members',
  'can_pin_messages',
  'can_invite_users',
  'can_manage_video_chats',
  'can_manage_topics',
];

function pre(bot) {
  bot.on(['chat_member', 'my_chat_member'], async (ctx, next) => {
    invalidateAdmins(ctx.chat.id);
    await next();
  });
}

function register(bot) {
  bot.command('promote', requireAdmin('can_promote_members'), async (ctx) => {
    const { user, rest, error } = await resolveTarget(ctx);
    if (!user) return say(ctx, error ?? 'Reply to a user, or give their @username or ID, to promote them.');
    if (user.id === ctx.me.id) return say(ctx, "I can't promote myself.");

    const existing = await getChatAdmin(ctx, user.id);
    if (existing?.status === 'creator') return say(ctx, 'That user owns this group.');

    const promoter = await getChatAdmin(ctx, ctx.from.id);
    const botMember = await getChatAdmin(ctx, ctx.me.id);
    const rights = {};
    for (const right of PROMOTE_RIGHTS) {
      rights[right] = Boolean(botMember?.[right]) && (promoter.status === 'creator' || Boolean(promoter[right]));
    }

    try {
      await ctx.api.promoteChatMember(ctx.chat.id, user.id, rights);
    } catch (err) {
      return say(ctx, `Couldn't promote: ${escapeHtml(err.description ?? err.message)}`);
    }

    let titleNote = '';
    if (rest) {
      try {
        await ctx.api.setChatAdministratorCustomTitle(ctx.chat.id, user.id, rest.slice(0, 16));
        titleNote = `\nTitle: <b>${escapeHtml(rest.slice(0, 16))}</b>`;
      } catch {
        titleNote = '\n(Could not set the custom title.)';
      }
    }
    invalidateAdmins(ctx.chat.id);

    const granted = PROMOTE_RIGHTS.filter((r) => rights[r]).map((r) => PERM_LABELS[r] ?? r.replace(/^can_/, '').replace(/_/g, ' '));
    return say(ctx, `Promoted ${mention(user)}.${titleNote}\nRights: ${granted.join(', ') || 'none'}`);
  });

  bot.command('demote', requireAdmin('can_promote_members'), async (ctx) => {
    const { user, error } = await resolveTarget(ctx);
    if (!user) return say(ctx, error ?? 'Reply to a user, or give their @username or ID, to demote them.');
    if (user.id === ctx.me.id) return say(ctx, "I'm not going to demote myself.");

    const target = await getChatAdmin(ctx, user.id);
    if (!target) return say(ctx, `${mention(user)} isn't an admin.`);
    if (target.status === 'creator') return say(ctx, "The group creator can't be demoted.");

    try {
      await ctx.api.promoteChatMember(ctx.chat.id, user.id, {});
    } catch (err) {
      return say(ctx, `Couldn't demote (I can only demote admins I promoted): ${escapeHtml(err.description ?? err.message)}`);
    }
    invalidateAdmins(ctx.chat.id);
    return say(ctx, `Demoted ${mention(user)}.`);
  });

  bot.command('adminlist', groupOnly, async (ctx) => {
    const admins = [...(await getAdmins(ctx.api, ctx.chat.id)).values()];
    const creator = admins.find((m) => m.status === 'creator');
    const others = admins.filter((m) => m.status !== 'creator' && !m.is_anonymous);
    const anonymous = admins.filter((m) => m.is_anonymous).length;

    const lines = [`<b>Admins in ${escapeHtml(ctx.chat.title)}</b>`];
    if (creator && !creator.is_anonymous) lines.push(`👑 ${mention(creator.user)}${creator.custom_title ? ` — ${escapeHtml(creator.custom_title)}` : ''}`);
    for (const m of others) {
      lines.push(`• ${mention(m.user)}${m.user.is_bot ? ' 🤖' : ''}${m.custom_title ? ` — ${escapeHtml(m.custom_title)}` : ''}`);
    }
    if (anonymous) lines.push(`<i>+ ${anonymous} anonymous admin(s)</i>`);
    return say(ctx, lines.join('\n'));
  });

  bot.command('adminerror', requireAdmin('can_change_info', { botPerm: null }), async (ctx) => {
    const value = parseToggle(ctx.match);
    if (value === null) {
      const current = getSetting(ctx.chat.id, 'adminerror');
      return say(ctx, `Admin error messages are <b>${current ? 'on' : 'off'}</b>. Use <code>/adminerror on|off</code>.`);
    }
    setSetting(ctx.chat.id, 'adminerror', value);
    return say(ctx, value
      ? 'I will now tell non-admins when they try to use admin commands.'
      : 'I will now silently ignore non-admins using admin commands.');
  });

  bot.command('admincache', requireAdmin(null, { botPerm: null }), async (ctx) => {
    const admins = await getAdmins(ctx.api, ctx.chat.id, true);
    return say(ctx, `Admin cache refreshed — ${admins.size} admin(s) loaded.`);
  });
}

module.exports = { pre, register };
