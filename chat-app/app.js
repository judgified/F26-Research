/**
 * app.js: the chat app's interface.
 *
 * Layout: sidebar open/collapse (drawer on narrow screens), the auto-growing
 * composer (Enter sends, Shift+Enter inserts a newline), pinned to the bottom.
 *
 * Conversation flow: chats persist in localStorage as message trees. Editing
 * a user message or regenerating a reply adds a sibling branch, and a ‹ 1/2 ›
 * switcher moves between siblings. The active branch is what gets sent to
 * the model and shown. Also: Stop (keeps partial text), copy buttons,
 * scroll-follow with "jump to latest", and pass-through suggestion chips.
 *
 * Error handling: every failure gets a plain-language card with Retry / Edit /
 * Dismiss; the failed message goes back into the input box; offline banner;
 * replies cut off by a page refresh are marked and can be retried; oversized
 * input and unsupported files get their own notices.
 *
 * Transparency: animated Sending / Thinking / Writing states (announced to
 * screen readers in plain words), Stopped and Error states, model name and
 * mode in the header, badges on edited/regenerated replies, and sources.
 *
 * The model is a black box: replies are shown as received, never altered.
 */
import { sendToModel, CONFIG, configure } from "./api.js";
import {
  CHATS_KEY, PLACEHOLDER_MODELS, loadSettings, saveSettings, updateSettings, modelOverrides, migrateChats, chatsPayload,
  composeContext, shouldNotify, isQuietHours, exportBundle,
} from "./settings.js";
import { t, loadLocale, applyTranslations } from "./i18n.js";
import { createSpeechInput } from "./speech.js";

// Must match the max-width in the @media rule in styles.css.
const NARROW_QUERY = window.matchMedia("(max-width: 768px)");
const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)");
const DARK_QUERY = window.matchMedia("(prefers-color-scheme: dark)");

const NEW_CHAT_TITLE = "New chat";
const DRAFT_KEY = "chat-app:draft";

const MAX_INPUT_CHARS = 20000;      // longest message the composer will send
const MAX_FILE_BYTES = 200 * 1024;  // largest text file that can be added
const TEXT_FILE_EXTENSIONS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "xml", "yml", "yaml", "toml", "ini", "log",
  "html", "css", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "kt",
  "c", "h", "cpp", "hpp", "cs", "php", "swift", "sh", "sql",
]);

/* In-progress states. `label` is what screen readers hear; `phrases` rotate
   on screen (the first one is used when reduced motion is on). */
const STATUS = {
  sending: { label: "Sending", phrases: ["Sending your message", "Off it goes", "Packing up your words"] },
  thinking: { label: "Thinking", phrases: ["Thinking it over", "Mulling it over", "Gathering thoughts", "Turning it over"] },
  writing: { label: "Writing", phrases: ["Writing", "Putting it into words", "Drafting a reply", "Finding the right words"] },
};
const PHRASE_INTERVAL_MS = 2400;

const $ = (id) => document.getElementById(id);
const els = {
  app: $("app"),
  sidebar: $("sidebar"),
  scrim: $("scrim"),
  main: document.querySelector(".main"),
  toggle: $("sidebar-toggle"),
  close: $("sidebar-close"),
  newChat: $("new-chat"),
  search: $("chat-search"),
  searchWrap: $("chat-search-wrap"),
  openSearch: $("open-search"),
  openProjects: $("open-projects"),
  list: $("chat-list"),
  listEmpty: $("chat-list-empty"),
  archivedList: $("archived-list"),
  archivedHeading: $("archived-heading"),
  archivedEmpty: $("archived-empty"),
  title: $("chat-title"),
  modelName: $("model-name"),
  modelMode: $("model-mode"),
  offline: $("offline-banner"),
  messages: $("messages"),
  messagesInner: $("messages-inner"),
  messagesEmpty: $("messages-empty"),
  welcomeHeading: $("welcome-heading"),
  srStatus: $("sr-status"),
  composer: $("composer"),
  composerInner: document.querySelector(".composer__inner"),
  notice: $("composer-notice"),
  prompt: $("prompt"),
  send: $("send"),
  stop: $("stop"),
  attach: $("attach"),
  fileInput: $("file-input"),
  mic: $("mic"),
  contextNote: $("context-note"),
  instructionsFlag: $("instructions-flag"),
  toast: $("settings-toast"),
  toastText: $("settings-toast-text"),
  toastUndo: $("settings-undo"),
  confirm: $("confirm-dialog"),
  confirmTitle: $("confirm-title"),
  confirmText: $("confirm-text"),
  confirmCancel: $("confirm-cancel"),
  confirmOk: $("confirm-ok"),
  projectSelect: $("chat-project"),
  privateChat: $("private-chat"),
  jump: $("jump-latest"),
  openSettings: $("open-settings"),
  settings: $("settings-dialog"),
  settingsClose: $("settings-close"),
};

/* --------------------------------------------------------------------------
 * State
 *
 * chat = { id, title, renamed, pinned, archived, createdAt, updatedAt, nodes }
 * nodes is a map of id -> node, always containing a "root" node:
 * node = { id, parentId, role, content, children: [ids], active: index,
 *          edited?, origin?, model?, pending?, stopped?, interrupted?,
 *          error?, sources?, suggestions? }
 * ------------------------------------------------------------------------ */
const state = {
  chats: [],
  currentId: null,        // null = an unsaved new chat (created on first send)
  stream: null,           // { chatId, nodeId, controller, status, phrase } while generating
  editingId: null,        // user message being edited inline
  renamingId: null,       // chat being renamed in the sidebar
  renameDraft: null,      // its unsaved name
  sidebarOpenDesktop: true,
  settings: null,         // validated settings document (see settings.js)
  settingsExtra: null,    // unknown fields from a newer settings document, kept on save
  chatRecordVersion: 1,   // version of the chat-app:v1 document last read
  chatRecordExtra: null,  // unknown fields from a newer chat document, kept on save
};

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const currentChat = () => state.chats.find((c) => c.id === state.currentId);
const FILE_ENDPOINT = CONFIG.ENDPOINT;
const FILE_MODEL = CONFIG.MODEL;
const FILE_STREAM = CONFIG.STREAM;
const modelName = () => state.settings?.model?.name || (CONFIG.MOCK ? "mock-model" : CONFIG.MODEL);
const prefersReducedMotion = () =>
  state.settings?.appearance.motion === "reduce" || REDUCED_MOTION.matches;
const localeTag = () => {
  const value = state.settings?.language.locale;
  return !value || value === "system" ? undefined : value;
};
const formatNumber = (value) => Number(value).toLocaleString(localeTag());
const formatTime = (value) => new Date(value).toLocaleString(localeTag());

/* --------------------------------------------------------------------------
 * Persistence (localStorage)
 * ------------------------------------------------------------------------ */
function load() {
  let raw = null;
  try {
    const text = localStorage.getItem(CHATS_KEY);
    raw = text ? JSON.parse(text) : null;
  } catch (err) {
    console.warn("Could not read saved chats; starting fresh.", err);
    return;
  }
  if (raw == null) return;
  const migrated = migrateChats(raw);
  if (!migrated.value) return;
  state.chatRecordVersion = migrated.value.version;
  state.chatRecordExtra = migrated.extra;
  const data = migrated.value;
  state.chats = data.chats;
  state.currentId = state.chats.some((c) => c.id === data.currentId) ? data.currentId : null;
  // A newer store is left for a future version of the app to interpret.
  if (migrated.newer) return;
  for (const chat of state.chats) {
    for (const node of Object.values(chat.nodes || {})) {
      // Still streaming when the page closed: keep the partial text and
      // offer to retry.
      if (node.pending) { delete node.pending; node.interrupted = true; }
      if (typeof node.error === "string") node.error = { code: "unknown", message: node.error };
    }
  }
  if (migrated.rewritten) save();
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    const payload = chatsPayload({
      version: state.chatRecordVersion,
      chats: state.chats,
      currentId: state.currentId,
      extra: state.chatRecordExtra,
    });
    localStorage.setItem(CHATS_KEY, JSON.stringify(payload));
  } catch (err) {
    console.warn("Could not save chats (storage full or unavailable).", err);
  }
}

// Throttled save for streaming, so a reload mid-reply keeps most of it.
function saveSoon() {
  if (!saveTimer) saveTimer = setTimeout(save, 500);
}

function saveDraft() {
  try { localStorage.setItem(DRAFT_KEY, els.prompt.value); } catch { /* not critical */ }
}

/* --------------------------------------------------------------------------
 * Message tree
 * ------------------------------------------------------------------------ */
function createChat() {
  const now = Date.now();
  const chat = {
    id: uid(), title: NEW_CHAT_TITLE, renamed: false, pinned: false, archived: false, createdAt: now, updatedAt: now,
    nodes: { root: { id: "root", parentId: null, role: "root", content: "", children: [], active: 0 } },
  };
  state.chats.push(chat);
  return chat;
}

/** Add a node under parentId and make it that parent's active child. */
function addNode(chat, parentId, role, content) {
  const node = { id: uid(), parentId, role, content, children: [], active: 0 };
  const parent = chat.nodes[parentId];
  chat.nodes[node.id] = node;
  parent.children.push(node.id);
  parent.active = parent.children.length - 1;
  chat.updatedAt = Date.now();
  return node;
}

