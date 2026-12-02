import assert from "node:assert/strict";
import test from "node:test";
import { createSpeechInput } from "./speech.js";

test("speech input does nothing until start, then uses the spoken language", () => {
  const calls = [];
  class FakeRecognition {
    start() { calls.push(["start", this.lang]); }
    stop() { calls.push(["stop", this.lang]); }
  }
  const speech = createSpeechInput(FakeRecognition);
  assert.equal(speech.supported, true);
  assert.equal(speech.listening, false);
  assert.deepEqual(calls, []);
  speech.start("es-MX", {});
  assert.equal(speech.listening, true);
  assert.deepEqual(calls, [["start", "es-MX"]]);
  speech.stop();
  assert.equal(speech.listening, false);
});

test("a missing recognizer is reported and never started", () => {
  const speech = createSpeechInput(undefined);
  const errors = [];
  assert.equal(speech.supported, false);
  speech.start("en-US", { onError: (code) => errors.push(code) });
  assert.deepEqual(errors, ["unsupported"]);
});
