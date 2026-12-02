import test from "node:test";
import assert from "node:assert/strict";

import {
  filterByPlan,
  mergeCatalog,
  normalizeModel,
  toConfigModel,
  toProviderModel,
} from "../lib/models.mjs";

test("u1.6-lite is an image model with an image output capability", () => {
  const m = normalizeModel({ id: "sensenova-u1.6-lite" });
  assert.equal(m.kind, "image");
  assert.deepEqual(m.outputModalities, ["image"]);

  const p = toProviderModel(m, "p", { baseURL: "https://token.sensenova.cn/v1" });
  assert.equal(p.capabilities.output.image, true);
  assert.equal(p.capabilities.output.text, false);
  assert.equal(p.capabilities.toolcall, false);
  assert.equal(p.capabilities.reasoning, false);
  assert.equal(p.api.url, "https://token.sensenova.cn/v1");
});

test("live text-only metadata does not turn u1.5-lite into a chat model", () => {
  const live = [
    {
      id: "sensenova-u1.5-lite",
      context_length: 262144,
      max_output_length: 65536,
      input_modalities: ["text", "image"],
      output_modalities: ["text"],
    },
  ];
  const m = mergeCatalog({ live, images: true }).find((x) => x.id === "sensenova-u1.5-lite");
  assert.equal(m.kind, "image");
  assert.deepEqual(m.outputModalities, ["image"]);
});

test("merge keeps latest chat models and plan-only image models", () => {
  const live = [
    {
      id: "sensenova-6.8-flash-lite",
      context_length: 262144,
      max_output_length: 65536,
      input_modalities: ["text", "image"],
      output_modalities: ["text"],
      supported_features: ["tools", "reasoning"],
    },
    {
      id: "glm-5.2",
      context_length: 1048576,
      max_output_length: 131072,
      input_modalities: ["text"],
      output_modalities: ["text"],
      supported_features: ["tools", "reasoning"],
    },
  ];
  const merged = mergeCatalog({ live, planIds: new Set(["glm-5.3", "sensenova-u1.6-lite"]) });
  const ids = merged.map((m) => m.id);
  assert.ok(ids.includes("sensenova-6.8-flash"));
  assert.ok(ids.includes("glm-5.3"));
  assert.ok(ids.includes("sensenova-u1.6-lite"));
  assert.ok(ids.includes("sensenova-6.8-flash-lite"));
});

test("plan filtering keeps image models", () => {
  const models = [
    normalizeModel({ id: "glm-5.3" }),
    normalizeModel({ id: "sensenova-u1.6-lite" }),
  ];
  const kept = filterByPlan(models, new Set(["glm-5.3"]));
  assert.deepEqual(kept.map((m) => m.id).sort(), ["glm-5.3", "sensenova-u1.6-lite"]);
});

test("config declares image output for image models", () => {
  const cfg = toConfigModel(normalizeModel({ id: "sensenova-u1.6-lite" }));
  assert.deepEqual(cfg.modalities.output, ["image"]);
  assert.equal(cfg.tool_call, false);
  assert.equal(cfg.reasoning, false);
  assert.equal(cfg.attachment, true);
});

test("reasoning tiers are narrowed to documented values", () => {
  const lite = toProviderModel(normalizeModel({ id: "sensenova-6.8-flash-lite" }), "p");
  assert.deepEqual(Object.keys(lite.variants), ["none", "low", "high"]);

  const glm = toProviderModel(normalizeModel({ id: "glm-5.3" }), "p");
  assert.deepEqual(Object.keys(glm.variants), ["low", "high", "max"]);

  const kimi = toProviderModel(normalizeModel({ id: "kimi-k3" }), "p");
  assert.deepEqual(Object.keys(kimi.variants), ["low", "medium", "high", "max"]);
});

test("stray /v1/models ids are dropped", () => {
  const merged = mergeCatalog({ live: [{ id: "deepseek-v4.1-flash", output_modalities: ["text"] }] });
  assert.equal(merged.some((m) => m.id === "deepseek-v4.1-flash"), false);
});
