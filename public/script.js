import { createMessageCopyAction } from "./chat-copy.js";

// ============================
// AUTH STATE
// ============================

let currentUser = null;

const authScreen = document.getElementById("authScreen");
const app = document.getElementById("app");
const appStartup = document.getElementById("appStartup");
const loginForm = document.getElementById("loginForm");
const registerForm = document.getElementById("registerForm");
const showRegister = document.getElementById("showRegister");
const showLogin = document.getElementById("showLogin");
const authError = document.getElementById("authError");
const logoutBtn = document.getElementById("logoutBtn");

// Older versions kept a copy of the chat in localStorage and sent it to the
// server. History now comes from the server's database, so drop the old copy.
localStorage.removeItem("conversation");

const MAX_MESSAGE_CHARS = 8000;
const MAX_FILES_PER_MESSAGE = 5;

fetch("/api/model-info")
  .then((response) => response.ok ? response.json() : null)
  .then((info) => {
    if (!info?.model) return;
    document.querySelectorAll("[data-model-name]").forEach((element) => {
      element.textContent = info.model;
    });
    const retention = info.retentionDays
      ? `Chats are deleted automatically ${info.retentionDays} days after their last message.`
      : "Chats are kept until you delete them.";
    document.querySelectorAll("[data-retention]").forEach((element) => {
      element.textContent = retention;
    });
  })
  .catch(() => {});
const userName = document.getElementById("userName");
const userEmail = document.getElementById("userEmail");
const userAvatar = document.getElementById("userAvatar");


// ============================
// THEME
// ============================

const themeToggle = document.getElementById("themeToggle");

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("theme", theme);
}

const savedTheme = localStorage.getItem("theme") || "light";
applyTheme(savedTheme);

themeToggle.addEventListener("click", () => {
  const current = document.documentElement.getAttribute("data-theme");
  applyTheme(current === "dark" ? "light" : "dark");
});


// ============================
// PASSWORD VISIBILITY TOGGLE
// ============================

document.querySelectorAll(".password-toggle").forEach((btn) => {
  btn.addEventListener("click", () => {
    const input = document.getElementById(btn.dataset.target);
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    btn.classList.toggle("showing", !showing);
    btn.title = showing ? "Show password" : "Hide password";
    btn.setAttribute("aria-label", btn.title);
  });
});


// ============================
// AUTH HELPERS
// ============================

function showAuthError(message) {
  authError.classList.remove("success");
  authError.textContent = message;
  authError.classList.remove("hidden");
}

function showAuthSuccess(message) {
  authError.classList.add("success");
  authError.textContent = message;
  authError.classList.remove("hidden");
}

function hideAuthError() {
  authError.classList.add("hidden");
  authError.classList.remove("success");
}

function showAuthScreen() {
  appStartup.classList.add("hidden");
  authScreen.classList.remove("hidden");
  app.classList.add("hidden");
}

function showApp() {
  appStartup.classList.add("hidden");
  authScreen.classList.add("hidden");
  app.classList.remove("hidden");
}

function updateUserUI(user) {
  currentUser = user;
  userName.textContent = user.name || "User";
  userEmail.textContent = user.email;
  userAvatar.textContent = (user.name || user.email).charAt(0).toUpperCase();
}

async function checkAuth() {
  try {
    const response = await fetch("/api/auth/me");
    const data = await response.json();
    if (data.user) {
      updateUserUI(data.user);
      showApp();
      await loadActiveConversation();
      loadConversations();
    } else {
      showAuthScreen();
    }
  } catch {
    showAuthScreen();
  }
}

async function login(email, password) {
  hideAuthError();
  const response = await fetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  const data = await response.json();
  if (!response.ok) {
    showAuthError(data.error || "Login failed");
    return false;
  }
  updateUserUI(data.user);
  showView("chat");
  showApp();
  if (data.reactivated) showToast("Welcome back! Your account has been reactivated.");
  await loadActiveConversation();
  loadConversations();
  return true;
}

function showToast(message) {
  document.querySelector(".info-toast")?.remove();
  const toast = document.createElement("div");
  toast.className = "delete-toast info-toast";
  toast.setAttribute("role", "status");
  toast.textContent = message;
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add("show"));
  setTimeout(() => toast.remove(), 5000);
}

async function register(name, email, password) {
  hideAuthError();
  const response = await fetch("/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, email, password })
  });
  const data = await response.json();
  if (!response.ok) {
    showAuthError(data.error || "Registration failed");
    return false;
  }

  registerForm.reset();
  registerForm.classList.add("hidden");
  loginForm.classList.remove("hidden");
  document.getElementById("loginEmail").value = email;
  showAuthSuccess(data.message || "Registration successful. Please check your email to verify your account, then sign in.");
  return true;
}

async function logout() {
  stopGenerating();
  await fetch("/api/auth/logout", { method: "POST" });
  currentUser = null;
  activeConversationId = null;
  activeConversationTitle = null;
  saveActiveConversation();
  showWelcome();
  showView("chat");
  showAuthScreen();
}

function showWelcome() {
  const template = document.getElementById("welcomeTemplate");
  messages.innerHTML = "";
  messages.appendChild(template.content.cloneNode(true));
  // Re-apply the retention text fetched at startup.
  const known = document.querySelector("#authScreen [data-retention]");
  messages.querySelectorAll("[data-retention]").forEach((el) => {
    if (known) el.textContent = known.textContent;
  });
  document.querySelectorAll("#messages [data-model-name]").forEach((el) => {
    const label = document.querySelector(".sidebar-title [data-model-name]");
    if (label) el.textContent = label.textContent;
  });
}


// ============================
// AUTH FORM HANDLERS
// ============================

const forgotForm = document.getElementById("forgotForm");
const resetForm = document.getElementById("resetForm");
const AUTH_FORMS = { login: loginForm, register: registerForm, forgot: forgotForm, reset: resetForm };

