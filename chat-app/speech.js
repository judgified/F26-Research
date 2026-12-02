/**
 * speech.js: voice input behind a swappable recognizer.
 *
 * Pass the browser's SpeechRecognition constructor, or a test double.
 * Listening starts only when start() is called, which is the first time
 * the mic button is used. That is when the browser may ask for permission.
 * This module does not store audio. Some browsers send it to their own
 * speech servers; the settings screen says so.
 */

/**
 * @param {new () => any} Recognition
 */
export function createSpeechInput(Recognition) {
  let active = null;
  return {
    supported: typeof Recognition === "function",
    get listening() { return active != null; },
    /**
     * @param {string} lang
     * @param {{ onText?: (text: string) => void, onError?: (code: string) => void, onEnd?: () => void }} handlers
     */
    start(lang, handlers = {}) {
      if (typeof Recognition !== "function") {
        handlers.onError?.("unsupported");
        return;
      }
      this.stop();
      const recognition = new Recognition();
      recognition.lang = lang;
      recognition.interimResults = false;
      recognition.continuous = false;
      recognition.onresult = (event) => {
        const text = event?.results?.[0]?.[0]?.transcript || "";
        if (text) handlers.onText?.(text);
      };
      recognition.onerror = (event) => handlers.onError?.(event?.error || "error");
      recognition.onend = () => {
        if (active === recognition) active = null;
        handlers.onEnd?.();
      };
      active = recognition;
      recognition.start();
    },
    stop() {
      const current = active;
      active = null;
      try { current?.stop?.(); } catch { /* already stopped */ }
    },
  };
}
