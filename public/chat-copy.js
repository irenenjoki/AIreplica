export function formatMessageForClipboard(markdown) {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let paragraph = [];
  let list = [];
  let listType = "";
  let code = null;

  const inlineText = (value) => value
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/_(.+?)_/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
  const flushParagraph = () => {
    if (paragraph.length) blocks.push(paragraph.map(inlineText).join("\n"));
    paragraph = [];
  };
  const flushList = () => {
    if (list.length) blocks.push(list.join("\n"));
    list = [];
    listType = "";
  };
  const flushCode = () => {
    blocks.push(code.join("\n"));
    code = null;
  };

  for (const line of lines) {
    if (code !== null) {
      if (/^\s*```\s*$/.test(line)) flushCode();
      else code.push(line);
      continue;
    }
    const fence = line.match(/^\s*```(?:[\w.+-]+)?\s*$/);
    if (fence) {
      flushParagraph(); flushList(); code = [];
      continue;
    }
    if (!line.trim()) { flushParagraph(); flushList(); continue; }
    const heading = line.match(/^#{1,3}\s+(.+)$/);
    if (heading) {
      flushParagraph(); flushList(); blocks.push(inlineText(heading[1]));
      continue;
    }
    const item = line.match(/^\s*(?:([-*])|(\d+)\.)\s+(.+)$/);
    if (item) {
      flushParagraph();
      const type = item[2] ? "ordered" : "unordered";
      if (listType && listType !== type) flushList();
      listType = type;
      list.push(`${item[2] ? `${item[2]}.` : "-"} ${inlineText(item[3])}`);
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  if (code !== null) flushCode();
  flushParagraph(); flushList();
  return blocks.join("\n\n").trim();
}

export function renderedText(element) {
  return String(element?.innerText ?? element?.textContent ?? "");
}

export function codeBlockText(element) {
  return String(element?.textContent ?? "");
}

/** Creates a message-local copy action with independent confirmation state. */
export function createMessageCopyAction(messageText, writer = writeClipboardText, formatMarkdown = true) {
  const formatted = formatMarkdown ? formatMessageForClipboard(messageText) : String(messageText ?? "");
  let copied = false;
  return {
    async copy() {
      copied = await writer(formatted);
      return copied;
    },
    get copied() { return copied; },
  };
}

/** @typedef {{ value: string, style: Record<string, string>, setAttribute(name: string, value: string): void, select(): void, remove(): void }} ClipboardField */
/** @typedef {{ navigator?: { clipboard?: { writeText?: (text: string) => Promise<void> } }, document?: { body?: { appendChild(field: ClipboardField): void }, createElement(tag: string): ClipboardField, execCommand?: (command: string) => boolean } }} ClipboardEnvironment */

/** @param {string} value @param {ClipboardEnvironment} [environment] */
export async function writeClipboardText(value, environment = /** @type {ClipboardEnvironment} */ (globalThis)) {
  const text = String(value ?? "");
  try {
    if (environment.navigator?.clipboard?.writeText) {
      await environment.navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* Try the legacy selection-based clipboard below. */ }

  let field;
  try {
    const doc = environment.document;
    if (!doc?.body || typeof doc.execCommand !== "function") return false;
    field = doc.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.opacity = "0";
    doc.body.appendChild(field);
    field.select();
    return doc.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    field?.remove();
  }
}