function showAuthForm(name) {
  for (const [key, form] of Object.entries(AUTH_FORMS)) {
    form.classList.toggle("hidden", key !== name);
  }
  hideAuthError();
  AUTH_FORMS[name].querySelector("input")?.focus();
}

showRegister.addEventListener("click", () => showAuthForm("register"));
showLogin.addEventListener("click", () => showAuthForm("login"));
document.getElementById("showForgot").addEventListener("click", () => {
  const typed = document.getElementById("loginEmail").value.trim();
  showAuthForm("forgot");
  if (typed) document.getElementById("forgotEmail").value = typed;
});
document.querySelectorAll(".back-to-login").forEach((btn) => {
  btn.addEventListener("click", () => showAuthForm("login"));
});

forgotForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  hideAuthError();
  const email = document.getElementById("forgotEmail").value.trim();
  const submitBtn = forgotForm.querySelector(".auth-submit");
  submitBtn.disabled = true;
  submitBtn.textContent = "Sending...";
  try {
    const response = await fetch("/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Couldn't send the reset email.");
    showAuthSuccess(data.message);
  } catch (error) {
    showAuthError(error.message);
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Send reset link";
  }
});

// The token from the emailed link (?reset=...). It's removed from the address
// bar straight away so it doesn't stay in browser history.
let resetToken = null;

resetForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  hideAuthError();
  const password = document.getElementById("resetPassword").value;
  const confirm = document.getElementById("resetPasswordConfirm").value;
  if (password !== confirm) {
    showAuthError("The two passwords don't match.");
    return;
  }
  const submitBtn = resetForm.querySelector(".auth-submit");
  submitBtn.disabled = true;
  submitBtn.textContent = "Resetting...";
  try {
    const response = await fetch("/api/auth/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: resetToken, password })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Couldn't reset your password.");
    resetToken = null;
    resetForm.reset();
    showAuthForm("login");
    showAuthSuccess(data.message);
  } catch (error) {
    showAuthError(error.message);
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Reset password";
  }
});

loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("loginEmail").value.trim();
  const password = document.getElementById("loginPassword").value;
  const submitBtn = loginForm.querySelector(".auth-submit");
  submitBtn.disabled = true;
  submitBtn.textContent = "Signing in...";
  const success = await login(email, password);
  submitBtn.disabled = false;
  submitBtn.textContent = "Sign in";
});

registerForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = document.getElementById("registerName").value.trim();
  const email = document.getElementById("registerEmail").value.trim();
  const password = document.getElementById("registerPassword").value;
  const submitBtn = registerForm.querySelector(".auth-submit");
  submitBtn.disabled = true;
  submitBtn.textContent = "Creating...";
  const success = await register(name, email, password);
  submitBtn.disabled = false;
  submitBtn.textContent = "Create account";
});

logoutBtn.addEventListener("click", logout);


// ============================
// CONVERSATION STATE
// ============================

const messageInput = document.getElementById("messageInput");
const sendBtn = document.getElementById("sendBtn");
const messages = document.getElementById("messages");
const typing = document.getElementById("typing");
const typingText = typing.querySelector(".typing-text");
const newChatBtn = document.getElementById("newChatBtn");
const conversationList = document.getElementById("conversationList");
const fileInput = document.getElementById("fileInput");
const attachBtn = document.getElementById("attachBtn");
const attachmentList = document.getElementById("attachmentList");

let activeConversationId = null;
let activeConversationTitle = null;
let conversationLoadSequence = 0;
let chatViewGeneration = 0;

function saveActiveConversation() {
  if (activeConversationId) {
    localStorage.setItem("activeConversationId", activeConversationId.toString());
  } else {
    localStorage.removeItem("activeConversationId");
  }
}

async function loadActiveConversation() {
  const id = localStorage.getItem("activeConversationId");
  if (id) {
    await loadConversation(parseInt(id, 10));
  }
}


// ============================
// FILE ATTACHMENTS
// ============================

let pendingAttachments = []; // { id, filename, uploading }

function renderAttachments() {
  if (pendingAttachments.length === 0) {
    attachmentList.classList.add("hidden");
    attachmentList.innerHTML = "";
    return;
  }

  attachmentList.classList.remove("hidden");
  attachmentList.innerHTML = "";

  pendingAttachments.forEach((att) => {
    const chip = document.createElement("div");
    chip.className = "attachment-chip" + (att.uploading ? " uploading" : "");

    const label = document.createElement("span");
    label.textContent = att.uploading
      ? `Uploading and extracting ${att.filename}...`
      : att.truncated ? `${att.filename} (only the first part will be read)` : att.filename;
    if (att.truncated) label.title = "This file is long, so only its first 8,000 characters are sent to the AI.";
    chip.appendChild(label);

    if (!att.uploading) {
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.textContent = "×";
      removeBtn.addEventListener("click", () => {
        pendingAttachments = pendingAttachments.filter((a) => a !== att);
        renderAttachments();
      });
      chip.appendChild(removeBtn);
    }

    attachmentList.appendChild(chip);
  });
}

async function uploadFile(file) {
  if (pendingAttachments.length >= MAX_FILES_PER_MESSAGE) {
    alert(`You can attach up to ${MAX_FILES_PER_MESSAGE} files per message.`);
    return;
  }
  const pending = { id: null, filename: file.name, uploading: true, truncated: false };
  pendingAttachments.push(pending);
  renderAttachments();

  try {
    const formData = new FormData();
    formData.append("file", file);

    const response = await fetch("/api/upload", { method: "POST", body: formData });
    const data = await response.json();

    if (!response.ok) throw new Error(data.error || "Upload failed");

    pending.id = data.file.id;
    pending.truncated = Boolean(data.file.truncated);
    pending.uploading = false;
    renderAttachments();
  } catch (error) {
    pendingAttachments = pendingAttachments.filter((a) => a !== pending);
    renderAttachments();
    alert(error.message || "Upload failed");
  }
}

