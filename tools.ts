/** Backend-only allowlisted tool registry. Models can propose names and JSON; handlers are registered by trusted code. */
export type Permission = "READ" | "WRITE" | "SEND";
export type JsonSchema = {
  type: "object";
  properties: Record<string, { type: "string" | "number" | "boolean"; enum?: (string | number | boolean)[]; minLength?: number; maxLength?: number; pattern?: string }>;
  required?: string[];
  additionalProperties?: boolean;
};
export type ToolContext = { userId: number; executionKey: string };
export type ToolResult = { status: "completed"; data: unknown };
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  permission: Permission;
  execute(context: ToolContext, args: Record<string, unknown>): Promise<ToolResult>;
}

export function validateToolArguments(schema: JsonSchema, input: unknown): input is Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const args = input as Record<string, unknown>;
  if (schema.additionalProperties === false && Object.keys(args).some((key) => !(key in schema.properties))) return false;
  if ((schema.required ?? []).some((key) => !(key in args))) return false;
  return Object.entries(args).every(([key, value]) => {
    const rule = schema.properties[key];
    return !!rule && typeof value === rule.type &&
      (rule.maxLength === undefined || typeof value !== "string" || value.length <= rule.maxLength) &&
      (rule.minLength === undefined || typeof value !== "string" || value.length >= rule.minLength) &&
      (rule.pattern === undefined || typeof value !== "string" || new RegExp(rule.pattern).test(value)) &&
      (!rule.enum || rule.enum.includes(value as string | number | boolean));
  });
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  register(tool: ToolDefinition): void {
    if (!/^[a-z][a-z0-9_.-]{1,63}$/.test(tool.name)) throw new Error("Invalid tool name");
    if (this.tools.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }
  unregister(name: string): boolean { return this.tools.delete(name); }
  get(name: string): ToolDefinition | undefined { return this.tools.get(name); }
  list(): Pick<ToolDefinition, "name" | "description" | "inputSchema" | "permission">[] {
    return [...this.tools.values()].map(({ name, description, inputSchema, permission }) => ({ name, description, inputSchema, permission }));
  }
  async execute(name: string, context: ToolContext, args: unknown): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error("Unknown tool");
    if (!validateToolArguments(tool.inputSchema, args)) throw new Error("Invalid tool arguments");
    return tool.execute(context, args);
  }
}

// Integration contracts only. Providers can implement these independently without exposing credentials to the browser.
export interface GmailProvider {
  search(userId: number, query: string): Promise<unknown>;
  send(userId: number, message: { to: string; subject: string; body: string }): Promise<unknown>;
}
export interface JobDiscoveryProvider { search(query: string, location: string): Promise<unknown>; }
export interface BrowserAutomationProvider { visit(url: string): Promise<unknown>; }
export interface DocumentProcessor { extract(bytes: Uint8Array, mimeType: string): Promise<string>; }
export interface CareerDocumentGenerator { generate(kind: "cv" | "cover_letter", brief: string): Promise<string>; }

export const toolRegistry = new ToolRegistry();
