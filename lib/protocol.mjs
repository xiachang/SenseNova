import { createHash, randomBytes } from "node:crypto";

export const ENDPOINTS = {
  console: "https://platform.sensenova.cn",
  iam: "https://iam.sensecoreapi.cn",
  token: "https://signin.sensecore.cn/oauth2/token",
  jwks: "https://signin.sensecore.cn/.well-known/jwks.json",
  platformToken: "https://platform.sensenova.cn/oauth2/token",
  api: "https://token.sensenova.cn/v1",
};

export const CLIENT_ID = "nova";
export const REDIRECT_URI = "https://platform.sensenova.cn";
export const SCOPE = "openid offline offline_access";
export const TOKEN_PLAN_KEY_TYPE = "API_KEY_TYPE_TOKEN_PLAN";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

export class ProtocolError extends Error {
  constructor(message, { status = 0, code = "" } = {}) {
    super(message);
    this.name = "ProtocolError";
    this.status = status;
    this.code = code;
  }

  get invalidGrant() {
    return this.code === "invalid_grant";
  }
}

const SECRETISH =
  /(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._-]{10,}[A-Za-z0-9._-]*|Bearer\s+(?:eyJ[A-Za-z0-9._-]{10,}|sk-[A-Za-z0-9-]{8,})|(?:refresh|access|id)_token["'=:\s]*[A-Za-z0-9._-]{20,}|sk-[A-Za-z0-9-]{20,})/gi;

export const cleanDetail = (value) => String(value ?? "").replace(SECRETISH, "***");

const clientHints = () => ({
  "user-agent": UA,
  "sec-ch-ua": '"Chromium";v="152", "Not;A=Brand";v="24", "Google Chrome";v="152"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
});

export const tokenHeaders = () => ({
  "content-type": "application/x-www-form-urlencoded",
  accept: "application/json",
  origin: ENDPOINTS.console,
  referer: `${ENDPOINTS.console}/`,
  "sec-fetch-site": "same-origin",
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
  ...clientHints(),
});

export const consoleHeaders = (accessToken) => ({
  authorization: `Bearer ${accessToken}`,
  accept: "application/json",
  "content-type": "application/json",
  origin: ENDPOINTS.console,
  referer: `${ENDPOINTS.console}/console/keys`,
  "sec-fetch-site": "same-origin",
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
  ...clientHints(),
});

export const quotaHeaders = (accessToken) => ({
  authorization: `Bearer ${accessToken}`,
  accept: "application/json",
  referer: `${ENDPOINTS.console}/console`,
  "sec-fetch-site": "same-origin",
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
  ...clientHints(),
});

export function createPkce() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge, state: randomBytes(16).toString("base64url") };
}

export function buildAuthorizeUrl({ challenge, state }) {
  const q = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    redirect_uri: REDIRECT_URI,
    state,
    scope: SCOPE,
    prompt: "login",
  });
  return `${ENDPOINTS.console}/oauth2/auth?${q.toString()}`;
}

const refreshForm = (refreshToken) =>
  new URLSearchParams({
    grant_type: "refresh_token",
    client_id: CLIENT_ID,
    refresh_token: refreshToken,
  });

async function postToken(url, form, { timeoutMs = 20_000 } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: tokenHeaders(),
      body: form,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new ProtocolError(`token endpoint: ${cleanDetail(e?.message ?? e)}`);
  }
  const raw = await res.text().catch(() => "");
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {}
  if (!res.ok || json?.error) {
    const code = typeof json?.error === "string" ? json.error : "";
    const detail = cleanDetail(json?.error_description || raw.slice(0, 200).trim() || `HTTP ${res.status}`);
    throw new ProtocolError(`token endpoint: ${detail}`, { status: res.status, code });
  }
  if (!json || typeof json !== "object") {
    throw new ProtocolError("token endpoint returned non-JSON", { status: res.status });
  }
  return json;
}

export function exchangeCode({ code, verifier, state, timeoutMs }) {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
  });
  // Hydra rejects the exchange without the state issued at the authorize hop.
  if (state) form.set("state", state);
  return postToken(ENDPOINTS.platformToken, form, { timeoutMs });
}

export const refreshTokens = (refreshToken, { timeoutMs } = {}) =>
  postToken(ENDPOINTS.platformToken, refreshForm(refreshToken), { timeoutMs });

export const refreshPasswordTokens = (refreshToken, { timeoutMs } = {}) =>
  postToken(ENDPOINTS.token, refreshForm(refreshToken), { timeoutMs });

