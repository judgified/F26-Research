/**
 * i18n.js: look up UI strings from the JSON catalogs in locales/.
 * No library. A missing key falls back to English, then to the key itself.
 */

const catalogs = { primary: null, english: null };

/** @param {Record<string, string> | null} primary @param {Record<string, string> | null} english */
export function setCatalogs(primary, english) {
  catalogs.primary = primary;
  catalogs.english = english;
}

/** @param {string} key @param {Record<string, string | number>} [vars] */
export function t(key, vars) {
  const raw = catalogs.primary?.[key] ?? catalogs.english?.[key] ?? key;
  return String(raw).replace(/\{(\w+)\}/g, (_, name) => (vars && vars[name] != null ? String(vars[name]) : ""));
}

/** Fill data-i18n, data-i18n-label and data-i18n-placeholder inside root. */
export function applyTranslations(root) {
  if (!root) return;
  for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = t(el.getAttribute("data-i18n"));
  for (const el of root.querySelectorAll("[data-i18n-label]")) {
    const label = t(el.getAttribute("data-i18n-label"));
    el.setAttribute("aria-label", label);
    el.title = label;
  }
  for (const el of root.querySelectorAll("[data-i18n-placeholder]")) {
    el.setAttribute("placeholder", t(el.getAttribute("data-i18n-placeholder")));
  }
}

/** @param {string} lang */
export async function loadLocale(lang) {
  const [primary, english] = await Promise.all([
    fetchJson(`./locales/${lang}.json`),
    catalogs.english ? Promise.resolve(catalogs.english) : fetchJson("./locales/en.json"),
  ]);
  if (!english && !primary) return false;
  setCatalogs(primary || english, english || primary);
  return true;
}

async function fetchJson(url) {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}
