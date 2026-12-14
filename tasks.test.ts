import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { initSchema } from "./database";
import { createTask, decideTask, getTask, recoverInterruptedTasks, retryTask, runTask } from "./tasks";
import { ToolRegistry, toolRegistry, validateToolArguments, type ToolDefinition } from "./tools";
import { parsePlanDecision, planChatTurn } from "./task-planner";

function dbWithUser() {
  const db = new Database(":memory:"); initSchema(db);
  db.run("INSERT INTO users(email,password_hash) VALUES ('a@example.test','hash')");
  return db;
}
const definition: ToolDefinition = {
  name: "test.read", description: "Test only", permission: "READ",
  inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 20 } }, required: ["query"], additionalProperties: false },
  async execute(_ctx, args) { return { status: "completed", data: { result: args.query } }; },
};

describe("tool registry", () => {
  it("rejects invalid arguments and unknown tools; registers uniquely", async () => {
    const registry = new ToolRegistry(); registry.register(definition);
    expect(() => registry.register(definition)).toThrow();
    expect(validateToolArguments(definition.inputSchema, { query: "ok" })).toBe(true);
    expect(validateToolArguments(definition.inputSchema, { query: "ok", extra: true })).toBe(false);
    expect(validateToolArguments(definition.inputSchema, { query: 4 })).toBe(false);
    await expect(registry.execute("missing", { userId: 1, executionKey: "x" }, {})).rejects.toThrow("Unknown tool");
  });
});