/** Remove a node and everything below it. */
function removeNode(chat, nodeId) {
  const node = chat.nodes[nodeId];
  const parent = chat.nodes[node.parentId];
  const index = parent.children.indexOf(nodeId);
  parent.children.splice(index, 1);
  if (parent.active >= index && parent.active > 0) parent.active--;
  const drop = (id) => { chat.nodes[id].children.forEach(drop); delete chat.nodes[id]; };
  drop(nodeId);
  chat.updatedAt = Date.now();
}

/** Nodes on the active branch, from the first message to the last. */
function activePath(chat) {
  const path = [];
  let node = chat.nodes.root;
  while (node.children.length) {
    node = chat.nodes[node.children[Math.min(node.active, node.children.length - 1)]];
    path.push(node);
  }
  return path;
}

/** Nodes from the first message down to `node`, inclusive. */
function pathTo(chat, node) {
  const path = [];
  for (let n = node; n && n.id !== "root"; n = chat.nodes[n.parentId]) path.unshift(n);
  return path;
}

// Empty turns (a reply stopped before any text, or a failed one) are left
// out, since many APIs reject empty messages. Everything else goes as-is.
const toMessages = (nodes) =>
  nodes.filter((n) => n.content).map(({ role, content }) => ({ role, content }));

/* --------------------------------------------------------------------------
 * Conversation actions
 * ------------------------------------------------------------------------ */
function send(text) {
  if (state.stream) return;
  if (text.length > MAX_INPUT_CHARS) return showTooLongNotice(text.length);
  let chat = currentChat();
  if (!chat) {
    chat = createChat();
    state.currentId = chat.id;
  }
  const path = activePath(chat);
  const user = addNode(chat, path.at(-1)?.id ?? "root", "user", text);
  if (!chat.renamed && chat.title === NEW_CHAT_TITLE) chat.title = text.replace(/\s+/g, " ").slice(0, 60);
  generate(chat, user);
}

/** Stream a new assistant reply under userNode (a new sibling if one exists). */
async function generate(chat, userNode, { origin = null } = {}) {
  const history = toMessages(pathTo(chat, userNode));
  const note = contextFor(chat);
  const messages = note ? [{ role: "system", content: note }, ...history] : history;
  const reply = addNode(chat, userNode.id, "assistant", "");
  reply.pending = true;
  reply.model = modelName();
  if (origin) reply.origin = origin;
  const controller = new AbortController();
  state.stream = { chatId: chat.id, nodeId: reply.id, controller, status: "sending", phrase: 0 };
  state.editingId = null;
  els.messages.setAttribute("aria-busy", "true");
  announce(STATUS.sending.label);
  startPhraseTimer();

  save();
  renderChatList();
  if (chat.id === state.currentId) renderMessages({ scroll: "bottom" });
  updateComposer();

  try {
    // Checked in mock mode too, so the offline flow can be exercised.
    if (!navigator.onLine) {
      throw Object.assign(new Error("The browser is offline."), { code: "network", offline: true });
    }
    const result = await sendToModel(messages, {
      signal: controller.signal,
      onStatus: (status) => setStreamStatus(status),
      onToken: (_token, full) => {
        reply.content = full;
        paintStreaming(reply);
        saveSoon();
      },
    });
    reply.content = result.text;
    if (result.aborted) reply.stopped = true;
    if (result.sources) reply.sources = result.sources;
    if (result.suggestions) reply.suggestions = result.suggestions;
    announce(result.aborted ? "Stopped" : "Reply finished");
    if (!result.aborted && !reply.error) notifyReply(chat);
  } catch (err) {
    console.error(err);
    reply.content = err.partialText || "";
    reply.error = {
      code: err.code || "unknown",
      status: err.status ?? null,
      retryAfter: err.retryAfter ?? null,
      message: err.message || String(err),
      offline: Boolean(err.offline) || (err.code === "network" && !navigator.onLine),
      at: Date.now(),
    };
    // Never lose what the user wrote: put it back in the input box if that's free.
    if (!els.prompt.value.trim()) {
      setDraft(userNode.content);
      reply.error.draftRestored = true;
    }
    announce(`Error: ${describeError(reply.error).title}`);
  } finally {
    delete reply.pending;
    state.stream = null;
    stopPhraseTimer();
    els.messages.removeAttribute("aria-busy");
    chat.updatedAt = Date.now();
    save();
    renderChatList();
    if (chat.id === state.currentId) renderMessages({ scroll: follow ? "bottom" : "keep" });
    updateComposer();
  }
}

function stop() {
  state.stream?.controller.abort();
}

function regenerate(chat, assistantNode) {
  if (state.stream) return;
  generate(chat, chat.nodes[assistantNode.parentId], { origin: "regenerated" });
}

/** Retry after an error or interruption. A failed reply with no text is replaced. */
function retry(chat, node) {
  if (state.stream) return;
  const user = chat.nodes[node.parentId];
  clearRestoredDraft(user.content);
  const keepAsVersion = Boolean(node.content);
  if (!keepAsVersion) removeNode(chat, node.id);
  generate(chat, user, { origin: keepAsVersion ? "regenerated" : node.origin ?? null });
}

/** Dismiss a failed turn: drop it and leave the message in the input box. */
function dismissError(chat, node) {
  const user = chat.nodes[node.parentId];
  removeNode(chat, node.id);
  if (user.children.length === 0) {
    if (!els.prompt.value.trim() || els.prompt.value === user.content) setDraft(user.content);
    removeNode(chat, user.id);
  }
  save();
  renderChatList();
  renderMessages({ scroll: "keep" });
  els.prompt.focus();
}

/** Accept an interrupted reply as it is. */
function dismissInterrupted(chat, node) {
  delete node.interrupted;
  node.stopped = true;
  save();
  renderMessages({ scroll: "keep" });
}