export async function fetchPoolUsage(accessToken, { timeoutMs = 20_000 } = {}) {
  let res;
  try {
    res = await fetch(`${ENDPOINTS.console}/lite/console/v1/tokenplan/pool-usage`, {
      headers: quotaHeaders(accessToken),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new ProtocolError(`credit-pool endpoint: ${cleanDetail(e?.message ?? e)}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ProtocolError(`credit-pool endpoint refused the session (HTTP ${res.status})`, {
      status: res.status,
    });
  }
  if (!res.ok) throw new ProtocolError(`credit-pool endpoint: HTTP ${res.status}`, { status: res.status });
  try {
    return await res.json();
  } catch {
    throw new ProtocolError("credit-pool endpoint returned non-JSON", { status: res.status });
  }
}

function jwtPayload(token) {
  const parts = String(token ?? "").trim().split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export function identityFromTokens(tokens) {
  const claims = jwtPayload(tokens?.access_token) ?? {};
  const id = jwtPayload(tokens?.id_token) ?? {};
  const nested = id?.id_token ?? {};
  const pick = (...values) => {
    for (const value of values) if (typeof value === "string" && value.trim()) return value.trim();
    return "";
  };
  return {
    username: pick(
      claims?.ext?.username,
      claims?.username,
      nested?.username,
      claims?.preferred_username,
      claims?.email,
    ),
    uid: pick(claims?.sub, claims?.user_id, nested?.sub, nested?.user_id),
  };
}

export const keyFingerprint = (value) =>
  createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, 12);

export function normalizeApiKey(value) {
  let s = String(value ?? "").trim();
  if (/^bearer\s+/i.test(s)) s = s.replace(/^bearer\s+/i, "");
  return s.replace(/^["'`]|["'`]$/g, "").trim();
}

export async function probeApiKey(apiKey, baseURL = ENDPOINTS.api, { timeoutMs = 10_000 } = {}) {
  const res = await fetch(`${String(baseURL).replace(/\/+$/, "")}/models`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 401 || res.status === 403) {
    throw new ProtocolError(`API key refused (HTTP ${res.status})`, { status: res.status });
  }
  return res.ok;
}

async function consoleJson(url, accessToken, init = {}, { timeoutMs = 20_000 } = {}) {
  let res;
  try {
    res = await fetch(url, {
      ...init,
      headers: consoleHeaders(accessToken),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new ProtocolError(`console request failed: ${cleanDetail(e?.message ?? e)}`);
  }
  const raw = await res.text().catch(() => "");
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {}
  if (!res.ok) {
    const detail = cleanDetail(
      json?.message || json?.error_description || json?.error || raw.slice(0, 200).trim() || `HTTP ${res.status}`,
    );
    throw new ProtocolError(`console refused the request (HTTP ${res.status}): ${detail}`, {
      status: res.status,
    });
  }
  if (!json || typeof json !== "object") {
    throw new ProtocolError("console returned non-JSON", { status: res.status });
  }
  return json;
}

const apiKeysUrl = () => `${ENDPOINTS.console}/lite/console/v1/metered/api-keys`;

export function listApiKeys(accessToken, { timeoutMs, pageSize = 20 } = {}) {
  const q = new URLSearchParams({ key_type: TOKEN_PLAN_KEY_TYPE, page_size: String(pageSize) });
  return consoleJson(`${apiKeysUrl()}?${q.toString()}`, accessToken, { method: "GET" }, { timeoutMs });
}

export function createApiKey(accessToken, displayname, { timeoutMs } = {}) {
  return consoleJson(
    apiKeysUrl(),
    accessToken,
    { method: "POST", body: JSON.stringify({ displayname, key_type: TOKEN_PLAN_KEY_TYPE }) },
    { timeoutMs },
  );
}

export async function deleteApiKey(accessToken, id, { timeoutMs = 20_000 } = {}) {
  let res;
  try {
    res = await fetch(`${apiKeysUrl()}/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: consoleHeaders(accessToken),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new ProtocolError(`delete API key failed: ${cleanDetail(e?.message ?? e)}`);
  }
  if (res.ok) return true;
  if (res.status === 404) return false;
  const raw = await res.text().catch(() => "");
  throw new ProtocolError(`delete API key failed (HTTP ${res.status}): ${cleanDetail(raw.slice(0, 200).trim())}`, {
    status: res.status,
  });
}

export const createdApiKey = (payload) =>
  String(payload?.api_key_plain ?? payload?.api_key ?? "").trim();
