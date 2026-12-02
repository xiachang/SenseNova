import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import {
  createApiKey,
  createdApiKey,
  deleteApiKey,
  keyFingerprint,
  listApiKeys,
  probeApiKey,
} from "./protocol.mjs";

export const KEY_LIMIT = 20;
export const HOST_TAG = keyFingerprint(hostname() || "host").slice(0, 8);

const accountTag = (username) => keyFingerprint(username || "account").slice(0, 8);
const randomTag = () => randomBytes(2).toString("hex");
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");

export const keyPrefix = (username) => `magpie-plus-${HOST_TAG}-${accountTag(username)}-`;
export const keyNameFor = (username) => `${keyPrefix(username)}${stamp()}-${randomTag()}`.slice(0, 64);

const at = (value) => {
  const n = Date.parse(String(value ?? ""));
  return Number.isFinite(n) ? n : 0;
};

async function probeWithRetry(apiKey, baseURL, log) {
  const delays = [0, 1500, 3000, 4500, 6000];
  let last = null;
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await new Promise((r) => setTimeout(r, delays[i]));
    try {
      return await probeApiKey(apiKey, baseURL);
    } catch (e) {
      last = e;
      if (e?.status !== 401 && e?.status !== 403) throw e;
      log?.("info", `sensenova: new key not active yet (try ${i + 1}, HTTP ${e.status})`);
    }
  }
  throw last;
}

async function keyCount(access) {
  const listed = await listApiKeys(access, { pageSize: 20 });
  const count = (listed?.api_keys ?? []).filter((k) => k && k.id).length;
  return Math.max(Number(listed?.total_count ?? listed?.total_size ?? 0) || 0, count);
}

async function findReusableKey(access, baseURL, { username = "" } = {}) {
  let listed;
  try {
    listed = await listApiKeys(access, { pageSize: 20 });
  } catch {
    return "";
  }
  const rows = (listed?.api_keys ?? []).filter((k) => k && k.id && typeof k.api_key === "string" && k.api_key);
  const ours = rows
    .filter((k) => String(k.displayname ?? "").startsWith(keyPrefix(username)))
    .sort((a, b) => at(b.create_time) - at(a.create_time));
  for (const k of ours) {
    try {
      if (await probeApiKey(k.api_key, baseURL)) return k.api_key;
    } catch (e) {
      if (e?.status !== 401 && e?.status !== 403) return "";
    }
  }
  return "";
}

async function cleanupKey(access, created, keyName, log) {
  try {
    if (created?.id) {
      await deleteApiKey(access, created.id);
      return;
    }
    const listed = await listApiKeys(access, { pageSize: 20 });
    const match = (listed?.api_keys ?? []).find((k) => k.displayname === keyName);
    if (match?.id) await deleteApiKey(access, match.id);
  } catch (e) {
    log?.("warn", `sensenova: key cleanup failed (${e?.message ?? e})`);
  }
}

export async function pruneKeys(access, { username = "", keyName = "", activeSuffix = "", freeSlots = 0, log } = {}) {
  let deleted = 0;
  try {
    const listed = await listApiKeys(access, { pageSize: 20 });
    const rows = (listed?.api_keys ?? []).filter((k) => k && k.id);
    const ours = rows
      .filter((k) => String(k.displayname ?? "").startsWith(keyPrefix(username)))
      .sort((a, b) => at(b.create_time) - at(a.create_time));
    if (!ours.length) return 0;

    const protectedIds = new Set();
    if (keyName) {
      const fresh = ours.find((k) => k.displayname === keyName);
      if (fresh?.id) protectedIds.add(fresh.id);
    }
    if (activeSuffix) {
      for (const k of rows) if (String(k.api_key ?? "").endsWith(activeSuffix)) protectedIds.add(k.id);
    }

    const keep = new Set([...ours.slice(0, 2).map((k) => k.id), ...protectedIds]);
    const candidates = ours
      .filter((k) => !protectedIds.has(k.id) && at(k.create_time) > 0)
      .sort((a, b) => at(a.create_time) - at(b.create_time));
    for (const k of candidates) {
      if (freeSlots > 0 ? deleted >= freeSlots : keep.has(k.id)) continue;
      await deleteApiKey(access, k.id)
        .then(() => {
          deleted += 1;
        })
        .catch((e) => log?.("warn", `sensenova: prune failed (${e?.message ?? e})`));
    }
  } catch (e) {
    log?.("warn", `sensenova: key pruning skipped (${e?.message ?? e})`);
  }
  return deleted;
}

export async function ensureKey(access, username, { baseURL, prune = false, log } = {}) {
  const reused = await findReusableKey(access, baseURL, { username });
  if (reused) return reused;

  const total = await keyCount(access);
  if (total >= KEY_LIMIT) {
    const err = new Error(`this account already has ${total} API keys (limit ${KEY_LIMIT}); delete one in the console`);
    err.code = "key_limit";
    throw err;
  }

  const keyName = keyNameFor(username);
  const created = await createApiKey(access, keyName);
  const apiKey = createdApiKey(created);
  if (!apiKey) {
    await cleanupKey(access, created, keyName, log);
    throw new Error("console created a key but did not return it; use an API key instead");
  }
  try {
    await probeWithRetry(apiKey, baseURL, log);
  } catch (e) {
    if (e?.status === 401 || e?.status === 403) {
      await cleanupKey(access, created, keyName, log);
      throw new Error(`new API key refused (HTTP ${e.status}); use an API key instead`);
    }
    log?.("warn", `sensenova: new key check did not finish (${e?.message ?? e})`);
  }
  if (prune) await pruneKeys(access, { username, keyName, activeSuffix: apiKey.slice(-4), log });
  return apiKey;
}
