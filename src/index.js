require('dotenv').config({ quiet: true });

const { Bot, GrammyError, HttpError } = require('grammy');
const { saveUser } = require('./db');
const { MENU_COMMANDS } = require('./helpers/commands');

const utils = require('./modules/utils');
const reminders = require('./modules/reminders');
const admin = require('./modules/admin');
const antiporn = require('./modules/antiporn');
const protection = require('./modules/protection');
const language = require('./modules/language');
const invites = require('./modules/invites');
const greetings = require('./modules/greetings');
const moderation = require('./modules/moderation');
const content = require('./modules/content');
const ai = require('./modules/ai');

if (!process.env.BOT_TOKEN) {
  console.error('BOT_TOKEN is missing. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

const bot = new Bot(process.env.BOT_TOKEN);

// Remember everyone we see so @username targets and mention alerts can be resolved to user IDs.
bot.use(async (ctx, next) => {
  try {
    if (ctx.msg?.entities?.[0]?.type === 'bot_command' && ctx.msg.entities[0].offset === 0) {
      const where = ctx.chat.type === 'private' ? 'private chat' : `"${ctx.chat.title}"`;
      console.log(`[cmd] ${ctx.msg.text.split(/\s/)[0]} from ${ctx.from?.username ? `@${ctx.from.username}` : ctx.from?.id} in ${where}`);
    }
    if (ctx.from) saveUser(ctx.from);
    for (const member of ctx.msg?.new_chat_members ?? []) saveUser(member);
    if (ctx.msg?.reply_to_message?.from) saveUser(ctx.msg.reply_to_message.from);
  } catch (err) {
    console.error('[users] save failed:', err);
  }
  await next();
});

// Order matters: `pre` hooks see every message before any command runs.
// utils wraps the chain (deletes commands/service messages afterwards), reminders tracks all activity,
// antiporn bans for porn stickers before locks can merely delete them, protection may stop the chain
// (locks/blocklist/flood/raid), language reminds non-English speakers, then join handlers count invites and greet.
const modules = [utils, reminders, admin, antiporn, protection, language, invites, greetings, moderation, content, ai];
for (const m of modules) m.pre?.(bot);
for (const m of modules) m.register?.(bot);
for (const m of modules) m.post?.(bot);

bot.catch((err) => {
  const { ctx, error } = err;
  const where = `update ${ctx.update.update_id}${ctx.chat ? ` in chat ${ctx.chat.id}` : ''}`;
  if (error instanceof GrammyError) {
    console.error(`[telegram] ${where}: ${error.description}`);
  } else if (error instanceof HttpError) {
    console.error(`[network] ${where}: could not reach Telegram`, error.error);
  } else {
    console.error(`[error] ${where}:`, error);
  }
});

process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason));
process.on('uncaughtException', (err) => console.error('[uncaughtException]', err));

const stop = () => bot.stop();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

bot.api.setMyCommands(MENU_COMMANDS).catch(() => {});

bot
  .start({
    allowed_updates: ['message', 'callback_query', 'chat_member', 'my_chat_member'],
    drop_pending_updates: false,
    onStart: (me) => console.log(`ISHWAR is running as @${me.username} (long polling)`),
  })
  .catch((err) => {
    if (err instanceof GrammyError && err.error_code === 401) {
      console.error('Telegram rejected BOT_TOKEN (401 Unauthorized). Check the token from @BotFather in your .env.');
    } else {
      console.error('Bot stopped unexpectedly:', err);
    }
    process.exit(1);
  });