function startEdit(nodeId) {
  if (state.stream) return;
  const chat = currentChat();
  clearRestoredDraft(chat?.nodes[nodeId]?.content);
  state.editingId = nodeId;
  renderMessages({ scroll: "keep" });
  const ta = els.messagesInner.querySelector(".message-edit textarea");
  if (ta) {
    autoGrow(ta);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
}

function cancelEdit() {
  state.editingId = null;
  renderMessages({ scroll: "keep" });
}

/** Editing never overwrites: it adds a sibling user message and a new reply. */
function submitEdit(chat, node, text) {
  if (text.length > MAX_INPUT_CHARS) return showTooLongNotice(text.length);
  state.editingId = null;
  if (text === node.content) return renderMessages({ scroll: "keep" });
  const edited = addNode(chat, node.parentId, "user", text);
  edited.edited = true;
  generate(chat, edited, { origin: "edited" });
}

/** Move to the previous (-1) or next (+1) sibling version of a node. */
function switchVersion(chat, node, delta) {
  if (state.stream) return;
  const parent = chat.nodes[node.parentId];
  const index = parent.children.indexOf(node.id) + delta;
  if (index < 0 || index >= parent.children.length) return;
  parent.active = index;
  save();
  renderMessages({ scroll: "keep" });
}

function renameChat(chat, title) {
  const clean = title.replace(/\s+/g, " ").trim();
  if (clean && clean !== chat.title) {
    chat.title = clean;
    chat.renamed = true;
    save();
  }
}

let confirmResolver = null;

function confirmDelete(chat) {
  const returnFocus = document.activeElement;
  els.confirmTitle.textContent = t("deleteTitle");
  els.confirmText.textContent = t("deleteBody", { title: chat.title });
  return new Promise((resolve) => {
    confirmResolver = (ok) => {
      resolve(ok);
      if (!ok && returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus();
    };
    els.confirm.showModal();
    els.confirmCancel.focus();
    // The Enter key that opened the dialog would otherwise activate
    // whichever button just received focus, on keyup.
    const swallow = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    els.confirm.addEventListener("keyup", swallow, { capture: true, once: true });
  });
}

async function deleteChat(chat) {
  const ok = await confirmDelete(chat);
  if (!ok) return;
  if (state.stream?.chatId === chat.id) stop();
  state.chats = state.chats.filter((c) => c.id !== chat.id);
  if (state.currentId === chat.id) {
    state.currentId = null;
    state.editingId = null;
    renderMessages({ scroll: "bottom" });
  }
  save();
  renderChatList();
  const next = els.list.querySelector("button, a") || els.archivedList.querySelector("button, a") || els.newChat;
  next.focus();
}

function selectChat(id) {
  state.currentId = id;
  state.editingId = null;
  save();
  renderChatList();
  renderMessages({ scroll: "bottom" });
  if (NARROW_QUERY.matches) setSidebar(false);
  els.prompt.focus();
}

/* --------------------------------------------------------------------------
 * Error messages: plain language plus the recovery actions that make sense
 * ------------------------------------------------------------------------ */
function describeError(error) {
  const { code, status, retryAfter } = error;
  const seconds = Math.round(CONFIG.TIMEOUT_MS / 1000);
  if (error.offline) {
    return { title: "You're offline", text: "The message couldn't be sent because there's no internet connection. Retry once you're back online.", actions: ["retry", "edit", "dismiss"] };
  }
  switch (code) {
    case "network":
      return { title: "Couldn't reach the AI service", text: "The connection failed before a reply arrived. Check your internet connection or the endpoint setting, then retry.", actions: ["retry", "edit", "dismiss"] };
    case "timeout":
      return { title: "The AI service took too long", text: `No reply arrived for ${seconds} seconds. Retry, or try a shorter message.`, actions: ["retry", "edit", "dismiss"] };
    case "rate_limit":
      return {
        title: "Too many requests right now",
        text: retryAfter
          ? `The AI service asked to wait ${retryAfter} seconds before trying again.`
          : "The AI service is limiting requests. Wait a moment, then retry.",
        actions: ["retry", "edit", "dismiss"],
      };
    case "too_large":
      return { title: "Too long for the AI service", text: "This conversation is bigger than the service accepts. Shorten your message, or start a new chat.", actions: ["edit", "dismiss"] };
    case "empty_response":
      return { title: "The reply was empty", text: "The AI service answered but sent no text. Retry to ask again.", actions: ["retry", "edit", "dismiss"] };
    case "bad_response":
      return { title: "Couldn't read the reply", text: "The AI service sent something this app can't read. Check that the endpoint is OpenAI-compatible.", actions: ["retry", "dismiss"] };
    case "http":
      if (status === 401 || status === 403) {
        return { title: "The AI service refused the request", text: `It says this app isn't authorized (error ${status}). Check the API key or the local server's setup.`, actions: ["retry", "dismiss"] };
      }
      if (status === 404) {
        return { title: "AI service not found", text: "The endpoint address returned error 404. Check the ENDPOINT setting.", actions: ["retry", "dismiss"] };
      }
      if (status >= 500) {
        return { title: "The AI service had a problem", text: `It returned error ${status}. This is usually temporary; retry in a moment.`, actions: ["retry", "edit", "dismiss"] };
      }
      return { title: "The AI service rejected the request", text: `It returned error ${status ?? "unknown"}. The details below may say why.`, actions: ["retry", "edit", "dismiss"] };
    default:
      return { title: "Something went wrong", text: "The reply couldn't be completed. Retry, or see the details below.", actions: ["retry", "edit", "dismiss"] };
  }
}

/* --------------------------------------------------------------------------
 * Shared controls. Edit, regenerate, copy, the version switcher, notices
 * and status indicators are each built in one place, so they look and
 * behave the same wherever they appear.
 * ------------------------------------------------------------------------ */
const ICONS = {
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/>',
  regenerate: '<path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v5h-5"/>',
  prev: '<path d="M15 6l-6 6 6 6"/>',
  next: '<path d="M9 6l6 6-6 6"/>',
  delete: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  pin: '<path d="M9 4h6v6l2 2v2H7v-2l2-2V4zM12 14v6"/>',
  archive: '<path d="M3 7h18v4H3zM5 11v8h14v-8M10 15h4"/>',
  restore: '<path d="M4 13v5h16v-5M12 16V4M8 8l4-4 4 4"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5h.01"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1.5"/>',
};

const svg = (name) => `<svg aria-hidden="true" viewBox="0 0 24 24">${ICONS[name]}</svg>`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function actionButton(iconName, label, onClick, { disabled = false, danger = false } = {}) {
  const button = el("button", `action-button${danger ? " action-button--danger" : ""}`);
  button.type = "button";
  button.innerHTML = svg(iconName);
  button.setAttribute("aria-label", label);
  button.title = label;
  button.disabled = disabled;
  button.addEventListener("click", onClick);
  return button;
}

function copyButton(getText, label) {
  let resetTimer;
  const button = actionButton("copy", label, async () => {
    const ok = await copyText(getText());
    clearTimeout(resetTimer);
    button.innerHTML = svg(ok ? "check" : "copy");
    button.toggleAttribute("data-done", ok);
    button.title = ok ? "Copied" : "Copy failed";
    button.setAttribute("aria-label", button.title);
    resetTimer = setTimeout(() => {
      button.innerHTML = svg("copy");
      button.removeAttribute("data-done");
      button.title = label;
      button.setAttribute("aria-label", label);
    }, 1500);
  });
  return button;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for non-secure contexts (e.g. plain http on a LAN address).
    const ta = el("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

function switcher(chat, node, disabled) {
  const siblings = chat.nodes[node.parentId].children;
  const index = siblings.indexOf(node.id);
  const wrap = el("div", "switcher");
  wrap.setAttribute("role", "group");
  wrap.setAttribute("aria-label", "Versions");
  wrap.append(
    actionButton("prev", "Previous version", () => switchVersion(chat, node, -1), { disabled: disabled || index === 0 }),
    el("span", "switcher__label", `${index + 1}/${siblings.length}`),
    actionButton("next", "Next version", () => switchVersion(chat, node, +1), { disabled: disabled || index === siblings.length - 1 }),
  );
  return wrap;
}

function badge(text, variant) {
  return el("span", `badge${variant ? ` badge--${variant}` : ""}`, text);
}

/**
 * One notice component for every error/warning: error cards in the thread
 * and notices above the composer.
 * actions: [{ label, onClick, primary?, disabled? }]
 */
function noticeView({ kind = "error", tag, title, text, details, actions = [] }) {
  const box = el("div", `notice notice--${kind}`);
  const heading = el("p", "notice__title");
  heading.innerHTML = svg("alert");
  if (tag) heading.append(badge(tag, kind === "error" ? "danger" : "warning"));
  heading.append(document.createTextNode(title));
  box.append(heading);
  if (text) box.append(el("p", "notice__text", text));
  if (details) {
    const more = el("details");
    more.append(el("summary", "", "Details"), el("p", "", details));
    box.append(more);
  }
  if (actions.length) {
    const row = el("div", "notice__actions");
    for (const action of actions) {
      const button = el("button", `button button--small ${action.primary ? "button--accent" : "button--secondary"}`, action.label);
      button.type = "button";
      button.disabled = Boolean(action.disabled);
      button.addEventListener("click", action.onClick);
      row.append(button);
      action.ref?.(button);
    }
    box.append(row);
  }
  return box;
}

/* --------------------------------------------------------------------------
 * Status indicator: Sending / Thinking / Writing (animated, rotating
 * phrases) and Stopped (static). Screen readers get the plain label via
 * the #sr-status live region instead.
 * ------------------------------------------------------------------------ */
function statusView(status, phraseIndex = 0) {
  const view = el("div", `status status--${status}`);
  view.setAttribute("aria-hidden", "true");
  if (status === "stopped") {
    view.innerHTML = svg("stop");
    view.append(el("span", "", "Stopped"));
    return view;
  }
  const anim = el("span", "status__anim");
  anim.append(el("i"), el("i"), el("i"));
  view.append(anim, phraseElement(status, phraseIndex));
  return view;
}

function phraseElement(status, index) {
  const phrases = STATUS[status].phrases;
  const text = prefersReducedMotion() ? phrases[0] : phrases[index % phrases.length];
  return el("span", "status__phrase", `${text}…`);
}

function setStreamStatus(status) {
  if (!state.stream || state.stream.status === status) return;
  state.stream.status = status;
  state.stream.phrase = 0;
  announce(STATUS[status].label);
  const view = els.messagesInner.querySelector(`[data-node-id="${state.stream.nodeId}"] .status`);
  view?.replaceWith(statusView(status));
}

let phraseTimer = null;
function startPhraseTimer() {
  stopPhraseTimer();
  phraseTimer = setInterval(() => {
    if (!state.stream || prefersReducedMotion()) return;
    state.stream.phrase++;
    const phrase = els.messagesInner.querySelector(`[data-node-id="${state.stream.nodeId}"] .status__phrase`);
    phrase?.replaceWith(phraseElement(state.stream.status, state.stream.phrase));
  }, PHRASE_INTERVAL_MS);
}

function stopPhraseTimer() {
  clearInterval(phraseTimer);
  phraseTimer = null;
}

/** Say something to screen readers once, in plain words. */
function announce(text) {
  els.srStatus.textContent = "";
  requestAnimationFrame(() => { els.srStatus.textContent = text; });
}

/* --------------------------------------------------------------------------
 * Content rendering: markdown (markdown-it + highlight.js from the CDN) for
 * replies, plain text for user messages. Without the libraries, replies
 * fall back to plain text with code blocks.
 * ------------------------------------------------------------------------ */
let markdown = null;
function getMarkdown() {
  if (markdown || !window.markdownit) return markdown;
  // html: false escapes any raw HTML in replies; markdown-it also refuses
  // javascript:, vbscript:, file: and data: links.
  markdown = window.markdownit({ html: false, linkify: true, highlight: (code, lang) => highlight(code, lang) });
  const renderToken = (tokens, idx, options, env, self) => self.renderToken(tokens, idx, options);
  const linkOpen = markdown.renderer.rules.link_open || renderToken;
  markdown.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    tokens[idx].attrSet("target", "_blank");
    tokens[idx].attrSet("rel", "noopener noreferrer");
    return linkOpen(tokens, idx, options, env, self);
  };
  // Images in replies become links, so the page never loads remote images on its own.
  markdown.renderer.rules.image = (tokens, idx) => {
    const token = tokens[idx];
    const src = markdown.utils.escapeHtml(token.attrGet("src") || "");
    const alt = markdown.utils.escapeHtml(token.content || "image");
    return `<a href="${src}" target="_blank" rel="noopener noreferrer">Image: ${alt}</a>`;
  };
  return markdown;
}

/** Highlighted HTML for code, or "" to let the caller escape it as plain text. */
function highlight(code, lang) {
  if (!window.hljs) return "";
  try {
    if (lang && window.hljs.getLanguage(lang)) {
      return window.hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    }
    return window.hljs.highlightAuto(code).value;
  } catch {
    return "";
  }
}

function renderReply(container, text, sources, nodeId) {
  const md = getMarkdown();
  if (!md) return renderPlain(container, text);
  container.className = "message__body markdown";
  container.innerHTML = md.render(text);
  for (const pre of container.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    const lang = code?.className.match(/language-(\S+)/)?.[1] ?? "";
    const block = codeBlockShell(lang, () => code?.textContent ?? "");
    pre.replaceWith(block);
    block.append(pre);
  }
  for (const table of container.querySelectorAll("table")) {
    const wrap = el("div", "table-wrap");
    table.replaceWith(wrap);
    wrap.append(table);
  }
  if (sources.length) linkCitations(container, sources.length, nodeId);
}

// Minimal fenced-code detection (```lang ... ```) for plain-text rendering.
// An unclosed fence (mid-stream) runs to the end of the text.
const FENCE = /```([^\n`]*)\n([\s\S]*?)(?:```|$)/g;

function renderPlain(container, text) {
  container.className = "message__body message__body--plain";
  const parts = [];
  let last = 0;
  for (const match of text.matchAll(FENCE)) {
    const before = text.slice(last, match.index).replace(/\n+$/, "");
    if (before) parts.push(document.createTextNode(before));
    parts.push(codeBlock(match[1].trim(), match[2].replace(/\n$/, "")));
    last = match.index + match[0].length;
  }
  const rest = (last ? text.slice(last).replace(/^\n+/, "") : text).replace(/\n+$/, "");
  if (rest) parts.push(document.createTextNode(rest));
  container.replaceChildren(...parts);
}

function codeBlockShell(lang, getCode) {
  const block = el("div", "code-block");
  const header = el("div", "code-block__header");
  header.append(el("span", "", lang || "code"), copyButton(getCode, "Copy code"));
  block.append(header);
  return block;
}

function codeBlock(lang, code) {
  const block = codeBlockShell(lang, () => code);
  const pre = el("pre");
  const codeEl = el("code", "hljs");
  const html = highlight(code, lang);
  if (html) codeEl.innerHTML = html;
  else codeEl.textContent = code;
  pre.append(codeEl);
  block.append(pre);
  return block;
}

/* Sources: the API's citation fields are kept untouched on the node; this
   only reads URLs/titles out of them for display. */
function sourceList(sources) {
  if (!sources) return [];
  const list = [];
  const add = (url, title) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url)) {
      list.push({ url, title: typeof title === "string" && title.trim() ? title.trim() : null });
    }
  };
  const arr = (value) => (Array.isArray(value) ? value : []);
  for (const c of arr(sources.citations)) typeof c === "string" ? add(c) : add(c?.url, c?.title);
  for (const r of arr(sources.search_results)) add(r?.url, r?.title);
  for (const s of arr(sources.sources)) typeof s === "string" ? add(s) : add(s?.url ?? s?.link, s?.title ?? s?.name);
  for (const a of arr(sources.annotations)) add(a?.url_citation?.url ?? a?.url, a?.url_citation?.title ?? a?.title);
  return list;
}

/** Turn [n] markers in the text (outside code and links) into links to source n. */
function linkCitations(container, count, nodeId) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.parentElement.closest("pre, code, a") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  for (const node of textNodes) {
    const parts = node.textContent.split(/(\[\d{1,3}\])/);
    if (parts.length === 1) continue;
    const frag = document.createDocumentFragment();
    for (const part of parts) {
      const n = Number(part.match(/^\[(\d{1,3})\]$/)?.[1]);
      if (n >= 1 && n <= count) {
        const sup = el("sup", "cite");
        const link = el("a", "", String(n));
        link.href = `#src-${nodeId}-${n}`;
        link.setAttribute("aria-label", `Source ${n}`);
        sup.append(link);
        frag.append(sup);
      } else if (part) {
        frag.append(document.createTextNode(part));
      }
    }
    node.replaceWith(frag);
  }
}

