import assert from "node:assert/strict";
import { after, test } from "node:test";
import { CONFIG, configure, sendToModel } from "./api.js";

const saved = {
  MOCK: CONFIG.MOCK,
  MOCK_ERROR: CONFIG.MOCK_ERROR,
  MOCK_SEND_MS: CONFIG.MOCK_SEND_MS,
  MOCK_THINK_MS: CONFIG.MOCK_THINK_MS,
  MOCK_DELAY_MS: CONFIG.MOCK_DELAY_MS,
};

function fastMock(extra = {}) {
  configure({
    MOCK: true,
    MOCK_ERROR: null,
    MOCK_SEND_MS: 0,
    MOCK_THINK_MS: 0,
    MOCK_DELAY_MS: 0,
    ...extra,
  });
}

after(() => configure(saved));

test("a partial assistant message comes back as a continuation, not a new reply", async () => {
  fastMock();
  const prefix = "SAVED-PARTIAL-XYZ";
  const statuses = [];
  const result = await sendToModel(
    [
      { role: "system", content: "notes" },
      { role: "user", content: "Tell me about the river." },
      { role: "assistant", content: prefix },
    ],
    { onStatus: (status) => statuses.push(status) },
  );
  assert.equal(result.aborted, false);
  assert.match(result.text, new RegExp(`continues from the saved text \\(${prefix.length} characters\\)`));
  assert.equal(result.text.includes(prefix), false);
  assert.equal(result.text.includes("Mock reply"), false);
  assert.deepEqual(statuses, ["sending", "thinking", "writing"]);
});

test("an ordinary user message is still a full mock reply", async () => {
  fastMock();
  const result = await sendToModel([{ role: "user", content: "Hello there" }]);
  assert.match(result.text, /Mock reply #/);
  assert.match(result.text, /Hello there/);
  assert.equal(result.text.includes("continues from the saved text"), false);
});

test("an empty assistant message is not treated as a resume", async () => {
  fastMock();
  const result = await sendToModel([
    { role: "user", content: "Hello there" },
    { role: "assistant", content: "" },
  ]);
  assert.match(result.text, /Mock reply #/);
  assert.equal(result.text.includes("continues from the saved text"), false);
});

test("stopping a continuation keeps only the new text received so far", async () => {
  fastMock({ MOCK_DELAY_MS: 5 });
  const controller = new AbortController();
  let tokens = 0;
  const result = await sendToModel(
    [
      { role: "user", content: "Continue" },
      { role: "assistant", content: "SAVED-PARTIAL-XYZ" },
    ],
    {
      signal: controller.signal,
      onToken: () => {
        tokens += 1;
        if (tokens === 1) controller.abort();
      },
    },
  );
  assert.equal(result.aborted, true);
  assert.equal(tokens, 1);
  assert.ok(result.text.length > 0);
  assert.equal(result.text.includes("SAVED-PARTIAL-XYZ"), false);
  assert.ok(result.text.length < "Mock mode continues from the saved text (17 characters). This is the rest of reply #1.".length);
});

test("a continuation uses the same errors as a normal reply", async () => {
  fastMock({ MOCK_ERROR: "timeout" });
  await assert.rejects(
    sendToModel([
      { role: "user", content: "Continue" },
      { role: "assistant", content: "partial" },
    ]),
    (err) => err.code === "timeout" && err.partialText === "",
  );
});
