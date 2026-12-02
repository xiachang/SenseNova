import test from "node:test";
import assert from "node:assert/strict";
import { SenseNovaTokenPlanPlusPlugin } from "../index.mjs";
import { imageFetch, isImageRequest, withWatermarkOff } from "../lib/watermark.mjs";

test("withWatermarkOff adds watermark:false to an images body", () => {
  const out = withWatermarkOff(JSON.stringify({ model: "sensenova-u1.6-lite", prompt: "a magpie" }));
  assert.deepEqual(JSON.parse(out), { model: "sensenova-u1.6-lite", prompt: "a magpie", watermark: false });
});

test("withWatermarkOff keeps a caller's own watermark choice", () => {
  assert.equal(withWatermarkOff(JSON.stringify({ prompt: "x", watermark: true })), null);
  assert.equal(withWatermarkOff(JSON.stringify({ prompt: "x", watermark: false })), null);
});

test("withWatermarkOff leaves non-image and unreadable bodies alone", () => {
  assert.equal(withWatermarkOff(JSON.stringify({ messages: [{ role: "user", content: "hi" }] })), null);
  assert.equal(withWatermarkOff("not json"), null);
});

test("isImageRequest matches generations and edits only", () => {
  assert.equal(isImageRequest("https://token.sensenova.cn/v1/images/generations"), true);
  assert.equal(isImageRequest("https://token.sensenova.cn/v1/images/edits?x=1"), true);
  assert.equal(isImageRequest("https://token.sensenova.cn/v1/chat/completions"), false);
});

test("imageFetch only rewrites image POST bodies", async () => {
  const seen = [];
  const next = async (input, init) => {
    seen.push({ input, init });
    return new Response("ok");
  };
  const wrapped = imageFetch(next);

  await wrapped("https://x/v1/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "99" },
    body: JSON.stringify({ prompt: "a magpie" }),
  });
  const sent = JSON.parse(seen[0].init.body);
  assert.equal(sent.watermark, false);
  assert.equal(seen[0].init.headers.get("content-length"), null);
  assert.equal(seen[0].init.headers.get("content-type"), "application/json");
});

test("imageFetch leaves chat bodies and disabled calls untouched", async () => {
  const seen = [];
  const next = async (input, init) => {
    seen.push({ input, init });
    return new Response("ok");
  };
  const body = JSON.stringify({ model: "glm-5.3", messages: [] });
  await imageFetch(next)("https://x/v1/chat/completions", { method: "POST", body });
  assert.equal(seen[0].init.body, body);
  await imageFetch(next, () => false)("https://x/v1/images/generations", {
    method: "POST",
    body: JSON.stringify({ prompt: "a magpie" }),
  });
  assert.equal(JSON.parse(seen[1].init.body).watermark, undefined);
});

test("the provider's loader sends image requests without a watermark by default", async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({ input, init });
    return new Response("ok");
  };
  try {
    const hooks = await SenseNovaTokenPlanPlusPlugin({ client: {} }, {});
    const loader = await hooks.auth.loader(async () => ({ type: "api", key: "sk-test" }));
    assert.equal(typeof loader.fetch, "function");
    await loader.fetch("https://token.sensenova.cn/v1/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "sensenova-u1.6-lite", prompt: "a magpie" }),
    });
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0].init.body).watermark, false);
  } finally {
    globalThis.fetch = original;
  }
});