function sourcesView(list, nodeId) {
  const box = el("section", "sources");
  box.setAttribute("aria-label", "Sources");
  box.append(el("p", "sources__title", "Sources"));
  const ol = el("ol");
  list.forEach((source, i) => {
    const li = el("li");
    li.id = `src-${nodeId}-${i + 1}`;
    const url = new URL(source.url);
    const link = el("a", "", source.title || `${url.hostname}${url.pathname === "/" ? "" : url.pathname}`);
    link.href = source.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    li.append(link);
    if (source.title) li.append(el("span", "sources__host", url.hostname));
    ol.append(li);
  });
  box.append(ol);
  return box;
}

/* --------------------------------------------------------------------------
 * Message rendering
 * ------------------------------------------------------------------------ */
function messageView(chat, node, isLast) {
  const article = el("article", `message message--${node.role}`);
  article.dataset.nodeId = node.id;
  article.setAttribute("aria-label", node.role === "user" ? "You" : "Assistant");

  if (node.role === "user" && state.editingId === node.id) {
    article.append(editForm(chat, node));
    return article;
  }

  const sources = sourceList(node.sources);
  if (node.content || node.role === "user") {
    const body = el("div", "message__body");
    if (node.role === "user") renderPlain(body, node.content);
    else renderReply(body, node.content, sources, node.id);
    article.append(body);
  }

  if (node.pending) {
    const stream = state.stream?.nodeId === node.id ? state.stream : { status: "sending", phrase: 0 };
    article.append(statusView(stream.status, stream.phrase));
    return article;
  }

  if (sources.length) article.append(sourcesView(sources, node.id));
  if (node.error) article.append(errorCard(chat, node));
  if (node.interrupted) article.append(interruptedCard(chat, node));
  else if (node.stopped) article.append(statusView("stopped"));

  const busy = Boolean(state.stream);
  const actions = el("div", "message-actions");
  if (chat.nodes[node.parentId].children.length > 1) actions.append(switcher(chat, node, busy));
  if (node.role === "user") {
    actions.append(actionButton("edit", t("editMessage"), () => startEdit(node.id), { disabled: busy }));
    if (node.role === "user" && !chat.private) {
      const remember = el("button", "button button--ghost button--small", t("remember"));
      remember.type = "button";
      remember.disabled = busy || state.settings.memory.mode !== "on";
      remember.addEventListener("click", () => rememberText(node.content));
      actions.append(remember);
    }
    if (node.edited) actions.append(badge("Edited"));
  } else {
    if (node.content) actions.append(copyButton(() => node.content, "Copy response"));
    if (isLast && !node.error) actions.append(actionButton("regenerate", "Regenerate response", () => regenerate(chat, node), { disabled: busy }));
    if (node.origin === "regenerated") actions.append(badge("Regenerated", "accent"));
    if (node.origin === "edited") actions.append(badge("Reply to edited message", "accent"));
  }
  if (actions.childElementCount) article.append(actions);

  // Chips appear only when the API returned suggestions (never generated here).
  const chips = isLast && node.role === "assistant" && !node.error && Array.isArray(node.suggestions)
    ? node.suggestions.filter((s) => typeof s === "string" && s.trim())
    : [];
  if (chips.length && !busy) {
    const list = el("div", "chips");
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", "Suggested follow-ups");
    for (const text of chips) {
      const chip = el("button", "chip", text);
      chip.type = "button";
      chip.addEventListener("click", () => send(text));
      list.append(chip);
    }
    article.append(list);
  }
  return article;
}

function errorCard(chat, node) {
  const error = node.error;
  const info = describeError(error);
  const user = chat.nodes[node.parentId];
  const busy = Boolean(state.stream);
  const text = error.draftRestored ? `${info.text} Your message is back in the input box.` : info.text;
  const details = [error.code, error.status && `HTTP ${error.status}`, error.message].filter(Boolean).join(" · ");

  let retryButton = null;
  const actions = [];
  if (info.actions.includes("retry")) actions.push({ label: t("retry"), primary: true, disabled: busy, onClick: () => retry(chat, node), ref: (b) => { retryButton = b; } });
  if (info.actions.includes("edit")) actions.push({ label: t("editMessage"), primary: !info.actions.includes("retry"), disabled: busy, onClick: () => startEdit(user.id) });
  if (info.actions.includes("dismiss")) actions.push({ label: t("dismiss"), disabled: busy, onClick: () => dismissError(chat, node) });

  const card = noticeView({ kind: "error", tag: "Error", title: info.title, text, details, actions });

  // Rate limits: hold Retry until the server's wait time has passed.
  if (retryButton && error.retryAfter) {
    const until = (error.at ?? 0) + error.retryAfter * 1000;
    const tick = (first) => {
      if (!first && !retryButton.isConnected) return; // card was re-rendered
      const left = Math.ceil((until - Date.now()) / 1000);
      if (left > 0) {
        retryButton.disabled = true;
        retryButton.textContent = `Retry in ${left}s`;
        setTimeout(() => tick(false), 1000);
      } else {
        retryButton.disabled = busy;
        retryButton.textContent = "Retry";
      }
    };
    tick(true);
  }
  return card;
}

function interruptedCard(chat, node) {
  return noticeView({
    kind: "warning",
    tag: "Interrupted",
    title: "This reply was cut off. Resume or retry?",
    text: "The page was closed or refreshed before the reply finished, so only part of it was saved. " +
      "The same reply can't be resumed where it stopped; Retry asks again and keeps this partial reply as an earlier version.",
    actions: [
      { label: t("retry"), primary: true, disabled: Boolean(state.stream), onClick: () => retry(chat, node) },
      { label: "Keep as is", onClick: () => dismissInterrupted(chat, node) },
    ],
  });
}

