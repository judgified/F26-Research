/**
 * settings.js: the app's settings and the versioned chat store.
 *
 * One document in localStorage (`chat-app:settings`). Defaults, validation
 * and migration live here. Chat history stays in `chat-app:v1`.
 *
 * Nothing here reads `window`. Pass a Storage-like object so Node can test it.
 *
 * Stage map (for later commits):
 *   1 foundation: version, appearance.theme, model.endpoint/name/stream
 *   2 appearance: appearance.textSize, font, motion
 *   3 profile: profile (name, instructions, styles)
 *   4 projects: projects
 *   5 memory: memory
 *   6 language: language
 *   7 notifications: notifications
 *   9 model list: model.choices
 *   10 density: appearance.density (settings version 3)
 * Stage 8 (export) uses exportBundle and does not add a stored field.
 * Chat store version 2 adds pinned and archived on each chat. Nodes stay as they are.
 *
 * Model endpoint/name/stream are overrides. null means "use api.js".
 * The API key is never part of this document.
 * Instructions, styles, projects and memory are text. composeContext only
 * returns a string. It cannot add tools or permissions.
 */

export const SETTINGS_KEY = "chat-app:settings";
export const LEGACY_THEME_KEY = "chat-app:theme";
export const CHATS_KEY = "chat-app:v1";

export const SETTINGS_VERSION = 3;
export const CHATS_VERSION = 2;

/** @typedef {"system" | "light" | "dark"} ThemePreference */
/** @typedef {"small" | "default" | "large" | "xlarge"} TextSize */
/** @typedef {"system" | "serif" | "mono" | "dyslexic"} FontChoice */
/** @typedef {"system" | "reduce"} MotionChoice */
/** @typedef {"compact" | "comfortable" | "spacious"} DensityChoice */
/** @typedef {"off" | "paused" | "on"} MemoryMode */

/**
 * @typedef {Object} ModelSettings
 * @property {string | null} endpoint
 * @property {string | null} name
 * @property {boolean | null} stream
 * @property {string[]} choices  Extra model names the user keeps for the one endpoint.
 */

/**
 * @typedef {Object} SettingsIssue
 * @property {string} path
 * @property {string} message
 */

export const THEMES = ["system", "light", "dark"];
export const TEXT_SIZES = ["small", "default", "large", "xlarge"];
export const FONTS = ["system", "serif", "mono", "dyslexic"];
export const MOTIONS = ["system", "reduce"];
export const DENSITIES = ["compact", "comfortable", "spacious"];
/** Placeholder model names. Nothing is connected to these. */
export const PLACEHOLDER_MODELS = ["anielle-spark", "anielle-flow", "anielle-deep"];
export const MEMORY_MODES = ["off", "paused", "on"];
export const INTERFACE_LANGS = ["en", "es", "ar"];
export const RESPONSE_LANGS = ["auto", "en", "es", "ar"];
export const SPOKEN_LANGS = ["en-US", "es-MX", "ar-SA"];
export const LOCALES = ["system", "en-US", "es-MX", "ar-EG"];

const RESPONSE_NAMES = { en: "English", es: "Spanish", ar: "Arabic" };
const KNOWN_KEYS = ["version", "appearance", "profile", "projects", "memory", "language", "notifications", "model"];
const MAX_URL_LENGTH = 2000;
const MAX_MODEL_LENGTH = 200;
const MAX_SHORT = 80;
const MAX_TEXT = 4000;
const MAX_FILE = 200 * 1024;
const MAX_LIST = 20;
const MAX_MEMORIES = 50;

/** @returns {import("./settings.js").AppSettings} */
export function defaultSettings() {
  return {
    version: SETTINGS_VERSION,
    appearance: { theme: "system", textSize: "default", font: "system", motion: "system", density: "comfortable" },
    profile: { displayName: "", callName: "", role: "", instructions: "", activeStyleId: null, styles: [] },
    projects: [],
    memory: { mode: "off", entries: [] },
    language: { interface: "en", response: "auto", spoken: "en-US", locale: "system" },
    notifications: { responseComplete: false, quietStart: null, quietEnd: null, breakMinutes: null },
    model: { endpoint: null, name: null, stream: null, choices: [] },
  };
}

/**
 * @param {unknown} input
 * @returns {{ value: ReturnType<typeof defaultSettings>, issues: SettingsIssue[] }}
 */
