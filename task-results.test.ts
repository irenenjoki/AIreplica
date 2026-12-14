import { describe, expect, it } from "bun:test";
import { describeToolProgress, interpretTaskResults, sanitizeToolResult } from "./task-results";
import type { LlmConfig } from "./llm";

const config: LlmConfig = {
  url: "http://ollama.test", model: "test-model", numCtx: 4096, numPredict: 512,
  temperature: undefined, think: undefined, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000, totalTimeoutMs: 1000,
};
const ok = (content: string) => new Response(JSON.stringify({ message: { content } }), { status: 200 });

describe("tool result interpretation", () => {
  it("formats Gmail search records without exposing IDs or delegating factual counts to Ollama", async () => {
    const source = { messages: [{ id: "private-message-id", threadId: "private-thread-id", snippet: "Some jobs failed.", headers: { from: "GitHub", subject: "CI workflow failed", date: "December 11, 2026" } }], resultSizeEstimate: 1 };
    let calls = 0;
    const reply = await interpretTaskResults(config, { title: "Search inbox", instruction: "Find GitHub failures", tools: ["gmail.search_emails"], results: [source] }, async () => {
      calls++;
      return ok("I found one GitHub email. **CI workflow failed** — December 11, 2026. Preview: Some jobs failed.");
    });
    expect(reply).toContain("I found 1 message");
    expect(reply).toContain("GitHub");
    expect(reply).toContain("CI workflow failed");
    expect(reply).toContain("Some jobs failed.");
    expect(reply).not.toContain("private-message-id");
    expect(reply).not.toContain("{\"messages\"");
    expect(calls).toBe(0);
    // The structured record itself remains untouched for task auditing/storage.
    expect(source.messages[0]?.id).toBe("private-message-id");
  });

  it("renders five actual Gmail messages with sender, subject, date, and preview", async () => {
    const messages = Array.from({ length: 5 }, (_, index) => ({
      id: `private-id-${index}`, threadId: `private-thread-${index}`,
      headers: { from: `Sender ${index + 1} <sender${index + 1}@example.com>`, subject: `Subject ${index + 1}`, date: `Sat, 12 Dec 2026 0${index}:00:00 +0000` },
      date: `Sat, 12 Dec 2026 0${index}:00:00 +0000`, snippet: `Preview ${index + 1}`,
    }));
    const reply = await interpretTaskResults(config, { title: "Search inbox", instruction: "Show 5 latest", tools: ["gmail.search_emails"], results: [{ messages, resultSizeEstimate: 5 }] }, async () => { throw new Error("Search cards are formatted from provider data"); });
    expect(reply).toContain("I found 5 messages");
    for (let i = 1; i <= 5; i++) {
      expect(reply).toContain(`sender${i}@example.com`);
      expect(reply).toContain(`Subject ${i}`);
      expect(reply).toContain(`Preview ${i}`);
    }
    expect(reply).not.toContain("private-id");
    expect(reply).not.toContain("private-thread");
  });

  it("distinguishes missing message details and partial retrieval failures from a confirmed empty search", async () => {
    const missing = await interpretTaskResults(config, { title: "Search", instruction: "Search inbox", tools: ["gmail.search_emails"], results: [{ messages: [{ headers: {}, snippet: "" }], resultSizeEstimate: 1 }] });
    expect(missing).toContain("I found 1 message");
    expect(missing).toContain("Subject: Unavailable");
    const failed = await interpretTaskResults(config, { title: "Search", instruction: "Search inbox", tools: ["gmail.search_emails"], results: [{ messages: [], resultSizeEstimate: 2, returnedMessageIds: 2, retrievalFailures: 2 }] });
    expect(failed).toContain("found matching messages");
    expect(failed).not.toContain("couldn't find any matching emails");
    const unknown = await interpretTaskResults(config, { title: "Search", instruction: "Search inbox", tools: ["gmail.search_emails"], results: [{}] });
    expect(unknown).toContain("couldn't verify");
  });

  it("passes full decoded email contents and headers to Ollama for a read summary", async () => {
    let prompt = "";
    const reply = await interpretTaskResults(config, {
      title: "Read email", instruction: "Open and summarize this email", tools: ["gmail.read_email"],
      results: [{ headers: { from: "GitHub <noreply@github.com>", to: "user@example.com", subject: "Build failed", date: "December 11, 2026" }, body: "The release pipeline failed because a test timed out." }],
    }, async (_url, init) => { prompt = String(init?.body); return ok("GitHub reports that the release pipeline failed because a test timed out."); });
    expect(prompt).toContain("The release pipeline failed because a test timed out.");
    expect(reply).toContain("test timed out");
  });

  it("streams Ollama's interpreted response through the task result layer", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(encoder.encode('{"message":{"content":"I found the email."},"done":false}\n'));
      controller.enqueue(encoder.encode('{"message":{"content":" The build failed."},"done":true}\n'));
      controller.close();
    } });
    const chunks: string[] = [];
    const reply = await interpretTaskResults(config, { title: "Read", instruction: "Read email", tools: ["gmail.read_email"], results: [{ body: "Build failed." }] }, async (_url, init) => {
      expect(JSON.parse(String(init?.body)).stream).toBe(true);
      return new Response(body);
    }, undefined, (chunk) => chunks.push(chunk));
    expect(chunks.join("")).toBe(reply);
    expect(reply).toContain("I found the email.");
  });

  it("explains empty searches without asking the model to invent results", async () => {
    let calls = 0;
    const reply = await interpretTaskResults(config, { title: "Search", instruction: "Find email", tools: ["gmail.search_emails"], results: [{ messages: [], resultSizeEstimate: 0 }] }, async () => { calls++; return ok("should not be used"); });
    expect(reply).toBe("I couldn't find any matching emails.");
    expect(calls).toBe(0);
  });

  it("turns tool errors into understandable responses and keeps safe fallback text", async () => {
    const reply = await interpretTaskResults(config, { title: "Read email", instruction: "Open it", tools: ["gmail.read_email"], results: [], failure: "Gmail API returned 404: Message not found" }, async () => {
      throw new Error("A failed action should not be sent to Ollama for reinterpretation");
    });
    expect(reply).toContain("Message not found");
    const fallback = await interpretTaskResults(config, { title: "Read", instruction: "Read", tools: ["gmail.read_email"], results: [], failure: "Bearer abc123" }, async () => { throw new Error("Ollama offline"); });
    expect(fallback).not.toContain("abc123");
    expect(fallback).toContain("[redacted]");
    const sendFailure = await interpretTaskResults(config, {
      title: "Send email", instruction: "Send the email", tools: ["gmail.send_email"], results: [], failure: "Insufficient Gmail permission (403)",
    }, async () => ok("The email was sent successfully."));
    expect(sendFailure).toContain("couldn't complete");
    expect(sendFailure).not.toContain("sent successfully");
  });

  it("redacts provider identifiers recursively and formats tool progress for people", () => {
    const clean = sanitizeToolResult({ id: "m1", nested: { threadId: "t1", token: "secret", subject: "CI failed" }, snippet: "Failure" });
    expect(clean).toEqual({ nested: { subject: "CI failed" }, snippet: "Failure" });
    expect(describeToolProgress("gmail.search_emails", 0)).toBe("I'm searching your inbox…");
    expect(describeToolProgress("jobs.search", 1)).toBe("I'm searching for the requested information…");
  });
});