attachBtn.addEventListener("click", () => fileInput.click());

fileInput.addEventListener("change", () => {
  const files = Array.from(fileInput.files || []);
  files.forEach(uploadFile);
  fileInput.value = "";
});


// ============================
// LOAD CONVERSATIONS
// ============================

async function loadConversations() {
  try {
    const response = await fetch("/api/conversations");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Failed to load conversations");

    conversationList.innerHTML = "";
    data.conversations.forEach((conv) => {
      const item = document.createElement("div");
      item.className = "conversation-item";

      const btn = document.createElement("button");
      btn.className = "conversation";
      btn.dataset.id = conv.id;
      if (conv.id === activeConversationId) btn.classList.add("active");
      btn.textContent = conv.title;
      btn.addEventListener("click", () => loadConversation(conv.id));

      const del = document.createElement("button");
      del.className = "delete-conv";
      del.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>`;
      del.title = "Delete conversation";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        showDeleteConfirm(conv.id);
      });

      item.appendChild(btn);
      item.appendChild(del);
      conversationList.appendChild(item);
    });
  } catch (error) {
    console.error("Failed to load conversations:", error);
  }
}


// ============================
// LOAD SINGLE CONVERSATION
// ============================

function markActiveConversationInList() {
  conversationList.querySelectorAll(".conversation").forEach((btn) => {
    btn.classList.toggle("active", parseInt(btn.dataset.id, 10) === activeConversationId);
  });
}

async function loadConversation(id) {
  const sequence = ++conversationLoadSequence;
  chatViewGeneration++;
  stopGenerating();
  showView("chat");
  try {
    const response = await fetch(`/api/conversations/${id}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Failed to load conversation");
    if (sequence !== conversationLoadSequence) return;

    activeConversationId = id;
    activeConversationTitle = data.conversation.title;
    saveActiveConversation();
    markActiveConversationInList();

    messages.innerHTML = "";
    data.messages.forEach((msg) => addMessage(msg.role, msg.content, msg.attachments || [], msg.id));
    await loadConversationTasks(id, sequence);

    messageInput.focus();
  } catch (error) {
    if (sequence !== conversationLoadSequence) return;
    console.error("Failed to load conversation:", error);
    activeConversationId = null;
    activeConversationTitle = null;
    saveActiveConversation();
  }
}


// ============================
// SEND MESSAGE (STREAMING)
// ============================

let currentRequest = null; // AbortController while a reply is streaming

function setGenerating(isGenerating) {
  sendBtn.classList.toggle("stop", isGenerating);
  sendBtn.textContent = isGenerating ? "■" : "↑";
  sendBtn.title = isGenerating ? "Stop generating" : "Send";
  sendBtn.setAttribute("aria-label", sendBtn.title);
}

async function sendMessage() {
  const message = messageInput.value.trim();
  if (!message) return;

  if (message.length > MAX_MESSAGE_CHARS) {
    alert(`Your message is too long (max ${MAX_MESSAGE_CHARS.toLocaleString()} characters). Attach long text as a file instead.`);
    return;
  }

  if (pendingAttachments.some((a) => a.uploading)) {
    alert("Please wait for the attachment to finish uploading.");
    return;
  }

  document.getElementById("welcome")?.remove();
  const viewGeneration = ++chatViewGeneration;

  const attachedNames = pendingAttachments.map((a) => a.filename);
  if (typingText) typingText.textContent = attachedNames.length ? "Reading document" : "Thinking";
  const userMessageElement = addMessage("user", message, attachedNames);
  messageInput.value = "";
  typing.style.display = "flex";

  const aiMessageEl = createStreamingMessage("assistant");
  let fullResponse = "";
  currentRequest = new AbortController();
  const requestController = currentRequest;
  setGenerating(true);

  try {
    // Only the new message is sent: the server reads earlier turns from its database.
    const body = { message, requestId: crypto.randomUUID() };
    if (activeConversationId) body.conversationId = activeConversationId;
    if (pendingAttachments.length) body.fileIds = pendingAttachments.map((a) => a.id);
    pendingAttachments = [];
    renderAttachments();

    const response = await fetch("/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: currentRequest.signal
    });

    if (!response.ok || !response.body) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(errData.error || "Something went wrong");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (viewGeneration !== chatViewGeneration) break;
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (!line.trim()) continue;
        let json;
        try {
          json = JSON.parse(line);
        } catch {
          continue;
        }

        if (json.conversationId && !activeConversationId) {
          activeConversationId = json.conversationId;
          saveActiveConversation();
          loadConversations();
        }
        if (json.status === "reading_document" || json.status === "thinking") {
          if (typingText) typingText.textContent = json.status === "reading_document" ? "Reading document" : "Thinking";
          typing.style.display = "flex";
        }
        if (json.progress) {
          if (typing.style.display !== "none") typing.style.display = "none";
          fullResponse += `${json.progress}\n`;
          appendToStreamingMessage(aiMessageEl, `${json.progress}\n`);
        }
        if (json.task) {
          if (json.task.message_id) userMessageElement.dataset.messageId = String(json.task.message_id);
          renderTaskCard(json.task);
        }
        if (json.chunk) {
          if (typing.style.display !== "none") typing.style.display = "none";
          fullResponse += json.chunk;
          appendToStreamingMessage(aiMessageEl, json.chunk);
        }
        if (json.done) {
          finalizeStreamingMessage(aiMessageEl, fullResponse);
        }
      }
    }
  } catch (error) {
    if (error.name === "AbortError") {
      // The user pressed Stop. The server saves what was generated and marks it as stopped.
      const note = "[Reply stopped before it finished.]";
      fullResponse = fullResponse ? `${fullResponse}\n\n${note}` : note;
      finalizeStreamingMessage(aiMessageEl, fullResponse);
    } else {
      console.error("Chat error:", error);
      if (fullResponse) {
        finalizeStreamingMessage(aiMessageEl, `${fullResponse}\n\n[Connection lost before the reply finished.]`);
      } else {
        aiMessageEl.remove();
        addMessage("assistant", `Error: ${error.message}`);
      }
    }
  } finally {
    if (currentRequest === requestController) {
      currentRequest = null;
      setGenerating(false);
      typing.style.display = "none";
      messageInput.focus();
    }
  }
}


