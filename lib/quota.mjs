const flexNum = (value) => {
  const n = typeof value === "number" ? value : Number(String(value ?? "").trim() || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const optionalNum = (value) => {
  if (value === null || value === undefined) return undefined;
  const s = String(value).trim();
  if (!s) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};

const flexInt = (value) => {
  const n = Math.trunc(flexNum(value));
  return n > 0 ? n : 0;
};

const compact = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "0";
  const s = v.toFixed(2).replace(/\.?0+$/, "");
  return s === "" ? "0" : s;
};

const isoOf = (seconds) => (seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined);

const isDedicated = (pool) => {
  const t = String(pool?.pool_type ?? "").toLowerCase();
  const name = String(pool?.name ?? "").toLowerCase();
  return t === "dedicated" || t === "flash" || name.includes("flash") || name.includes("专属");
};

const FLASH_LITE_IDS = ["sensenova-6.7-flash-lite", "sensenova-6.8-flash-lite"];

function scopeOf(pool, dedicated, dedicatedIds) {
  const ids = Array.isArray(pool?.model_ids) ? pool.model_ids.filter((x) => typeof x === "string" && x) : [];
  if (dedicated) return ids.length ? { models: ids } : { model: "flash-lite" };
  return { ...(ids.length ? { models: ids } : {}), ...(dedicatedIds.length ? { notModels: [...dedicatedIds] } : {}) };
}

export function poolsOf(raw) {
  if (Array.isArray(raw?.data?.pools)) return raw.data.pools;
  if (Array.isArray(raw?.pools)) return raw.pools;
  return [];
}

export function toUsage(raw, { username = "", planFallback = "Token Plan" } = {}) {
  const pools = poolsOf(raw);
  if (!Array.isArray(raw?.data?.pools) && !Array.isArray(raw?.pools)) {
    const detail = raw?.error?.message ?? raw?.message ?? raw?.error;
    throw new Error(typeof detail === "string" && detail ? `pool-usage: ${detail}` : "pool-usage returned no credit pools");
  }

  const ordered = [...pools].sort((a, b) => (isDedicated(a) ? 1 : 0) - (isDedicated(b) ? 1 : 0));
  const dedicatedIds = [
    ...new Set(
      ordered
        .filter(isDedicated)
        .flatMap((p) => {
          const ids = Array.isArray(p?.model_ids) ? p.model_ids.filter((x) => typeof x === "string" && x) : [];
          return ids.length ? ids : FLASH_LITE_IDS;
        }),
    ),
  ];

  const windows = [];
  let grantsTotal = 0;
  let expiryAt = 0;

  for (const pool of ordered) {
    const dedicated = isDedicated(pool);
    const scope = scopeOf(pool, dedicated, dedicatedIds);
    const label = typeof pool?.name === "string" && pool.name.trim() ? pool.name.trim() : dedicated ? "Dedicated pool" : "General pool";

    for (const [w, tag, span] of [
      [pool?.window_5h, "5 hours", 5 * 3600],
      [pool?.window_7d, "7 days", 7 * 24 * 3600],
    ]) {
      const limit = flexNum(w?.limit);
      if (limit <= 0) continue;
      const usedAmount = optionalNum(w?.used);
      const remaining = optionalNum(w?.remaining);
      const amount =
        usedAmount !== undefined
          ? Math.max(0, usedAmount)
          : remaining !== undefined
            ? Math.max(0, limit - remaining)
            : undefined;
      if (amount === undefined) continue;
      const resetsAt = isoOf(flexInt(w?.reset_at));
      const round = (n) => Math.round(n * 100) / 100;
      windows.push({
        name: `${label} · ${tag}`,
        used: (amount / limit) * 100,
        ...(resetsAt ? { resetsAt } : {}),
        display: `${compact(amount)} / ${compact(limit)}`,
        amount: round(amount),
        limit: round(limit),
        unit: "credits",
        span,
        ...scope,
      });
    }

    const grant = flexNum(pool?.grant_balance);
    if (grant > 0) {
      grantsTotal += grant;
      const expiry = flexInt(pool?.nearest_grant_expiry);
      if (expiry > 0 && (!expiryAt || expiry < expiryAt)) expiryAt = expiry;
    }
  }

  const plan = raw?.data?.plan?.name ?? raw?.plan?.name;
  const planName = typeof plan === "string" && plan.trim() ? plan.trim() : planFallback;
  if (!(grantsTotal > 0)) {
    return { plan: planName, ...(username ? { user: username } : {}), windows };
  }

  const count = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  const day =
    expiryAt > 0
      ? (() => {
          const d = new Date(expiryAt * 1000);
          const now = new Date();
          const md = `${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
          return d.getUTCFullYear() === now.getUTCFullYear() ? md : `${d.getUTCFullYear()}-${md}`;
        })()
      : "";
  return {
    plan: planName,
    ...(username ? { user: username } : {}),
    windows,
    balance: `${count.format(grantsTotal)} 积分${day ? ` · ${day} 到期` : ""}`,
  };
}

export const usageOf = (pools) => toUsage({ pools });
