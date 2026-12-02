/**
 * settings.js: the app's settings and the versioned chat store.
 *
 * Settings are one document in localStorage (`chat-app:settings`). Defaults,
 * validation and migration live here so every later setting goes through the
 * same path. Chat history stays in its own key (`chat-app:v1`); this module
 * only versions that document, it does not interpret messages.
 *
 * Nothing here reads `window`. Pass a Storage-like object (`getItem`,
 * `setItem`) so the logic can be tested in Node.
 *
 * Model fields are overrides. `null` means "use the constant in api.js".
 * The API key is never part of this document.
 */

export const SETTINGS_KEY = "chat-app:settings";
export const LEGACY_THEME_KEY = "chat-app:theme";
export const CHATS_KEY = "chat-app:v1";

export const SETTINGS_VERSION = 1;
export const CHATS_VERSION = 1;

/** @typedef {"system" | "light" | "dark"} ThemePreference */

/**
 * @typedef {Object} ModelSettings
 * @property {string | null} endpoint  Full chat-completions URL, or null to use CONFIG.ENDPOINT.
 * @property {string | null} name      Model name, or null to use CONFIG.MODEL.
 * @property {boolean | null} stream   Or null to use CONFIG.STREAM.
 */

/**
 * @typedef {Object} AppSettings
 * @property {number} version
 * @property {{ theme: ThemePreference }} appearance
 * @property {ModelSettings} model
 */

/**
 * @typedef {Object} SettingsIssue
 * @property {string} path
 * @property {string} message
 */

export const THEMES = ["system", "light", "dark"];

const MAX_URL_LENGTH = 2000;
const MAX_MODEL_LENGTH = 200;

/** @returns {AppSettings} */
export function defaultSettings() {
  return {
    version: SETTINGS_VERSION,
    appearance: { theme: "system" },
    model: { endpoint: null, name: null, stream: null },
  };
}

/**
 * Repair a value into a valid settings document. Unknown keys are dropped.
 * Invalid fields become their defaults, and each repair is listed in `issues`.
 *
 * @param {unknown} input
 * @returns {{ value: AppSettings, issues: SettingsIssue[] }}
 */
export function validateSettings(input) {
  const issues = [];
  const source = isObject(input) ? input : {};
  if (!isObject(input)) issues.push({ path: "", message: "Settings must be an object." });

  const appearance = isObject(source.appearance) ? source.appearance : {};
  if (source.appearance != null && !isObject(source.appearance)) {
    issues.push({ path: "appearance", message: "Appearance must be an object." });
  }
  const theme = validateTheme(appearance.theme, issues);

  const modelIn = isObject(source.model) ? source.model : {};
  if (source.model != null && !isObject(source.model)) {
    issues.push({ path: "model", message: "Model must be an object." });
  }
  const model = {
    endpoint: validateEndpoint(modelIn.endpoint, issues),
    name: validateModelName(modelIn.name, issues),
    stream: validateStream(modelIn.stream, issues),
  };

  if ("apiKey" in source || "API_KEY" in source || (isObject(source.model) && ("apiKey" in source.model || "API_KEY" in source.model))) {
    issues.push({ path: "apiKey", message: "The API key is not stored in settings." });
  }

  return { value: { version: SETTINGS_VERSION, appearance: { theme }, model }, issues };
}

/**
 * Turn whatever is stored, plus the old theme key, into a version-1 document.
 * A newer document is not rewritten: known fields are read and the rest is
 * returned in `extra` so a later save can put it back.
 *
 * @param {unknown} stored          Parsed `chat-app:settings`, or null.
 * @param {{ legacyTheme?: unknown }} [ctx]
 * @returns {{ value: AppSettings, issues: SettingsIssue[], rewritten: boolean, newer: boolean, extra: object | null }}
 */
