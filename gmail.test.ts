import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { initSchema } from "./database";
import { GmailApiError, GmailService, TokenVault, gmailTools, registerGmailTools, validEmail } from "./gmail";
import { toolRegistry, validateToolArguments } from "./tools";
import { createTask, decideTask, runTask } from "./tasks";
import { planChatTurn } from "./task-planner";
import { interpretTaskResults } from "./task-results";

const key = randomBytes(32).toString("base64");
const config = { clientId: "client-id", clientSecret: "client-secret", redirectUri: "http://localhost:3000/api/integrations/gmail/callback", encryptionKey: key };
function makeDb() {
  const db = new Database(":memory:"); initSchema(db);
  db.run("INSERT INTO users(email,password_hash) VALUES ('one@example.test','hash'),('two@example.test','hash')");
  return db;
}
function seedConnection(db: Database, userId = 1, expiresAt = Date.now() + 3600_000) {
  const vault = new TokenVault(key);
  db.run("INSERT INTO gmail_connections(user_id,email,access_token_enc,refresh_token_enc,expires_at) VALUES(?,?,?,?,?)",
    [userId, "one@gmail.com", vault.encrypt("access-token"), vault.encrypt("refresh-token"), expiresAt]);
}
const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("Gmail OAuth and provider", () => {
  it("encrypts tokens with authenticated encryption", () => {
    const vault = new TokenVault(key);
    const encrypted = vault.encrypt("secret-refresh-token");
    expect(encrypted).not.toContain("secret-refresh-token");
    expect(vault.decrypt(encrypted)).toBe("secret-refresh-token");
    const [iv, authTag, ciphertext] = encrypted.split(".");
    const tamperedTag = Buffer.from(authTag!, "base64url"); tamperedTag[0] = tamperedTag[0]! ^ 1;
    expect(() => vault.decrypt(`${iv}.${tamperedTag.toString("base64url")}.${ciphertext}`)).toThrow();
    expect(() => new TokenVault("not-a-32-byte-key")).toThrow("exactly 32 random bytes");
  });

  it("starts OAuth with state, PKCE and the Gmail read, compose and send scopes", () => {
    const db = makeDb(); const service = new GmailService(db, config);
    const url = new URL(service.beginOAuth(1, "session-one"));
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:3000/api/integrations/gmail/callback");
    expect(url.searchParams.get("scope")).toContain("gmail.readonly");
    expect(url.searchParams.get("scope")).toContain("gmail.compose");
    expect(url.searchParams.get("scope")).toContain("gmail.send");
    expect(db.query("SELECT COUNT(*) AS n FROM gmail_oauth_states").get()).toEqual({ n: 1 });
    expect(db.query("SELECT state_hash FROM gmail_oauth_states").get()).not.toEqual({ state_hash: url.searchParams.get("state") });
  });

  it("binds the OAuth callback to both user and initiating session, then encrypts returned tokens", async () => {
    const db = makeDb(); let calls = 0;
    const service = new GmailService(db, config, (async (input: string | URL | Request) => {
      calls++;
      if (String(input).includes("oauth2.googleapis.com/token")) return jsonResponse({ access_token: "a-secret-access", refresh_token: "a-secret-refresh", expires_in: 3600 });
      return jsonResponse({ emailAddress: "one@gmail.com" });
    }) as unknown as typeof fetch);
    const authUrl = new URL(service.beginOAuth(1, "session-one"));
    await expect(service.completeOAuth(2, "session-one", authUrl.searchParams.get("state")!, "auth-code")).rejects.toThrow("invalid or expired");
    expect(calls).toBe(0);
    const email = await service.completeOAuth(1, "session-one", authUrl.searchParams.get("state")!, "auth-code");
    expect(email).toBe("one@gmail.com");
    expect(service.status(1)).toEqual({ connected: true, email: "one@gmail.com" });
    const stored = db.query("SELECT access_token_enc,refresh_token_enc FROM gmail_connections WHERE user_id=1").get() as { access_token_enc: string; refresh_token_enc: string };
    expect(stored.access_token_enc).not.toContain("a-secret-access");
    expect(new TokenVault(key).decrypt(stored.refresh_token_enc)).toBe("a-secret-refresh");
    expect(db.query("SELECT COUNT(*) AS n FROM gmail_oauth_states").get()).toEqual({ n: 0 });
  });

  it("refreshes an expired access token and isolates connections by user", async () => {
    const db = makeDb(); seedConnection(db, 1, Date.now() - 10);
    const seen: string[] = [];
    const service = new GmailService(db, config, (async (input: string | URL | Request) => {
      seen.push(String(input));
      if (String(input).includes("oauth2.googleapis.com/token")) return jsonResponse({ access_token: "fresh-token", expires_in: 3600 });
      return jsonResponse({ messages: [], resultSizeEstimate: 0 });
    }) as unknown as typeof fetch);
    expect(await service.search(1, "from:jobs@example.com")).toEqual({ messages: [], resultSizeEstimate: 0, returnedMessageIds: 0, retrievalFailures: 0 });
    expect(seen[0]).toContain("oauth2.googleapis.com/token");
    expect(seen[1]).toContain("gmail.googleapis.com");
    expect(service.status(2)).toEqual({ connected: false });
    await expect(service.search(2, "in:anywhere")).rejects.toThrow("isn't connected");
  });

  it("reads a full plain-text Gmail message with headers and decodes the body", async () => {
    const db = makeDb(); seedConnection(db);
    let requested = "";
    const service = new GmailService(db, config, (async (input: string | URL | Request) => {
      requested = String(input);
      return jsonResponse({ id: "internal-id", threadId: "internal-thread", snippet: "short preview", payload: {
        mimeType: "text/plain", headers: [
          { name: "From", value: "GitHub <noreply@github.com>" }, { name: "To", value: "one@gmail.com" },
          { name: "Subject", value: "CI/CD workflow failed" }, { name: "Date", value: "Fri, 11 Dec 2026 09:00:00 +0000" },
        ], body: { data: Buffer.from("The deployment failed in CI.").toString("base64url") },
      } });
    }) as unknown as typeof fetch);
    const result = await service.read(1, "message_123");
    expect(requested).toContain("format=full");
    expect(result).toEqual({ headers: {
      from: "GitHub <noreply@github.com>", to: "one@gmail.com", subject: "CI/CD workflow failed", date: "Fri, 11 Dec 2026 09:00:00 +0000",
    }, body: "The deployment failed in CI.", snippet: "short preview" });
    expect(JSON.stringify(result)).not.toContain("internal-id");
    expect(JSON.stringify(result)).not.toContain("internal-thread");
  });

  it("decodes HTML-only and nested multipart message bodies", async () => {
    const db = makeDb(); seedConnection(db);
    const html = Buffer.from("<html><body><p>Build&nbsp;failed &amp; needs attention.</p><script>secret()</script></body></html>").toString("base64url");
    const plain = Buffer.from("Plain alternative body").toString("base64url");
    const bodies = [
      { mimeType: "text/html", body: { data: html } },
      { mimeType: "multipart/mixed", parts: [{ mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: html } }] }, { mimeType: "text/plain", body: { data: plain } }] },
    ];
    let index = 0;
    const service = new GmailService(db, config, (async () => jsonResponse({ payload: bodies[index++] })) as unknown as typeof fetch);
    expect((await service.read(1, "html-id") as { body: string }).body).toBe("Build failed & needs attention.");
    expect((await service.read(1, "multipart-id") as { body: string }).body).toBe("Plain alternative body");
  });

  it("rejects missing or invalid IDs and surfaces Gmail not-found errors", async () => {
    const db = makeDb(); seedConnection(db); let calls = 0;
    const service = new GmailService(db, config, (async () => { calls++; return jsonResponse({ error: { message: "Message not found" } }, 404); }) as unknown as typeof fetch);
    await expect(service.read(1, "")).rejects.toThrow("valid Gmail message ID");
    await expect(service.read(1, "bad/id")).rejects.toThrow("valid Gmail message ID");
    expect(calls).toBe(0);
    await expect(service.read(1, "valid-id")).rejects.toBeInstanceOf(GmailApiError);
    expect(calls).toBe(1);
  });

  it("searches, selects the newest match, and reads its full contents through the registered task tool", async () => {
    const db = makeDb(); seedConnection(db); const calls: string[] = [];
    const service = new GmailService(db, config, (async (input: string | URL | Request) => {
      const url = String(input); calls.push(url);
      if (url.includes("/messages?") && !url.includes("format=")) return jsonResponse({ messages: [
        { id: "older", threadId: "t1" }, { id: "newer", threadId: "t2" },
      ] });
      const id = url.includes("/messages/newer?") ? "newer" : "older";
      return jsonResponse({ id, snippet: "preview", payload: { mimeType: "text/plain", headers: [
        { name: "Subject", value: id === "newer" ? "Latest CI failure" : "Old CI failure" }, { name: "Date", value: id === "newer" ? "Fri, 11 Dec 2026 12:00:00 +0000" : "Thu, 10 Dec 2026 12:00:00 +0000" },
      ], body: { data: Buffer.from(`${id} full body`).toString("base64url") } } });
    }) as unknown as typeof fetch);
    for (const name of ["gmail.get_connection_status", "gmail.search_emails", "gmail.search_and_read", "gmail.read_email", "gmail.create_draft", "gmail.send_email"]) toolRegistry.unregister(name);
    registerGmailTools(service);
    expect(toolRegistry.get("gmail.read_email")).toBeDefined();
    expect(toolRegistry.get("gmail.search_and_read")).toBeDefined();
    const plannerConfig = { url: "http://ollama.test", model: "test", numCtx: 2048, numPredict: 300, temperature: undefined, think: undefined, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000, totalTimeoutMs: 1000 };
    const decision = await planChatTurn(plannerConfig, { message: "Open my latest GitHub CI/CD failure email and summarize it", history: [], fetcher: async () => jsonResponse({ message: { content: '{"intent":"conversation"}' } }) });
    expect(decision.kind).toBe("task");
    if (decision.kind !== "task") throw new Error("Expected planner to create an email read task");
    expect(decision.steps[0]?.tool).toBe("gmail.search_and_read");
    expect(decision.steps[0]?.args.query).toContain("GitHub CI/CD failure");
    const task = createTask(db, { userId: 1, instruction: "Open latest GitHub CI failure", title: decision.title, plan: decision.steps });
    const completed = await runTask(db, 1, task.id);
    expect(completed?.status).toBe("completed");
    const stored = JSON.parse(completed!.results_json);
    expect(stored[0].emails[0].body).toBe("newer full body");
    expect(stored[0].emails[0].headers.subject).toBe("Latest CI failure");
    expect(calls.some((url) => url.includes("/messages/newer?format=full"))).toBe(true);
    let ollamaPrompt = "";
    const summary = await interpretTaskResults(plannerConfig, { title: decision.title, instruction: "Summarize the latest GitHub email", tools: decision.steps.map((step) => step.tool), results: stored }, async (_url, init) => {
      ollamaPrompt = String(init?.body);
      return jsonResponse({ message: { content: "The latest GitHub email reports a CI failure." } });
    });
    expect(ollamaPrompt).toContain("newer full body");
    expect(summary).toContain("CI failure");
    const directRead = createTask(db, { userId: 1, instruction: "Read this Gmail message", plan: [{ tool: "gmail.read_email", args: { messageId: "newer" }, permission: "READ" }] });
    expect((await runTask(db, 1, directRead.id))?.status).toBe("completed");
    await expect(service.searchAndRead(2, "from:github")).rejects.toThrow("isn't connected");
  });

  it("plans the constrained five-message Gmail search and maps real sender, subject, and date metadata read-only", async () => {
    const db = makeDb(); seedConnection(db);
    const calls: { url: string; method: string }[] = [];
    const service = new GmailService(db, config, (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({ url: url.toString(), method });
      if (url.pathname.endsWith("/messages") && !url.pathname.includes("/messages/")) {
        return jsonResponse({ resultSizeEstimate: 2, messages: [{ id: "msg-one", threadId: "thread-one" }, { id: "msg-two", threadId: "thread-two" }] });
      }
      const id = url.pathname.endsWith("msg-one") ? "msg-one" : "msg-two";
      return jsonResponse({
        id, internalDate: id === "msg-one" ? "1796989200000" : "1796985600000", snippet: "Actual message preview",
        payload: { headers: [
          { name: "From", value: id === "msg-one" ? "Alice Example <alice@example.com>" : "Bob Example <bob@example.com>" },
          { name: "Subject", value: id === "msg-one" ? "Quarterly update" : "Project notes" },
          { name: "Date", value: id === "msg-one" ? "Fri, 11 Dec 2026 09:00:00 +0000" : "Fri, 11 Dec 2026 08:00:00 +0000" },
        ] },
      });
    }) as unknown as typeof fetch);
    for (const name of ["gmail.get_connection_status", "gmail.search_emails", "gmail.search_and_read", "gmail.read_email", "gmail.create_draft", "gmail.send_email"]) toolRegistry.unregister(name);
    registerGmailTools(service);
    const plannerConfig = { url: "http://ollama.test", model: "qwen-test", numCtx: 2048, numPredict: 300, temperature: undefined, think: undefined, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000, totalTimeoutMs: 1000 };
    const instruction = "Set maxResults to 5. Do not add date filters, sorting operators or limit operators to the Gmail query. Return the actual sender, subject and date for each message. Do not modify anything.";
    let classifierCalled = false;
    const decision = await planChatTurn(plannerConfig, {
      message: instruction, history: [],
      fetcher: async () => { classifierCalled = true; throw new Error("Ollama classifier should not gate this explicit request"); },
    });
    expect(classifierCalled).toBe(false);
    expect(decision).toMatchObject({ kind: "task", steps: [{ tool: "gmail.search_emails", args: { query: "", maxResults: 5 }, permission: "READ" }] });
    if (decision.kind !== "task") throw new Error("Expected a Gmail search task");
    const task = createTask(db, { userId: 1, instruction, title: decision.title, plan: decision.steps });
    const completed = await runTask(db, 1, task.id);
    expect(completed?.status).toBe("completed");
    const results = JSON.parse(completed!.results_json);
    expect(results[0].messages).toEqual([
      { id: "msg-one", threadId: "thread-one", snippet: "Actual message preview", headers: { from: "Alice Example <alice@example.com>", subject: "Quarterly update", date: "Fri, 11 Dec 2026 09:00:00 +0000" }, date: "Fri, 11 Dec 2026 09:00:00 +0000" },
      { id: "msg-two", threadId: "thread-two", snippet: "Actual message preview", headers: { from: "Bob Example <bob@example.com>", subject: "Project notes", date: "Fri, 11 Dec 2026 08:00:00 +0000" }, date: "Fri, 11 Dec 2026 08:00:00 +0000" },
    ]);
    expect(calls[0]?.method).toBe("GET");
    const searchUrl = new URL(calls[0]!.url);
    expect(searchUrl.searchParams.get("maxResults")).toBe("5");
    expect(searchUrl.searchParams.has("q")).toBe(false);
    expect(decodeURIComponent(calls[0]!.url)).not.toMatch(/(?:after|before|newer|older|newer_than|older_than|sort|order|limit):/i);
    expect(calls.slice(1).every((call) => call.method === "GET" && call.url.includes("format=metadata"))).toBe(true);
    expect(calls.every((call) => call.method === "GET" && !/\/modify(?:\?|$)|\/trash(?:\?|$)|\/delete(?:\?|$)/.test(call.url))).toBe(true);

    let summaryPrompt = "";
    const summary = await interpretTaskResults(plannerConfig, { title: "Search Gmail", instruction, tools: ["gmail.search_emails"], results }, async (_url, init) => {
      summaryPrompt = String(init?.body);
      return jsonResponse({ message: { content: "I found 2 emails. Alice Example <alice@example.com> — Quarterly update — Fri, 11 Dec 2026 09:00:00 +0000. Bob Example <bob@example.com> — Project notes — Fri, 11 Dec 2026 08:00:00 +0000." } });
    });
    expect(summaryPrompt).toBe("");
    expect(summary).toContain("Alice Example");
    expect(summary).toContain("Quarterly update");
    expect(summary).toContain("Fri, 11 Dec 2026");
    expect(summary).not.toContain("msg-one");

    const confirmed = await planChatTurn(plannerConfig, {
      message: "yes",
      history: [{ role: "user", content: instruction }, { role: "assistant", content: "I can help you compose a Gmail query. Would you like to proceed with that?" }],
      fetcher: async () => { throw new Error("Ollama classifier should not gate a confirmation to this read-only search"); },
    });
    expect(confirmed).toMatchObject({ kind: "task", steps: [{ tool: "gmail.search_emails", args: { query: "", maxResults: 5 } }] });
    for (const name of ["gmail.get_connection_status", "gmail.search_emails", "gmail.search_and_read", "gmail.read_email", "gmail.create_draft", "gmail.send_email"]) toolRegistry.unregister(name);
  });

  it("plans a general latest-inbox request as in:inbox with exactly five results", async () => {
    const db = makeDb();
    for (const name of ["gmail.get_connection_status", "gmail.search_emails", "gmail.search_and_read", "gmail.read_email", "gmail.create_draft", "gmail.send_email"]) toolRegistry.unregister(name);
    registerGmailTools(new GmailService(db, config));
    const plannerConfig = { url: "http://ollama.test", model: "qwen-test", numCtx: 2048, numPredict: 300, temperature: undefined, think: undefined, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000, totalTimeoutMs: 1000 };
    const decision = await planChatTurn(plannerConfig, {
      message: "Search my inbox for the 5 latest messages. Show the sender, subject, date and a short preview of each. Do not modify anything.",
      history: [], fetcher: async () => { throw new Error("The inbox search is deterministic"); },
    });
    expect(decision).toMatchObject({ kind: "task", steps: [{ tool: "gmail.search_emails", args: { query: "in:inbox", maxResults: 5 }, permission: "READ" }] });
    for (const name of ["gmail.get_connection_status", "gmail.search_emails", "gmail.search_and_read", "gmail.read_email", "gmail.create_draft", "gmail.send_email"]) toolRegistry.unregister(name);
    db.close();
  });

  it("keeps all successful Gmail message details when one retrieval fails and rejects malformed or failed searches", async () => {
    const db = makeDb(); seedConnection(db);
    const logs: { event: string; fields: Record<string, unknown> }[] = [];
    let call = 0;
    const service = new GmailService(db, config, (async (input: string | URL | Request) => {
      call++;
      const url = new URL(String(input));
      if (url.pathname.endsWith("/messages")) return jsonResponse({ resultSizeEstimate: 2, messages: [{ id: "first" }, { id: "second" }] });
      if (url.pathname.endsWith("/second")) return jsonResponse({ error: { message: "private detail" } }, 503);
      return jsonResponse({ snippet: "first preview", payload: { headers: [{ name: "From", value: "Sender <sender@example.com>" }, { name: "Subject", value: "Actual subject" }, { name: "Date", value: "Sat, 12 Dec 2026 09:00:00 +0000" }] } });
    }) as unknown as typeof fetch, (event, fields) => logs.push({ event, fields }));
    const result = await service.search(1, "in:inbox", 5) as { messages: { headers: Record<string, string>; snippet: string }[]; retrievalFailures: number };
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({ snippet: "first preview", headers: { from: "Sender <sender@example.com>", subject: "Actual subject", date: "Sat, 12 Dec 2026 09:00:00 +0000" } });
    expect(result.retrievalFailures).toBe(1);
    expect(call).toBe(3);
    expect(logs.map((log) => log.event)).toContain("gmail_search_message_retrieval_error");
    expect(JSON.stringify(logs)).not.toContain("sender@example.com");
    expect(JSON.stringify(logs)).not.toContain("private detail");

    const invalid = new GmailService(db, config, (async () => jsonResponse({ resultSizeEstimate: 3 })) as unknown as typeof fetch);
    await expect(invalid.search(1, "in:inbox", 5)).rejects.toThrow("incomplete search response");
    const failed = new GmailService(db, config, (async () => jsonResponse({ error: { message: "Gmail unavailable" } }, 503)) as unknown as typeof fetch);
    await expect(failed.search(1, "in:inbox", 5)).rejects.toThrow("Gmail unavailable");
  });

  it("runs the inbox-latest search through Gmail and renders all five returned messages", async () => {
    const db = makeDb(); seedConnection(db);
    const calls: URL[] = [];
    const service = new GmailService(db, config, (async (input: string | URL | Request) => {
      const url = new URL(String(input)); calls.push(url);
      if (url.pathname.endsWith("/messages")) return jsonResponse({ resultSizeEstimate: 5, messages: Array.from({ length: 5 }, (_, i) => ({ id: `mail-${i + 1}`, threadId: `thread-${i + 1}` })) });
      const number = Number(url.pathname.match(/mail-(\d+)/)?.[1]);
      return jsonResponse({ snippet: `Preview ${number}`, payload: { headers: [
        { name: "From", value: `Sender ${number} <sender${number}@example.com>` },
        { name: "Subject", value: `Subject ${number}` },
        { name: "Date", value: `Sat, 12 Dec 2026 0${number}:00:00 +0000` },
      ] } });
    }) as unknown as typeof fetch);
    const results = await service.search(1, "in:inbox", 5) as { messages: unknown[] };
    expect(calls[0]?.searchParams.get("q")).toBe("in:inbox");
    expect(calls[0]?.searchParams.get("maxResults")).toBe("5");
    expect(results.messages).toHaveLength(5);
    const rendered = await interpretTaskResults({ url: "http://ollama.test", model: "test", numCtx: 2048, numPredict: 300, temperature: undefined, think: undefined, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000, totalTimeoutMs: 1000 }, {
      title: "Search Gmail", instruction: "Search my inbox for the 5 latest messages", tools: ["gmail.search_emails"], results: [results],
    });
    for (let number = 1; number <= 5; number++) {
      expect(rendered).toContain(`sender${number}@example.com`);
      expect(rendered).toContain(`Subject ${number}`);
      expect(rendered).toContain(`Sat, 12 Dec 2026 0${number}:00:00 +0000`);
      expect(rendered).toContain(`Preview ${number}`);
    }
    expect(calls.every((url) => url.pathname.endsWith("/messages") || url.searchParams.get("format") === "metadata")).toBe(true);
    db.close();
  });

  it("sends only once for an execution key and records Gmail's message ID", async () => {
    const db = makeDb(); seedConnection(db);
    let sends = 0; let raw = "";
    const service = new GmailService(db, config, (async (_input: string | URL | Request, init?: RequestInit) => {
      sends++;
      raw = String((JSON.parse(String(init?.body)) as { raw: string }).raw);
      return jsonResponse({ id: "gmail-message-id", threadId: "gmail-thread-id" });
    }) as unknown as typeof fetch);
    const email = { to: "recruiter@example.com", subject: "Job Application", body: "Hello, are there open roles?" };
    expect(await service.send(1, email, "task-1:0:hash")).toMatchObject({ messageId: "gmail-message-id" });
    expect(await service.send(1, email, "task-1:0:hash")).toMatchObject({ messageId: "gmail-message-id", duplicate: true });
    expect(sends).toBe(1);
    expect(Buffer.from(raw, "base64url").toString()).toContain("To: recruiter@example.com");
    expect(db.query("SELECT status,gmail_message_id FROM gmail_send_operations").get()).toEqual({ status: "sent", gmail_message_id: "gmail-message-id" });
  });

  it("plans a plain send request, shows the exact message for approval, then sends via the connected account", async () => {
    const db = makeDb(); seedConnection(db); let sentRaw = ""; let apiCalls = 0;
    const service = new GmailService(db, config, (async (_input: string | URL | Request, init?: RequestInit) => {
      apiCalls++;
      sentRaw = String((JSON.parse(String(init?.body)) as { raw: string }).raw);
      return jsonResponse({ id: "accepted-by-gmail" });
    }) as unknown as typeof fetch);
    toolRegistry.unregister("gmail.send_email");
    registerGmailTools(service);
    const plannerConfig = { url: "http://ollama.test", model: "test", numCtx: 2048, numPredict: 300, temperature: undefined, think: undefined, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000, totalTimeoutMs: 1000 };
    const decision = await planChatTurn(plannerConfig, {
      message: "Send an email to wawerui009@gmail.com saying Hellllooooooooo", history: [],
      fetcher: async () => jsonResponse({ message: { content: '{"intent":"conversation"}' } }),
    });
    expect(decision).toMatchObject({ kind: "task", steps: [{ tool: "gmail.send_email", args: { to: "wawerui009@gmail.com", body: "Hellllooooooooo" }, permission: "SEND" }] });
    if (decision.kind !== "task") throw new Error("Expected send task");
    const task = createTask(db, { userId: 1, instruction: "Send email", plan: decision.steps });
    expect(task.status).toBe("awaiting_approval");
    expect((await runTask(db, 1, task.id))?.status).toBe("awaiting_approval");
    expect(apiCalls).toBe(0);
    decideTask(db, 1, task.id, "approve");
    expect((await runTask(db, 1, task.id))?.status).toBe("completed");
    expect(apiCalls).toBe(1);
    const message = Buffer.from(sentRaw, "base64url").toString();
    expect(message).toContain("To: wawerui009@gmail.com");
    expect(message).toContain("Subject: Hellllooooooooo");
    expect(Buffer.from(message.split("\r\n\r\n").at(-1)!, "base64").toString()).toBe("Hellllooooooooo");
  });

  it("turns a recipient request and follow-up body into a composed preview that sends only after approval", async () => {
    const db = makeDb(); seedConnection(db); let gmailAccepted = false;
    const service = new GmailService(db, config, (async (input: string | URL | Request) => {
      if (String(input).includes("/messages/send")) { gmailAccepted = true; return jsonResponse({ id: "sent-from-preview" }); }
      return jsonResponse({});
    }) as unknown as typeof fetch);
    toolRegistry.unregister("gmail.send_email");
    registerGmailTools(service);
    const plannerConfig = { url: "http://ollama.test", model: "test", numCtx: 2048, numPredict: 300, temperature: undefined, think: undefined, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000, totalTimeoutMs: 1000 };
    const request = "Send an email to wawerui009@gmail.com";
    const firstTurn = await planChatTurn(plannerConfig, {
      message: request, history: [], fetcher: async () => jsonResponse({ message: { content: '{"intent":"conversation"}' } }),
    });
    expect(firstTurn).toMatchObject({ kind: "clarification", question: "What would you like the email to say?" });
    if (firstTurn.kind !== "clarification") throw new Error("Expected email-body clarification");
    const body = "Hellllooooooooo";
    const secondTurn = await planChatTurn(plannerConfig, {
      message: body,
      history: [{ role: "user", content: request }, { role: "assistant", content: firstTurn.question }],
      fetcher: async () => jsonResponse({ message: { content: JSON.stringify({
        intent: "task", title: "Compose greeting", steps: [{ tool: "gmail.send_email", args: { to: "wrong@example.test", subject: "Hello", body } }], unavailable: [],
      }) } }),
    });
    expect(secondTurn).toMatchObject({ kind: "task", steps: [{ tool: "gmail.send_email", args: { to: "wawerui009@gmail.com", subject: "Hello", body }, permission: "SEND" }] });
    if (secondTurn.kind !== "task") throw new Error("Expected an email preview task");
    const task = createTask(db, { userId: 1, instruction: `${request}: ${body}`, title: secondTurn.title, plan: secondTurn.steps });
    expect(task.status).toBe("awaiting_approval");
    expect(gmailAccepted).toBe(false);
    expect((await runTask(db, 1, task.id))?.status).toBe("awaiting_approval");
    expect(gmailAccepted).toBe(false);
    decideTask(db, 1, task.id, "approve");
    expect((await runTask(db, 1, task.id))?.status).toBe("completed");
    expect(gmailAccepted).toBe(true);
  });

  it("encodes optional CC/BCC and refreshes an expired token before sending", async () => {
    const db = makeDb(); seedConnection(db, 1, Date.now() - 10); let sendBody = ""; const urls: string[] = [];
    const service = new GmailService(db, config, (async (input: string | URL | Request, init?: RequestInit) => {
      urls.push(String(input));
      if (String(input).includes("oauth2.googleapis.com/token")) return jsonResponse({ access_token: "fresh-token", expires_in: 3600 });
      sendBody = String(init?.body);
      return jsonResponse({ id: "accepted-by-gmail" });
    }) as unknown as typeof fetch);
    await service.send(1, { to: "to@example.com", subject: "Hello", body: "Body", cc: "cc@example.com", bcc: "bcc@example.com" }, "cc-bcc-key");
    const message = Buffer.from((JSON.parse(sendBody) as { raw: string }).raw, "base64url").toString();
    expect(urls[0]).toContain("oauth2.googleapis.com/token");
    expect(urls[1]).toContain("/messages/send");
    expect(message).toContain("To: to@example.com");
    expect(message).toContain("Cc: cc@example.com");
    expect(message).toContain("Bcc: bcc@example.com");
    expect(message).toContain("Subject: Hello");
    expect(Buffer.from(message.split("\r\n\r\n").at(-1)!, "base64").toString()).toBe("Body");
    await expect(service.send(1, { to: "to@example.com", body: "Body", cc: "bad-address" }, "bad-cc-key")).rejects.toThrow("valid CC");
  });

  it("blocks uncertain duplicate sends and reports Gmail API errors", async () => {
    const db = makeDb(); seedConnection(db);
    const networkFailure = new GmailService(db, config, (async () => { throw new Error("socket closed"); }) as unknown as typeof fetch);
    const email = { to: "person@example.com", subject: "Hello", body: "Test" };
    await expect(networkFailure.send(1, email, "uncertain-key")).rejects.toThrow("socket closed");
    const retry = new GmailService(db, config, (async () => jsonResponse({ id: "should-not-send" })) as unknown as typeof fetch);
    await expect(retry.send(1, email, "uncertain-key")).rejects.toThrow("Duplicate sending is blocked");
    const errorDb = makeDb(); seedConnection(errorDb);
    const failed = new GmailService(errorDb, config, (async () => jsonResponse({ error: { message: "Insufficient permission" } }, 403)) as unknown as typeof fetch);
    await expect(failed.send(1, email, "failed-key")).rejects.toBeInstanceOf(GmailApiError);
  });

  it("validates tool schemas and revokes/deletes a user's connection on disconnect", async () => {
    const db = makeDb(); seedConnection(db, 1);
    const service = new GmailService(db, config, (async () => new Response(null, { status: 200 })) as unknown as typeof fetch);
    const tools = gmailTools(service);
    expect(tools.map((tool) => tool.name)).toEqual([
      "gmail.get_connection_status", "gmail.search_emails", "gmail.search_and_read", "gmail.read_email", "gmail.create_draft", "gmail.send_email",
    ]);
    const sendTool = tools.find((tool) => tool.name === "gmail.send_email")!;
    expect(validateToolArguments(sendTool.inputSchema, { to: "bad", subject: "x", body: "x" })).toBe(false);
    expect(validEmail("ok@example.com")).toBe(true);
    expect(validEmail("not-an-email")).toBe(false);
    expect(await service.disconnect(1)).toEqual({ revoked: true });
    expect(service.status(1)).toEqual({ connected: false });
  });
});
