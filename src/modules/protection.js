const { db, getSetting, setSetting } = require('../db');
const { say, mention, escapeHtml, containsWord } = require('../helpers/format');
const {
  requireAdmin,
  groupOnly,
  parseToggle,
  parseActionArgs,
  describeAction,
  formatDuration,
  isAdmin,
  isSenderPrivileged,
  botHasPerm,
} = require('../helpers/permissions');
const { applyAction, actionVerb, warnUser } = require('../helpers/actions');

const LOCK_TYPES = ['url', 'invitelink', 'forward', 'sticker', 'media', 'all'];
const MEDIA_FIELDS = ['photo', 'video', 'document', 'audio', 'voice', 'animation', 'video_note'];
const CONTENT_FIELDS = ['text', 'caption', 'sticker', 'poll', 'dice', 'location', 'contact', 'venue', 'game', 'story', ...MEDIA_FIELDS];
const INVITE_RE = /(?:t\.me|telegram\.(?:me|dog))\/(?:joinchat\/|\+|addlist\/)[\w-]+|tg:\/\/join\?invite=/i;

const RAID_WINDOW = 60 * 1000;
const AUTO_RAID_DURATION = 6 * 60 * 60 * 1000;
const RAID_BAN_SECONDS = 60 * 60;
const FLOOD_WINDOW = 60 * 1000;

const joinTimes = new Map(); // chatId -> timestamps of recent human joins
const floodState = new Map(); // chatId -> { userId, count, last }

const stmt = {
  addWord: db.prepare('INSERT OR IGNORE INTO blocklist (chat_id, word) VALUES (?, ?)'),
  removeWord: db.prepare('DELETE FROM blocklist WHERE chat_id = ? AND word = ?'),
  listWords: db.prepare('SELECT word FROM blocklist WHERE chat_id = ? ORDER BY word'),
};

function raidActive(chatId) {
  return getSetting(chatId, 'antiraid') || (getSetting(chatId, 'antiraid_until') ?? 0) > Date.now();
}

function entityUrls(msg) {
  const entities = msg.entities ?? msg.caption_entities ?? [];
  const text = msg.text ?? msg.caption ?? '';
  return entities
    .filter((e) => e.type === 'url' || e.type === 'text_link')
    .map((e) => (e.type === 'text_link' ? e.url : text.slice(e.offset, e.offset + e.length)));
}

// Returns the name of the lock a message violates, or null.
function lockViolation(msg, locks) {
  if (locks.includes('all')) return 'all';
  const urls = entityUrls(msg);
  if (locks.includes('invitelink') && (INVITE_RE.test(msg.text ?? msg.caption ?? '') || urls.some((u) => INVITE_RE.test(u)))) return 'invitelink';
  if (locks.includes('url') && urls.length) return 'url';
  if (locks.includes('forward') && msg.forward_origin) return 'forward';
  if (locks.includes('sticker') && msg.sticker) return 'sticker';
  if (locks.includes('media') && MEDIA_FIELDS.some((f) => msg[f])) return 'media';
  return null;
}

// Applies a { action, duration } punishment for a protection hit and announces it.
async function punish(ctx, mode, why) {
  const chatId = ctx.chat.id;
  const user = ctx.from;
  if (mode.action === 'delete') return;
  try {
    if (mode.action === 'warn') {
      const { text, reply_markup } = await warnUser(ctx.api, chatId, user, why, ctx.me.id);
      await say(ctx, text, reply_markup ? { reply_markup } : {});
      return;
    }
    await applyAction(ctx.api, chatId, user.id, mode);
    await say(ctx, `${mention(user)} has been <b>${actionVerb(mode)}</b> — ${escapeHtml(why)}.`);
  } catch (err) {
    console.warn(`[protection] ${mode.action} failed in ${chatId}: ${err.description ?? err.message}`);
  }
}

