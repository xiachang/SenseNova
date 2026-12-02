import test from "node:test";
import assert from "node:assert/strict";

import { poolsOf, toUsage } from "../lib/quota.mjs";

const raw = {
  data: {
    plan: { name: "Free Plan" },
    pools: [
      {
        name: "通用积分池",
        pool_type: "general",
        model_ids: ["glm-5.3", "sensenova-u1.6-lite"],
        window_5h: { limit: "100", used: "10", reset_at: 1700000000 },
        window_7d: { limit: "1000", remaining: "750" },
        grant_balance: "5",
        nearest_grant_expiry: 1700000000,
      },
      {
        name: "Flash-Lite积分池",
        pool_type: "dedicated",
        model_ids: ["sensenova-6.8-flash-lite"],
        window_5h: { limit: "50", used: "5" },
      },
    ],
  },
};

test("pools are read from either envelope", () => {
  assert.equal(poolsOf(raw).length, 2);
  assert.equal(poolsOf({ pools: [] }).length, 0);
});

test("general pool windows, dedicated scope and balance", () => {
  const u = toUsage(raw, { username: "u" });
  assert.equal(u.plan, "Free Plan");
  assert.equal(u.user, "u");
  assert.equal(u.windows.length, 3);

  const general5h = u.windows[0];
  assert.equal(general5h.name, "通用积分池 · 5 hours");
  assert.equal(general5h.used, 10);
  assert.deepEqual(general5h.models, ["glm-5.3", "sensenova-u1.6-lite"]);
  assert.deepEqual(general5h.notModels, ["sensenova-6.8-flash-lite"]);

  const general7d = u.windows[1];
  assert.equal(general7d.used, 25);
  assert.equal(general7d.amount, 250);

  const dedicated = u.windows[2];
  assert.deepEqual(dedicated.models, ["sensenova-6.8-flash-lite"]);
  assert.equal(u.balance.includes("积分"), true);
});

test("a malformed response throws instead of reading as empty", () => {
  assert.throws(() => toUsage({ nope: true }), /no credit pools/);
});