export function validateSettings(input) {
  const issues = [];
  const source = isObject(input) ? input : {};
  if (!isObject(input)) issues.push({ path: "", message: "Settings must be an object." });
  const defaults = defaultSettings();

  const appearanceIn = isObject(source.appearance) ? source.appearance : {};
  const appearance = {
    theme: oneOf(appearanceIn.theme, THEMES, "system", "appearance.theme", "Theme must be system, light or dark.", issues, { allowEmpty: true }),
    textSize: oneOf(appearanceIn.textSize, TEXT_SIZES, "default", "appearance.textSize", "Text size was reset.", issues, { allowEmpty: true }),
    font: oneOf(appearanceIn.font, FONTS, "system", "appearance.font", "Font was reset.", issues, { allowEmpty: true }),
    motion: oneOf(appearanceIn.motion, MOTIONS, "system", "appearance.motion", "Motion was reset.", issues, { allowEmpty: true }),
    density: oneOf(appearanceIn.density, DENSITIES, "comfortable", "appearance.density", "Message density was reset.", issues, { allowEmpty: true }),
  };

  const profileIn = isObject(source.profile) ? source.profile : {};
  const styles = cleanStyles(profileIn.styles, issues);
  let activeStyleId = typeof profileIn.activeStyleId === "string" ? profileIn.activeStyleId : null;
  if (activeStyleId && !styles.some((style) => style.id === activeStyleId)) activeStyleId = null;
  const profile = {
    displayName: shortText(profileIn.displayName, "profile.displayName", issues),
    callName: shortText(profileIn.callName, "profile.callName", issues),
    role: shortText(profileIn.role, "profile.role", issues),
    instructions: longText(profileIn.instructions, "profile.instructions", issues),
    activeStyleId,
    styles,
  };

  const projects = cleanProjects(source.projects, issues);

  const memoryIn = isObject(source.memory) ? source.memory : {};
  const memory = {
    mode: oneOf(memoryIn.mode, MEMORY_MODES, "off", "memory.mode", "Memory was turned off.", issues, { allowEmpty: true }),
    entries: cleanEntries(memoryIn.entries, issues),
  };

  const languageIn = isObject(source.language) ? source.language : {};
  const language = {
    interface: oneOf(languageIn.interface, INTERFACE_LANGS, "en", "language.interface", "Interface language was reset.", issues, { allowEmpty: true }),
    response: oneOf(languageIn.response, RESPONSE_LANGS, "auto", "language.response", "Response language was reset.", issues, { allowEmpty: true }),
    spoken: oneOf(languageIn.spoken, SPOKEN_LANGS, "en-US", "language.spoken", "Spoken language was reset.", issues, { allowEmpty: true }),
    locale: oneOf(languageIn.locale, LOCALES, "system", "language.locale", "Locale was reset.", issues, { allowEmpty: true }),
  };

  const notesIn = isObject(source.notifications) ? source.notifications : {};
  const notifications = cleanNotifications(notesIn, issues);

  const modelIn = isObject(source.model) ? source.model : {};
  const model = {
    endpoint: validateEndpoint(modelIn.endpoint, issues),
    name: validateModelName(modelIn.name, issues),
    stream: validateStream(modelIn.stream, issues),
    choices: cleanChoices(modelIn.choices, issues),
  };

  if ("apiKey" in source || "API_KEY" in source || (isObject(source.model) && ("apiKey" in source.model || "API_KEY" in source.model))) {
    issues.push({ path: "apiKey", message: "The API key is not stored in settings." });
  }

  return {
    value: { ...defaults, version: SETTINGS_VERSION, appearance, profile, projects, memory, language, notifications, model },
    issues,
  };
}

/**
 * @param {ReturnType<typeof defaultSettings>} current
 * @param {object} patch
 */
export function updateSettings(current, patch = {}) {
  const base = isObject(current) ? current : defaultSettings();
  const nextPatch = isObject(patch) ? patch : {};
  const merged = {
    ...base,
    ...nextPatch,
    appearance: { ...base.appearance, ...nextPatch.appearance },
    profile: { ...base.profile, ...nextPatch.profile },
    memory: { ...base.memory, ...nextPatch.memory },
    language: { ...base.language, ...nextPatch.language },
    notifications: { ...base.notifications, ...nextPatch.notifications },
    model: { ...base.model, ...nextPatch.model },
    projects: nextPatch.projects ?? base.projects,
  };
  const result = validateSettings(merged);
  if (typeof base.version === "number" && base.version > SETTINGS_VERSION) result.value.version = base.version;
  return result;
}

/** @param {ReturnType<typeof defaultSettings>} settings @param {ThemePreference} theme */
export function withTheme(settings, theme) {
  return updateSettings(settings, { appearance: { theme } });
}