function pre(bot) {
  // Anti-raid: runs before greetings/invites so raiders are never welcomed or counted.
  bot.on('message:new_chat_members', async (ctx, next) => {
    const chatId = ctx.chat.id;
    const humans = ctx.msg.new_chat_members.filter((m) => !m.is_bot);
    if (!humans.length) return next();

    const threshold = getSetting(chatId, 'autoantiraid');
    if (threshold > 0 && !raidActive(chatId)) {
      const now = Date.now();
      const recent = (joinTimes.get(chatId) ?? []).filter((t) => now - t < RAID_WINDOW);
      for (let i = 0; i < humans.length; i++) recent.push(now);
      joinTimes.set(chatId, recent);
      if (recent.length > threshold) {
        joinTimes.delete(chatId);
        setSetting(chatId, 'antiraid_until', now + AUTO_RAID_DURATION);
        await say(ctx, `🚨 <b>Raid detected</b> — ${recent.length} joins in the last minute. Anti-raid is on for ${formatDuration(AUTO_RAID_DURATION / 1000)}: new members will be banned for ${formatDuration(RAID_BAN_SECONDS)}. Use <code>/antiraid off</code> to stop it early.`);
      }
    }

    if (!raidActive(chatId) || !(await botHasPerm(ctx, 'can_restrict_members'))) return next();

    const addedByAdmin = ctx.from && !humans.some((m) => m.id === ctx.from.id) && (await isAdmin(ctx, ctx.from.id));
    if (addedByAdmin) return next();

    for (const member of humans) {
      await ctx.api.banChatMember(chatId, member.id, { until_date: Math.floor(Date.now() / 1000) + RAID_BAN_SECONDS }).catch(() => {});
    }
  });

  // Locks, blocklist and antiflood for regular (non-admin) messages.
  bot.chatType(['group', 'supergroup']).on('message', async (ctx, next) => {
    const msg = ctx.msg;
    if (!CONTENT_FIELDS.some((f) => msg[f] !== undefined)) return next();

    const chatId = ctx.chat.id;
    if (await isSenderPrivileged(ctx)) {
      floodState.delete(chatId);
      return next();
    }

    const deleteMsg = () => ctx.deleteMessage().catch(() => {});

    if (lockViolation(msg, getSetting(chatId, 'locks'))) {
      await deleteMsg();
      return;
    }

    const text = msg.text ?? msg.caption ?? '';
    if (text) {
      const word = stmt.listWords.all(chatId).map((r) => r.word).find((w) => containsWord(text, w));
      if (word) {
        await deleteMsg();
        await punish(ctx, getSetting(chatId, 'blocklist_mode'), `used a blocklisted word`);
        return;
      }
    }

    const limit = getSetting(chatId, 'flood_limit');
    if (limit > 0 && ctx.from) {
      const now = Date.now();
      const state = floodState.get(chatId);
      if (state && state.userId === ctx.from.id && now - state.last < FLOOD_WINDOW) {
        state.count += 1;
        state.last = now;
      } else {
        floodState.set(chatId, { userId: ctx.from.id, count: 1, last: now });
      }
      if (floodState.get(chatId).count > limit) {
        floodState.delete(chatId);
        await punish(ctx, getSetting(chatId, 'flood_mode'), `flooding the chat`);
        return;
      }
    }

    return next();
  });
}