function editForm(chat, node) {
  const form = el("form", "message-edit");
  const ta = el("textarea");
  ta.value = node.content;
  ta.rows = 1;
  ta.setAttribute("aria-label", "Edit message");
  const buttons = el("div", "message-edit__buttons");
  const cancel = el("button", "button button--secondary button--small", "Cancel");
  cancel.type = "button";
  const submit = el("button", "button button--accent button--small", "Send");
  submit.type = "submit";
  buttons.append(cancel, submit);
  form.append(ta, buttons);

  ta.addEventListener("input", () => autoGrow(ta));
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelEdit();
    }
  });
  cancel.addEventListener("click", cancelEdit);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = ta.value.trim();
    if (text) submitEdit(chat, node, text);
  });
  return form;
}

/** scroll: "bottom" jumps to the end; "keep" preserves the reading position. */
function renderMessages({ scroll = "bottom" } = {}) {
  const chat = currentChat();
  els.title.textContent = chat?.title ?? NEW_CHAT_TITLE;
  const path = chat ? activePath(chat) : [];
  const top = els.messages.scrollTop;
  const items = path.map((node, i) => messageView(chat, node, i === path.length - 1));
  const home = items.length === 0;
  els.main.dataset.home = home ? "true" : "false";
  els.messagesEmpty.hidden = !home;
  els.messagesInner.replaceChildren(...items);
  if (scroll === "bottom") scrollToBottom(true);
  else els.messages.scrollTop = top;
  lastScrollTop = els.messages.scrollTop;
  updateJump();
  if (state.settings) {
    renderProjectSelect();
    updateContextNote();
  }
}

/** Update only the streaming message, at most once per frame. */
let paintQueued = false;
function paintStreaming(node) {
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => {
    paintQueued = false;
    if (!node.pending) return; // finished meanwhile; the final render has sources
    const article = els.messagesInner.querySelector(`[data-node-id="${node.id}"]`);
    if (!article) return; // that chat isn't on screen
    let body = article.querySelector(".message__body");
    if (!body) {
      body = el("div", "message__body");
      article.prepend(body);
    }
    renderReply(body, node.content, [], node.id);
    if (follow) scrollToBottom(true);
    else updateJump();
  });
}

/* --------------------------------------------------------------------------
 * Scroll: follow new text unless the user scrolls up; "Jump to latest"
 * ------------------------------------------------------------------------ */
let follow = true;
let lastScrollTop = 0;

const isNearBottom = () =>
  els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 16;

function scrollToBottom(force = false) {
  if (!force && !follow) return;
  els.messages.scrollTop = els.messages.scrollHeight;
  lastScrollTop = els.messages.scrollTop;
  follow = true;
  updateJump();
}

function updateJump() {
  els.jump.hidden = isNearBottom();
}

// Growing content never lowers scrollTop, so a decrease means the user
// scrolled up. Reaching the bottom again resumes following.
els.messages.addEventListener("scroll", () => {
  const top = els.messages.scrollTop;
  if (top < lastScrollTop - 2) follow = false;
  if (isNearBottom()) follow = true;
  lastScrollTop = top;
  updateJump();
}, { passive: true });

els.jump.addEventListener("click", () => {
  scrollToBottom(true);
  els.prompt.focus();
});

/* --------------------------------------------------------------------------
 * Chat list: search, select, rename, delete
 * ------------------------------------------------------------------------ */
function chatMatches(chat, query) {
  if (chat.title.toLowerCase().includes(query)) return true;
  const project = state.settings?.projects?.find((item) => item.id === chat.projectId);
  if (project?.name.toLowerCase().includes(query)) return true;
  return Object.values(chat.nodes || {}).some((n) => n.content?.toLowerCase().includes(query));
}

function byRecency(a, b) {
  return (b.pinned === true) - (a.pinned === true) || b.updatedAt - a.updatedAt;
}

function renderChatList() {
  const query = els.search.value.trim().toLowerCase();
  const matches = (chat) => !query || chatMatches(chat, query);
  const active = state.chats.filter((chat) => !chat.archived && matches(chat)).sort(byRecency);
  const archived = state.chats.filter((chat) => chat.archived && matches(chat)).sort(byRecency);

  els.list.replaceChildren(...active.map((chat) => chatListItem(chat)));
  els.archivedList.replaceChildren(...archived.map((chat) => chatListItem(chat)));
  els.listEmpty.hidden = active.length > 0 || archived.length > 0;
  els.listEmpty.textContent = state.chats.length === 0
    ? t("noChats")
    : t("noMatch", { query: els.search.value.trim() });
  const showArchived = state.chats.some((chat) => chat.archived) && (!query || archived.length > 0);
  els.archivedHeading.hidden = !showArchived;
  els.archivedList.hidden = archived.length === 0;
  els.archivedEmpty.hidden = !(showArchived && archived.length === 0);
  els.archivedEmpty.textContent = query ? t("noMatch", { query: els.search.value.trim() }) : t("noArchived");
  els.title.textContent = currentChat()?.title ?? NEW_CHAT_TITLE;

  const input = els.sidebar.querySelector(".chat-item__rename");
  if (input) {
    input.focus();
    if (state.renameDraft == null) input.select();
  }
}

function chatListItem(chat) {
  const li = el("li");
  const row = el("div", "chat-item");
  li.append(row);

  if (state.renamingId === chat.id) {
    const input = el("input", "chat-item__rename");
    // The draft survives re-renders (e.g. a reply finishing mid-rename).
    input.value = state.renameDraft ?? chat.title;
    input.setAttribute("aria-label", "Chat name");
    let finished = false;
    const finish = (commit) => {
      if (finished) return;
      finished = true;
      if (commit) renameChat(chat, input.value);
      state.renamingId = null;
      state.renameDraft = null;
      renderChatList();
    };
    input.addEventListener("input", () => { state.renameDraft = input.value; });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    // Removing the input during a re-render can fire blur; only a real blur commits.
    input.addEventListener("blur", () => { if (input.isConnected) finish(true); });
    row.append(input);
    return li;
  }

  const select = el("button", "chat-list__item");
  select.type = "button";
  select.title = `${chat.title} — ${formatTime(chat.updatedAt)}`;
  if (chat.pinned) {
    const mark = el("span", "pin-mark");
    mark.innerHTML = svg("pin");
    mark.setAttribute("aria-hidden", "true");
    select.append(mark);
  }
  select.append(el("span", "chat-list__title", chat.title));
  const label = chat.pinned ? `${t("pinned")}: ${chat.title}` : chat.title;
  select.setAttribute("aria-label", label);
  if (chat.id === state.currentId) select.setAttribute("aria-current", "page");
  select.addEventListener("click", () => selectChat(chat.id));

  const pin = actionButton(
    "pin",
    chat.pinned ? t("unpinChat", { title: chat.title }) : t("pinChat", { title: chat.title }),
    () => { chat.pinned = !chat.pinned; save(); renderChatList(); },
  );
  pin.setAttribute("aria-pressed", String(Boolean(chat.pinned)));
  const archive = actionButton(
    chat.archived ? "restore" : "archive",
    chat.archived ? t("restoreChat", { title: chat.title }) : t("archiveChat", { title: chat.title }),
    () => { chat.archived = !chat.archived; save(); renderChatList(); },
  );
  const actions = el("div", "chat-item__actions");
  actions.append(
    pin,
    archive,
    actionButton("edit", `Rename chat: ${chat.title}`, () => { state.renamingId = chat.id; renderChatList(); }),
    actionButton("delete", t("deleteChat", { title: chat.title }), () => { void deleteChat(chat); }, { danger: true }),
  );
  if (chat.private) row.append(badge(t("privateBadge"), "warning"));
  row.append(select, actions);
  return li;
}

els.search.addEventListener("input", renderChatList);

const WELCOME_KEYS = ["welcome1", "welcome2", "welcome3"];
const WELCOME_EN = {
  welcome1: "What can we get done today?",
  welcome2: "Im ready when you are.",
  welcome3: "Hit me with your best problem",
};
let lastWelcomeKey = null;

function paintWelcome() {
  const key = els.welcomeHeading?.dataset.welcomeKey;
  if (!key) return;
  const translated = t(key);
  els.welcomeHeading.textContent = translated === key ? WELCOME_EN[key] : translated;
}

function pickWelcome() {
  const pool = WELCOME_KEYS.filter((key) => key !== lastWelcomeKey);
  const key = pool[Math.floor(Math.random() * pool.length)];
  lastWelcomeKey = key;
  els.welcomeHeading.dataset.welcomeKey = key;
  paintWelcome();
}

els.newChat.addEventListener("click", () => {
  state.currentId = null;
  state.editingId = null;
  pickWelcome();
  save();
  renderChatList();
  renderMessages({ scroll: "bottom" });
  if (NARROW_QUERY.matches) setSidebar(false);
  els.prompt.focus();
});

/* --------------------------------------------------------------------------
 * Sidebar: collapsible column on wide screens, modal drawer on narrow ones
 * ------------------------------------------------------------------------ */
function setSidebar(open, { focus = false } = {}) {
  const narrow = NARROW_QUERY.matches;
  if (!narrow) state.sidebarOpenDesktop = open;

  els.app.dataset.sidebar = open ? "open" : "closed";
  els.toggle.setAttribute("aria-expanded", String(open));
  els.toggle.setAttribute("aria-label", open ? "Close sidebar" : "Open sidebar");
  // A hidden sidebar must not be reachable by Tab. An open drawer covers
  // the main content, so the main content becomes unreachable instead.
  els.sidebar.inert = !open;
  els.main.inert = narrow && open;
  els.scrim.hidden = !(narrow && open);

  if (focus) (open ? els.newChat : els.toggle).focus();
}

