const { db, getUser } = require('../db');
const { say, mention, escapeHtml } = require('../helpers/format');
const { groupOnly, resolveTarget } = require('../helpers/permissions');

const GIVEAWAY_GOAL = 2;

const stmt = {
  // The first person to add a user keeps the credit; re-adds only reactivate it.
  add: db.prepare(`
    INSERT INTO invites (chat_id, inviter_id, invitee_id, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (chat_id, invitee_id) DO UPDATE SET left_chat = 0
  `),
  rejoin: db.prepare('UPDATE invites SET left_chat = 0 WHERE chat_id = ? AND invitee_id = ?'),
  left: db.prepare('UPDATE invites SET left_chat = 1 WHERE chat_id = ? AND invitee_id = ?'),
  count: db.prepare('SELECT COUNT(*) AS n FROM invites WHERE chat_id = ? AND inviter_id = ? AND left_chat = 0'),
  countLeft: db.prepare('SELECT COUNT(*) AS n FROM invites WHERE chat_id = ? AND inviter_id = ? AND left_chat = 1'),
  top: db.prepare(`
    SELECT inviter_id, COUNT(*) AS n FROM invites
    WHERE chat_id = ? AND left_chat = 0
    GROUP BY inviter_id ORDER BY n DESC, MIN(created_at) ASC LIMIT 10
  `),
};

function inviteCount(chatId, userId) {
  return stmt.count.get(chatId, userId).n;
}

function pre(bot) {
  bot.on('message:new_chat_members', async (ctx, next) => {
    const inviter = ctx.from;
    if (inviter && !inviter.is_bot) {
      for (const member of ctx.msg.new_chat_members) {
        if (member.is_bot) continue;
        if (member.id === inviter.id) stmt.rejoin.run(ctx.chat.id, member.id);
        else stmt.add.run(ctx.chat.id, inviter.id, member.id, Date.now());
      }
    }
    await next();
  });

  bot.on('message:left_chat_member', async (ctx, next) => {
    stmt.left.run(ctx.chat.id, ctx.msg.left_chat_member.id);
    await next();
  });
}

function register(bot) {
  bot.command('invites', groupOnly, async (ctx) => {
    const { user: target } = await resolveTarget(ctx);
    const user = target ?? ctx.from;
    const count = inviteCount(ctx.chat.id, user.id);
    const left = stmt.countLeft.get(ctx.chat.id, user.id).n;

    const lines = [`${mention(user)} has added <b>${count}</b> member${count === 1 ? '' : 's'} who are still here.`];
    if (left) lines.push(`<i>(${left} added member${left === 1 ? '' : 's'} left and don't count.)</i>`);
    lines.push(count >= GIVEAWAY_GOAL
      ? `✅ Eligible for the ${GIVEAWAY_GOAL}-member giveaway!`
      : `❌ Not eligible yet — add <b>${GIVEAWAY_GOAL - count}</b> more real member${GIVEAWAY_GOAL - count === 1 ? '' : 's'} to qualify for the ${GIVEAWAY_GOAL}-member giveaway.`);
    return say(ctx, lines.join('\n'));
  });

  bot.command('leaderboard', groupOnly, async (ctx) => {
    const rows = stmt.top.all(ctx.chat.id);
    if (!rows.length) return say(ctx, 'Nobody has added any members yet. Add friends via <b>Add Members</b> to get on the board!');
    const medals = ['🥇', '🥈', '🥉'];
    const lines = rows.map((r, i) => {
      const u = getUser(r.inviter_id);
      const name = escapeHtml(u?.first_name ?? String(r.inviter_id));
      const badge = r.n >= GIVEAWAY_GOAL ? ' ✅' : '';
      return `${medals[i] ?? `${i + 1}.`} ${name} — <b>${r.n}</b>${badge}`;
    });
    return say(ctx, `<b>🏆 Invite leaderboard — ${escapeHtml(ctx.chat.title)}</b>\n\n${lines.join('\n')}\n\n✅ = eligible for the ${GIVEAWAY_GOAL}-member giveaway`);
  });
}

module.exports = { pre, register, inviteCount };