describe("persistent tasks", () => {
  it("deduplicates requests and isolates reads by user", () => {
    const db = dbWithUser();
    const a = createTask(db, { userId: 1, instruction: "Read", idempotencyKey: "req-1" });
    const retry = createTask(db, { userId: 1, instruction: "Read", idempotencyKey: "req-1" });
    expect(retry.id).toBe(a.id);
    expect(getTask(db, 2, a.id)).toBeUndefined();
  });

  it("runs registered steps and persists results and final status", async () => {
    const db = dbWithUser(); toolRegistry.register(definition);
    const task = createTask(db, { userId: 1, instruction: "Read", plan: [{ tool: "test.read", args: { query: "hello" }, permission: "READ" }] });
    const result = await runTask(db, 1, task.id);
    expect(result?.status).toBe("completed");
    expect(JSON.parse(result!.results_json)).toEqual([{ result: "hello" }]);
    expect(JSON.parse(result!.step_status_json)).toEqual(["completed"]);
    expect((await runTask(db, 1, task.id))?.status).toBe("completed");
  });

  it("requires an explicit decision for actions and binds approval to exact arguments", () => {
    const db = dbWithUser();
    const write: ToolDefinition = { ...definition, name: "test.send", permission: "SEND", async execute() { return { status: "completed", data: true }; } };
    toolRegistry.register(write);
    const task = createTask(db, { userId: 1, instruction: "Send", plan: [{ tool: "test.send", args: { query: "one" }, permission: "SEND" }] });
    expect(task.status).toBe("awaiting_approval");
    expect(decideTask(db, 1, task.id, "approve")?.approval_status).toBe("approved");
    const other = createTask(db, { userId: 1, instruction: "Send other", plan: [{ tool: "test.send", args: { query: "two" }, permission: "SEND" }] });
    expect(decideTask(db, 1, other.id, "reject")?.status).toBe("cancelled");
    expect(decideTask(db, 1, other.id, "approve")).toBeUndefined();
  });

  it("invalidates an approval if saved action arguments change", () => {
    const db = dbWithUser();
    const send: ToolDefinition = { ...definition, name: "test.send.changed", permission: "SEND", async execute() { return { status: "completed", data: true }; } };
    toolRegistry.register(send);
    const task = createTask(db, { userId: 1, instruction: "Send", plan: [{ tool: send.name, args: { query: "original" }, permission: "SEND" }] });
    db.run("UPDATE tasks SET plan_json=? WHERE id=?", [JSON.stringify([{ tool: send.name, args: { query: "changed" }, permission: "SEND" }]), task.id]);
    expect(() => decideTask(db, 1, task.id, "approve")).toThrow("Approval no longer matches");
  });

  it("rejects unregistered tool plans", () => {
    const db = dbWithUser();
    expect(() => createTask(db, { userId: 1, instruction: "No", plan: [{ tool: "missing.tool", args: {}, permission: "READ" }] })).toThrow();
  });

  it("recovers a failed step using the same execution key", async () => {
    const db = dbWithUser();
    let calls = 0;
    const keys: string[] = [];
    toolRegistry.register({
      ...definition, name: "test.flaky",
      async execute(context) {
        keys.push(context.executionKey);
        calls++;
        if (calls === 1) throw new Error("temporary provider failure");
        return { status: "completed", data: "recovered" };
      },
    });
    const task = createTask(db, { userId: 1, instruction: "Recover", plan: [
      { tool: "test.read", args: { query: "first" }, permission: "READ" },
      { tool: "test.flaky", args: { query: "second" }, permission: "READ" },
    ] });
    expect((await runTask(db, 1, task.id))?.status).toBe("failed");
    expect(getTask(db, 1, task.id)?.current_step).toBe(1);
    expect(JSON.parse(getTask(db, 1, task.id)!.step_status_json)).toEqual(["completed", "failed"]);
    expect(retryTask(db, 1, task.id)?.status).toBe("pending");
    expect((await runTask(db, 1, task.id))?.status).toBe("completed");
    expect(JSON.parse(getTask(db, 1, task.id)!.step_status_json)).toEqual(["completed", "completed"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("marks in-flight tasks interrupted on restart and keeps their saved position", () => {
    const db = dbWithUser();
    toolRegistry.register({ ...definition, name: "test.restart" });
    const task = createTask(db, { userId: 1, instruction: "Restart", plan: [{ tool: "test.restart", args: { query: "x" }, permission: "READ" }] });
    db.run("UPDATE tasks SET status='running', current_step=0 WHERE id=?", [task.id]);
    expect(recoverInterruptedTasks(db)).toBe(1);
    const interrupted = getTask(db, 1, task.id)!;
    expect(interrupted.status).toBe("failed");
    expect(interrupted.current_step).toBe(0);
    expect(interrupted.error).toContain("server restart");
    expect(JSON.parse(interrupted.step_status_json)).toEqual(["failed"]);
  });

  it("distinguishes ordinary chat, validates plans, and blocks unknown tools", () => {
    expect(parsePlanDecision({ intent: "conversation" })).toEqual({ kind: "conversation" });
    const plan = parsePlanDecision({ intent: "task", title: "Read", steps: [{ tool: "test.read", args: { query: "x" }, permission: "SEND" }], unavailable: [] });
    expect(plan.kind).toBe("task");
    if (plan.kind === "task") {
      expect(plan.steps[0]?.permission).toBe("READ");
      expect(plan.steps[0]?.tool).toBe("test.read");
    }
    expect(() => parsePlanDecision({ intent: "task", title: "Bad", steps: [{ tool: "test.read", args: { extra: "x" } }], unavailable: [] })).toThrow("Invalid arguments");
    const unknown = parsePlanDecision({ intent: "task", title: "Search", steps: [{ tool: "jobs.search", args: {} }], unavailable: [] });
    expect(unknown).toMatchObject({ kind: "task", steps: [], unavailable: ["jobs.search"] });
  });

  it("asks Ollama for JSON classification without enabling streamed tool execution", async () => {
    const cfg = { url: "http://ollama.test", model: "qwen2.5:3b", numCtx: 4096, numPredict: 512, temperature: undefined, think: undefined, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000, totalTimeoutMs: 1000 };
    let requestBody: Record<string, unknown> | undefined;
    const decision = await planChatTurn(cfg, {
      message: "Hi", history: [],
      fetcher: async (_input, init) => {
        requestBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ message: { content: '{"intent":"conversation"}' } }), { status: 200 });
      },
    });
    expect(decision).toEqual({ kind: "conversation" });
    expect(requestBody?.stream).toBe(false);
    expect(requestBody?.format).toBe("json");
  });

  it("skips the extra planner completion for clear definition questions", async () => {
    const cfg = { url: "http://ollama.test", model: "qwen2.5:3b", numCtx: 4096, numPredict: 512, temperature: undefined, think: undefined, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000, totalTimeoutMs: 1000 };
    let plannerCalls = 0;
    const decision = await planChatTurn(cfg, {
      message: "define variable", history: [],
      fetcher: async () => { plannerCalls++; throw new Error("A normal definition should skip classification"); },
    });
    expect(decision).toEqual({ kind: "conversation"});
    expect(plannerCalls).toBe(0);
  });
});
