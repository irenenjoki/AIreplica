import type { Database } from "bun:sqlite";
import type { TaskRow } from "./tasks";

export type StoredMessage = { id: number; role: string; content: string; created_at: string };

export function persistAssistantMessage(db: Database, conversationId: number, content: string): number {
  const row = db.query(`INSERT INTO messages (conversation_id, role, content) VALUES (?, 'assistant', ?) RETURNING id`)
    .get(conversationId, content) as { id: number };
  return row.id;
}

/** Load only the selected conversation, in stable chronological order. */
export function loadConversationMessages(db: Database, conversationId: number): StoredMessage[] {
  return db.query(`SELECT id, role, content, created_at FROM messages
    WHERE conversation_id = ? ORDER BY created_at ASC, id ASC`).all(conversationId) as StoredMessage[];
}

/** Tasks without an originating chat message remain in task history, but are not chat cards. */
export function loadConversationTasks(db: Database, userId: number, conversationId: number): TaskRow[] {
  return db.query(`SELECT * FROM tasks
    WHERE user_id = ? AND conversation_id = ? AND message_id IS NOT NULL
    ORDER BY created_at ASC, id ASC LIMIT 100`).all(userId, conversationId) as TaskRow[];
}

export function loadConversations(db: Database, userId: number): { id: number; title: string; created_at: string }[] {
  return db.query(`SELECT c.id, c.title, c.created_at
    FROM conversations c
    WHERE c.user_id = ?
    ORDER BY COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = c.id), c.created_at) DESC,
      COALESCE((SELECT MAX(m.id) FROM messages m WHERE m.conversation_id = c.id), c.id) DESC,
      c.id DESC`).all(userId) as { id: number; title: string; created_at: string }[];
}