els.toggle.addEventListener("click", () =>
  setSidebar(els.app.dataset.sidebar !== "open", { focus: true }));
els.close.addEventListener("click", () => setSidebar(false, { focus: true }));
els.scrim.addEventListener("click", () => setSidebar(false, { focus: true }));

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && NARROW_QUERY.matches && els.app.dataset.sidebar === "open" && !els.settings.open) {
    setSidebar(false, { focus: true });
  }
});

// Crossing the breakpoint: narrow starts with the drawer closed, wide
// restores whatever the user last chose on wide.
NARROW_QUERY.addEventListener("change", () =>
  setSidebar(NARROW_QUERY.matches ? false : state.sidebarOpenDesktop));

/* --------------------------------------------------------------------------
 * Composer: auto-grow, Enter to send, Shift+Enter for newline, Stop,
 * draft persistence, oversized input, files
 * ------------------------------------------------------------------------ */
function autoGrow(ta) {
  ta.style.height = "auto";
  ta.style.height = `${ta.scrollHeight}px`; // CSS max-height caps this
  const max = parseFloat(getComputedStyle(ta).maxHeight);
  ta.style.overflowY = ta.scrollHeight > max ? "auto" : "hidden";
}

function setDraft(text) {
  els.prompt.value = text;
  autoGrow(els.prompt);
  saveDraft();
  updateComposer();
}

/** After Retry/Edit, take a restored copy of the message back out of the input box. */
function clearRestoredDraft(text) {
  if (text != null && els.prompt.value === text) setDraft("");
}

function updateComposer() {
  const streaming = Boolean(state.stream);
  const length = els.prompt.value.length;
  els.send.hidden = streaming;
  els.stop.hidden = !streaming;
  els.send.disabled = els.prompt.value.trim() === "" || length > MAX_INPUT_CHARS;
  if (length > MAX_INPUT_CHARS) showTooLongNotice(length);
  else if (noticeKind === "too-long") clearNotice();
}

/* Composer notices (one at a time): too-long input, file problems. */
let noticeKind = null;
function showNotice(kind, options) {
  noticeKind = kind;
  els.notice.replaceChildren(noticeView(options));
}

function clearNotice() {
  noticeKind = null;
  els.notice.replaceChildren();
}

function showTooLongNotice(length) {
  showNotice("too-long", {
    kind: "error",
    tag: "Error",
    title: "Your message is too long",
    text: `It has ${formatNumber(length)} characters; the limit is ${formatNumber(MAX_INPUT_CHARS)}. Shorten it or split it into several messages. Nothing has been sent.`,
    actions: [{ label: t("editMessage"), primary: true, onClick: () => els.prompt.focus() }],
  });
}

els.prompt.addEventListener("input", () => { autoGrow(els.prompt); saveDraft(); updateComposer(); });

els.prompt.addEventListener("keydown", (e) => {
  // isComposing: don't send while an IME is composing (e.g. Japanese input).
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    els.composer.requestSubmit();
  }
});

els.composer.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = els.prompt.value.trim();
  if (!text || state.stream) return; // the draft is kept while a reply streams
  if (text.length > MAX_INPUT_CHARS) return showTooLongNotice(text.length);
  setDraft("");
  if (noticeKind === "file") clearNotice();
  send(text);
});

els.stop.addEventListener("click", () => {
  stop();
  els.prompt.focus();
});

/* Files: text and code files are added to the message as fenced blocks;
   anything else gets a clear "not supported" notice. */
const extensionOf = (name) => (name.includes(".") ? name.split(".").pop().toLowerCase() : "");
const isTextFile = (file) =>
  TEXT_FILE_EXTENSIONS.has(extensionOf(file.name)) ||
  (file.type.startsWith("text/") && !extensionOf(file.name));

function describeFileType(file) {
  const ext = extensionOf(file.name);
  if (file.type.startsWith("image/")) return `${ext.toUpperCase() || "image"} image`;
  if (file.type.startsWith("audio/")) return "audio file";
  if (file.type.startsWith("video/")) return "video file";
  if (ext === "pdf") return "PDF document";
  if (["doc", "docx", "odt", "rtf", "pages"].includes(ext)) return "word-processor document";
  if (["xls", "xlsx", "ods", "numbers"].includes(ext)) return "spreadsheet";
  if (["zip", "gz", "tar", "rar", "7z"].includes(ext)) return "archive";
  return ext ? `.${ext} file` : "file of an unknown type";
}

async function addFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const unsupported = files.filter((f) => !isTextFile(f));
  const tooBig = files.filter((f) => isTextFile(f) && f.size > MAX_FILE_BYTES);
  const usable = files.filter((f) => isTextFile(f) && f.size <= MAX_FILE_BYTES);

  for (const file of usable) {
    const content = await file.text();
    const block = `${file.name}:\n\`\`\`${extensionOf(file.name)}\n${content.replace(/\n$/, "")}\n\`\`\``;
    const draft = els.prompt.value.replace(/\s+$/, "");
    setDraft(draft ? `${draft}\n\n${block}` : block);
  }

  if (unsupported.length || tooBig.length) {
    const lines = [
      ...unsupported.map((f) => `"${f.name}" is a ${describeFileType(f)}, which this chat can't read.`),
      ...tooBig.map((f) => `"${f.name}" is too large (${Math.ceil(f.size / 1024)} KB; the limit is ${MAX_FILE_BYTES / 1024} KB).`),
    ];
    showNotice("file", {
      kind: "error",
      tag: "Error",
      title: unsupported.length ? "File type not supported" : "File too large",
      text: `${lines.join(" ")} You can add text and code files, such as .txt, .md, .csv, .json or source code.`,
      actions: [{ label: t("dismiss"), onClick: () => { clearNotice(); els.prompt.focus(); } }],
    });
  } else if (noticeKind === "file") {
    clearNotice();
  }
  els.prompt.focus();
}

els.attach.addEventListener("click", () => els.fileInput.click());
els.fileInput.addEventListener("change", () => {
  addFiles(els.fileInput.files);
  els.fileInput.value = "";
});
els.composerInner.addEventListener("dragover", (e) => {
  if (![...e.dataTransfer.types].includes("Files")) return;
  e.preventDefault();
  els.composerInner.setAttribute("data-dragover", "");
});
els.composerInner.addEventListener("dragleave", () => els.composerInner.removeAttribute("data-dragover"));
els.composerInner.addEventListener("drop", (e) => {
  els.composerInner.removeAttribute("data-dragover");
  if (!e.dataTransfer.files.length) return;
  e.preventDefault();
  addFiles(e.dataTransfer.files);
});
els.prompt.addEventListener("paste", (e) => {
  if (!e.clipboardData?.files.length) return; // ordinary text paste
  e.preventDefault();
  addFiles(e.clipboardData.files);
});

/* --------------------------------------------------------------------------
 * Online / offline
 * ------------------------------------------------------------------------ */
function updateOnline() {
  els.offline.hidden = navigator.onLine;
}

window.addEventListener("online", () => { updateOnline(); announce("Back online"); });
window.addEventListener("offline", () => { updateOnline(); announce("You're offline"); });

/* --------------------------------------------------------------------------
 * Model info, theme, settings
 * ------------------------------------------------------------------------ */
function providerName() {
  if (CONFIG.MOCK) return "none (mock mode runs entirely in your browser)";
  try { return new URL(CONFIG.ENDPOINT).host; } catch { return CONFIG.ENDPOINT; }
}

function renderModelInfo() {
  const mode = CONFIG.MOCK ? "Mock mode" : CONFIG.STREAM ? "Live · streaming" : "Live";
  els.modelName.textContent = modelName();
  els.modelName.title = `Model: ${modelName()}`;
  els.modelMode.textContent = mode;
  els.modelMode.className = `badge ${CONFIG.MOCK ? "badge--warning" : "badge--accent"}`;
  $("settings-model-name").textContent = modelName();
  $("settings-model-mode").textContent = mode;
  $("settings-provider").textContent = providerName();
  const sent = $("settings-data-sent");
  if (sent) sent.textContent = t("dataSent", { provider: providerName() });
}

function themePreference() {
  return state.settings?.appearance.theme || "system";
}

function applyTheme() {
  const pref = themePreference();
  const root = document.documentElement;
  const dark = pref === "dark" || (pref === "system" && DARK_QUERY.matches);
  root.dataset.theme = dark ? "dark" : "light";
  const appearance = state.settings?.appearance;
  if (appearance?.textSize && appearance.textSize !== "default") root.dataset.textSize = appearance.textSize;
  else delete root.dataset.textSize;
  if (appearance?.font && appearance.font !== "system") root.dataset.font = appearance.font;
  else delete root.dataset.font;
  if (appearance?.motion === "reduce") root.dataset.motion = "reduce";
  else delete root.dataset.motion;
  root.dataset.density = appearance?.density || "comfortable";
  const lang = state.settings?.language.interface || "en";
  root.lang = lang;
  root.dir = lang === "ar" ? "rtl" : "ltr";
  for (const radio of document.querySelectorAll('input[name="theme"]')) radio.checked = radio.value === pref;
}

