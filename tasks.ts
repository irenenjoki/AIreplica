import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { toolRegistry, validateToolArguments, type Permission } from "./tools";

export type TaskStatus = "pending" | "planning" | "awaiting_approval" | "approved" | "running" | "completed" | "failed" | "cancelled";
export type TaskStep = { tool: string; args: Record<string, unknown>; permission: Permission };
export type TaskRow = {
  id: string; user_id: number; idempotency_key: string | null; conversation_id: number | null; message_id: number | null; instruction: string; title: string; plan_json: string;
  current_step: number; step_status_json: string; results_json: string; status: TaskStatus; approval_status: string;
  approval_hash: string | null; error: string | null; created_at: string; updated_at: string;
};
const HASH = (s: string) => createHash("sha256").update(s).digest("hex");
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k,v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
};
const ACTION_PERMISSIONS: Permission[] = ["WRITE", "SEND"];

export function createTask(db: Database, input: { userId: number; instruction: string; title?: string; plan?: TaskStep[]; idempotencyKey?: string; conversationId?: number; messageId?: number }): TaskRow {
  const instruction = input.instruction.trim();
  if (input.messageId !== undefined) {
    if (input.conversationId === undefined) throw new Error("Task origin message requires its conversation");
    const origin = db.query(`SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.id = ? AND c.id = ? AND c.user_id = ?`).get(input.messageId, input.conversationId, input.userId);
    if (!origin) throw new Error("Task origin message does not belong to this user's conversation");
  }
  if (!instruction || instruction.length > 8000) throw new Error("Instruction must be 1–8000 characters");
  const plan = input.plan ?? [];
  if (plan.length > 20) throw new Error("A task can have at most 20 steps");
  for (const step of plan) {
    const tool = toolRegistry.get(step.tool);
    if (!tool || tool.permission !== step.permission || !validateToolArguments(tool.inputSchema, step.args)) throw new Error(`Invalid or unavailable task step: ${step.tool}`);
  }
  if (input.idempotencyKey) {
    const previous = db.query("SELECT * FROM tasks WHERE user_id = ? AND idempotency_key = ?").get(input.userId, input.idempotencyKey) as TaskRow | undefined;
    if (previous) {
      if (previous.instruction !== instruction) throw new Error("Idempotency key was already used for a different instruction");
      return previous;
    }
  }
  const id = randomUUID();
  const needsApproval = plan.some((s) => ACTION_PERMISSIONS.includes(s.permission));
  const approvalStatus = needsApproval ? "pending" : "none";
  const status: TaskStatus = needsApproval ? "awaiting_approval" : "pending";
  const approvalHash = needsApproval ? HASH(canonical(plan)) : null;
  db.run("INSERT INTO tasks (id,user_id,idempotency_key,conversation_id,message_id,instruction,title,plan_json,step_status_json,status,approval_status,approval_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    [id, input.userId, input.idempotencyKey ?? null, input.conversationId ?? null, input.messageId ?? null, instruction, (input.title ?? instruction).slice(0, 120), JSON.stringify(plan), JSON.stringify(plan.map(() => "pending")), status, approvalStatus, approvalHash]);
  return db.query("SELECT * FROM tasks WHERE id = ? AND user_id = ?").get(id, input.userId) as TaskRow;
}

export function retryTask(db: Database, userId: number, id: string): TaskRow | undefined {
  const task = getTask(db, userId, id);
  if (!task || task.status !== "failed") return task;
  if (task.error?.startsWith("Required integration unavailable:")) return task;
  const plan = JSON.parse(task.plan_json) as TaskStep[];
  for (const step of plan) {
    const tool = toolRegistry.get(step.tool);
    if (!tool || tool.permission !== step.permission || !validateToolArguments(tool.inputSchema, step.args)) {
      db.run("UPDATE tasks SET error=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?", ["Task cannot be retried: a planned tool is no longer available or valid.", id, userId]);
      return getTask(db, userId, id);
    }
  }
  const needsApproval = plan.some((s) => ACTION_PERMISSIONS.includes(s.permission));
  const stepStatuses = JSON.parse(task.step_status_json || "[]") as string[];
  if (task.current_step < plan.length) stepStatuses[task.current_step] = "pending";
  if (needsApproval && task.approval_hash !== HASH(canonical(plan))) {
    db.run("UPDATE tasks SET status='awaiting_approval', approval_status='pending', approval_hash=?, step_status_json=?, error=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?",
      [HASH(canonical(plan)), JSON.stringify(stepStatuses), id, userId]);
  } else {
    const nextStatus = needsApproval ? "approved" : "pending";
    db.run("UPDATE tasks SET status=?, step_status_json=?, error=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?", [nextStatus, JSON.stringify(stepStatuses), id, userId]);
  }
  return getTask(db, userId, id);
}

/** Mark work interrupted by process exit so the user can inspect and explicitly retry it. */
export function recoverInterruptedTasks(db: Database): number {
  const interrupted = db.query("SELECT id, current_step, step_status_json, plan_json FROM tasks WHERE status='running'").all() as Pick<TaskRow, "id" | "current_step" | "step_status_json" | "plan_json">[];
  for (const task of interrupted) {
    const statuses = JSON.parse(task.step_status_json || "[]") as string[];
    if (task.current_step < JSON.parse(task.plan_json).length) statuses[task.current_step] = "failed";
    db.run("UPDATE tasks SET status='failed', step_status_json=?, error='Execution was interrupted by a server restart. Review the saved progress before retrying.', updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'", [JSON.stringify(statuses), task.id]);
  }
  return interrupted.length;
}

export function getTask(db: Database, userId: number, id: string): TaskRow | undefined {
  return (db.query("SELECT * FROM tasks WHERE id = ? AND user_id = ?").get(id, userId) as TaskRow | null) ?? undefined;
}

export function editPendingTaskStep(db: Database, userId: number, id: string, stepIndex: number, args: unknown): TaskRow | undefined {
  const task = getTask(db, userId, id);
  if (!task || task.status !== "awaiting_approval" || task.approval_status !== "pending") return undefined;
  const plan = JSON.parse(task.plan_json) as TaskStep[];
  const step = plan[stepIndex];
  if (!step) throw new Error("Task step not found");
  const tool = toolRegistry.get(step.tool);
  if (!tool || !validateToolArguments(tool.inputSchema, args)) throw new Error("Edited email arguments are invalid");
  plan[stepIndex] = { tool: step.tool, permission: tool.permission, args };
  const hash = HASH(canonical(plan));
  db.run("UPDATE tasks SET plan_json=?,approval_hash=?,approval_status='pending',status='awaiting_approval',step_status_json=?,results_json='[]',current_step=0,error=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND status='awaiting_approval'",
    [JSON.stringify(plan), hash, JSON.stringify(plan.map(() => "pending")), id, userId]);
  return getTask(db, userId, id);
}

/** Persist a task that cannot proceed because its required provider is absent or planning was invalid. */
export function markTaskFailed(db: Database, userId: number, id: string, reason: string): TaskRow | undefined {
  db.run("UPDATE tasks SET status='failed', approval_status='none', approval_hash=NULL, error=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND status IN ('pending','planning','awaiting_approval')",
    [reason.slice(0, 1000), id, userId]);
  return getTask(db, userId, id);
}

export function decideTask(db: Database, userId: number, id: string, decision: "approve" | "reject"): TaskRow | undefined {
  const row = getTask(db, userId, id);
  if (!row || row.status !== "awaiting_approval" || row.approval_status !== "pending") return undefined;
  const plan = JSON.parse(row.plan_json) as TaskStep[];
  if (HASH(canonical(plan)) !== row.approval_hash) throw new Error("Approval no longer matches the task action");
  const status: TaskStatus = decision === "approve" ? "approved" : "cancelled";
  db.run("UPDATE tasks SET status = ?, approval_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND status = 'awaiting_approval'",
    [status, decision === "approve" ? "approved" : "rejected", id, userId]);
  return getTask(db, userId, id);
}

/** Runs only backend registered tools. A running task is not automatically replayed after restart to avoid duplicate external actions. */
export async function runTask(db: Database, userId: number, id: string, onStep?: (step: TaskStep, index: number) => void): Promise<TaskRow | undefined> {
  const task = getTask(db, userId, id);
  if (!task || !["pending", "approved"].includes(task.status)) return task;
  const plan = JSON.parse(task.plan_json) as TaskStep[];
  if (plan.some((s) => ACTION_PERMISSIONS.includes(s.permission)) && task.approval_status !== "approved") return task;
  const claimed = db.query("UPDATE tasks SET status='running', updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND status IN ('pending','approved') RETURNING id").get(id, userId);
  if (!claimed) return getTask(db, userId, id);
  let current = getTask(db, userId, id)!;
  const results = JSON.parse(current.results_json) as unknown[];
  const stepStatuses = (JSON.parse(current.step_status_json || "[]") as string[]);
  try {
    while (current.current_step < plan.length) {
      const step = plan[current.current_step]!;
      stepStatuses[current.current_step] = "running";
      db.run("UPDATE tasks SET step_status_json=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?", [JSON.stringify(stepStatuses), id, userId]);
      onStep?.(step, current.current_step);
      const tool = toolRegistry.get(step.tool);
      if (!tool || tool.permission !== step.permission || !validateToolArguments(tool.inputSchema, step.args)) throw new Error("Tool is no longer available or step validation failed");
      if (ACTION_PERMISSIONS.includes(tool.permission) && current.approval_hash !== HASH(canonical(plan))) throw new Error("Approval invalidated because action arguments changed");
      const result = await toolRegistry.execute(step.tool, { userId, executionKey: `${id}:${current.current_step}:${HASH(canonical(step))}` }, step.args);
      results.push(result.data);
      stepStatuses[current.current_step] = "completed";
      db.run("UPDATE tasks SET results_json=?, step_status_json=?, current_step=current_step+1, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND current_step=?",
        [JSON.stringify(results), JSON.stringify(stepStatuses), id, userId, current.current_step]);
      current = getTask(db, userId, id)!;
    }
    db.run("UPDATE tasks SET status='completed', updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND status='running'", [id,userId]);
  } catch (error) {
    if (current.current_step < stepStatuses.length && stepStatuses[current.current_step] === "running") stepStatuses[current.current_step] = "failed";
    db.run("UPDATE tasks SET status='failed', error=?, results_json=?, step_status_json=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND status='running'",
      [error instanceof Error ? error.message.slice(0,1000) : "Tool execution failed", JSON.stringify(results), JSON.stringify(stepStatuses), id,userId]);
  }
  return getTask(db, userId, id);
}