function register(bot) {
  const settingsAdmin = requireAdmin('can_change_info', { botPerm: null });
  const lockAdmin = requireAdmin('can_change_info', { botPerm: 'can_delete_messages' });

  // ---------- locks ----------

  const parseLockTypes = (text) => text.toLowerCase().split(/[\s,]+/).filter(Boolean);

  bot.command('lock', lockAdmin, async (ctx) => {
    const types = parseLockTypes(ctx.match);
    const invalid = types.filter((t) => !LOCK_TYPES.includes(t));
    if (!types.length || invalid.length) {
      return say(ctx, `Usage: <code>/lock &lt;type&gt;</code>\nTypes: ${LOCK_TYPES.map((t) => `<code>${t}</code>`).join(', ')}`);
    }
    const locks = new Set(getSetting(ctx.chat.id, 'locks'));
    types.forEach((t) => locks.add(t));
    setSetting(ctx.chat.id, 'locks', [...locks]);
    return say(ctx, `Locked: <b>${types.join(', ')}</b>. Messages of this type from non-admins will be deleted.`);
  });

  bot.command('unlock', settingsAdmin, async (ctx) => {
    const types = parseLockTypes(ctx.match);
    if (!types.length) return say(ctx, 'Usage: <code>/unlock &lt;type&gt;</code>');
    const remove = types.includes('all') ? LOCK_TYPES : types;
    const locks = getSetting(ctx.chat.id, 'locks').filter((t) => !remove.includes(t));
    setSetting(ctx.chat.id, 'locks', locks);
    return say(ctx, `Unlocked: <b>${types.join(', ')}</b>.`);
  });

  bot.command('locks', groupOnly, async (ctx) => {
    const locks = getSetting(ctx.chat.id, 'locks');
    const lines = LOCK_TYPES.map((t) => `${locks.includes(t) ? '🔒' : '🔓'} ${t}`);
    return say(ctx, `<b>Locks in ${escapeHtml(ctx.chat.title)}:</b>\n${lines.join('\n')}`);
  });

  // ---------- blocklist ----------

  bot.command('addblocklist', lockAdmin, async (ctx) => {
    const words = ctx.match.split('\n').map((w) => w.trim().toLowerCase()).filter(Boolean);
    if (!words.length) return say(ctx, 'Usage: <code>/addblocklist &lt;word or phrase&gt;</code> (one per line to add several).');
    words.forEach((w) => stmt.addWord.run(ctx.chat.id, w.slice(0, 100)));
    return say(ctx, `Added ${words.length} blocklist entr${words.length === 1 ? 'y' : 'ies'}: ${words.map((w) => `<code>${escapeHtml(w)}</code>`).join(', ')}`);
  });

  bot.command('rmblocklist', settingsAdmin, async (ctx) => {
    const words = ctx.match.split('\n').map((w) => w.trim().toLowerCase()).filter(Boolean);
    if (!words.length) return say(ctx, 'Usage: <code>/rmblocklist &lt;word or phrase&gt;</code>');
    const removed = words.filter((w) => stmt.removeWord.run(ctx.chat.id, w).changes);
    return say(ctx, removed.length
      ? `Removed from blocklist: ${removed.map((w) => `<code>${escapeHtml(w)}</code>`).join(', ')}`
      : 'None of those were in the blocklist.');
  });

  bot.command('blocklist', groupOnly, async (ctx) => {
    const words = stmt.listWords.all(ctx.chat.id).map((r) => r.word);
    const mode = describeAction(getSetting(ctx.chat.id, 'blocklist_mode'));
    if (!words.length) return say(ctx, `The blocklist is empty. Mode: <b>${mode}</b>.`);
    return say(ctx, `<b>Blocklist</b> (mode: ${mode}):\n${words.map((w) => `• <code>${escapeHtml(w)}</code>`).join('\n')}`);
  });

  bot.command('blocklistmode', settingsAdmin, async (ctx) => {
    if (!ctx.match.trim()) {
      return say(ctx, `Blocklist mode: <b>${describeAction(getSetting(ctx.chat.id, 'blocklist_mode'))}</b>.\nUsage: <code>/blocklistmode delete|warn|mute|tmute &lt;time&gt;|ban|tban &lt;time&gt;</code>`);
    }
    const mode = parseActionArgs(ctx.match, ['delete', 'warn', 'mute', 'tmute', 'ban', 'tban']);
    if (mode.error) return say(ctx, mode.error);
    setSetting(ctx.chat.id, 'blocklist_mode', mode);
    return say(ctx, `Blocklist mode set to <b>${describeAction(mode)}</b>. The offending message is always deleted.`);
  });

  // ---------- antiflood ----------

  bot.command('setflood', settingsAdmin, async (ctx) => {
    const arg = ctx.match.trim().toLowerCase();
    const off = parseToggle(arg) === false;
    const n = off ? 0 : Number.parseInt(arg, 10);
    if (!off && (!Number.isInteger(n) || n < 2 || n > 100)) {
      return say(ctx, 'Usage: <code>/setflood &lt;2-100&gt;</code> or <code>/setflood off</code> — max consecutive messages from one user.');
    }
    setSetting(ctx.chat.id, 'flood_limit', n);
    return say(ctx, n ? `Antiflood set to <b>${n}</b> consecutive messages.` : 'Antiflood disabled.');
  });

  bot.command('setfloodmode', settingsAdmin, async (ctx) => {
    if (!ctx.match.trim()) {
      return say(ctx, `Flood mode: <b>${describeAction(getSetting(ctx.chat.id, 'flood_mode'))}</b>.\nUsage: <code>/setfloodmode mute|tmute &lt;time&gt;|ban|tban &lt;time&gt;|kick</code>`);
    }
    const mode = parseActionArgs(ctx.match, ['mute', 'tmute', 'ban', 'tban', 'kick']);
    if (mode.error) return say(ctx, mode.error);
    setSetting(ctx.chat.id, 'flood_mode', mode);
    return say(ctx, `Flooders will now be <b>${actionVerb(mode)}</b>.`);
  });

  bot.command('flood', groupOnly, async (ctx) => {
    const limit = getSetting(ctx.chat.id, 'flood_limit');
    if (!limit) return say(ctx, 'Antiflood is off.');
    return say(ctx, `Antiflood: <b>${limit}</b> consecutive messages → <b>${describeAction(getSetting(ctx.chat.id, 'flood_mode'))}</b>.`);
  });

  // ---------- antiraid ----------

  bot.command('antiraid', requireAdmin('can_change_info', { botPerm: 'can_restrict_members' }), async (ctx) => {
    const value = parseToggle(ctx.match);
    if (value === null) {
      const until = getSetting(ctx.chat.id, 'antiraid_until') ?? 0;
      let status = getSetting(ctx.chat.id, 'antiraid') ? 'on' : 'off';
      if (status === 'off' && until > Date.now()) status = `on (auto, ${formatDuration(Math.ceil((until - Date.now()) / 60000) * 60)} left)`;
      return say(ctx, `Anti-raid is <b>${status}</b>. Usage: <code>/antiraid on|off</code>`);
    }
    setSetting(ctx.chat.id, 'antiraid', value);
    if (!value) setSetting(ctx.chat.id, 'antiraid_until', 0);
    return say(ctx, value
      ? `🚨 Anti-raid <b>on</b>. Everyone who joins will be banned for ${formatDuration(RAID_BAN_SECONDS)} until you turn it off.`
      : 'Anti-raid <b>off</b>. New members can join normally.');
  });

  bot.command('autoantiraid', settingsAdmin, async (ctx) => {
    const arg = ctx.match.trim().toLowerCase();
    const off = parseToggle(arg) === false;
    const n = off ? 0 : Number.parseInt(arg, 10);
    if (!off && (!Number.isInteger(n) || n < 2 || n > 1000)) {
      const current = getSetting(ctx.chat.id, 'autoantiraid');
      return say(ctx, `Auto anti-raid is <b>${current ? `on (more than ${current} joins/min)` : 'off'}</b>.\nUsage: <code>/autoantiraid &lt;count&gt;</code> or <code>/autoantiraid off</code>`);
    }
    setSetting(ctx.chat.id, 'autoantiraid', n);
    return say(ctx, n
      ? `Auto anti-raid enabled: if more than <b>${n}</b> users join within 60 seconds, anti-raid turns on for ${formatDuration(AUTO_RAID_DURATION / 1000)}.`
      : 'Auto anti-raid disabled.');
  });
}

module.exports = { pre, register, LOCK_TYPES };
