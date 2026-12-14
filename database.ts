import { Database } from "bun:sqlite";

/** Create tables and run small migrations. Safe to call on every startup. */
export function initSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT,
      email_verified INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS email_verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token TEXT UNIQUE NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id)
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      conversation_id INTEGER,
      message_id INTEGER,
      filename TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      mime_type TEXT,
      size INTEGER NOT NULL,
      extracted_text TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id),
      FOREIGN KEY (message_id) REFERENCES messages(id)
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      idempotency_key TEXT,
      conversation_id INTEGER,
      message_id INTEGER,
      instruction TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      plan_json TEXT NOT NULL DEFAULT '[]',
      step_status_json TEXT NOT NULL DEFAULT '[]',
      current_step INTEGER NOT NULL DEFAULT 0,
      results_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL CHECK(status IN ('pending','planning','awaiting_approval','approved','running','completed','failed','cancelled')),
      approval_status TEXT NOT NULL DEFAULT 'none' CHECK(approval_status IN ('none','pending','approved','rejected')),
      approval_hash TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL,
      UNIQUE(user_id, idempotency_key),
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE SET NULL
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id, created_at DESC)`);
  const taskColumns = db.query(`PRAGMA table_info(tasks)`).all() as { name: string }[];
  if (!taskColumns.some((c) => c.name === "conversation_id")) db.run(`ALTER TABLE tasks ADD COLUMN conversation_id INTEGER REFERENCES conversations(id)`);
  if (!taskColumns.some((c) => c.name === "message_id")) db.run(`ALTER TABLE tasks ADD COLUMN message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL`);
  if (!taskColumns.some((c) => c.name === "title")) db.run(`ALTER TABLE tasks ADD COLUMN title TEXT NOT NULL DEFAULT ''`);
  if (!taskColumns.some((c) => c.name === "step_status_json")) db.run(`ALTER TABLE tasks ADD COLUMN step_status_json TEXT NOT NULL DEFAULT '[]'`);
  db.run(`UPDATE tasks SET title=substr(instruction,1,120) WHERE title=''`);
  // Safely attach legacy chat tasks only when exactly one matching user message exists.
  // Ambiguous tasks remain in task history instead of being shown beside the wrong turn.
  db.run(`UPDATE tasks SET message_id = (
    SELECT m.id FROM messages m
    WHERE m.conversation_id = tasks.conversation_id AND m.role = 'user' AND m.content = tasks.instruction
    LIMIT 1
  ) WHERE message_id IS NULL AND conversation_id IS NOT NULL AND (
    SELECT COUNT(*) FROM messages m
    WHERE m.conversation_id = tasks.conversation_id AND m.role = 'user' AND m.content = tasks.instruction
  ) = 1`);

  db.run(`CREATE TABLE IF NOT EXISTS gmail_connections (
    user_id INTEGER PRIMARY KEY,
    email TEXT NOT NULL,
    access_token_enc TEXT NOT NULL,
    refresh_token_enc TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS gmail_oauth_states (
    state_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    session_hash TEXT NOT NULL,
    code_verifier TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS gmail_send_operations (
    execution_key TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    input_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('sending','sent','failed','uncertain')),
    gmail_message_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);

  // Migration: add message_id to files table if it predates this column
  const filesColumns = db.query(`PRAGMA table_info(files)`).all() as { name: string }[];
  if (!filesColumns.some((c) => c.name === "message_id")) {
    db.run(`ALTER TABLE files ADD COLUMN message_id INTEGER REFERENCES messages(id)`);
  }

  // Password reset links. Only a SHA-256 hash of each token is stored.
  db.run(`
    CREATE TABLE IF NOT EXISTS password_resets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at DATETIME NOT NULL,
      used_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )
  `);

  // Migration: account deactivation (NULL = active). Signing in again reactivates.
  const userColumns = db.query(`PRAGMA table_info(users)`).all() as { name: string }[];
  if (!userColumns.some((c) => c.name === "deactivated_at")) {
    db.run(`ALTER TABLE users ADD COLUMN deactivated_at DATETIME`);
  }

  db.run(`CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_tasks_conversation_message ON tasks(user_id, conversation_id, message_id, created_at, id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_files_conversation ON files(conversation_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id)`);
}
