const { getSetting, getUser, getUserByUsername } = require('../db');
const { say } = require('./format');

const PERM_LABELS = {
  can_change_info: 'Change Group Info',
  can_delete_messages: 'Delete Messages',
  can_restrict_members: 'Ban Users',
  can_pin_messages: 'Pin Messages',
  can_promote_members: 'Add New Admins',
  can_invite_users: 'Invite Users',
};

const ADMIN_CACHE_TTL = 10 * 60 * 1000;
const adminCache = new Map(); // chatId -> { at, admins: Map<userId, ChatMember> } | { pending: Promise }

// ---------- argument parsing ----------

function parseToggle(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (['on', 'yes', 'true', 'enable', 'enabled', '1'].includes(v)) return true;
  if (['off', 'no', 'false', 'disable', 'disabled', '0'].includes(v)) return false;
  return null;
}

const UNIT_SECONDS = { m: 60, h: 3600, d: 86400, w: 604800 };

function parseDuration(value) {
  const match = /^(\d+)\s*([mhdw])$/i.exec(String(value ?? '').trim());
  if (!match) return null;
  const seconds = Number(match[1]) * UNIT_SECONDS[match[2].toLowerCase()];
  return seconds > 0 ? seconds : null;
}

function formatDuration(seconds) {
  if (!seconds) return 'forever';
  const parts = [];
  let left = seconds;
  for (const [unit, size] of [['w', 604800], ['d', 86400], ['h', 3600], ['m', 60]]) {
    if (left >= size) {
      parts.push(`${Math.floor(left / size)}${unit}`);
      left %= size;
    }
  }
  return parts.join(' ') || `${seconds}s`;
}

// Parses "<action> [duration]" such as "tban 3d". Returns { action, duration } or { error }.
function parseActionArgs(text, allowed) {
  const [action, durationArg] = String(text ?? '').trim().toLowerCase().split(/\s+/);
  if (!action || !allowed.includes(action)) {
    return { error: `Valid modes: ${allowed.map((a) => `<code>${a}</code>`).join(', ')}` };
  }
  if (action === 'tban' || action === 'tmute') {
    const duration = parseDuration(durationArg);
    if (!duration) return { error: `<code>${action}</code> needs a duration, e.g. <code>${action} 3h</code> (m/h/d/w).` };
    return { action, duration };
  }
  return { action, duration: null };
}

function describeAction({ action, duration }) {
  return duration ? `${action} ${formatDuration(duration)}` : action;
}

// ---------- admin cache ----------

async function getAdmins(api, chatId, force = false) {
  const cached = adminCache.get(chatId);
  if (!force && cached) {
    if (cached.pending) return cached.pending;
    if (Date.now() - cached.at < ADMIN_CACHE_TTL) return cached.admins;
  }
  const pending = api
    .getChatAdministrators(chatId)
    .then((list) => {
      const admins = new Map(list.map((m) => [m.user.id, m]));
      adminCache.set(chatId, { at: Date.now(), admins });
      return admins;
    })
    .catch((err) => {
      adminCache.delete(chatId);
      throw err;
    });
  adminCache.set(chatId, { pending });
  return pending;
}

function invalidateAdmins(chatId) {
  adminCache.delete(chatId);
}

async function getChatAdmin(ctx, userId, chatId = ctx.chat.id) {
  try {
    const admins = await getAdmins(ctx.api, chatId);
    return admins.get(userId) ?? null;
  } catch {
    return null;
  }
}

function hasPerm(member, perm) {
  if (!member) return false;
  if (member.status === 'creator') return true;
  if (member.status !== 'administrator') return false;
  return perm ? Boolean(member[perm]) : true;
}

async function isAdmin(ctx, userId, chatId = ctx.chat.id) {
  return hasPerm(await getChatAdmin(ctx, userId, chatId), null);
}

// True when the current message comes from an admin, an anonymous admin, or the linked channel.
async function isSenderPrivileged(ctx) {
  const msg = ctx.msg;
  if (!msg || !ctx.chat) return false;
  if (msg.sender_chat && (msg.sender_chat.id === ctx.chat.id || msg.is_automatic_forward)) return true;
  if (!ctx.from) return false;
  return isAdmin(ctx, ctx.from.id);
}

