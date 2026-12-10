# chat-app

Single-page AI chat app (HTML, CSS, vanilla JS, no build step). It is built section by section. So far it has:

- **Layout:** `index.html`, `styles.css` and `app.js`. Design values live in CSS variables at the top of `styles.css`.
- **Conversation flow:** in `app.js`.
  - Chats are saved in `localStorage` under the key `chat-app:v1` (document version 2). Each chat can be renamed, pinned, archived, deleted (after a confirm dialog) and searched. Search matches titles, message text and project names. Pinned chats sort to the top and show a pin marker. Archived chats leave the main list and stay in an Archived section, where they can be restored. Chats saved before version 2 load as unpinned and not archived; their messages are unchanged.
  - Editing a user message or regenerating the last reply adds a new branch. A ‹ 1/2 › switcher moves between versions, so the original stays reachable.
  - Stop keeps the partial answer. Every response and every fenced code block has a copy button.
  - While a reply streams, the view follows it unless you scroll up. A "Jump to latest" button brings you back.
  - Suggestion chips appear only when the API returns them.
- **Error handling:**
  - Every failure shows a plain-language card in the thread with the actions that make sense: **Retry**, **Edit message** and **Dismiss**. The failures covered are offline, network, timeout, rate limit (Retry waits out `Retry-After`), request too large, auth/404/5xx and other HTTP errors, an empty reply, and an unreadable reply. A "Details" line shows the technical error. These sentences are in the English, Spanish and Arabic catalogs.
  - The failed message stays in the thread and is also put back in the input box (if that's empty). Dismiss removes the failed turn and leaves the message in the input box. The unsent draft is saved, so it survives a refresh.
  - An offline banner appears when the browser goes offline.
  - A reply cut off by a page refresh is restored in the same message with an "Interrupted" card offering **Resume**, **Retry** and **Keep as is**. Resume sends the conversation again with that partial assistant text as the last message, and appends whatever comes back. No instruction is added. Retry asks again and keeps the partial reply as an earlier version. A resumed reply is badged **Resumed**. Stop, errors, and the Sending, Thinking and Writing states work the same way as a normal reply.
  - Messages over 20,000 characters (`MAX_INPUT_CHARS` in `app.js`) aren't sent, and a notice explains why.
  - The paperclip, drag-and-drop and paste accept text and code files (up to 200 KB), which are added to the message as code blocks. Other file types get a "File type not supported" notice.
- **Response transparency:**
  - While a reply is in progress it shows one of three animated states with rotating phrases: **Sending**, **Thinking** and **Writing**. Finished replies can show **Stopped** or an **Error** card.
  - Screen readers hear the plain state names through a live region.
  - With `prefers-reduced-motion`, or with Reduce motion chosen in Settings, animations and phrase rotation stop.
  - The header always shows the model name and mode: Mock mode, Live, or Live · streaming.
  - Replies are badged **Regenerated**, **Reply to edited message** or **Resumed**, and edited user messages are badged **Edited**.
  - A footer note says AI can make mistakes. Settings explains, in plain language, where chats are stored and what is sent to the provider.
  - Sources are shown only if the API returns them: `[n]` markers in the text become links to a numbered sources list.
- **Visual design:**
  - One design system of CSS variables (colors, spacing scale, type scale, radii, shadows) at the top of `styles.css`.
  - Light and dark themes follow the system setting by default and can be changed in Settings.
  - Replies render as markdown with syntax-highlighted code blocks. The libraries are markdown-it and highlight.js, loaded from jsDelivr with SRI hashes. If they fail to load, replies fall back to plain text.
- **Settings:** `settings.js`. One document (`chat-app:settings`, version 3) with defaults, validation and migration. See below. Changing a setting shows a Saved status with Undo.
- **Model integration:** `api.js`.

## Running it

ES modules don't load from `file://`, so serve the folder over HTTP and open the page:

```sh
cd chat-app && python3 -m http.server 8000   # then open http://localhost:8000
```

`api.js` is an ES module with no dependencies. Load it with `<script type="module">` and `import { sendToModel } from "./api.js"`.

## Settings

`settings.js` is the only place settings are defined, checked and stored. It is plain JS with JSDoc types, and it has no dependencies. The page reads it through `app.js`. Every control in the Settings dialog changes real behavior.

The document is stored under `chat-app:settings`, version 3:

```js
{
  version: 3,
  appearance: { theme: "system", textSize: "default", font: "system", motion: "system", density: "comfortable" },
  profile: { displayName: "", callName: "", role: "", instructions: "", activeStyleId: null, styles: [] },
  projects: [],
  memory: { mode: "off", entries: [] },
  language: { interface: "en", response: "auto", spoken: "en-US", locale: "system" },
  notifications: { responseComplete: false, quietStart: null, quietEnd: null, breakMinutes: null },
  model: { endpoint: null, name: null, stream: null, choices: [] }
}
```

Defaults match the previous behavior: no extra text is sent, memory is off, notifications are off, text size and font stay as they were, motion follows the operating system, and message density is Comfortable (the spacing the app already used). Compact and Spacious change the gap between messages. A version 2 document gains Comfortable and keeps everything else. A `null` model field means "use the constant in `api.js`". Choosing a saved model name, or turning streaming on or off, replaces that constant through `configure()`. "Use the configured model" puts the name from `api.js` back. The model menu also lists `anielle-spark`, `anielle-flow` and `anielle-deep`. These are placeholder names, not connected models. Mock mode replies no matter which one is selected. A real endpoint is sent the selected name, and the header shows that name. The API key is not a setting. If a saved document contains one, it is dropped and never written back. Every applied change shows a Saved status in a polite live region, with Undo to put the previous settings back.

Profile instructions, a response style, a project's instructions and files, and memories (only while memory is On) are joined into one note and sent as a system message. The note starts with a line that these are text the user wrote and that they do not add tools or permissions. Nothing in that text can turn a feature on in the app. The composer shows the note that will be sent, and a "Custom instructions are on" line when custom instructions are set. That line stays up on a new chat, and the instructions are sent with it. A response language other than Automatic adds one "Reply in …" line. Automatic adds nothing.

A project chosen in the top bar applies only to that chat. Memory On is the only mode that sends memories. Paused keeps the list but does not send it. The Remember button on a message is disabled unless memory is On, and it does nothing in a private chat.

A private chat is marked Private in the sidebar. It stays in the open tab and is left out of `localStorage` and out of the download. Refreshing the page drops it.

Interface language is English, Spanish or Arabic, from `locales/en.json`, `locales/es.json` and `locales/ar.json`. There is no translation library. Arabic sets the page direction to right-to-left. Dates and numbers use the browser locale unless a locale is chosen. Error cards, the offline banner, the interrupted-reply card, and the file and length notices use those catalogs too. Voice input uses the browser's Web Speech API behind `speech.js`, with its own spoken language. The microphone is used only after the mic button is pressed. The settings screen says this page does not store the audio and that some browsers send it to their own servers.

Notifications ask for permission only when the toggle is turned on. Quiet hours, including a range that crosses midnight, silence reply notifications and break reminders. A break reminder runs only while the page is open.

Download my data saves the settings and the chats that are stored on this device. It does not include private chats or an API key.

Text size scales the root font size. The font choices are the system font, a serif, a monospace font, and OpenDyslexic. OpenDyslexic is loaded from jsDelivr (`fontsource/fonts/opendyslexic@5.2.5`, the SIL Open Font License 1.1). If that file does not load, the system font is used.

People who already chose a theme under `chat-app:theme`, or who have a version 1 or 2 settings document, keep that theme and their model overrides. The new fields are filled with the defaults above, so existing chats do not suddenly send notes, and density stays Comfortable until they change it. The old theme key is still written, and the script in `index.html` also applies text size, font, motion, density and language before the first paint. Chats stay under `chat-app:v1`. A newer settings version is read and written back with its extra fields, not downgraded. Unreadable settings JSON is not overwritten.

Run the tests from the repo root (Node's built-in test runner, no packages to install):

```sh
node --experimental-detect-module --test chat-app/settings.test.mjs chat-app/speech.test.mjs chat-app/resume.test.mjs
```

## Setting the endpoint and key

Edit the `CONFIG` block at the top of `api.js`. Fill in the lines marked `>>> PLACEHOLDER`:

```js
ENDPOINT: "https://YOUR-PROVIDER.example.com/v1/chat/completions", // full chat-completions URL
API_KEY:  "",                                                      // leave empty; see below
MODEL:    "YOUR_MODEL_NAME",
```

Any OpenAI-compatible `/chat/completions` endpoint works. **Never commit a real key in `api.js`.** The key should come from a local server that reads it from the environment and adds it to requests. Point `ENDPOINT` at that server and leave `API_KEY` empty. When `API_KEY` is empty, no `Authorization` header is sent. You can also set these at runtime with `configure({ ENDPOINT, API_KEY, MODEL })`.

## Mock mode

Mock mode returns fake streamed text with no network calls. It is **on by default**. To toggle it, use any of these:

- Set `CONFIG.MOCK` in `api.js` to `true` or `false`.
- Add `?mock=1` or `?mock=0` to the page URL.
- Call `configure({ MOCK: false })` at runtime.

Mock replies include markdown, a code block, two citations and two suggestions, so every part of the UI can be tested. If the last message is an assistant message with text, mock mode treats that as a resume and streams only a continuation. The app appends that continuation to the saved text.

These settings control mock behavior:

- **`MOCK_ERROR`** makes every request fail with one error. The values are `"network"`, `"timeout"`, `"rate_limit"`, `"too_large"`, `"http"` (500), `"auth"` (401), `"empty_response"` and `"bad_response"`.
- **`MOCK_SEND_MS`** and **`MOCK_THINK_MS`** control how long the Sending and Thinking states last.
- **`MOCK_DELAY_MS`** controls the token speed.

## Function contract

```js
const result = await sendToModel(messages, { signal, onToken, onStatus });
```

- **`messages`** is an array of `{ role, content }` objects in OpenAI format. They are sent unchanged.
- **`signal`** (optional) is an `AbortSignal`. When the request is aborted, the call **resolves** (it does not reject) with `aborted: true` and the partial text received so far.
- **`onToken(token, fullText)`** (optional) is called for each new piece of text. A non-streamed reply calls it once with the whole text.
- **`onStatus(status)`** (optional) reports progress, each status at most once:
  - `"sending"` when the request starts,
  - `"thinking"` when the server has answered but no text has arrived,
  - `"writing"` at the first piece of text.
- **The return value** has this shape: `{ text, aborted, streamed, finishReason, sources, suggestions }`.
  - `sources` contains any citation fields the API returned (`citations`, `search_results`, `sources`, and `annotations`), passed through untouched, or `null` if there were none.
  - `suggestions` is the response's top-level `suggestions` field (follow-up prompts), passed through untouched, or `null`. The UI shows its string items as chips. Mock mode returns two.
- **Streaming:** the request asks for `stream: true`. If the server responds with JSON instead of Server-Sent Events, the response is read as a normal reply. Set `STREAM: false` to never request streaming.
- **Errors:** the function throws `ModelError` with these fields: `code`, `status`, `retryAfter`, and `partialText`. The possible values of `code` are:

| `code` | Meaning |
|---|---|
| `network` | The request failed or the connection dropped. |
| `timeout` | No data arrived within `TIMEOUT_MS`, either before the first byte or between stream chunks. |
| `rate_limit` | HTTP 429. `retryAfter` is in seconds, when the server provides it. |
| `too_large` | HTTP 413: the request is too big for the server. |
| `http` | Any other non-2xx response; see `status`. Also used for in-stream error events. |
| `empty_response` | The request succeeded but contained no text. |
| `bad_response` | The response body could not be parsed. |
| `config` | The arguments were invalid. |

The model is treated as a black box. There is no prompt engineering, no retrying for better answers, and no filtering of output. Resume is the same idea: the partial assistant message is sent unchanged as the last message, and the new text is appended in the app. Nothing is added to ask the model to continue.
