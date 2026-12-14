import { describe, expect, it } from "bun:test";
import { codeBlockText, createMessageCopyAction, formatMessageForClipboard, renderedText, writeClipboardText } from "./public/chat-copy.js";

describe("chat copy text helpers", () => {
  it("copies a whole response with headings, paragraphs, lists and line breaks", () => {
    const source = "# Summary\n\nFirst **paragraph**.\nContinued line.\n\n- One item\n- `two`\n\n1. First step\n2. Second step\n\n```js\nconst value = 1;\n```";
    expect(formatMessageForClipboard(source)).toBe("Summary\n\nFirst paragraph.\nContinued line.\n\n- One item\n- two\n\n1. First step\n2. Second step\n\nconst value = 1;");
  });

  it("copies an individual rendered paragraph without nearby controls", () => {
    const paragraph = { innerText: "Only this paragraph.\nSecond visual line." };
    expect(renderedText(paragraph)).toBe("Only this paragraph.\nSecond visual line.");
  });

  it("copies only the code block text", () => {
    const code = { textContent: "const answer = 42;\nconsole.log(answer);" };
    expect(codeBlockText(code)).toBe("const answer = 42;\nconsole.log(answer);");
  });

  it("uses the legacy clipboard fallback after API rejection and reports total failure", async () => {
    let copied = "";
    const textarea = {
      value: "", style: {}, setAttribute() {}, select() {}, remove() {},
    };
    const environment = {
      navigator: { clipboard: { async writeText() { throw new Error("permission denied"); } } },
      document: {
        body: { appendChild(field: typeof textarea) { copied = field.value; } },
        createElement() { return textarea; },
        execCommand(command: string) { return command === "copy"; },
      },
    };
    expect(await writeClipboardText("fallback text", environment)).toBe(true);
    expect(copied).toBe("fallback text");

    const failed = { navigator: {}, document: { body: { appendChild() {} }, createElement() { return textarea; }, execCommand() { return false; } } };
    expect(await writeClipboardText("can't copy", failed)).toBe(false);
  });

  it("uses navigator.clipboard when it is available", async () => {
    let copied = "";
    const environment = { navigator: { clipboard: { async writeText(text: string) { copied = text; } } } };
    expect(await writeClipboardText("clipboard API text", environment)).toBe(true);
    expect(copied).toBe("clipboard API text");
  });

  it("binds independent copy actions and confirmation state to each message", async () => {
    const copied: string[] = [];
    const writer = async (value: string) => { copied.push(value); return true; };
    const userPrompt = "Please find this.\nKeep this second line exactly.";
    const assistantReply = "# Results\n\nI found **two** messages.";
    const userAction = createMessageCopyAction(userPrompt, writer, false);
    const assistantAction = createMessageCopyAction(assistantReply, writer, true);

    expect(await userAction.copy()).toBe(true);
    expect(userAction.copied).toBe(true);
    expect(assistantAction.copied).toBe(false);
    expect(await assistantAction.copy()).toBe(true);
    expect(assistantAction.copied).toBe(true);
    expect(copied).toEqual([userPrompt, "Results\n\nI found two messages."]);
  });

  it("renders one message-level copy control and shares it across history and streamed replies", async () => {
    const script = await Bun.file(`${import.meta.dir}/public/script.js`).text();
    expect([...script.matchAll(/makeCopyButton\(/g)].length).toBe(2); // declaration plus one message-level use
    expect(script).toContain("addMessageCopyControls(messageElement, messageContent, text, role)");
    expect(script).toContain("addMessageCopyControls(messageEl, contentEl, text)");
    expect(script).not.toContain('makeCopyButton("Copy paragraph"');
    expect(script).not.toContain('makeCopyButton("Copy code"');
  });
});