async function botHasPerm(ctx, perm, chatId = ctx.chat.id) {
  return hasPerm(await getChatAdmin(ctx, ctx.me.id, chatId), perm);
}

// Middleware guard: sender must be an admin holding `perm` (or the creator), and the bot must hold `botPerm`.
function requireAdmin(perm = null, { creatorOnly = false, botPerm = perm } = {}) {
  return async (ctx, next) => {
    if (!ctx.chat || ctx.chat.type === 'private') {
      await say(ctx, 'This command only works in groups.');
      return;
    }
    if (ctx.msg?.sender_chat?.id === ctx.chat.id) {
      await say(ctx, 'You are an anonymous admin. Turn off <b>Remain Anonymous</b> to use admin commands.');
      return;
    }
    const member = await getChatAdmin(ctx, ctx.from.id);
    const allowed = creatorOnly ? member?.status === 'creator' : hasPerm(member, perm);
    if (!allowed) {
      if (getSetting(ctx.chat.id, 'adminerror')) {
        let text = 'You need to be an admin to do this.';
        if (creatorOnly) text = 'Only the group creator can do this.';
        else if (member && perm) text = `You need the <b>${PERM_LABELS[perm] ?? perm}</b> permission to do this.`;
        await say(ctx, text);
      }
      return;
    }
    if (botPerm && !(await botHasPerm(ctx, botPerm))) {
      await say(ctx, `I need to be an admin with the <b>${PERM_LABELS[botPerm] ?? botPerm}</b> permission to do this.`);
      return;
    }
    await next();
  };
}

async function groupOnly(ctx, next) {
  if (!ctx.chat || ctx.chat.type === 'private') {
    await say(ctx, 'This command only works in groups.');
    return;
  }
  await next();
}

// ---------- target resolution ----------

async function lookupUser(ctx, userId) {
  try {
    const member = await ctx.getChatMember(userId);
    return member.user;
  } catch {
    const row = getUser(userId);
    return { id: userId, first_name: row?.first_name ?? String(userId), username: row?.username ?? undefined };
  }
}

// Finds the user a command targets: a replied-to message, a text mention, @username, or numeric ID.
// Returns { user, rest, error } where `rest` is the remaining argument text.
async function resolveTarget(ctx) {
  const msg = ctx.msg;
  const args = (typeof ctx.match === 'string' ? ctx.match : '').trim();
  const reply = msg?.reply_to_message;

  if (reply && !reply.forum_topic_created) {
    if (reply.sender_chat || !reply.from) {
      return { user: null, rest: args, error: 'That message was sent by a channel or anonymous admin.' };
    }
    return { user: reply.from, rest: args };
  }

  if (!args) return { user: null, rest: '' };

  const textMention = (msg.entities ?? []).find((e) => e.type === 'text_mention');
  if (textMention) {
    return { user: textMention.user, rest: msg.text.slice(textMention.offset + textMention.length).trim() };
  }

  const first = args.split(/\s+/)[0];
  const rest = args.slice(first.length).trim();

  if (/^\d{4,}$/.test(first)) {
    return { user: await lookupUser(ctx, Number(first)), rest };
  }
  if (/^@\w{4,}$/.test(first)) {
    const row = getUserByUsername(first);
    if (!row) {
      return { user: null, rest, error: `I haven't seen ${first} yet. Reply to one of their messages or use their user ID.` };
    }
    return { user: await lookupUser(ctx, row.user_id), rest };
  }
  return { user: null, rest: args };
}

module.exports = {
  PERM_LABELS,
  parseToggle,
  parseDuration,
  formatDuration,
  parseActionArgs,
  describeAction,
  getAdmins,
  invalidateAdmins,
  getChatAdmin,
  hasPerm,
  isAdmin,
  isSenderPrivileged,
  botHasPerm,
  requireAdmin,
  groupOnly,
  resolveTarget,
};
