import assert from "node:assert/strict";
import test from "node:test";
import {
  CHATS_KEY, CHATS_VERSION, DENSITIES, LEGACY_THEME_KEY, PLACEHOLDER_MODELS, SETTINGS_KEY,
  chatsPayload, composeContext, defaultSettings, exportBundle, isQuietHours, loadSettings,
  migrateChats, migrateSettings, modelOverrides, persistableChats, saveSettings,
  shouldNotify, updateSettings, validateSettings, withTheme,
} from "./settings.js";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    dump: () => Object.fromEntries(map),
  };
}

const sampleChat = {
  version: 1,
  currentId: "c1",
  chats: [{
    id: "c1",
    title: "Hello",
    nodes: {
      root: { id: "root", children: ["u1"], active: 0 },
      u1: { id: "u1", role: "user", content: "Hi", children: ["a1"], active: 0 },
      a1: { id: "a1", role: "assistant", content: "Yes", children: [], pending: true, error: "old" },
    },
  }],
};

test("defaults are system theme and no model override", () => {
  const settings = defaultSettings();
  assert.equal(settings.version, 3);
  assert.equal(settings.appearance.theme, "system");
  assert.equal(settings.appearance.density, "comfortable");
  assert.deepEqual(DENSITIES, ["compact", "comfortable", "spacious"]);
  assert.deepEqual(PLACEHOLDER_MODELS, ["anielle-spark", "anielle-flow", "anielle-deep"]);
  assert.deepEqual(settings.model, { endpoint: null, name: null, stream: null, choices: [] });
  assert.deepEqual(modelOverrides(settings), {});
});

test("validation repairs bad fields and drops unknown ones", () => {
  const { value, issues } = validateSettings({
    appearance: { theme: "blue", font: "comic" },
    model: { endpoint: "javascript:alert(1)", name: "ok\nmodel", stream: "yes" },
    apiKey: "should-not-stick",
    extra: true,
  });
  assert.equal(value.appearance.theme, "system");
  assert.equal(value.model.endpoint, null);
  assert.equal(value.model.name, null);
  assert.equal(value.model.stream, null);
  assert.equal("apiKey" in value, false);
  assert.equal("extra" in value, false);
  assert.ok(issues.some((issue) => issue.path === "appearance.theme"));
  assert.ok(issues.some((issue) => issue.path === "model.endpoint"));
  assert.ok(issues.some((issue) => issue.path === "apiKey"));
});