function projectFor(chat) {
  if (!chat?.projectId) return null;
  return state.settings.projects.find((project) => project.id === chat.projectId) || null;
}

function contextFor(chat) {
  return composeContext(state.settings, { project: projectFor(chat) });
}

function updateContextNote() {
  const note = currentChat() ? contextFor(currentChat()) : composeContext(state.settings, { project: null });
  els.contextNote.hidden = !note;
  els.contextNote.textContent = note ? `${t("contextLabel")}: ${note}` : "";
  els.instructionsFlag.hidden = !state.settings?.profile.instructions.trim();
}

let undoSnapshot = null;

function showToast(message, canUndo) {
  els.toastText.textContent = message;
  els.toastUndo.hidden = !canUndo;
  els.toast.hidden = false;
  (els.settings.open ? els.settings : document.body).append(els.toast);
}

function applySettingsDocument() {
  const overrides = modelOverrides(state.settings);
  configure({
    ENDPOINT: overrides.ENDPOINT || FILE_ENDPOINT,
    MODEL: overrides.MODEL || FILE_MODEL,
    STREAM: overrides.STREAM ?? FILE_STREAM,
  });
  applyTheme();
  renderModelInfo();
  renderChatList();
  renderProjectSelect();
  renderMessages({ scroll: "keep" });
  updateContextNote();
  if (els.settings.open) fillSettingsForm();
}

function commitSettings(patch, { undoable = true } = {}) {
  const previous = undoable ? JSON.parse(JSON.stringify(state.settings)) : null;
  const next = updateSettings(state.settings, patch);
  state.settings = next.value;
  saveSettings(localStorage, state.settings, { extra: state.settingsExtra });
  applySettingsDocument();
  if (undoable) {
    undoSnapshot = previous;
    showToast(t("saved"), true);
  }
  return next;
}

async function undoSettings() {
  if (!undoSnapshot) return;
  state.settings = undoSnapshot;
  undoSnapshot = null;
  saveSettings(localStorage, state.settings, { extra: state.settingsExtra });
  await loadLocale(state.settings.language.interface);
  applySettingsDocument();
  refreshLanguage();
  showToast(t("undone"), false);
}

function rememberText(text) {
  const clean = text.trim();
  if (!clean || state.settings.memory.mode !== "on" || currentChat()?.private) return;
  const entries = [...state.settings.memory.entries, { id: uid(), text: clean.slice(0, 4000) }];
  commitSettings({ memory: { entries } });
  renderMemoryList();
}

function notifyReply(chat) {
  if (!shouldNotify(state.settings) || typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    new Notification(t("notifyTitle"), { body: t("notifyBody", { title: chat.title }) });
  } catch { /* notifications can fail in a headless browser */ }
}

let breakTimer = null;
function scheduleBreak() {
  clearTimeout(breakTimer);
  breakTimer = null;
  const minutes = state.settings?.notifications.breakMinutes;
  if (!minutes) return;
  breakTimer = setTimeout(() => {
    const quiet = isQuietHours(new Date(), state.settings.notifications.quietStart, state.settings.notifications.quietEnd);
    if (!quiet && typeof Notification !== "undefined" && Notification.permission === "granted") {
      try { new Notification(t("breakTitle"), { body: t("breakBody", { minutes }) }); } catch { /* ignore */ }
    }
    scheduleBreak();
  }, minutes * 60 * 1000);
}

function renderProjectSelect() {
  const chat = currentChat();
  const select = els.projectSelect;
  const none = el("option", "", t("projectNone"));
  none.value = "";
  const options = state.settings.projects.map((project) => {
    const option = el("option", "", project.name);
    option.value = project.id;
    return option;
  });
  select.replaceChildren(none, ...options);
  select.value = chat?.projectId && state.settings.projects.some((project) => project.id === chat.projectId) ? chat.projectId : "";
  select.disabled = !chat;
}

function renderSettingLists() {
  renderStyleList();
  renderProjectList();
  renderMemoryList();
  renderModelList();
}

function renderStyleList() {
  const list = $("style-list");
  list.replaceChildren(...state.settings.profile.styles.map((style) => {
    const item = el("li");
    const use = el("button", "button button--small button--secondary", style.id === state.settings.profile.activeStyleId ? t("styleOn") : t("useStyle"));
    use.type = "button";
    use.addEventListener("click", () => {
      commitSettings({ profile: { activeStyleId: style.id === state.settings.profile.activeStyleId ? null : style.id } });
      renderStyleList();
    });
    const remove = el("button", "button button--small button--ghost", t("delete"));
    remove.type = "button";
    remove.addEventListener("click", () => {
      const styles = state.settings.profile.styles.filter((item) => item.id !== style.id);
      const activeStyleId = state.settings.profile.activeStyleId === style.id ? null : state.settings.profile.activeStyleId;
      commitSettings({ profile: { styles, activeStyleId } });
      renderStyleList();
    });
    item.append(el("span", "", style.name), use, remove);
    return item;
  }));
}

function renderProjectList() {
  const list = $("project-list");
  list.replaceChildren(...state.settings.projects.map((project) => {
    const item = el("li");
    const file = el("input");
    file.type = "file";
    file.accept = ".txt,.md,.json,.csv";
    file.title = t("addProjectFile");
    file.addEventListener("change", async () => {
      const chosen = file.files?.[0];
      file.value = "";
      if (!chosen || chosen.size > MAX_FILE_BYTES || !isTextFile(chosen)) return;
      const text = await chosen.text();
      const projects = state.settings.projects.map((item) => item.id === project.id
        ? { ...item, files: [...item.files, { name: chosen.name, text }] }
        : item);
      commitSettings({ projects });
      renderProjectList();
    });
    const remove = el("button", "button button--small button--ghost", t("delete"));
    remove.type = "button";
    remove.addEventListener("click", () => {
      commitSettings({ projects: state.settings.projects.filter((item) => item.id !== project.id) });
      for (const chat of state.chats) if (chat.projectId === project.id) chat.projectId = null;
      save();
      renderProjectList();
      renderProjectSelect();
    });
    item.append(el("span", "", `${project.name} (${project.files.length})`), file, remove);
    return item;
  }));
}

function renderMemoryList() {
  const list = $("memory-list");
  list.replaceChildren(...state.settings.memory.entries.map((entry) => {
    const item = el("li");
    const input = el("input", "input");
    input.value = entry.text;
    input.addEventListener("change", () => {
      const entries = state.settings.memory.entries.map((item) => item.id === entry.id ? { ...item, text: input.value } : item);
      commitSettings({ memory: { entries } });
    });
    const remove = el("button", "button button--small button--ghost", t("delete"));
    remove.type = "button";
    remove.addEventListener("click", () => {
      commitSettings({ memory: { entries: state.settings.memory.entries.filter((item) => item.id !== entry.id) } });
      renderMemoryList();
    });
    item.append(input, remove);
    return item;
  }));
}

function renderModelList() {
  const select = $("model-select");
  const names = [...PLACEHOLDER_MODELS];
  for (const name of state.settings.model.choices) if (!names.includes(name)) names.push(name);
  const configured = el("option", "", t("configuredModel"));
  configured.value = "";
  const options = names.map((name) => {
    const option = el("option", "", name);
    option.value = name;
    return option;
  });
  select.replaceChildren(configured, ...options);
  select.value = names.includes(state.settings.model.name) ? state.settings.model.name : "";

  const list = $("model-list");
  const custom = state.settings.model.choices.filter((name) => !PLACEHOLDER_MODELS.includes(name));
  list.replaceChildren(...custom.map((name) => {
    const item = el("li");
    const use = el("button", "button button--small button--secondary", name);
    use.type = "button";
    if (state.settings.model.name === name) use.setAttribute("aria-current", "true");
    use.addEventListener("click", () => commitSettings({ model: { name } }));
    const remove = el("button", "button button--small button--ghost", t("delete"));
    remove.type = "button";
    remove.addEventListener("click", () => {
      const choices = state.settings.model.choices.filter((item) => item !== name);
      const model = { choices };
      if (state.settings.model.name === name) model.name = null;
      commitSettings({ model });
      renderModelList();
    });
    item.append(use, remove);
    return item;
  }));
}

function fillSettingsForm() {
  const settings = state.settings;
  $("text-size").value = settings.appearance.textSize;
  for (const radio of document.querySelectorAll('input[name="density"]')) radio.checked = radio.value === settings.appearance.density;
  $("font-choice").value = settings.appearance.font;
  $("motion-choice").value = settings.appearance.motion;
  $("profile-name").value = settings.profile.displayName;
  $("profile-call").value = settings.profile.callName;
  $("profile-role").value = settings.profile.role;
  $("profile-instructions").value = settings.profile.instructions;
  for (const radio of document.querySelectorAll('input[name="memory"]')) radio.checked = radio.value === settings.memory.mode;
  $("lang-interface").value = settings.language.interface;
  $("lang-response").value = settings.language.response;
  $("lang-spoken").value = settings.language.spoken;
  $("lang-locale").value = settings.language.locale;
  $("notify-done").checked = settings.notifications.responseComplete;
  $("quiet-start").value = settings.notifications.quietStart || "";
  $("quiet-end").value = settings.notifications.quietEnd || "";
  $("break-minutes").value = settings.notifications.breakMinutes ?? "";
  $("stream-toggle").checked = settings.model.stream ?? CONFIG.STREAM;
  renderSettingLists();
}

