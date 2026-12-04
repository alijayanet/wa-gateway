import Database from 'better-sqlite3';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { config } from '../config/env.js';

const db = new Database(config.dbPath);

// Configure SQLite for concurrent reads + safe writes
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');
db.pragma('synchronous = NORMAL');

export function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      api_key TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin', 'user')),
      max_devices INTEGER NOT NULL DEFAULT 2,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions_store (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expired INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_expired ON sessions_store(expired);

    CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'Disconnected' CHECK(status IN ('Connected', 'Disconnected', 'Connecting')),
      webhook_url TEXT DEFAULT '',
      delay_seconds INTEGER NOT NULL DEFAULT 2,
      auto_read INTEGER NOT NULL DEFAULT 0,
      auto_reject_call INTEGER NOT NULL DEFAULT 0,
      typing_indicator INTEGER NOT NULL DEFAULT 0,
      last_connected_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, name),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      tag_id INTEGER,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, tag_id, phone),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS autoreplies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      device_id INTEGER NOT NULL,
      keyword TEXT NOT NULL,
      match_type TEXT NOT NULL DEFAULT 'contain' CHECK(match_type IN ('equal', 'contain')),
      reply_type TEXT NOT NULL DEFAULT 'text' CHECK(reply_type IN ('text', 'media')),
      reply_text TEXT DEFAULT '',
      media_path TEXT DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      device_id INTEGER NOT NULL,
      tag_id INTEGER,
      name TEXT NOT NULL,
      message_type TEXT NOT NULL DEFAULT 'text' CHECK(message_type IN ('text', 'media')),
      message_text TEXT DEFAULT '',
      media_path TEXT DEFAULT '',
      delay_seconds INTEGER NOT NULL DEFAULT 5,
      delay_max_seconds INTEGER NOT NULL DEFAULT 15,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'processing', 'paused', 'completed', 'failed')),
      scheduled_at TEXT NOT NULL DEFAULT (datetime('now')),
      total_count INTEGER NOT NULL DEFAULT 0,
      sent_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE,
      FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS campaign_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL,
      recipient_name TEXT DEFAULT '',
      recipient_phone TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'sent', 'failed')),
      error_message TEXT DEFAULT '',
      sent_at TEXT,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_campaign_messages_status ON campaign_messages(campaign_id, status);

    CREATE TABLE IF NOT EXISTS message_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      device_id INTEGER,
      direction TEXT NOT NULL DEFAULT 'outbound' CHECK(direction IN ('inbound', 'outbound')),
      recipient_or_sender TEXT NOT NULL,
      message_type TEXT NOT NULL DEFAULT 'text',
      content TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'sent',
      error_message TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_message_logs_user_created ON message_logs(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS mikrotik_routers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 8728,
      use_tls INTEGER NOT NULL DEFAULT 0,
      username TEXT NOT NULL,
      password_enc TEXT NOT NULL,
      ros_version TEXT NOT NULL DEFAULT 'auto',
      device_id INTEGER,
      notify_target TEXT DEFAULT '',
      notify_pppoe_login INTEGER NOT NULL DEFAULT 1,
      notify_pppoe_logout INTEGER NOT NULL DEFAULT 1,
      poll_enabled INTEGER NOT NULL DEFAULT 1,
      webhook_token TEXT NOT NULL UNIQUE,
      last_status TEXT NOT NULL DEFAULT 'unknown',
      last_checked_at TEXT,
      isolir_profile TEXT NOT NULL DEFAULT 'ISOLIR',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS mikrotik_pppoe_sessions (
      router_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      address TEXT DEFAULT '',
      caller_id TEXT DEFAULT '',
      uptime TEXT DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (router_id, username),
      FOREIGN KEY (router_id) REFERENCES mikrotik_routers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS mikrotik_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      username TEXT DEFAULT '',
      details TEXT DEFAULT '',
      notified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (router_id) REFERENCES mikrotik_routers(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_mikrotik_events_router ON mikrotik_events(router_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS mikrotik_pppoe_isolirs (
      router_id INTEGER NOT NULL,
      secret_name TEXT NOT NULL,
      original_profile TEXT NOT NULL DEFAULT 'default',
      isolated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (router_id, secret_name),
      FOREIGN KEY (router_id) REFERENCES mikrotik_routers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ai_agents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      device_id INTEGER NOT NULL UNIQUE,
      is_enabled INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT 'gemini' CHECK(provider IN ('gemini', 'openai')),
      base_url TEXT DEFAULT '',
      model TEXT NOT NULL DEFAULT 'gemini-2.5-flash',
      api_key_enc TEXT DEFAULT '',
      system_prompt TEXT DEFAULT '',
      group_mode TEXT NOT NULL DEFAULT 'private_only' CHECK(group_mode IN ('private_only', 'prefix', 'all')),
      prefix TEXT NOT NULL DEFAULT '!ai',
      max_history INTEGER NOT NULL DEFAULT 10,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ai_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      peer TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ai_memories_device_peer ON ai_memories(device_id, peer, id DESC);
  `);

  // Safe migration for existing DBs
  const routerCols = db.prepare('PRAGMA table_info(mikrotik_routers)').all();
  if (!routerCols.some((c) => c.name === 'isolir_profile')) {
    db.exec("ALTER TABLE mikrotik_routers ADD COLUMN isolir_profile TEXT NOT NULL DEFAULT 'ISOLIR'");
  }
  const campaignCols = db.prepare('PRAGMA table_info(campaigns)').all();
  if (!campaignCols.some((c) => c.name === 'delay_max_seconds')) {
    db.exec('ALTER TABLE campaigns ADD COLUMN delay_max_seconds INTEGER NOT NULL DEFAULT 15');
  }

  // Seed default settings
  const defaultSettings = {
    app_name: config.appName,
    registration_enabled: '1',
    default_max_devices: '2',
  };
  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(defaultSettings)) {
    insertSetting.run(k, v);
  }

  // Seed default admin if no admin exists
  const adminExists = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
  if (!adminExists) {
    const hash = bcrypt.hashSync(config.adminPassword, 10);
    const apiKey = crypto.randomBytes(24).toString('hex');
    db.prepare(`
      INSERT INTO users (name, email, password_hash, api_key, role, max_devices, is_active)
      VALUES (?, ?, ?, ?, 'admin', 100, 1)
    `).run('Administrator', config.adminEmail.toLowerCase(), hash, apiKey);
  }
}

export function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export function generateApiKey() {
  return crypto.randomBytes(24).toString('hex');
}

export default db;
