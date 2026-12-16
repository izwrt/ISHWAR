// Command categories used by /cleancommand. Anything not listed here counts as "other".
const ADMIN_COMMANDS = new Set([
  'promote', 'demote', 'adminerror', 'admincache',
  'ban', 'tban', 'unban', 'kick', 'mute', 'tmute', 'unmute', 'purge', 'del',
  'warn', 'resetwarn', 'setwarnlimit', 'setwarnmode',
  'welcome', 'setwelcome', 'resetwelcome', 'cleanwelcome', 'captcha', 'captchamode', 'captchakick', 'captchakicktime',
  'setrules', 'clearrules', 'save', 'clear', 'filter', 'stop',
  'lock', 'unlock', 'addblocklist', 'rmblocklist', 'blocklistmode', 'setflood', 'setfloodmode', 'antiraid', 'autoantiraid',
  'antiporn', 'blocksticker', 'unblocksticker', 'englishonly',
  'cleancommand', 'keepcommand', 'cleanservice', 'pin', 'unpin', 'export', 'import', 'reset',
  'remindtime',
]);

const USER_COMMANDS = new Set([
  'start', 'help', 'adminlist', 'warns', 'rules', 'get', 'notes', 'saved', 'filters', 'locks', 'blocklist', 'flood', 'blockedstickers',
  'id', 'info', 'invites', 'leaderboard', 'alerts', 'ask',
]);

// Shown in Telegram's "/" menu.
const MENU_COMMANDS = [
  { command: 'help', description: 'How to use ISHWAR' },
  { command: 'rules', description: 'Show the group rules' },
  { command: 'notes', description: 'List saved notes' },
  { command: 'warns', description: 'Check warnings' },
  { command: 'invites', description: 'Your invite count & giveaway eligibility' },
  { command: 'leaderboard', description: 'Top inviters' },
  { command: 'alerts', description: 'Turn DM mention alerts on/off' },
  { command: 'ask', description: 'Ask the AI a question' },
  { command: 'id', description: 'Show chat/user IDs' },
  { command: 'info', description: 'Show user info' },
];

function commandCategory(name) {
  if (ADMIN_COMMANDS.has(name)) return 'admin';
  if (USER_COMMANDS.has(name)) return 'user';
  return 'other';
}

module.exports = { ADMIN_COMMANDS, USER_COMMANDS, MENU_COMMANDS, commandCategory };