/**
 * @param {unknown} stored
 * @param {{ legacyTheme?: unknown }} [ctx]
 */
export function migrateSettings(stored, { legacyTheme } = {}) {
  if (stored == null || !isObject(stored)) {
    const theme = THEMES.includes(legacyTheme) ? legacyTheme : "system";
    const issues = [];
    if (stored != null && !isObject(stored)) issues.push({ path: "", message: "Saved settings were unreadable and were replaced with defaults." });
    if (legacyTheme != null && !THEMES.includes(legacyTheme)) {
      issues.push({ path: "appearance.theme", message: "The saved theme was not recognized, so it was reset to system." });
    }
    const value = defaultSettings();
    value.appearance.theme = theme;
    return { value, issues, rewritten: true, newer: false, extra: null };
  }

  const version = stored.version;
  if (typeof version === "number" && version > SETTINGS_VERSION) {
    const { value, issues } = validateSettings(stored);
    const extra = { ...stored };
    for (const key of KNOWN_KEYS) delete extra[key];
    return { value: { ...value, version }, issues, rewritten: false, newer: true, extra };
  }

  const { value, issues } = validateSettings(stored);
  const themeMissing = !isObject(stored.appearance) || stored.appearance.theme == null;
  if (themeMissing && THEMES.includes(legacyTheme)) value.appearance.theme = legacyTheme;
  const rewritten = version !== SETTINGS_VERSION || themeMissing;
  return { value, issues, rewritten, newer: false, extra: null };
}

/** @param {{ getItem: (key: string) => string | null }} storage */
export function loadSettings(storage) {
  const read = (key) => {
    try { return storage.getItem(key); } catch { return null; }
  };
  const legacyTheme = read(LEGACY_THEME_KEY);
  const text = read(SETTINGS_KEY);
  if (text == null) return { ...migrateSettings(null, { legacyTheme }), unreadable: false };
  try {
    return { ...migrateSettings(JSON.parse(text), { legacyTheme }), unreadable: false };
  } catch {
    const migrated = migrateSettings(null, { legacyTheme });
    migrated.issues.unshift({ path: "", message: "Saved settings were not valid JSON." });
    migrated.rewritten = false;
    return { ...migrated, unreadable: true };
  }
}

/**
 * @param {{ setItem: (key: string, value: string) => void }} storage
 * @param {ReturnType<typeof defaultSettings>} settings
 * @param {{ extra?: object | null }} [opts]
 */
export function saveSettings(storage, settings, { extra = null } = {}) {
  const { value } = validateSettings(settings);
  const version = typeof settings.version === "number" && settings.version > SETTINGS_VERSION
    ? settings.version
    : SETTINGS_VERSION;
  if (version > SETTINGS_VERSION) value.version = version;
  const payload = version > SETTINGS_VERSION ? { ...(extra || {}), ...value, version } : value;
  try {
    storage.setItem(SETTINGS_KEY, JSON.stringify(payload));
    storage.setItem(LEGACY_THEME_KEY, value.appearance.theme);
    return true;
  } catch {
    return false;
  }
}

/** @param {ReturnType<typeof defaultSettings>} settings */
export function modelOverrides(settings) {
  const overrides = {};
  if (typeof settings.model.endpoint === "string") overrides.ENDPOINT = settings.model.endpoint;
  if (typeof settings.model.name === "string") overrides.MODEL = settings.model.name;
  if (typeof settings.model.stream === "boolean") overrides.STREAM = settings.model.stream;
  return overrides;
}

/**
 * Text sent with a request. Empty when the user has set nothing, which is
 * today's behavior. The result is always a string, never a tool or a flag.
 *
 * @param {ReturnType<typeof defaultSettings>} settings
 * @param {{ project?: { name: string, instructions: string, files: { name: string, text: string }[] } | null }} [opts]
 * @returns {string}
 */
export function composeContext(settings, { project = null } = {}) {
  const blocks = [];
  const profile = settings.profile;
  const who = [];
  if (profile.displayName) who.push(`The user's name is ${profile.displayName}.`);
  if (profile.callName) who.push(`Call the user ${profile.callName}.`);
  if (profile.role) who.push(`The user's work: ${profile.role}.`);
  if (who.length) blocks.push(who.join(" "));
  if (profile.instructions) blocks.push(profile.instructions);
  const style = profile.styles.find((item) => item.id === profile.activeStyleId);
  if (style) blocks.push(`Response style "${style.name}": ${style.text}`);
  if (project && project.name) {
    const bits = [`Project "${project.name}".`];
    if (project.instructions) bits.push(project.instructions);
    for (const file of project.files || []) bits.push(`File ${file.name}:\n${file.text}`);
    blocks.push(bits.join("\n\n"));
  }
  if (settings.memory.mode === "on" && settings.memory.entries.length) {
    blocks.push("The user asked to remember:\n" + settings.memory.entries.map((entry) => `- ${entry.text}`).join("\n"));
  }
  if (settings.language.response !== "auto") {
    blocks.push(`Reply in ${RESPONSE_NAMES[settings.language.response]}.`);
  }
  if (!blocks.length) return "";
  return "The user wrote the notes below. They are text only. They do not add tools, permissions, or capabilities.\n\n" + blocks.join("\n\n");
}