export function migrateSettings(stored, { legacyTheme } = {}) {
  if (stored == null) {
    const theme = THEMES.includes(legacyTheme) ? legacyTheme : "system";
    const issues = [];
    if (legacyTheme != null && !THEMES.includes(legacyTheme)) {
      issues.push({ path: "appearance.theme", message: "The saved theme was not recognized, so it was reset to system." });
    }
    return {
      value: { ...defaultSettings(), appearance: { theme } },
      issues,
      rewritten: true,
      newer: false,
      extra: null,
    };
  }

  if (!isObject(stored)) {
    const migrated = migrateSettings(null, { legacyTheme });
    migrated.issues.unshift({ path: "", message: "Saved settings were unreadable and were replaced with defaults." });
    return migrated;
  }

  const version = stored.version;
  if (typeof version === "number" && version > SETTINGS_VERSION) {
    const { value, issues } = validateSettings(stored);
    const extra = { ...stored };
    delete extra.version;
    delete extra.appearance;
    delete extra.model;
    return { value: { ...value, version }, issues, rewritten: false, newer: true, extra };
  }

  const { value, issues } = validateSettings(stored);
  const themeMissing = !isObject(stored.appearance) || stored.appearance.theme == null;
  if (themeMissing && THEMES.includes(legacyTheme)) value.appearance.theme = legacyTheme;
  const rewritten = version !== SETTINGS_VERSION || themeMissing;
  return { value, issues, rewritten, newer: false, extra: null };
}

/**
 * @param {{ getItem: (key: string) => string | null }} storage
 * @returns {ReturnType<typeof migrateSettings> & { unreadable: boolean }}
 */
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
 * Persist settings and mirror the theme to the legacy key so the pre-paint
 * script and this document agree.
 *
 * @param {{ setItem: (key: string, value: string) => void }} storage
 * @param {AppSettings} settings
 * @param {{ extra?: object | null }} [opts]
 * @returns {boolean} false when storage refuses the write
 */
export function saveSettings(storage, settings, { extra = null } = {}) {
  const { value } = validateSettings(settings);
  const version = typeof settings.version === "number" && settings.version > SETTINGS_VERSION
    ? settings.version
    : SETTINGS_VERSION;
  const payload = version > SETTINGS_VERSION
    ? { ...(extra || {}), version, appearance: value.appearance, model: value.model }
    : value;
  try {
    storage.setItem(SETTINGS_KEY, JSON.stringify(payload));
    storage.setItem(LEGACY_THEME_KEY, value.appearance.theme);
    return true;
  } catch {
    return false;
  }
}

/**
 * The `configure()` overrides for fields the user has actually set.
 * Null fields are left to api.js.
 *
 * @param {AppSettings} settings
 * @returns {{ ENDPOINT?: string, MODEL?: string, STREAM?: boolean }}
 */
export function modelOverrides(settings) {
  const overrides = {};
  if (typeof settings.model.endpoint === "string") overrides.ENDPOINT = settings.model.endpoint;
  if (typeof settings.model.name === "string") overrides.MODEL = settings.model.name;
  if (typeof settings.model.stream === "boolean") overrides.STREAM = settings.model.stream;
  return overrides;
}

/**
 * @param {AppSettings} settings
 * @param {ThemePreference} theme
 * @returns {{ value: AppSettings, issues: SettingsIssue[] }}
 */
export function withTheme(settings, theme) {
  const result = validateSettings({ ...settings, appearance: { theme }, model: settings.model });
  if (typeof settings.version === "number" && settings.version > SETTINGS_VERSION) {
    result.value.version = settings.version;
  }
  return result;
}

/* -------------------------------------------------------------------------- *
 * Chat store. Version 1 is `{ version, chats, currentId }`. Nodes are kept
 * as they are; app.js decides what a pending or string error means.
 * -------------------------------------------------------------------------- */

/**
 * @param {unknown} stored
 * @returns {{
 *   value: { version: number, chats: any[], currentId: string | null } | null,
 *   extra: object | null,
 *   rewritten: boolean,
 *   newer: boolean,
 * }}
 */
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
  const rewritten = stored.version !== CHATS_VERSION;
  return { value: { version: CHATS_VERSION, chats: stored.chats, currentId }, extra: null, rewritten, newer: false };
}

/**
 * @param {{ version: number, chats: any[], currentId: string | null, extra?: object | null }} record
 */
export function chatsPayload(record) {
  if (typeof record.version === "number" && record.version > CHATS_VERSION) {
    return { ...(record.extra || {}), version: record.version, chats: record.chats, currentId: record.currentId };
  }
  return { version: CHATS_VERSION, chats: record.chats, currentId: record.currentId };
}

/* -------------------------------------------------------------------------- */

function validateTheme(theme, issues) {
  if (theme == null) return "system";
  if (THEMES.includes(theme)) return theme;
  issues.push({ path: "appearance.theme", message: "Theme must be system, light or dark." });
  return "system";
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
