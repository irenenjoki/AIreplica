import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { initSchema } from "./database";
import { loadConversationMessages, loadConversationTasks, loadConversations, persistAssistantMessage } from "./conversation-store";
import { createTask } from "./tasks";

function setup() {
  const db = new Database(":memory:");
  initSchema(db);
  db.run("INSERT INTO users(email,password_hash) VALUES ('one@example.test','hash'),('two@example.test','hash')");
  const general = (db.query("INSERT INTO conversations(user_id,title) VALUES(1,'General questions') RETURNING id").get() as { id: number }).id;
  const gmail = (db.query("INSERT INTO conversations(user_id,title) VALUES(1,'Gmail testing') RETURNING id").get() as { id: number }).id;
  const otherUser = (db.query("INSERT INTO conversations(user_id,title) VALUES(2,'Other user') RETURNING id").get() as { id: number }).id;
  return { db, general, gmail, otherUser };
}

describe("conversation persistence", () => {
  it("restores only the selected conversation in timestamp and ID order", () => {
    const { db, general, gmail } = setup();
    db.run("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES (20,?,'assistant','Answer','2026-12-12 10:00:00'),(12,?,'user','define variable','2026-12-12 09:59:00'),(13,?,'assistant','Old answer','2026-12-12 09:59:00'),(30,?,'user','Search inbox','2026-12-12 10:01:00')", [general, general, general, gmail]);
    expect(loadConversationMessages(db, general).map((message) => message.content)).toEqual(["define variable", "Old answer", "Answer"]);
    expect(loadConversationMessages(db, gmail).map((message) => message.content)).toEqual(["Search inbox"]);
    expect(loadConversationMessages(db, general).every((message) => message.content !== "Search inbox")).toBe(true);
  });

  it("keeps task cards linked to their original user message and leaves orphan task history stored", () => {
    const { db, general, gmail, otherUser } = setup();
    const generalMessage = (db.query("INSERT INTO messages(conversation_id,role,content) VALUES(?,'user','define variable') RETURNING id").get(general) as { id: number }).id;
    const gmailMessage = (db.query("INSERT INTO messages(conversation_id,role,content) VALUES(?,'user','Search inbox') RETURNING id").get(gmail) as { id: number }).id;
    const linked = createTask(db, { userId: 1, conversationId: general, messageId: generalMessage, instruction: "Some relevant task" });
    createTask(db, { userId: 1, conversationId: gmail, messageId: gmailMessage, instruction: "Search Gmail" });
    createTask(db, { userId: 1, conversationId: general, instruction: "Legacy task without an origin message" });
    createTask(db, { userId: 2, conversationId: otherUser, instruction: "Other user's task" });
    expect(loadConversationTasks(db, 1, general).map((task) => task.id)).toEqual([linked.id]);
    expect(loadConversationTasks(db, 1, gmail).map((task) => task.instruction)).toEqual(["Search Gmail"]);
    expect(db.query("SELECT COUNT(*) AS count FROM tasks WHERE instruction='Legacy task without an origin message'").get()).toEqual({ count: 1 });
    expect(() => createTask(db, { userId: 1, conversationId: gmail, messageId: generalMessage, instruction: "Cross-linked task" })).toThrow("does not belong");
  });

  it("keeps a new conversation distinct and sorts conversation history by latest activity", () => {
    const { db, general, gmail } = setup();
    db.run("INSERT INTO messages(conversation_id,role,content,created_at) VALUES(?,'user','Question','2026-12-12 10:00:00'),(?,'user','Latest','2026-12-12 11:00:00')", [general, gmail]);
    const newConversation = (db.query("INSERT INTO conversations(user_id,title,created_at) VALUES(1,'New chat','2000-01-01 00:00:00') RETURNING id").get() as { id: number }).id;
    expect(newConversation).not.toBe(general);
    expect(loadConversationMessages(db, newConversation)).toEqual([]);
    expect(loadConversations(db, 1).map((conversation) => conversation.id)).toEqual([gmail, general, newConversation]);
  });

  it("backfills unambiguous legacy task origins without deleting task records", () => {
    const { db, general } = setup();
    const messageId = (db.query("INSERT INTO messages(conversation_id,role,content) VALUES(?,'user','Search my inbox') RETURNING id").get(general) as { id: number }).id;
    const oldTask = createTask(db, { userId: 1, conversationId: general, instruction: "Search my inbox" });
    expect(oldTask.message_id).toBeNull();
    initSchema(db);
    expect(loadConversationTasks(db, 1, general).map((task) => task.id)).toEqual([oldTask.id]);
    expect(loadConversationTasks(db, 1, general)[0]?.message_id).toBe(messageId);
    expect(db.query("SELECT COUNT(*) AS count FROM tasks WHERE id=?").get(oldTask.id)).toEqual({ count: 1 });
  });

  it("persists the final partial assistant reply from an interrupted stream exactly once", () => {
    const { db, general } = setup();
    db.run("INSERT INTO messages(conversation_id,role,content) VALUES(?,'user','define variable')", [general]);
    persistAssistantMessage(db, general, "A variable is a named storage location.\n\n[Reply stopped before it finished.]");
    const restored = loadConversationMessages(db, general);
    expect(restored).toHaveLength(2);
    expect(restored.at(-1)?.content).toContain("A variable is a named storage location.");
    expect(restored.at(-1)?.content).toContain("Reply stopped");
  });
});