// ============================
// STREAMING MESSAGE HELPERS
// ============================

function createStreamingMessage(role) {
  const messageElement = document.createElement("div");
  messageElement.className = `message ${role}`;

  const avatar = document.createElement("div");
  avatar.className = "message-avatar";
  if (role === "user") avatar.textContent = "You";
  else avatar.innerHTML = '<img src="/arisa-icon.png" alt="ARISA" />';

  const messageContent = document.createElement("div");
  messageContent.className = "message-content";
  messageContent.textContent = "";

  const body = document.createElement("div");
  body.className = "message-body";
  body.appendChild(messageContent);

  messageElement.appendChild(avatar);
  messageElement.appendChild(body);
  messages.appendChild(messageElement);
  messages.scrollTop = messages.scrollHeight;
  return messageElement;
}

function appendToStreamingMessage(messageEl, chunk) {
  const contentEl = messageEl.querySelector(".message-content");
  contentEl.textContent += chunk;
  messages.scrollTop = messages.scrollHeight;
}

function finalizeStreamingMessage(messageEl, text) {
  if (!text) return;
  const contentEl = messageEl.querySelector(".message-content");
  renderMessageMarkdown(contentEl, text);
  addMessageCopyControls(messageEl, contentEl, text);
}

function appendInlineMarkdown(parent, text) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g);
  parts.forEach((part) => {
    if (!part) return;
    if (part.startsWith("**") && part.endsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = part.slice(2, -2);
      parent.appendChild(strong);
    } else if (part.startsWith("`") && part.endsWith("`")) {
      const code = document.createElement("code");
      code.textContent = part.slice(1, -1);
      parent.appendChild(code);
    } else if (part.startsWith("*") && part.endsWith("*")) {
      const emphasis = document.createElement("em");
      emphasis.textContent = part.slice(1, -1);
      parent.appendChild(emphasis);
    } else parent.appendChild(document.createTextNode(part));
  });
}

function renderMessageMarkdown(container, text) {
  container.replaceChildren();
  let paragraph = null;
  let list = null;
  let listType = null;
  let codeLines = null;
  const flushCode = () => {
    if (codeLines === null) return;
    const pre = document.createElement("pre");
    pre.className = "message-code-block";
    const code = document.createElement("code");
    code.textContent = codeLines.join("\n");
    pre.appendChild(code);
    container.appendChild(pre);
    codeLines = null;
  };
  text.split("\n").forEach((line) => {
    if (codeLines !== null) {
      if (/^\s*```\s*$/.test(line)) flushCode();
      else codeLines.push(line);
      return;
    }
    if (/^\s*```(?:[\w.+-]+)?\s*$/.test(line)) {
      paragraph = null; list = null; listType = null; codeLines = [];
      return;
    }
    if (!line.trim()) { paragraph = null; list = null; listType = null; return; }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    const listItem = line.match(/^\s*(?:([-*])|(\d+)\.)\s+(.+)$/);
    if (heading) {
      paragraph = null; list = null; listType = null;
      const element = document.createElement(`h${heading[1].length + 2}`);
      appendInlineMarkdown(element, heading[2]); container.appendChild(element);
    } else if (listItem) {
      paragraph = null;
      const type = listItem[2] ? "ol" : "ul";
      if (!list || listType !== type) { list = document.createElement(type); container.appendChild(list); listType = type; }
      const item = document.createElement("li"); appendInlineMarkdown(item, listItem[3]); list.appendChild(item);
    } else {
      list = null; listType = null;
      if (!paragraph) { paragraph = document.createElement("p"); container.appendChild(paragraph); }
      else paragraph.appendChild(document.createElement("br"));
      appendInlineMarkdown(paragraph, line);
    }
  });
  flushCode();
}

function makeCopyButton(label, copyAction) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "copy-control";
  button.title = label;
  button.setAttribute("aria-label", label);
  const icon = document.createElement("span");
  icon.className = "copy-control-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = '<svg class="copy-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="13" height="13" rx="2"></rect><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"></path></svg><svg class="check-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"></path></svg>';
  const feedback = document.createElement("span");
  feedback.className = "copy-feedback";
  feedback.setAttribute("aria-live", "polite");
  button.append(icon, feedback);
  let resetTimer;
  button.addEventListener("click", async () => {
    clearTimeout(resetTimer);
    const copied = await copyAction.copy();
    button.classList.toggle("copied", copied);
    button.classList.toggle("copy-failed", !copied);
    feedback.textContent = copied ? "Copied!" : "Couldn't copy";
    button.title = copied ? "Copied!" : "Copy failed";
    button.setAttribute("aria-label", copied ? `${label.replace(/^Copy /, "")} copied` : "Copy failed. Try again");
    resetTimer = setTimeout(() => {
      button.classList.remove("copied", "copy-failed");
      feedback.textContent = "";
      button.title = label;
      button.setAttribute("aria-label", label);
    }, 1800);
  });
  return button;
}

function addMessageCopyControls(messageEl, contentEl, sourceText, role = "assistant") {
  messageEl.querySelector(".message-copy-toolbar")?.remove();
  const toolbar = document.createElement("div");
  toolbar.className = "message-copy-toolbar";
  toolbar.appendChild(makeCopyButton("Copy message", createMessageCopyAction(sourceText, undefined, role === "assistant")));
  contentEl.after(toolbar);
}