test("validation accepts an http endpoint, a model name and streaming", () => {
  const { value, issues } = validateSettings({
    appearance: { theme: "dark" },
    model: {
      endpoint: "http://127.0.0.1:11434/v1/chat/completions",
      name: "  gpt-oss:20b  ",
      stream: false,
    },
  });
  assert.equal(issues.length, 0);
  assert.equal(value.appearance.theme, "dark");
  assert.equal(value.model.endpoint, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(value.model.name, "gpt-oss:20b");
  assert.equal(value.model.stream, false);
  assert.deepEqual(modelOverrides(value), {
    ENDPOINT: "http://127.0.0.1:11434/v1/chat/completions",
    MODEL: "gpt-oss:20b",
    STREAM: false,
  });
});

test("migration keeps a legacy theme and does not invent a model override", () => {
  const migrated = migrateSettings(null, { legacyTheme: "dark" });
  assert.equal(migrated.value.appearance.theme, "dark");
  assert.equal(migrated.rewritten, true);
  assert.deepEqual(migrated.value.model, defaultSettings().model);
});

test("an existing settings document wins over the legacy theme key", () => {
  const migrated = migrateSettings(
    { version: 1, appearance: { theme: "light" }, model: { endpoint: null, name: null, stream: null } },
    { legacyTheme: "dark" },
  );
  assert.equal(migrated.value.appearance.theme, "light");
  assert.equal(migrated.value.appearance.density, "comfortable");
  assert.equal(migrated.value.version, 3);
  assert.equal(migrated.value.profile.instructions, "");
  assert.equal(migrated.value.memory.mode, "off");
  assert.equal(migrated.rewritten, true);
});

test("a newer settings document is not downgraded", () => {
  const stored = { version: 4, appearance: { theme: "dark" }, model: { endpoint: null, name: null, stream: null }, future: { a: 1 } };
  const migrated = migrateSettings(stored, {});
  assert.equal(migrated.newer, true);
  assert.equal(migrated.rewritten, false);
  assert.equal(migrated.value.version, 4);
  assert.deepEqual(migrated.extra, { future: { a: 1 } });
  const storage = memoryStorage();
  assert.equal(saveSettings(storage, withTheme(migrated.value, "light").value, { extra: migrated.extra }), true);
  const saved = JSON.parse(storage.dump()[SETTINGS_KEY]);
  assert.equal(saved.version, 4);
  assert.equal(saved.appearance.theme, "light");
  assert.deepEqual(saved.future, { a: 1 });
});

test("settings survive a reload", () => {
  const storage = memoryStorage({ [LEGACY_THEME_KEY]: "light" });
  const first = loadSettings(storage);
  assert.equal(first.value.appearance.theme, "light");
  assert.equal(saveSettings(storage, first.value), true);
  const reloaded = loadSettings(storage);
  assert.deepEqual(reloaded.value, first.value);
  assert.equal(reloaded.rewritten, false);
  assert.equal(storage.dump()[LEGACY_THEME_KEY], "light");
  assert.equal(JSON.parse(storage.dump()[SETTINGS_KEY]).appearance.theme, "light");
});

test("unreadable settings JSON is not overwritten on load", () => {
  const storage = memoryStorage({ [SETTINGS_KEY]: "{", [LEGACY_THEME_KEY]: "dark" });
  const loaded = loadSettings(storage);
  assert.equal(loaded.unreadable, true);
  assert.equal(loaded.rewritten, false);
  assert.equal(loaded.value.appearance.theme, "dark");
  assert.equal(storage.dump()[SETTINGS_KEY], "{");
});

test("saved settings never contain an API key", () => {
  const storage = memoryStorage();
  const { value } = validateSettings({ API_KEY: "secret-value", model: { apiKey: "secret-value", name: "m" } });
  saveSettings(storage, value);
  const raw = storage.dump()[SETTINGS_KEY];
  assert.equal(raw.includes("secret-value"), false);
  assert.equal(raw.includes("apiKey"), false);
  assert.equal(raw.includes("API_KEY"), false);
});

test("version 1 chats keep their nodes and gain pin and archive flags", () => {
  const migrated = migrateChats(sampleChat);
  assert.equal(migrated.rewritten, true);
  assert.equal(migrated.newer, false);
  assert.equal(migrated.value.version, CHATS_VERSION);
  const chat = migrated.value.chats[0];
  assert.equal(chat.pinned, false);
  assert.equal(chat.archived, false);
  assert.equal(chat.title, "Hello");
  assert.equal(chat.nodes.a1.pending, true);
  assert.equal(chat.nodes.a1.error, "old");
  assert.equal(chat.nodes, sampleChat.chats[0].nodes);
  const payload = chatsPayload(migrated.value);
  assert.equal(payload.version, 2);
  assert.equal(payload.chats[0].pinned, false);
  assert.equal(payload.chats[0].nodes.a1.content, "Yes");
});

test("chats without a version become version 2 without dropping nodes", () => {
  const legacy = { currentId: "c1", chats: sampleChat.chats, note: "keep-me-out-of-v1" };
  const migrated = migrateChats(legacy);
  assert.equal(migrated.rewritten, true);
  assert.equal(migrated.value.version, CHATS_VERSION);
  assert.equal(migrated.value.chats[0].nodes, sampleChat.chats[0].nodes);
  assert.equal(migrated.value.chats[0].pinned, false);
  assert.equal(migrated.value.chats[0].archived, false);
  assert.equal("note" in migrated.value, false);
});

test("saved pin, archive and project survive, and a missing density stays comfortable", () => {
  const stored = {
    version: 2,
    currentId: "c1",
    chats: [{ ...sampleChat.chats[0], pinned: true, archived: true, projectId: "p1" }],
  };
  const migrated = migrateChats(stored);
  assert.equal(migrated.rewritten, false);
  assert.equal(migrated.value.chats[0].pinned, true);
  assert.equal(migrated.value.chats[0].archived, true);
  assert.equal(migrated.value.chats[0].projectId, "p1");
  assert.equal(migrated.value.chats[0].nodes.a1.content, "Yes");

  const settings = migrateSettings({
    version: 2,
    appearance: { theme: "dark", textSize: "large", font: "serif", motion: "reduce" },
    profile: { instructions: "Keep me" },
    model: { name: "kept-model" },
  }, {});
  assert.equal(settings.value.version, 3);
  assert.equal(settings.value.appearance.density, "comfortable");
  assert.equal(settings.value.appearance.textSize, "large");
  assert.equal(settings.value.appearance.font, "serif");
  assert.equal(settings.value.appearance.theme, "dark");
  assert.equal(settings.value.profile.instructions, "Keep me");
  assert.equal(settings.value.model.name, "kept-model");
  assert.equal(settings.rewritten, true);
  const chosen = updateSettings(settings.value, { appearance: { density: "compact" }, model: { name: "anielle-flow" } }).value;
  assert.equal(chosen.appearance.density, "compact");
  assert.equal(chosen.appearance.textSize, "large");
  assert.equal(modelOverrides(chosen).MODEL, "anielle-flow");
  const bad = validateSettings({ appearance: { density: "tight" } });
  assert.equal(bad.value.appearance.density, "comfortable");
  assert.ok(bad.issues.some((issue) => issue.path === "appearance.density"));
});

test("a newer chat document is not rewritten", () => {
  const stored = { version: 3, currentId: "c1", chats: sampleChat.chats, extraFlag: true };
  const migrated = migrateChats(stored);
  assert.equal(migrated.newer, true);
  assert.equal(migrated.rewritten, false);
  assert.equal(migrated.value.version, 3);
  const payload = chatsPayload({ ...migrated.value, extra: migrated.extra });
  assert.equal(payload.version, 3);
  assert.equal(payload.extraFlag, true);
  assert.deepEqual(payload.chats, sampleChat.chats);
});

test("a corrupt chat document is left alone", () => {
  assert.equal(migrateChats("nope").value, null);
  assert.equal(migrateChats({ version: 1, chats: "nope" }).value, null);
});

test("chat key stays chat-app:v1", () => {
  assert.equal(CHATS_KEY, "chat-app:v1");
});

test("version 1 settings keep the theme and do not add notes", () => {
  const migrated = migrateSettings({
    version: 1,
    appearance: { theme: "dark" },
    model: { endpoint: null, name: "kept-model", stream: null },
  }, {});
  assert.equal(migrated.value.appearance.theme, "dark");
  assert.equal(migrated.value.appearance.textSize, "default");
  assert.equal(migrated.value.appearance.font, "system");
  assert.equal(migrated.value.appearance.motion, "system");
  assert.equal(migrated.value.appearance.density, "comfortable");
  assert.equal(migrated.value.model.name, "kept-model");
  assert.equal(composeContext(migrated.value), "");
  assert.equal(shouldNotify(migrated.value, new Date("2026-01-01T12:00:00")), false);
});

test("instructions, styles, projects and memory are text and never a capability", () => {
  const settings = updateSettings(defaultSettings(), {
    profile: {
      displayName: "Ada",
      instructions: "Use short sentences.",
      activeStyleId: "s1",
      styles: [{ id: "s1", name: "Brief", text: "One paragraph." }],
    },
    projects: [{ id: "p1", name: "Notes", instructions: "Stay on topic.", files: [{ name: "a.txt", text: "hello" }] }],
    memory: { mode: "on", entries: [{ id: "m1", text: "Likes tea." }] },
    language: { response: "es" },
  }).value;
  const text = composeContext(settings, { project: settings.projects[0] });
  assert.equal(typeof text, "string");
  assert.match(text, /Use short sentences/);
  assert.match(text, /One paragraph/);
  assert.match(text, /Stay on topic/);
  assert.match(text, /hello/);
  assert.match(text, /Likes tea/);
  assert.match(text, /Reply in Spanish/);
  assert.equal("tools" in settings, false);
  const paused = updateSettings(settings, { memory: { mode: "paused" } }).value;
  assert.doesNotMatch(composeContext(paused), /Likes tea/);
  const off = updateSettings(settings, { memory: { mode: "off" } }).value;
  assert.doesNotMatch(composeContext(off), /Likes tea/);
});

test("quiet hours block notifications, including overnight", () => {
  const settings = updateSettings(defaultSettings(), {
    notifications: { responseComplete: true, quietStart: "22:00", quietEnd: "07:00" },
  }).value;
  assert.equal(isQuietHours(new Date("2026-06-01T23:30:00"), "22:00", "07:00"), true);
  assert.equal(isQuietHours(new Date("2026-06-01T12:00:00"), "22:00", "07:00"), false);
  assert.equal(shouldNotify(settings, new Date("2026-06-01T23:30:00")), false);
  assert.equal(shouldNotify(settings, new Date("2026-06-01T12:00:00")), true);
  assert.equal(shouldNotify(defaultSettings(), new Date("2026-06-01T12:00:00")), false);
});

test("private chats are left out of the saved store and the export", () => {
  const chats = [
    { id: "keep", private: false, title: "Saved" },
    { id: "temp", private: true, title: "Secret chat" },
  ];
  const payload = chatsPayload({ version: 1, chats, currentId: "temp" });
  assert.deepEqual(payload.chats.map((chat) => chat.id), ["keep"]);
  assert.equal(payload.currentId, null);
  const bundle = exportBundle(updateSettings(defaultSettings(), { API_KEY: "secret-value" }).value, chats);
  const raw = JSON.stringify(bundle);
  assert.equal(raw.includes("Secret chat"), false);
  assert.equal(raw.includes("secret-value"), false);
});
