import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { toolRegistry, type JsonSchema, type ToolDefinition } from "./tools";

const OAUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
export const GMAIL_CALLBACK_PATH = "/api/integrations/gmail/callback";
const LEGACY_GMAIL_CALLBACK_PATH = "/api/gmail/oauth/callback";
const GMAIL_CALLBACK_PATHS = [GMAIL_CALLBACK_PATH, LEGACY_GMAIL_CALLBACK_PATH] as const;
const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose", "https://www.googleapis.com/auth/gmail.send"];
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const b64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

export function validEmail(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value);
}

export class TokenVault {
  private key: Buffer;
  constructor(rawKey: string) {
    const key = Buffer.from(rawKey, "base64");
    if (key.length !== 32) throw new Error("GMAIL_TOKEN_ENCRYPTION_KEY must be base64 for exactly 32 random bytes");
    this.key = key;
  }
  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const enc = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([enc.update(plain, "utf8"), enc.final()]);
    return [iv.toString("base64url"), enc.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
  }
  decrypt(value: string): string {
    const [ivRaw, tagRaw, ciphertextRaw] = value.split(".");
    if (!ivRaw || !tagRaw || !ciphertextRaw) throw new Error("Encrypted Gmail credential is malformed");
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(ivRaw, "base64url"));
    decipher.setAuthTag(Buffer.from(tagRaw, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertextRaw, "base64url")), decipher.final()]).toString("utf8");
  }
}

type GmailConfig = { clientId?: string; clientSecret?: string; redirectUri?: string; encryptionKey?: string };
type OAuthToken = { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
type Connection = { user_id: number; email: string; access_token_enc: string; refresh_token_enc: string; expires_at: number };
type GmailLogger = (event: string, fields: Record<string, unknown>) => void;
export class GmailApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function htmlToText(html: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<\s*br\s*\/?\s*>|<\s*\/(?:p|div|li|tr|h[1-6]|blockquote)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
      if (name[0] === "#") {
        const hex = name[1]?.toLowerCase() === "x";
        const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
      }
      return entities[name.toLowerCase()] ?? " ";
    })
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function findMimeBody(payload: unknown, mimeType: "text/plain" | "text/html"): string | null {
  const part = payload as { mimeType?: string; body?: { data?: string }; parts?: unknown[] } | undefined;
  if (part?.mimeType?.toLowerCase() === mimeType && part.body?.data) return Buffer.from(part.body.data, "base64url").toString("utf8");
  for (const child of part?.parts ?? []) {
    const body = findMimeBody(child, mimeType);
    if (body !== null) return body;
  }
  return null;
}