function taskStepLabel(tool) {
  const labels = {
    "gmail.search_emails": "Search Gmail",
    "gmail.search_and_read": "Find and open matching email",
    "gmail.read_email": "Read email",
    "gmail.create_draft": "Create email draft",
    "gmail.send_email": "Send email",
  };
  return labels[tool] || String(tool || "Task step").split(/[._-]/).filter(Boolean).slice(1).join(" ").replace(/\b\w/g, (letter) => letter.toUpperCase()) || "Task step";
}

async function loadConversationTasks(conversationId, sequence = conversationLoadSequence) {
  try {
    const response = await fetch(`/api/tasks?conversationId=${encodeURIComponent(conversationId)}`);
    if (!response.ok) return;
    const data = await response.json();
    if (sequence !== conversationLoadSequence || activeConversationId !== Number(conversationId)) return;
    (data.tasks || []).forEach((task) => renderTaskCard({ ...task, gmailConnected: data.gmailConnected }));
  } catch (error) { console.error("Failed to load task cards:", error); }
}

function renderEmailPreview(task, sendStep) {
  const review = document.createElement("section");
  review.className = "email-review";
  const addField = (label, value, className) => {
    const wrap = document.createElement("div");
    const caption = document.createElement("strong"); caption.textContent = label;
    const content = document.createElement(className === "email-body-preview" ? "pre" : "p");
    content.className = className; content.textContent = value || "";
    wrap.append(caption, content); review.appendChild(wrap);
  };
  addField("To", sendStep.args?.to, "email-value");
  if (sendStep.args?.cc) addField("CC", sendStep.args.cc, "email-value");
  if (sendStep.args?.bcc) addField("BCC", sendStep.args.bcc, "email-value");
  addField("Subject", sendStep.args?.subject || "(no subject)", "email-value");
  addField("Message", sendStep.args?.body, "email-body-preview");
  if (task.status === "completed") {
    const sent = document.createElement("p");
    sent.className = "email-sent-confirmation";
    sent.setAttribute("role", "status");
    sent.textContent = "Sent successfully through your connected Gmail account.";
    review.appendChild(sent);
  } else if (task.status === "failed") {
    const failure = document.createElement("p");
    failure.className = "email-send-error";
    failure.setAttribute("role", "alert");
    failure.textContent = `Email not sent: ${task.error || "Gmail could not complete the request."}`;
    review.appendChild(failure);
  }
  if (task.status === "awaiting_approval") {
    const edit = document.createElement("button");
    edit.type = "button"; edit.className = "btn-secondary"; edit.textContent = "Edit email";
    const form = document.createElement("form"); form.className = "email-edit-form hidden";
    const to = document.createElement("input"); to.type = "email"; to.required = true; to.maxLength = 254; to.value = sendStep.args?.to || "";
    const subject = document.createElement("input"); subject.maxLength = 998; subject.value = sendStep.args?.subject || "";
    const body = document.createElement("textarea"); body.required = true; body.maxLength = 50000; body.rows = 9; body.value = sendStep.args?.body || "";
    const cc = document.createElement("input"); cc.type = "text"; cc.maxLength = 1000; cc.value = sendStep.args?.cc || "";
    const bcc = document.createElement("input"); bcc.type = "text"; bcc.maxLength = 1000; bcc.value = sendStep.args?.bcc || "";
    [["Recipient", to], ["CC (optional, comma-separated)", cc], ["BCC (optional, comma-separated)", bcc], ["Subject (optional)", subject], ["Message", body]].forEach(([label, input]) => {
      const field = document.createElement("label"); field.textContent = label; field.appendChild(input); form.appendChild(field);
    });
    const save = document.createElement("button"); save.type = "submit"; save.className = "btn-primary"; save.textContent = "Save edited email";
    const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "btn-secondary"; cancel.textContent = "Cancel";
    form.append(save, cancel);
    edit.addEventListener("click", () => { form.classList.remove("hidden"); edit.classList.add("hidden"); });
    cancel.addEventListener("click", () => renderTaskCard(task));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      editTaskEmail(task.id, { to: to.value.trim(), cc: cc.value, bcc: bcc.value, subject: subject.value, body: body.value });
    });
    review.append(edit, form);
  }
  return review;
}