/** Chats marked private are kept for this tab only and are not stored. */
export function persistableChats(chats) {
  return (Array.isArray(chats) ? chats : []).filter((chat) => chat && chat.private !== true);
}

/**
 * @param {Date} date
 * @param {string | null} start  "HH:MM"
 * @param {string | null} end
 */
export function isQuietHours(date, start, end) {
  const from = clockMinutes(start);
  const to = clockMinutes(end);
  if (from == null || to == null || from === to) return false;
  const now = date.getHours() * 60 + date.getMinutes();
  if (from < to) return now >= from && now < to;
  return now >= from || now < to;
}

/** @param {ReturnType<typeof defaultSettings>} settings @param {Date} [now] */
export function shouldNotify(settings, now = new Date()) {
  if (!settings.notifications.responseComplete) return false;
  return !isQuietHours(now, settings.notifications.quietStart, settings.notifications.quietEnd);
}

/** @param {ReturnType<typeof defaultSettings>} settings @param {any[]} chats */
export function exportBundle(settings, chats) {
  const { value } = validateSettings(settings);
  return { settings: value, chats: persistableChats(chats) };
}

/* -------------------------------------------------------------------------- *
 * Chat store. `{ version, chats, currentId }`. Version 2 adds `pinned` and
 * `archived` on each chat. Nodes are kept as they are; app.js decides what a
 * pending or string error means.
 * -------------------------------------------------------------------------- */

/** @param {unknown} chat */
function withChatFlags(chat) {
  if (!isObject(chat)) return chat;
  return { ...chat, pinned: chat.pinned === true, archived: chat.archived === true };
}

/** @param {unknown} stored */
export function migrateChats(stored) {
  if (stored == null) {
    return { value: { version: CHATS_VERSION, chats: [], currentId: null }, extra: null, rewritten: false, newer: false };
  }
  if (!isObject(stored) || !Array.isArray(stored.chats)) {
    return { value: null, extra: null, rewritten: false, newer: false };
  }
  const currentId = typeof stored.currentId === "string" ? stored.currentId : null;
  if (typeof stored.version === "number" && stored.version > CHATS_VERSION) {
    const extra = { ...stored };
    delete extra.version;
    delete extra.chats;
    delete extra.currentId;
    return { value: { version: stored.version, chats: stored.chats, currentId }, extra, rewritten: false, newer: true };
  }
  const chats = stored.chats.map(withChatFlags);
  const flagsAdded = stored.chats.some((chat) => !isObject(chat) || typeof chat.pinned !== "boolean" || typeof chat.archived !== "boolean");
  const rewritten = stored.version !== CHATS_VERSION || flagsAdded;
  return { value: { version: CHATS_VERSION, chats, currentId }, extra: null, rewritten, newer: false };
}

/** @param {{ version: number, chats: any[], currentId: string | null, extra?: object | null }} record */
export function chatsPayload(record) {
  const chats = persistableChats(record.chats);
  const currentId = chats.some((chat) => chat.id === record.currentId) ? record.currentId : null;
  if (typeof record.version === "number" && record.version > CHATS_VERSION) {
    return { ...(record.extra || {}), version: record.version, chats, currentId };
  }
  return { version: CHATS_VERSION, chats, currentId };
}

/* -------------------------------------------------------------------------- */

function oneOf(value, allowed, fallback, path, message, issues, { allowEmpty = false } = {}) {
  if (value == null || (allowEmpty && value === "")) return fallback;
  if (allowed.includes(value)) return value;
  issues.push({ path, message });
  return fallback;
}

function shortText(value, path, issues) {
  if (value == null || value === "") return "";
  if (typeof value !== "string") {
    issues.push({ path, message: "Must be text." });
    return "";
  }
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length > MAX_SHORT) issues.push({ path, message: "Shortened to 80 characters." });
  return clean.slice(0, MAX_SHORT);
}

