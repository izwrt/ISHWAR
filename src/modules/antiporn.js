const { db, getSetting, setSetting } = require('../db');
const { say, mention, escapeHtml } = require('../helpers/format');
const { requireAdmin, groupOnly, parseToggle, isAdmin, isSenderPrivileged, botHasPerm } = require('../helpers/permissions');
const { ban } = require('../helpers/actions');
const { detectNsfwImage } = require('./ai');

const MAX_STICKER_BYTES = 512 * 1024;
const MIME_BY_EXT = { webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' };

const stmt = {
  verdict: db.prepare('SELECT nsfw FROM sticker_verdicts WHERE file_unique_id = ?'),
  saveVerdict: db.prepare('INSERT OR REPLACE INTO sticker_verdicts (file_unique_id, nsfw, set_name, checked_at) VALUES (?, ?, ?, ?)'),
  clearSetVerdicts: db.prepare('DELETE FROM sticker_verdicts WHERE set_name = ? AND nsfw = 1'),
  isSetBlocked: db.prepare('SELECT 1 FROM blocked_sticker_sets WHERE chat_id = ? AND set_name = ?'),
  blockSet: db.prepare('INSERT OR IGNORE INTO blocked_sticker_sets (chat_id, set_name, added_by, created_at) VALUES (?, ?, ?, ?)'),
  unblockSet: db.prepare('DELETE FROM blocked_sticker_sets WHERE chat_id = ? AND set_name = ?'),
  listSets: db.prepare('SELECT set_name FROM blocked_sticker_sets WHERE chat_id = ? ORDER BY created_at'),
};

const inFlight = new Map(); // file_unique_id -> Promise<boolean | null>
const recentlyBanned = new Set(); // `${chatId}:${userId}` — avoids double bans when several stickers arrive at once

function packLink(setName) {
  return `<a href="https://t.me/addstickers/${encodeURIComponent(setName)}">${escapeHtml(setName)}</a>`;
}

// Static stickers are classified from the sticker itself; animated/video ones from their thumbnail.
async function downloadStickerImage(api, sticker) {
  const fileId = !sticker.is_animated && !sticker.is_video ? sticker.file_id : sticker.thumbnail?.file_id;
  if (!fileId) return null;
  const file = await api.getFile(fileId);
  if (!file.file_path || (file.file_size ?? 0) > MAX_STICKER_BYTES) return null;
  const res = await fetch(`https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`);
  if (!res.ok) throw new Error(`sticker download failed (${res.status})`);
  const ext = file.file_path.split('.').pop().toLowerCase();
  return { base64: Buffer.from(await res.arrayBuffer()).toString('base64'), mimeType: MIME_BY_EXT[ext] ?? 'image/webp' };
}

// Returns true (porn), false (clean) or null (couldn't decide). Results are cached per sticker across all chats.
function classifySticker(api, sticker) {
  const cached = stmt.verdict.get(sticker.file_unique_id);
  if (cached) return Promise.resolve(Boolean(cached.nsfw));
  if (inFlight.has(sticker.file_unique_id)) return inFlight.get(sticker.file_unique_id);

  const job = (async () => {
    const image = await downloadStickerImage(api, sticker);
    if (!image) return null;
    const nsfw = await detectNsfwImage(image.base64, image.mimeType);
    if (nsfw !== null) stmt.saveVerdict.run(sticker.file_unique_id, nsfw ? 1 : 0, sticker.set_name ?? null, Date.now());
    return nsfw;
  })()
    .catch((err) => {
      console.warn(`[antiporn] could not classify sticker ${sticker.file_unique_id}: ${err.message}`);
      return null;
    })
    .finally(() => inFlight.delete(sticker.file_unique_id));

  inFlight.set(sticker.file_unique_id, job);
  return job;
}

async function punish(ctx, sticker, reason) {
  const chatId = ctx.chat.id;
  const user = ctx.from;
  await ctx.deleteMessage().catch(() => {});

  const key = `${chatId}:${user.id}`;
  if (recentlyBanned.has(key)) return;
  recentlyBanned.add(key);
  setTimeout(() => recentlyBanned.delete(key), 60 * 1000);

  if (!(await botHasPerm(ctx, 'can_restrict_members'))) {
    await say(ctx, `🔞 Deleted a pornographic sticker from ${mention(user)}, but I need the <b>Ban Users</b> permission to ban them.`);
    return;
  }
  try {
    await ban(ctx.api, chatId, user.id);
  } catch (err) {
    console.warn(`[antiporn] ban failed for ${user.id} in ${chatId}: ${err.description ?? err.message}`);
    return;
  }
  console.log(`[antiporn] banned ${user.id} in ${chatId} (${reason}, pack: ${sticker.set_name ?? 'none'})`);
  await say(ctx, `🔞 ${mention(user)} has been <b>banned</b> for sending a pornographic sticker.`);
}

function pre(bot) {
  // Runs before the other protections so a porn sticker always leads to a ban, even when stickers are locked.
  bot.chatType(['group', 'supergroup']).on('message:sticker', async (ctx, next) => {
    const chatId = ctx.chat.id;
    const sticker = ctx.msg.sticker;
    if (!getSetting(chatId, 'antiporn') || !ctx.from || (await isSenderPrivileged(ctx))) return next();

    if (sticker.set_name && stmt.isSetBlocked.get(chatId, sticker.set_name)) {
      return punish(ctx, sticker, 'blocked pack');
    }
    const cached = stmt.verdict.get(sticker.file_unique_id);
    if (cached?.nsfw) {
      if (sticker.set_name) stmt.blockSet.run(chatId, sticker.set_name, null, Date.now());
      return punish(ctx, sticker, 'known porn sticker');
    }
    if (cached) return next();

    // Unknown sticker: let the chat carry on and classify in the background.
    classifySticker(ctx.api, sticker)
      .then(async (nsfw) => {
        if (!nsfw) return;
        if (sticker.set_name) stmt.blockSet.run(chatId, sticker.set_name, null, Date.now());
        await punish(ctx, sticker, 'AI detection');
      })
      .catch((err) => console.error('[antiporn] background check failed:', err));
    return next();
  });
}

function register(bot) {
  const settingsAdmin = requireAdmin('can_change_info', { botPerm: null });

  bot.command('antiporn', settingsAdmin, async (ctx) => {
    const value = parseToggle(ctx.match);
    if (value === null) {
      const aiReady = process.env.AI_API_KEY && (process.env.AI_PROVIDER || '').toLowerCase() === 'gemini';
      return say(ctx, [
        `Anti-porn stickers: <b>${getSetting(ctx.chat.id, 'antiporn') ? 'on' : 'off'}</b>. Usage: <code>/antiporn on|off</code>`,
        `AI detection: <b>${aiReady ? 'active (Gemini)' : 'unavailable — needs AI_PROVIDER=gemini'}</b>. Blocked packs always work.`,
      ].join('\n'));
    }
    if (value && !(await botHasPerm(ctx, 'can_restrict_members'))) {
      return say(ctx, 'I need the <b>Ban Users</b> and <b>Delete Messages</b> permissions to ban people for porn stickers.');
    }
    setSetting(ctx.chat.id, 'antiporn', value);
    return say(ctx, value
      ? '🔞 Anti-porn is <b>on</b>. Anyone sending a pornographic sticker will be banned.'
      : 'Anti-porn is <b>off</b>.');
  });

  bot.command('blocksticker', requireAdmin('can_restrict_members'), async (ctx) => {
    const reply = ctx.msg.reply_to_message;
    const sticker = reply?.sticker;
    if (!sticker) return say(ctx, 'Reply to a pornographic sticker with /blocksticker to ban its sender and block its whole pack.');

    stmt.saveVerdict.run(sticker.file_unique_id, 1, sticker.set_name ?? null, Date.now());
    if (sticker.set_name) stmt.blockSet.run(ctx.chat.id, sticker.set_name, ctx.from.id, Date.now());
    await ctx.api.deleteMessage(ctx.chat.id, reply.message_id).catch(() => {});

    const lines = [sticker.set_name
      ? `🔞 Blocked sticker pack ${packLink(sticker.set_name)}. Anyone who sends a sticker from it will be banned.`
      : '🔞 Blocked that sticker. Anyone who sends it will be banned.'];
    const sender = reply.from;
    if (sender && !reply.sender_chat && sender.id !== ctx.me.id && !(await isAdmin(ctx, sender.id))) {
      try {
        await ban(ctx.api, ctx.chat.id, sender.id);
        lines.push(`${mention(sender)} has been <b>banned</b>.`);
      } catch (err) {
        lines.push(`Couldn't ban ${mention(sender)}: ${escapeHtml(err.description ?? err.message)}`);
      }
    }
    return say(ctx, lines.join('\n'));
  });

  bot.command('unblocksticker', settingsAdmin, async (ctx) => {
    const setName = ctx.msg.reply_to_message?.sticker?.set_name ?? ctx.match.trim().replace(/^https?:\/\/t\.me\/addstickers\//i, '');
    if (!setName) return say(ctx, 'Reply to a sticker, or give the pack name: <code>/unblocksticker &lt;pack&gt;</code>');
    const { changes } = stmt.unblockSet.run(ctx.chat.id, setName);
    stmt.clearSetVerdicts.run(setName);
    return say(ctx, changes
      ? `Unblocked sticker pack ${packLink(setName)}. Its stickers will be re-checked next time they're sent.`
      : `Pack ${packLink(setName)} wasn't blocked here (its cached AI verdicts were cleared anyway).`);
  });

  bot.command('blockedstickers', groupOnly, async (ctx) => {
    const sets = stmt.listSets.all(ctx.chat.id);
    if (!sets.length) return say(ctx, 'No sticker packs are blocked in this group.');
    return say(ctx, `<b>Blocked sticker packs:</b>\n${sets.map((s) => `• ${packLink(s.set_name)}`).join('\n')}`);
  });
}

module.exports = { pre, register };