function bindSettingsForm() {
  $("text-size").addEventListener("change", () => commitSettings({ appearance: { textSize: $("text-size").value } }));
  $("font-choice").addEventListener("change", () => commitSettings({ appearance: { font: $("font-choice").value } }));
  $("motion-choice").addEventListener("change", () => commitSettings({ appearance: { motion: $("motion-choice").value } }));
  for (const radio of document.querySelectorAll('input[name="density"]')) {
    radio.addEventListener("change", () => {
      if (radio.checked) commitSettings({ appearance: { density: radio.value } });
    });
  }
  for (const id of ["profile-name", "profile-call", "profile-role", "profile-instructions"]) {
    $(id).addEventListener("change", () => commitSettings({
      profile: {
        displayName: $("profile-name").value,
        callName: $("profile-call").value,
        role: $("profile-role").value,
        instructions: $("profile-instructions").value,
      },
    }));
  }
  $("style-add").addEventListener("click", () => {
    const name = $("style-name").value.trim();
    const text = $("style-text").value.trim();
    if (!name || !text) return;
    commitSettings({ profile: { styles: [...state.settings.profile.styles, { id: uid(), name, text }] } });
    $("style-name").value = "";
    $("style-text").value = "";
    renderStyleList();
  });
  $("project-add").addEventListener("click", () => {
    const name = $("project-name").value.trim();
    if (!name) return;
    commitSettings({ projects: [...state.settings.projects, { id: uid(), name, instructions: $("project-instructions").value.trim(), files: [] }] });
    $("project-name").value = "";
    $("project-instructions").value = "";
    renderProjectList();
  });
  for (const radio of document.querySelectorAll('input[name="memory"]')) {
    radio.addEventListener("change", () => {
      if (radio.checked) commitSettings({ memory: { mode: radio.value } });
    });
  }
  $("memory-add").addEventListener("click", () => {
    const text = $("memory-text").value.trim();
    if (!text) return;
    commitSettings({ memory: { entries: [...state.settings.memory.entries, { id: uid(), text }] } });
    $("memory-text").value = "";
    renderMemoryList();
  });
  $("lang-interface").addEventListener("change", async () => {
    commitSettings({ language: { interface: $("lang-interface").value } });
    await loadLocale(state.settings.language.interface);
    refreshLanguage();
    if (undoSnapshot) showToast(t("saved"), true);
  });
  $("lang-response").addEventListener("change", () => commitSettings({ language: { response: $("lang-response").value } }));
  $("lang-spoken").addEventListener("change", () => commitSettings({ language: { spoken: $("lang-spoken").value } }));
  $("lang-locale").addEventListener("change", () => { commitSettings({ language: { locale: $("lang-locale").value } }); renderChatList(); });
  $("notify-done").addEventListener("change", async () => {
    if ($("notify-done").checked && typeof Notification !== "undefined" && Notification.permission === "default") {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") $("notify-done").checked = false;
    }
    commitSettings({ notifications: { responseComplete: $("notify-done").checked } });
  });
  $("quiet-start").addEventListener("change", () => commitSettings({ notifications: { quietStart: $("quiet-start").value } }));
  $("quiet-end").addEventListener("change", () => commitSettings({ notifications: { quietEnd: $("quiet-end").value } }));
  $("break-minutes").addEventListener("change", () => {
    commitSettings({ notifications: { breakMinutes: $("break-minutes").value } });
    scheduleBreak();
  });
  $("stream-toggle").addEventListener("change", () => commitSettings({ model: { stream: $("stream-toggle").checked } }));
  $("model-select").addEventListener("change", () => {
    commitSettings({ model: { name: $("model-select").value || null } });
  });
  $("model-add").addEventListener("click", () => {
    const name = $("model-choice").value.trim();
    if (!name) return;
    commitSettings({ model: { choices: [...state.settings.model.choices, name], name } });
    $("model-choice").value = "";
    renderModelList();
  });
  $("model-reset").addEventListener("click", () => {
    commitSettings({ model: { name: null } });
    renderModelList();
  });
  $("export-data").addEventListener("click", () => {
    const bundle = exportBundle(state.settings, state.chats);
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = el("a");
    link.href = url;
    link.download = "chat-app-export.json";
    link.click();
    URL.revokeObjectURL(url);
  });
}

function refreshLanguage() {
  applyTranslations(document);
  paintWelcome();
  renderModelInfo();
  renderChatList();
  renderMessages({ scroll: "keep" });
  renderProjectSelect();
  updateContextNote();
  if (els.settings.open) renderSettingLists();
}

DARK_QUERY.addEventListener("change", applyTheme);

for (const radio of document.querySelectorAll('input[name="theme"]')) {
  radio.addEventListener("change", () => {
    if (!radio.checked) return;
    commitSettings({ appearance: { theme: radio.value } });
  });
}

els.projectSelect.addEventListener("change", () => {
  const chat = currentChat();
  if (!chat) return;
  chat.projectId = els.projectSelect.value || null;
  if (!chat.private) save();
  updateContextNote();
});

els.privateChat.addEventListener("click", () => {
  const chat = createChat();
  chat.private = true;
  chat.title = t("privateChat");
  pickWelcome();
  state.currentId = chat.id;
  state.editingId = null;
  save();
  renderChatList();
  renderMessages({ scroll: "bottom" });
  renderProjectSelect();
  updateContextNote();
  if (NARROW_QUERY.matches) setSidebar(false);
  els.prompt.focus();
});

const speech = createSpeechInput(window.SpeechRecognition || window.webkitSpeechRecognition);
if (!speech.supported) {
  els.mic.disabled = true;
  els.mic.title = t("micUnsupported");
}
els.mic.addEventListener("click", () => {
  if (!speech.supported) return;
  if (speech.listening) { speech.stop(); return; }
  speech.start(state.settings.language.spoken, {
    onText: (text) => setDraft(els.prompt.value ? `${els.prompt.value.trim()} ${text}` : text),
    onEnd: () => els.mic.removeAttribute("aria-pressed"),
    onError: () => els.mic.removeAttribute("aria-pressed"),
  });
  els.mic.setAttribute("aria-pressed", "true");
});

let settingsReturn = els.openSettings;

function openSettings({ section, returnFocus } = {}) {
  settingsReturn = returnFocus || els.openSettings;
  renderModelInfo();
  applyTheme();
  fillSettingsForm();
  if (NARROW_QUERY.matches) setSidebar(false);
  const field = section?.querySelector("input, textarea, select");
  if (field) {
    // The dialog claims focus while it opens. Keep handing that focus to the
    // field until the open settles, then leave the dialog's tab order alone.
    const place = () => {
      if (!els.settings.open || document.activeElement === field) return;
      section.scrollIntoView({ block: "start" });
      field.focus();
    };
    const onFocusIn = () => { if (document.activeElement !== field) queueMicrotask(place); };
    const stop = () => els.settings.removeEventListener("focusin", onFocusIn);
    els.settings.addEventListener("focusin", onFocusIn);
    els.settings.addEventListener("close", stop, { once: true });
    setTimeout(stop, 250);
    els.settings.showModal();
    setTimeout(place, 0);
    setTimeout(place, 60);
  } else {
    els.settings.showModal();
  }
  if (!els.toast.hidden) els.settings.append(els.toast);
}

els.openSettings.addEventListener("click", () => openSettings());
els.openProjects.addEventListener("click", () => {
  const projects = $("settings-projects").closest("section");
  openSettings({ section: projects, returnFocus: els.openProjects });
});
els.openSearch.addEventListener("click", () => {
  els.searchWrap.hidden = false;
  els.search.focus();
  els.search.select();
});
els.settingsClose.addEventListener("click", () => els.settings.close());
// Clicking the backdrop (the dialog element itself, outside its content) closes it.
els.settings.addEventListener("click", (e) => { if (e.target === els.settings) els.settings.close(); });
els.settings.addEventListener("close", () => {
  if (!els.toast.hidden) document.body.append(els.toast);
  settingsReturn.focus();
});
els.toastUndo.addEventListener("click", () => { void undoSettings(); });
els.confirmCancel.addEventListener("click", () => els.confirm.close("cancel"));
els.confirmOk.addEventListener("click", () => els.confirm.close("ok"));
els.confirm.addEventListener("close", () => {
  const resolve = confirmResolver;
  confirmResolver = null;
  resolve?.(els.confirm.returnValue === "ok");
});

/* --------------------------------------------------------------------------
 * Startup
 * ------------------------------------------------------------------------ */
function bootSettings() {
  const loaded = loadSettings(localStorage);
  state.settings = loaded.value;
  state.settingsExtra = loaded.extra;
  const overrides = modelOverrides(loaded.value);
  if (Object.keys(overrides).length) configure(overrides);
  // Persist a migration (legacy theme key -> settings document). Never
  // overwrite a document that could not be parsed.
  if (loaded.rewritten && !loaded.unreadable) saveSettings(localStorage, loaded.value, { extra: loaded.extra });
}

bootSettings();
applyTheme();
load();
bindSettingsForm();
renderModelInfo();
updateOnline();
setSidebar(!NARROW_QUERY.matches);
try { setDraft(localStorage.getItem(DRAFT_KEY) || ""); } catch { /* no saved draft */ }
pickWelcome();
renderChatList();
renderMessages({ scroll: "bottom" });
renderProjectSelect();
updateContextNote();
updateComposer();
scheduleBreak();
loadLocale(state.settings.language.interface).then((ok) => { if (ok) refreshLanguage(); });