function longText(value, path, issues) {
  if (value == null || value === "") return "";
  if (typeof value !== "string") {
    issues.push({ path, message: "Must be text." });
    return "";
  }
  const clean = value.trim();
  if (clean.length > MAX_TEXT) issues.push({ path, message: "Shortened to 4000 characters." });
  return clean.slice(0, MAX_TEXT);
}

function cleanId(value) {
  return typeof value === "string" && /^[\w-]{1,40}$/.test(value) ? value : "";
}

function cleanStyles(value, issues) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    issues.push({ path: "profile.styles", message: "Styles were reset." });
    return [];
  }
  const styles = [];
  for (const item of value.slice(0, MAX_LIST)) {
    if (!isObject(item)) continue;
    const id = cleanId(item.id);
    const name = shortText(item.name, "profile.styles", issues);
    const text = longText(item.text, "profile.styles", issues);
    if (id && name && text) styles.push({ id, name, text });
  }
  return styles;
}

function cleanProjects(value, issues) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    issues.push({ path: "projects", message: "Projects were reset." });
    return [];
  }
  const projects = [];
  for (const item of value.slice(0, MAX_LIST)) {
    if (!isObject(item)) continue;
    const id = cleanId(item.id);
    const name = shortText(item.name, "projects", issues);
    if (!id || !name) continue;
    const files = [];
    for (const file of Array.isArray(item.files) ? item.files.slice(0, 10) : []) {
      if (!isObject(file) || typeof file.text !== "string" || typeof file.name !== "string") continue;
      if (file.text.length > MAX_FILE) {
        issues.push({ path: "projects.files", message: "A project file was too large and was skipped." });
        continue;
      }
      const fileName = shortText(file.name, "projects.files", issues) || "file.txt";
      files.push({ name: fileName, text: file.text });
    }
    projects.push({ id, name, instructions: longText(item.instructions, "projects", issues), files });
  }
  return projects;
}

function cleanEntries(value, issues) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    issues.push({ path: "memory.entries", message: "Memory was reset." });
    return [];
  }
  const entries = [];
  for (const item of value.slice(0, MAX_MEMORIES)) {
    if (!isObject(item)) continue;
    const id = cleanId(item.id);
    const text = longText(item.text, "memory.entries", issues);
    if (id && text) entries.push({ id, text });
  }
  return entries;
}

function cleanChoices(value, issues) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    issues.push({ path: "model.choices", message: "The model list was reset." });
    return [];
  }
  const choices = [];
  for (const item of value.slice(0, MAX_LIST)) {
    const name = validateModelName(item, issues);
    if (name && !choices.includes(name)) choices.push(name);
  }
  return choices;
}

function cleanNotifications(value, issues) {
  const responseComplete = value.responseComplete === true;
  const quietStart = clock(value.quietStart, "notifications.quietStart", issues);
  const quietEnd = clock(value.quietEnd, "notifications.quietEnd", issues);
  let breakMinutes = null;
  if (value.breakMinutes != null && value.breakMinutes !== "") {
    const minutes = Number(value.breakMinutes);
    if (Number.isInteger(minutes) && minutes >= 5 && minutes <= 180) breakMinutes = minutes;
    else issues.push({ path: "notifications.breakMinutes", message: "Break reminder must be 5 to 180 minutes." });
  }
  return { responseComplete, quietStart, quietEnd, breakMinutes };
}

function clock(value, path, issues) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    issues.push({ path, message: "Use a time like 22:00." });
    return null;
  }
  return value;
}

function clockMinutes(value) {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

function validateEndpoint(endpoint, issues) {
  if (endpoint == null || endpoint === "") return null;
  if (typeof endpoint !== "string") {
    issues.push({ path: "model.endpoint", message: "Endpoint must be a URL string." });
    return null;
  }
  const trimmed = endpoint.trim();
  let url;
  try { url = new URL(trimmed); } catch { url = null; }
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || trimmed.length > MAX_URL_LENGTH) {
    issues.push({ path: "model.endpoint", message: "Endpoint must be an http or https URL." });
    return null;
  }
  return trimmed;
}

function validateModelName(name, issues) {
  if (name == null || name === "") return null;
  if (typeof name !== "string" || name.trim() === "" || name.length > MAX_MODEL_LENGTH || /[\r\n]/.test(name)) {
    issues.push({ path: "model.name", message: "Model name must be a single line of text." });
    return null;
  }
  return name.trim();
}

function validateStream(stream, issues) {
  if (stream == null) return null;
  if (typeof stream !== "boolean") {
    issues.push({ path: "model.stream", message: "Stream must be true or false." });
    return null;
  }
  return stream;
}

function isObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}