export class GmailService {
  private vault: TokenVault | null;
  private config: GmailConfig;
  constructor(private db: Database, config: GmailConfig, private fetcher: typeof fetch = fetch, private logger: GmailLogger = () => {}) {
    this.config = config;
    this.vault = config.encryptionKey ? new TokenVault(config.encryptionKey) : null;
  }
  configured(): boolean { return Boolean(this.vault && this.config.clientId && this.config.clientSecret && this.config.redirectUri); }
  private callbackRedirectUri(): string {
    const value = this.config.redirectUri;
    if (!value) throw new Error("GOOGLE_REDIRECT_URI is required");
    let uri: URL;
    try { uri = new URL(value); } catch { throw new Error("GOOGLE_REDIRECT_URI must be an absolute callback URL"); }
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(uri.hostname);
    if (!GMAIL_CALLBACK_PATHS.includes(uri.pathname as typeof GMAIL_CALLBACK_PATHS[number]) || uri.search || uri.hash || uri.username || uri.password) {
      throw new Error(`GOOGLE_REDIRECT_URI must use the Gmail callback path ${GMAIL_CALLBACK_PATH}`);
    }
    if (uri.protocol !== "https:" && !(uri.protocol === "http:" && loopback)) {
      throw new Error("GOOGLE_REDIRECT_URI must use HTTPS except for localhost development");
    }
    return value;
  }
  private requireConfig(): TokenVault {
    if (!this.configured() || !this.vault) throw new Error("Gmail is not configured on this server. Set the Google OAuth and encryption environment variables.");
    return this.vault;
  }
  authorizationUrl(state: string, challenge: string): string {
    this.requireConfig();
    const url = new URL(OAUTH_ENDPOINT);
    url.search = new URLSearchParams({
      client_id: this.config.clientId!, redirect_uri: this.callbackRedirectUri(), response_type: "code",
      scope: SCOPES.join(" "), access_type: "offline", prompt: "consent", include_granted_scopes: "true",
      state, code_challenge: challenge, code_challenge_method: "S256",
    }).toString();
    return url.toString();
  }
  beginOAuth(userId: number, sessionId: string): string {
    const vault = this.requireConfig();
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    this.db.run("DELETE FROM gmail_oauth_states WHERE expires_at <= ?", [Date.now()]);
    this.db.run("INSERT INTO gmail_oauth_states(state_hash,user_id,session_hash,code_verifier,expires_at) VALUES(?,?,?,?,?)",
      [sha(state), userId, sha(sessionId), vault.encrypt(verifier), Date.now() + 10 * 60_000]);
    return this.authorizationUrl(state, challenge);
  }
  async completeOAuth(userId: number, sessionId: string, state: string, code: string): Promise<string> {
    const vault = this.requireConfig();
    const row = this.db.query("SELECT state_hash,user_id,session_hash,code_verifier,expires_at FROM gmail_oauth_states WHERE state_hash=?")
      .get(sha(state)) as { state_hash: string; user_id: number; session_hash: string; code_verifier: string; expires_at: number } | null;
    if (!row || row.user_id !== userId || row.session_hash !== sha(sessionId) || row.expires_at <= Date.now()) throw new Error("Gmail OAuth state is invalid or expired");
    this.db.run("DELETE FROM gmail_oauth_states WHERE state_hash=?", [row.state_hash]);
    const verifier = vault.decrypt(row.code_verifier);
    const tokens = await this.tokenRequest({ code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: this.callbackRedirectUri() });
    if (!tokens.access_token || !tokens.refresh_token) throw new Error("Google did not return offline Gmail credentials. Try connecting again and grant access.");
    const profileResponse = await this.fetcher(`${API}/profile`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    const profile = await profileResponse.json().catch(() => ({})) as { emailAddress?: string };
    if (!profileResponse.ok || !validEmail(profile.emailAddress)) throw new Error("Google did not return a valid Gmail profile");
    const expiresAt = Date.now() + Math.max(60, tokens.expires_in ?? 3600) * 1000;
    this.db.run(`INSERT INTO gmail_connections(user_id,email,access_token_enc,refresh_token_enc,expires_at,updated_at)
      VALUES(?,?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(user_id) DO UPDATE SET email=excluded.email,
      access_token_enc=excluded.access_token_enc,refresh_token_enc=excluded.refresh_token_enc,expires_at=excluded.expires_at,updated_at=CURRENT_TIMESTAMP`,
    [userId, profile.emailAddress, vault.encrypt(tokens.access_token), vault.encrypt(tokens.refresh_token), expiresAt]);
    return profile.emailAddress;
  }
  async tokenRequest(fields: Record<string, string>): Promise<OAuthToken> {
    const response = await this.fetcher(TOKEN_ENDPOINT, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...fields, client_id: this.config.clientId!, client_secret: this.config.clientSecret! }).toString(),
    });
    const data = await response.json().catch(() => ({})) as OAuthToken;
    if (!response.ok) throw new GmailApiError(data.error_description || data.error || "Google OAuth request failed", response.status);
    return data;
  }
  status(userId: number): { connected: boolean; email?: string } {
    const row = this.db.query("SELECT email FROM gmail_connections WHERE user_id=?").get(userId) as { email: string } | null;
    return row ? { connected: true, email: row.email } : { connected: false };
  }
  async disconnect(userId: number): Promise<{ revoked: boolean }> {
    let revoked = false;
    const row = this.db.query("SELECT * FROM gmail_connections WHERE user_id=?").get(userId) as Connection | null;
    if (row && this.vault && this.config.clientId) {
      try {
        const token = this.vault.decrypt(row.refresh_token_enc);
        const response = await this.fetcher("https://oauth2.googleapis.com/revoke", {
          method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString(),
        });
        revoked = response.ok;
      } catch { revoked = false; }
    }
    this.db.transaction(() => {
      this.db.run("DELETE FROM gmail_connections WHERE user_id=?", [userId]);
      this.db.run("DELETE FROM gmail_oauth_states WHERE user_id=?", [userId]);
    })();
    return { revoked };
  }
  private connection(userId: number): Connection {
    this.requireConfig();
    const row = this.db.query("SELECT * FROM gmail_connections WHERE user_id=?").get(userId) as Connection | null;
    if (!row) throw new Error("Gmail isn't connected. Connect a Gmail account in your profile settings first.");
    return row;
  }
  private async accessToken(userId: number, forceRefresh = false): Promise<string> {
    const vault = this.requireConfig();
    const row = this.connection(userId);
    if (!forceRefresh && row.expires_at > Date.now() + 60_000) return vault.decrypt(row.access_token_enc);
    const refreshToken = vault.decrypt(row.refresh_token_enc);
    const tokens = await this.tokenRequest({ refresh_token: refreshToken, grant_type: "refresh_token" });
    if (!tokens.access_token) throw new Error("Google did not return a refreshed access token");
    this.db.run("UPDATE gmail_connections SET access_token_enc=?, expires_at=?, updated_at=CURRENT_TIMESTAMP WHERE user_id=?",
      [vault.encrypt(tokens.access_token), Date.now() + Math.max(60, tokens.expires_in ?? 3600) * 1000, userId]);
    return tokens.access_token;
  }
  private async api(userId: number, path: string, init: RequestInit = {}): Promise<Response> {
    let token = await this.accessToken(userId);
    let response = await this.fetcher(`${API}${path}`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } });
    if (response.status === 401) {
      token = await this.accessToken(userId, true);
      response = await this.fetcher(`${API}${path}`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } });
    }
    return response;
  }
  private async jsonApi(userId: number, path: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const response = await this.api(userId, path, init);
    const data = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const error = data.error as { message?: string } | string | undefined;
      throw new GmailApiError(typeof error === "string" ? error : error?.message || `Gmail API returned ${response.status}`, response.status);
    }
    return data;
  }
  async search(userId: number, query: string, maxResults = 10): Promise<unknown> {
    const params = new URLSearchParams({ maxResults: String(maxResults) });
    if (query.trim()) params.set("q", query.trim());
    const path = `/messages?${params}`;
    this.logger("gmail_search_arguments", { query: query.trim() === "in:inbox" ? "in:inbox" : query.trim() ? "[redacted]" : "", queryLength: query.trim().length, maxResults });
    let response: Response;
    try {
      response = await this.api(userId, path);
    } catch (error) {
      this.logger("gmail_search_request_error", { errorType: error instanceof Error ? error.name : "unknown" });
      throw error;
    }
    this.logger("gmail_search_http_response", { endpoint: "/messages", method: "GET", query: query.trim() === "in:inbox" ? "in:inbox" : query.trim() ? "[redacted]" : "", maxResults, status: response.status });
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      this.logger("gmail_search_invalid_response", { status: response.status, reason: "invalid_json" });
      throw new Error("Gmail returned an unreadable search response.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.logger("gmail_search_invalid_response", { status: response.status, reason: "invalid_json_shape" });
      throw new Error("Gmail returned an invalid search response.");
    }
    const data = parsed as Record<string, unknown>;
    if (!response.ok) {
      const error = data.error as { message?: string } | string | undefined;
      const detail = typeof error === "string" ? error : error?.message;
      this.logger("gmail_search_api_error", { status: response.status });
      throw new GmailApiError(detail || `Gmail API returned ${response.status}`, response.status);
    }
    const estimate = typeof data.resultSizeEstimate === "number" && Number.isFinite(data.resultSizeEstimate) && data.resultSizeEstimate >= 0
      ? data.resultSizeEstimate : undefined;
    const rawMessages = data.messages;
    if (rawMessages === undefined && estimate !== 0) {
      this.logger("gmail_search_invalid_response", { status: response.status, resultSizeEstimate: estimate ?? null, reason: "missing_message_ids" });
      throw new Error("Gmail returned an incomplete search response; message IDs were missing.");
    }
    if (rawMessages !== undefined && (!Array.isArray(rawMessages) || rawMessages.some((item) => !item || typeof item !== "object" || typeof (item as { id?: unknown }).id !== "string" || !(item as { id: string }).id))) {
      this.logger("gmail_search_invalid_response", { status: response.status, resultSizeEstimate: estimate ?? null, reason: "invalid_message_ids" });
      throw new Error("Gmail returned an invalid search response; message IDs could not be read.");
    }
    const messages = (Array.isArray(rawMessages) ? rawMessages : []) as { id: string; threadId?: string }[];
    if (estimate !== undefined && estimate > 0 && messages.length === 0) {
      this.logger("gmail_search_invalid_response", { status: response.status, resultSizeEstimate: estimate, returnedMessageIds: 0, reason: "estimate_ids_mismatch" });
      throw new Error("Gmail reported matching messages but returned no message IDs.");
    }
    this.logger("gmail_search_list_result", { status: response.status, resultSizeEstimate: estimate ?? null, returnedMessageIds: messages.length });
    const settled = await Promise.allSettled(messages.map(async ({ id, threadId }) => {
      const msg = await this.jsonApi(userId, `/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`);
      const headers = this.headers(msg.payload);
      const internalDate = Number(msg.internalDate);
      const date = headers.date || (Number.isFinite(internalDate) && internalDate > 0 ? new Date(internalDate).toISOString() : "");
      return { id, threadId: threadId ?? "", snippet: typeof msg.snippet === "string" ? msg.snippet : "", headers, date };
    }));
    const results = settled.flatMap((result) => {
      if (result.status === "fulfilled") return [result.value];
      const reason = result.reason;
      this.logger("gmail_search_message_retrieval_error", { status: reason instanceof GmailApiError ? reason.status : null, errorType: reason instanceof Error ? reason.name : "unknown" });
      return [];
    });
    const retrievalFailures = settled.length - results.length;
    this.logger("gmail_search_complete", { returnedMessageIds: messages.length, retrievedMessages: results.length, retrievalFailures });
    return { messages: results, resultSizeEstimate: estimate ?? messages.length, returnedMessageIds: messages.length, retrievalFailures };
  }
  async read(userId: number, messageId: string): Promise<unknown> {
    if (typeof messageId !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(messageId)) throw new Error("Enter a valid Gmail message ID");
    const data = await this.jsonApi(userId, `/messages/${encodeURIComponent(messageId)}?format=full`);
    const payload = data.payload as Record<string, unknown> | undefined;
    return { headers: this.headers(payload), body: this.body(payload).slice(0, 50_000), snippet: typeof data.snippet === "string" ? data.snippet : "" };
  }
  private headers(payload: unknown): Record<string, string> {
    const headers = (payload as { headers?: { name: string; value: string }[] } | undefined)?.headers ?? [];
    return Object.fromEntries(headers.filter((h) => ["from", "to", "subject", "date"].includes(h.name.toLowerCase())).map((h) => [h.name.toLowerCase(), h.value]));
  }
  private body(payload: unknown): string {
    const plain = findMimeBody(payload, "text/plain");
    if (plain !== null) return plain;
    const html = findMimeBody(payload, "text/html");
    return html === null ? "" : htmlToText(html);
  }
  async searchAndRead(
    userId: number,
    query: string,
    maxResults = 10,
    searcher: (query: string, maxResults: number) => Promise<unknown> = (q, n) => this.search(userId, q, n),
    reader: (messageId: string) => Promise<unknown> = (messageId) => this.read(userId, messageId),
  ): Promise<unknown> {
    const found = await searcher(query, maxResults) as { messages?: { id?: string; date?: string; headers?: Record<string, string>; snippet?: string }[] };
    const messages = Array.isArray(found.messages) ? found.messages.filter((message) => typeof message.id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(message.id)) : [];
    if (!messages.length) return { emails: [], searchedCount: 0 };
    // Gmail search order is relevance based. For requests for the latest mail, sort matches by the Date header.
    messages.sort((a, b) => (Date.parse(b.date ?? b.headers?.date ?? "") || 0) - (Date.parse(a.date ?? a.headers?.date ?? "") || 0));
    const selected = messages[0]!;
    const email = await reader(selected.id!);
    return { emails: [email], searchedCount: messages.length };
  }
  async createDraft(userId: number, email: { to: string; subject?: string; body: string; cc?: string; bcc?: string }): Promise<unknown> {
    this.validateEmail(email);
    return this.jsonApi(userId, "/drafts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: { raw: this.rawEmail(email) } }) });
  }
  private validateEmail(email: { to: string; subject?: string; body: string; cc?: string; bcc?: string }): void {
    if (!validEmail(email.to) || email.to.length > 254) throw new Error("Enter a valid recipient email address");
    if (email.subject !== undefined && (email.subject.length > 998 || /[\r\n]/.test(email.subject))) throw new Error("Email subject must not contain line breaks and must be at most 998 characters");
    if (!email.body.trim() || email.body.length > 50_000) throw new Error("Email body is required and must be at most 50,000 characters");
    for (const [label, value] of [["CC", email.cc], ["BCC", email.bcc]] as const) {
      if (value === undefined) continue;
      const addresses = value.split(",").map((address) => address.trim());
      if (addresses.length > 20 || addresses.some((address) => !validEmail(address))) throw new Error(`Enter valid ${label} email addresses, separated by commas`);
    }
  }
  private rawEmail(email: { to: string; subject?: string; body: string; cc?: string; bcc?: string }): string {
    const headers = [`To: ${email.to}`];
    if (email.cc) headers.push(`Cc: ${email.cc.split(",").map((address) => address.trim()).join(", ")}`);
    if (email.bcc) headers.push(`Bcc: ${email.bcc.split(",").map((address) => address.trim()).join(", ")}`);
    if (email.subject) {
      const subject = /[^\x20-\x7E]/.test(email.subject) ? `=?UTF-8?B?${Buffer.from(email.subject).toString("base64")}?=` : email.subject;
      headers.push(`Subject: ${subject}`);
    }
    const body = Buffer.from(email.body, "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n");
    headers.push("MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64");
    return b64url(`${headers.join("\r\n")}\r\n\r\n${body}`);
  }
  async send(userId: number, email: { to: string; subject?: string; body: string; cc?: string; bcc?: string }, executionKey: string): Promise<unknown> {
    this.validateEmail(email);
    await this.accessToken(userId);
    const inputHash = sha(JSON.stringify([email.to, email.subject ?? "", email.body, email.cc ?? "", email.bcc ?? ""]));
    const existing = this.db.query("SELECT user_id,input_hash,status,gmail_message_id,error FROM gmail_send_operations WHERE execution_key=?").get(executionKey) as { user_id: number; input_hash: string; status: string; gmail_message_id: string | null; error: string | null } | null;
    if (existing) {
      if (existing.user_id !== userId || existing.input_hash !== inputHash) throw new Error("Email send execution key does not match the approved message");
      if (existing.status === "sent" && existing.gmail_message_id) return { messageId: existing.gmail_message_id, duplicate: true };
      throw new Error("A prior send attempt has no confirmed result. Duplicate sending is blocked; check Gmail Sent before trying again.");
    }
    this.db.run("INSERT INTO gmail_send_operations(execution_key,user_id,input_hash,status) VALUES(?,?,?,'sending')", [executionKey, userId, inputHash]);
    try {
      const response = await this.api(userId, "/messages/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ raw: this.rawEmail(email) }) });
      const data = await response.json().catch(() => ({})) as { id?: string; error?: { message?: string } };
      if (!response.ok) {
        const uncertain = response.status >= 500;
        const message = data.error?.message || `Gmail API returned ${response.status}`;
        this.db.run("UPDATE gmail_send_operations SET status=?,error=?,updated_at=CURRENT_TIMESTAMP WHERE execution_key=?", [uncertain ? "uncertain" : "failed", message.slice(0, 500), executionKey]);
        throw new GmailApiError(message, response.status);
      }
      if (!data.id) {
        this.db.run("UPDATE gmail_send_operations SET status='uncertain',error='Gmail returned no message ID',updated_at=CURRENT_TIMESTAMP WHERE execution_key=?", [executionKey]);
        throw new Error("Gmail did not confirm the send with a message ID");
      }
      this.db.run("UPDATE gmail_send_operations SET status='sent',gmail_message_id=?,updated_at=CURRENT_TIMESTAMP WHERE execution_key=?", [data.id, executionKey]);
      return { messageId: data.id, threadId: (data as { threadId?: string }).threadId };
    } catch (error) {
      const operation = this.db.query("SELECT status FROM gmail_send_operations WHERE execution_key=?").get(executionKey) as { status: string } | null;
      if (operation?.status === "sending") this.db.run("UPDATE gmail_send_operations SET status='uncertain',error=?,updated_at=CURRENT_TIMESTAMP WHERE execution_key=?",
        [error instanceof Error ? error.message.slice(0, 500) : "Network failure during send", executionKey]);
      throw error;
    }
  }
  async toolStatus(userId: number): Promise<unknown> { return this.status(userId); }
}

const emptySchema: JsonSchema = { type: "object", properties: {}, additionalProperties: false };
const searchSchema: JsonSchema = { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 500 }, maxResults: { type: "number" } }, required: ["query"], additionalProperties: false };
const emailSchema: JsonSchema = { type: "object", properties: {
  to: { type: "string", minLength: 6, maxLength: 254, pattern: "^[^\\s@<>]+@[^\\s@<>]+\\.[^\\s@<>]+$" },
  subject: { type: "string", maxLength: 998, pattern: "^[^\\r\\n]*$" },
  body: { type: "string", minLength: 1, maxLength: 50_000 },
  cc: { type: "string", maxLength: 1000, pattern: "^(?:[^\\s,<>@]+@[^\\s,<>@]+\\.[^\\s,<>@]+(?:\\s*,\\s*[^\\s,<>@]+@[^\\s,<>@]+\\.[^\\s,<>@]+)*)?$" },
  bcc: { type: "string", maxLength: 1000, pattern: "^(?:[^\\s,<>@]+@[^\\s,<>@]+\\.[^\\s,<>@]+(?:\\s*,\\s*[^\\s,<>@]+@[^\\s,<>@]+\\.[^\\s,<>@]+)*)?$" },
}, required: ["to", "body"], additionalProperties: false };
export function gmailTools(service: GmailService): ToolDefinition[] {
  return [
    { name: "gmail.get_connection_status", description: "Check whether this user's Gmail account is connected.", inputSchema: emptySchema, permission: "READ", async execute({ userId }) { return { status: "completed", data: service.status(userId) }; } },
    { name: "gmail.search_emails", description: "Search the authenticated user's Gmail mailbox and return matching message headers and snippets.", inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 500 }, maxResults: { type: "number" } }, required: ["query"], additionalProperties: false }, permission: "READ", async execute({ userId }, args) { return { status: "completed", data: await service.search(userId, String(args.query), Math.max(1, Math.min(10, Number(args.maxResults ?? 10)))) }; } },
    { name: "gmail.search_and_read", description: "Search the authenticated user's Gmail mailbox, select the newest matching email, and retrieve its full content. Use when the user asks to open, read, or summarize an email by sender or subject.", inputSchema: searchSchema, permission: "READ", async execute(context, args) {
      const maxResults = Math.max(1, Math.min(10, Number(args.maxResults ?? 10)));
      return { status: "completed", data: await service.searchAndRead(context.userId, String(args.query), maxResults,
        async (query, limit) => (await toolRegistry.execute("gmail.search_emails", context, { query, maxResults: limit })).data,
        async (messageId) => (await toolRegistry.execute("gmail.read_email", context, { messageId })).data) };
    } },
    { name: "gmail.read_email", description: "Read the body and headers of one message from the authenticated user's Gmail mailbox.", inputSchema: { type: "object", properties: { messageId: { type: "string", maxLength: 256 } }, required: ["messageId"], additionalProperties: false }, permission: "READ", async execute({ userId }, args) { return { status: "completed", data: await service.read(userId, String(args.messageId)) }; } },
    { name: "gmail.create_draft", description: "Create a draft in the authenticated user's Gmail account. Requires user approval.", inputSchema: emailSchema, permission: "WRITE", async execute({ userId }, args) { return { status: "completed", data: await service.createDraft(userId, args as { to: string; subject?: string; body: string; cc?: string; bcc?: string }) }; } },
    { name: "gmail.send_email", description: "Send an email from the authenticated user's Gmail account. Include recipient and full body; subject is optional. Requires explicit user approval.", inputSchema: emailSchema, permission: "SEND", async execute({ userId, executionKey }, args) { return { status: "completed", data: await service.send(userId, args as { to: string; subject?: string; body: string; cc?: string; bcc?: string }, executionKey) }; } },
  ];
}

export function registerGmailTools(service: GmailService): void {
  for (const tool of gmailTools(service)) if (!toolRegistry.get(tool.name)) toolRegistry.register(tool);
}
