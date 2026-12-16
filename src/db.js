const path = require('path');
const Database = require('better-sqlite3');

const fs = require('fs');

// Hosts that wipe the app folder on redeploy need the database on their persistent disk, e.g. DB_PATH=/data/ishwar.db.
const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'ishwar.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    chat_id INTEGER NOT NULL,
    key     TEXT    NOT NULL,
    value   TEXT,
    PRIMARY KEY (chat_id, key)
  );

  CREATE TABLE IF NOT EXISTS users (
    user_id     INTEGER PRIMARY KEY,
    username    TEXT,
    username_lc TEXT,
    first_name  TEXT,
    is_bot      INTEGER NOT NULL DEFAULT 0,
    dm_started  INTEGER NOT NULL DEFAULT 0,
    dm_alerts   INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_users_username ON users (username_lc);

  CREATE TABLE IF NOT EXISTS warns (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id    INTEGER NOT NULL,
    user_id    INTEGER NOT NULL,
    reason     TEXT,
    by_id      INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_warns_chat_user ON warns (chat_id, user_id);

  CREATE TABLE IF NOT EXISTS notes (
    chat_id INTEGER NOT NULL,
    name    TEXT    NOT NULL,
    type    TEXT    NOT NULL,
    text    TEXT,
    file_id TEXT,
    PRIMARY KEY (chat_id, name)
  );

  CREATE TABLE IF NOT EXISTS filters (
    chat_id INTEGER NOT NULL,
    trigger TEXT    NOT NULL,
    type    TEXT    NOT NULL,
    text    TEXT,
    file_id TEXT,
    PRIMARY KEY (chat_id, trigger)
  );

  CREATE TABLE IF NOT EXISTS blocklist (
    chat_id INTEGER NOT NULL,
    word    TEXT    NOT NULL,
    PRIMARY KEY (chat_id, word)
  );

  CREATE TABLE IF NOT EXISTS invites (
    chat_id    INTEGER NOT NULL,
    inviter_id INTEGER NOT NULL,
    invitee_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    left_chat  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (chat_id, invitee_id)
  );
  CREATE INDEX IF NOT EXISTS idx_invites_inviter ON invites (chat_id, inviter_id);

  CREATE TABLE IF NOT EXISTS captcha_pending (
    chat_id    INTEGER NOT NULL,
    user_id    INTEGER NOT NULL,
    message_id INTEGER,
    answer     INTEGER,
    expires_at INTEGER,
    PRIMARY KEY (chat_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS reminders (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id       INTEGER NOT NULL,
    chat_title    TEXT,
    chat_username TEXT,
    message_id    INTEGER NOT NULL,
    target_id     INTEGER NOT NULL,
    from_id       INTEGER NOT NULL,
    from_name     TEXT,
    preview       TEXT,
    fire_at       INTEGER NOT NULL,
    UNIQUE (chat_id, target_id, message_id)
  );
  CREATE INDEX IF NOT EXISTS idx_reminders_fire ON reminders (fire_at);

  CREATE TABLE IF NOT EXISTS sticker_verdicts (
    file_unique_id TEXT PRIMARY KEY,
    nsfw           INTEGER NOT NULL,
    set_name       TEXT,
    checked_at     INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS language_reminders (
    language TEXT PRIMARY KEY,
    text     TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS blocked_sticker_sets (
    chat_id    INTEGER NOT NULL,
    set_name   TEXT    NOT NULL,
    added_by   INTEGER,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, set_name)
  );
`);

// Every per-chat setting with its default. Keys not listed here are rejected by /import.
const DEFAULTS = {
  adminerror: true,

  welcome: true,
  welcome_text: 'Hey {first}, welcome to {chatname}!',
  cleanwelcome: false,
  captcha: false,
  captcha_mode: 'button',
  captcha_kick: false,
  captcha_kick_time: 300,

  rules: '',

  warn_limit: 3,
  warn_mode: { action: 'ban', duration: null },

  locks: [],
  blocklist_mode: { action: 'delete', duration: null },
  flood_limit: 0,
  flood_mode: { action: 'mute', duration: null },
  antiraid: false,
  autoantiraid: 0,
  antiporn: true,
  english_only: false,

  cleancommand: [],
  cleanservice: false,

  remind_minutes: 10,
};

// Runtime state that lives in the settings table but shouldn't be exported/imported.
const TRANSIENT_KEYS = new Set(['last_welcome_id', 'antiraid_until']);

const stmt = {
  getSetting: db.prepare('SELECT value FROM settings WHERE chat_id = ? AND key = ?'),
  setSetting: db.prepare(
    'INSERT INTO settings (chat_id, key, value) VALUES (?, ?, ?) ON CONFLICT (chat_id, key) DO UPDATE SET value = excluded.value',
  ),
  allSettings: db.prepare('SELECT key, value FROM settings WHERE chat_id = ?'),

  upsertUser: db.prepare(`
    INSERT INTO users (user_id, username, username_lc, first_name, is_bot, updated_at)
    VALUES (@user_id, @username, @username_lc, @first_name, @is_bot, @updated_at)
    ON CONFLICT (user_id) DO UPDATE SET
      username = excluded.username, username_lc = excluded.username_lc,
      first_name = excluded.first_name, is_bot = excluded.is_bot, updated_at = excluded.updated_at
  `),
  userById: db.prepare('SELECT * FROM users WHERE user_id = ?'),
  userByUsername: db.prepare('SELECT * FROM users WHERE username_lc = ? ORDER BY updated_at DESC LIMIT 1'),
};

function getSetting(chatId, key) {
  const row = stmt.getSetting.get(chatId, key);
  if (!row) return structuredClone(DEFAULTS[key] ?? null);
  return JSON.parse(row.value);
}

function setSetting(chatId, key, value) {
  stmt.setSetting.run(chatId, key, JSON.stringify(value));
}

function getAllSettings(chatId) {
  const out = structuredClone(DEFAULTS);
  for (const { key, value } of stmt.allSettings.all(chatId)) {
    if (!TRANSIENT_KEYS.has(key)) out[key] = JSON.parse(value);
  }
  return out;
}

function saveUser(user) {
  if (!user || !user.id) return;
  stmt.upsertUser.run({
    user_id: user.id,
    username: user.username ?? null,
    username_lc: user.username ? user.username.toLowerCase() : null,
    first_name: user.first_name ?? null,
    is_bot: user.is_bot ? 1 : 0,
    updated_at: Date.now(),
  });
}

function getUser(userId) {
  return stmt.userById.get(userId) ?? null;
}

function getUserByUsername(username) {
  return stmt.userByUsername.get(username.replace(/^@/, '').toLowerCase()) ?? null;
}

module.exports = {
  db,
  DEFAULTS,
  TRANSIENT_KEYS,
  getSetting,
  setSetting,
  getAllSettings,
  saveUser,
  getUser,
  getUserByUsername,
};