function renderTaskCard(task) {
  if (!task?.id) return;
  const messageId = Number(task.message_id);
  const anchor = Number.isSafeInteger(messageId) && messageId > 0
    ? messages.querySelector(`.message[data-message-id="${messageId}"]`)
    : null;
  // Keep task history separate. A task with no origin message (legacy or created through
  // the standalone task API) is not eligible to appear in the current chat.
  if (!anchor) return;
  document.querySelector(`[data-task-id="${CSS.escape(task.id)}"]`)?.remove();
  const card = document.createElement("article");
  card.className = "task-card";
  card.dataset.taskId = task.id;
  card.dataset.messageId = String(messageId);
  const heading = document.createElement("div");
  heading.className = "task-card-heading";
  const title = document.createElement("strong");
  title.textContent = task.title || task.instruction || "Assistant task";
  const status = document.createElement("span");
  status.className = `task-status task-status-${task.status}`;
  status.textContent = String(task.status || "pending").replaceAll("_", " ");
  heading.append(title, status);
  card.appendChild(heading);
  if (task.title && task.instruction) {
    const description = document.createElement("p");
    description.textContent = task.instruction;
    card.appendChild(description);
  }

  let steps = [];
  let stepStatuses = [];
  try { steps = JSON.parse(task.plan_json || "[]"); } catch {}
  try { stepStatuses = JSON.parse(task.step_status_json || "[]"); } catch {}
  if (steps.length) {
    const list = document.createElement("ol");
    list.className = "task-steps";
    steps.forEach((step, index) => {
      const item = document.createElement("li");
      const state = stepStatuses[index] || (index < (task.current_step || 0) ? "completed" : "pending");
      const done = state === "completed";
      item.classList.toggle("complete", done);
      item.classList.toggle("failed", state === "failed");
      item.textContent = `${state === "completed" ? "✓ " : state === "failed" ? "Failed: " : state === "running" ? "In progress: " : ""}${taskStepLabel(step.tool)}`;
      list.appendChild(item);
    });
    card.appendChild(list);
  }
  if (task.status === "failed") {
    const detail = document.createElement("p");
    detail.className = "task-error";
    detail.textContent = task.error || "The task could not be completed.";
    card.appendChild(detail);
  }
  if (Array.isArray(task.unavailable) && task.unavailable.length) {
    const missing = document.createElement("p");
    missing.className = "task-error";
    missing.textContent = `Unavailable integrations: ${task.unavailable.join(", ")}`;
    card.appendChild(missing);
  }

  const sendStep = steps.find((step) => step.tool === "gmail.send_email");
  if (sendStep) card.appendChild(renderEmailPreview(task, sendStep));

  const actions = document.createElement("div");
  actions.className = "task-actions";
  if (task.status === "awaiting_approval") {
    const approve = document.createElement("button");
    approve.className = "btn-primary";
    approve.textContent = sendStep ? "Send" : "Approve action";
    if (sendStep && task.gmailConnected === false) approve.disabled = true;
    approve.addEventListener("click", () => sendStep ? approveAndSendEmail(task.id) : decideTask(task.id, "approve"));
    const reject = document.createElement("button");
    reject.className = "btn-secondary";
    reject.textContent = "Reject";
    reject.addEventListener("click", () => decideTask(task.id, "reject"));
    if (sendStep && task.gmailConnected === false) {
      const connect = document.createElement("button"); connect.className = "btn-secondary"; connect.textContent = "Connect Gmail";
      connect.addEventListener("click", () => { window.location.href = "/api/gmail/connect"; });
      actions.append(connect, reject);
    } else actions.append(approve, reject);
  } else if (task.status === "approved") {
    const run = document.createElement("button");
    run.className = "btn-primary";
    run.textContent = "Run approved task";
    run.addEventListener("click", () => runApprovedTask(task.id));
    actions.appendChild(run);
  } else if (task.status === "failed" && /permission|scope|403/i.test(String(task.error || ""))) {
    const reconnect = document.createElement("button"); reconnect.className = "btn-primary"; reconnect.textContent = "Reconnect Gmail";
    reconnect.addEventListener("click", () => { window.location.href = "/api/gmail/connect"; });
    actions.appendChild(reconnect);
    const retry = document.createElement("button"); retry.className = "btn-secondary"; retry.textContent = "Retry after reconnecting";
    retry.addEventListener("click", () => retryTask(task.id)); actions.appendChild(retry);
  } else if (task.status === "failed" && task.error?.includes("Gmail isn't connected")) {
    const connect = document.createElement("button"); connect.className = "btn-primary"; connect.textContent = "Connect Gmail";
    connect.addEventListener("click", () => { window.location.href = "/api/gmail/connect"; });
    actions.appendChild(connect);
    const retry = document.createElement("button"); retry.className = "btn-secondary"; retry.textContent = "Retry after connecting";
    retry.addEventListener("click", () => retryTask(task.id)); actions.appendChild(retry);
  } else if (task.status === "failed" && steps.length && !String(task.error || "").startsWith("Required integration unavailable:")) {
    const retry = document.createElement("button");
    retry.className = "btn-secondary";
    retry.textContent = "Retry failed step";
    retry.addEventListener("click", () => retryTask(task.id));
    actions.appendChild(retry);
  }
  if (actions.childElementCount) card.appendChild(actions);
  let insertionPoint = anchor;
  while (insertionPoint.nextElementSibling?.classList.contains("task-card") && insertionPoint.nextElementSibling.dataset.messageId === String(messageId)) {
    insertionPoint = insertionPoint.nextElementSibling;
  }
  insertionPoint.after(card);
  messages.scrollTop = messages.scrollHeight;
}

async function decideTask(taskId, decision) {
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/${decision}`, { method: "POST" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Approval could not be saved");
    renderTaskCard(data.task);
  } catch (error) { alert(error.message); }
}

async function editTaskEmail(taskId, email) {
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/email`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(email) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Email edits could not be saved");
    renderTaskCard(data.task);
  } catch (error) { alert(error.message); }
}

async function approveAndSendEmail(taskId) {
  const button = document.querySelector(`[data-task-id="${CSS.escape(taskId)}"] .task-actions button`);
  if (button) { button.disabled = true; button.textContent = "Sending…"; }
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/approve-and-run`, { method: "POST" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Email could not be sent");
    renderTaskCard(data.task);
  } catch (error) { alert(error.message); }
}

async function runApprovedTask(taskId) {
  const button = document.querySelector(`[data-task-id="${CSS.escape(taskId)}"] .task-actions button`);
  if (button) { button.disabled = true; button.textContent = "Running…"; }
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/run`, { method: "POST" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Task could not run");
    renderTaskCard(data.task);
  } catch (error) { alert(error.message); }
}

async function retryTask(taskId) {
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/retry`, { method: "POST" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Task could not be retried");
    renderTaskCard(data.task);
  } catch (error) { alert(error.message); }
}


// ============================
// ADD MESSAGE
// ============================

function addMessage(role, text, attachmentNames = [], messageId = null) {
  const messageElement = document.createElement("div");
  messageElement.className = `message ${role}`;
  if (messageId !== null && messageId !== undefined) messageElement.dataset.messageId = String(messageId);

  const avatar = document.createElement("div");
  avatar.className = "message-avatar";
  if (role === "user") avatar.textContent = "You";
  else avatar.innerHTML = '<img src="/arisa-icon.png" alt="ARISA" />';

  const messageContent = document.createElement("div");
  messageContent.className = "message-content";
  if (role === "assistant") renderMessageMarkdown(messageContent, text);
  else messageContent.textContent = text;

  const body = document.createElement("div");
  body.className = "message-body";
  body.appendChild(messageContent);

  messageElement.appendChild(avatar);
  messageElement.appendChild(body);
  addMessageCopyControls(messageElement, messageContent, text, role);

  if (attachmentNames.length) {
    const attachmentNote = document.createElement("div");
    attachmentNote.className = "message-attachments";
    attachmentNote.textContent = `📎 ${attachmentNames.join(", ")}`;
    messageElement.appendChild(attachmentNote);
  }

  messages.appendChild(messageElement);
  messages.scrollTop = messages.scrollHeight;
  return messageElement;
}


// ============================
// DELETE CONFIRMATION TOAST
// ============================

function showDeleteConfirm(id) {
  const existing = document.querySelector(".delete-toast");
  if (existing) existing.remove();

  const toast = document.createElement("div");
  toast.className = "delete-toast";
  toast.innerHTML = `
    <span>Are you sure you want to delete?</span>
    <div class="toast-actions">
      <button class="toast-cancel">Cancel</button>
      <button class="toast-confirm">Delete</button>
    </div>
  `;
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add("show"));

  toast.querySelector(".toast-cancel").addEventListener("click", () => toast.remove());
  toast.querySelector(".toast-confirm").addEventListener("click", async () => {
    toast.remove();
    await deleteConversation(id);
  });
}


// ============================
// DELETE CONVERSATION
// ============================

async function deleteConversation(id) {
  try {
    const response = await fetch(`/api/conversations/${id}`, { method: "DELETE" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Failed to delete conversation");

    if (activeConversationId === id) {
      stopGenerating();
      activeConversationId = null;
      activeConversationTitle = null;
      saveActiveConversation();
      showWelcome();
    }
    loadConversations();
  } catch (error) {
    console.error("Failed to delete conversation:", error);
  }
}


// ============================
// NEW CHAT
// ============================

function stopGenerating() {
  if (currentRequest) currentRequest.abort();
}

newChatBtn.addEventListener("click", () => {
  conversationLoadSequence++;
  chatViewGeneration++;
  stopGenerating();
  showView("chat");
  activeConversationId = null;
  activeConversationTitle = null;
  saveActiveConversation();
  markActiveConversationInList();
  showWelcome();
  messageInput.value = "";
  messageInput.focus();
});


// ============================
// VIEWS (chat / profile / settings)
// ============================

const chatView = document.getElementById("chatView");
const profileView = document.getElementById("profileView");
const settingsView = document.getElementById("settingsView");
const profileBtn = document.getElementById("profileBtn");

function showView(name) {
  chatView.classList.toggle("hidden", name !== "chat");
  profileView.classList.toggle("hidden", name !== "profile");
  settingsView.classList.toggle("hidden", name !== "settings");
  profileBtn.classList.toggle("active", name === "profile" || name === "settings");
  if (name === "chat") messageInput.focus();
}

profileBtn.addEventListener("click", () => {
  showView("profile");
  loadProfile();
});

document.querySelectorAll("[data-back-to-chat]").forEach((btn) => {
  btn.addEventListener("click", () => showView("chat"));
});

document.getElementById("openSettingsBtn").addEventListener("click", () => {
  showView("settings");
  settingsView.querySelector(".page-body").scrollTop = 0;
});
document.getElementById("settingsBackBtn").addEventListener("click", () => showView("profile"));


// ============================
// PROFILE
// ============================

const profileForm = document.getElementById("profileForm");
const profileNameInput = document.getElementById("profileNameInput");
const profileSaveStatus = document.getElementById("profileSaveStatus");

function formatJoined(sqliteDate) {
  // SQLite CURRENT_TIMESTAMP is UTC without a zone marker.
  const date = new Date(sqliteDate.replace(" ", "T") + "Z");
  return isNaN(date) ? sqliteDate : date.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
}

function renderProfileHeader(name, email) {
  document.getElementById("profileAvatar").textContent = (name || email).charAt(0).toUpperCase();
  document.getElementById("profileName").textContent = name || "No display name";
  document.getElementById("profileEmail").textContent = email;
}

async function loadProfile() {
  profileView.querySelector(".page-body").scrollTop = 0;
  profileSaveStatus.textContent = "";
  profileSaveStatus.classList.remove("error");
  if (currentUser) {
    renderProfileHeader(currentUser.name, currentUser.email);
    // Show what we already know while the full profile loads.
    profileNameInput.value = currentUser.name || "";
    document.getElementById("profileEmailInput").value = currentUser.email;
  }
  await loadGmailStatus();
  try {
    const response = await fetch("/api/profile");
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || "Couldn't load your profile. Please try again in a moment.");
    }
    const p = data.profile;
    renderProfileHeader(p.name, p.email);
    document.getElementById("profileVerified").classList.toggle("hidden", !p.email_verified);
    profileNameInput.value = p.name || "";
    document.getElementById("profileEmailInput").value = p.email;
    document.getElementById("profileJoined").value = formatJoined(p.created_at);
    document.getElementById("statConversations").textContent = p.stats.conversations.toLocaleString();
    document.getElementById("statMessages").textContent = p.stats.messages.toLocaleString();
    document.getElementById("statFiles").textContent = p.stats.files.toLocaleString();
  } catch (error) {
    profileSaveStatus.textContent = error.message;
    profileSaveStatus.classList.add("error");
  }
}

async function loadGmailStatus() {
  const status = document.getElementById("gmailConnectionStatus");
  const connect = document.getElementById("connectGmailBtn");
  const disconnect = document.getElementById("disconnectGmailBtn");
  if (!status || !connect || !disconnect) return;
  try {
    const response = await fetch("/api/gmail/status");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not check Gmail");
    status.textContent = data.connected
      ? `Connected as ${data.email}. Reconnect Gmail to grant the new send-only permission.`
      : "Not connected. Connect a Gmail account to search, draft, and send email from ARISA.";
    connect.textContent = data.connected ? "Reconnect Gmail" : "Connect Gmail";
    connect.classList.remove("hidden");
    disconnect.classList.toggle("hidden", !data.connected);
  } catch (error) { status.textContent = error.message; }
}

document.getElementById("connectGmailBtn")?.addEventListener("click", () => { window.location.href = "/api/gmail/connect"; });
document.getElementById("disconnectGmailBtn")?.addEventListener("click", async () => {
  if (!confirm("Disconnect this Gmail account from ARISA?")) return;
  const response = await fetch("/api/gmail/disconnect", { method: "POST" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { alert(data.error || "Gmail could not be disconnected"); return; }
  await loadGmailStatus();
  showToast(data.revoked ? "Gmail disconnected and access revoked." : "Gmail credentials were deleted. Google revocation could not be confirmed; you can also remove ARISA access in your Google Account.");
});

const gmailCallbackState = new URLSearchParams(location.search).get("gmail");
if (gmailCallbackState) {
  history.replaceState(null, "", `${location.pathname}${location.hash}`);
  setTimeout(() => showToast(gmailCallbackState === "connected" ? "Gmail connected." : "Gmail could not be connected. Check the OAuth setup and try again."), 300);
}

profileForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const submit = profileForm.querySelector("button[type=submit]");
  submit.disabled = true;
  profileSaveStatus.classList.remove("error");
  profileSaveStatus.textContent = "Saving…";
  try {
    const response = await fetch("/api/profile", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: profileNameInput.value })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Could not save changes");
    updateUserUI({ ...currentUser, name: data.user.name });
    renderProfileHeader(data.user.name, currentUser.email);
    profileSaveStatus.textContent = "Saved";
  } catch (error) {
    profileSaveStatus.textContent = error.message;
    profileSaveStatus.classList.add("error");
  } finally {
    submit.disabled = false;
  }
});


// ============================
// SETTINGS
// ============================

document.getElementById("settingsThemeBtn").addEventListener("click", () => themeToggle.click());


// ============================
// ACCOUNT ACTIONS (deactivate / delete), confirmed with the password
// ============================

const accountDialog = document.getElementById("accountDialog");
const accountDialogForm = document.getElementById("accountDialogForm");
const accountDialogPassword = document.getElementById("accountDialogPassword");
const accountDialogError = document.getElementById("accountDialogError");
const accountDialogConfirm = document.getElementById("accountDialogConfirm");

const ACCOUNT_ACTIONS = {
  deactivate: {
    title: "Deactivate your account?",
    text: "You'll be signed out on every device and your account will be hidden. Your chats and files are kept. Sign in again any time to reactivate it.",
    confirm: "Deactivate",
    request: (password) => fetch("/api/account/deactivate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password })
    }),
    done: "Your account has been deactivated. Sign in again any time to reactivate it."
  },
  delete: {
    title: "Delete your account?",
    text: "This permanently deletes your account, all your chats and every file you uploaded. It can't be undone.",
    confirm: "Delete account",
    request: (password) => fetch("/api/account", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password })
    }),
    done: "Your account and all of its chats and files have been deleted."
  }
};

let pendingAccountAction = null;

function openAccountDialog(actionName) {
  const action = ACCOUNT_ACTIONS[actionName];
  pendingAccountAction = action;
  accountDialogForm.reset();
  accountDialogError.textContent = "";
  document.getElementById("accountDialogTitle").textContent = action.title;
  document.getElementById("accountDialogText").textContent = action.text;
  accountDialogConfirm.textContent = action.confirm;
  // Always open with the password hidden, even if it was shown last time.
  accountDialogPassword.type = "password";
  const toggle = accountDialogForm.querySelector(".password-toggle");
  toggle.classList.remove("showing");
  toggle.title = "Show password";
  toggle.setAttribute("aria-label", "Show password");
  accountDialog.showModal();
  accountDialogPassword.focus();
}

document.getElementById("deactivateAccountBtn").addEventListener("click", () => openAccountDialog("deactivate"));
document.getElementById("deleteAccountBtn").addEventListener("click", () => openAccountDialog("delete"));
document.getElementById("accountDialogCancel").addEventListener("click", () => accountDialog.close());

accountDialogForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!pendingAccountAction) return;
  const action = pendingAccountAction;
  accountDialogError.textContent = "";
  accountDialogConfirm.disabled = true;
  try {
    const response = await action.request(accountDialogPassword.value);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Something went wrong");
    accountDialog.close();
    signedOutLocally();
    showAuthSuccess(action.done);
  } catch (error) {
    accountDialogError.textContent = error.message;
  } finally {
    accountDialogConfirm.disabled = false;
  }
});

// Reset the app to the signed-out state (the server has already ended the session).
function signedOutLocally() {
  stopGenerating();
  currentUser = null;
  activeConversationId = null;
  activeConversationTitle = null;
  saveActiveConversation();
  conversationList.innerHTML = "";
  showWelcome();
  showView("chat");
  showAuthScreen();
}


// ============================
// SUGGESTIONS
// ============================

document.addEventListener("click", (event) => {
  const suggestion = event.target.closest(".suggestion");
  if (!suggestion) return;
  messageInput.value = suggestion.textContent.trim();
  messageInput.focus();
});


// ============================
// EVENT LISTENERS
// ============================

messageInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (!currentRequest) sendMessage();
  }
});

sendBtn.addEventListener("click", () => {
  if (currentRequest) stopGenerating();
  else sendMessage();
});


// ============================
// INIT
// ============================

(function init() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("reset");
  if (token) {
    resetToken = token;
    history.replaceState(null, "", window.location.pathname);
    showAuthScreen();
    showAuthForm("reset");
    return;
  }
  checkAuth();
})();
