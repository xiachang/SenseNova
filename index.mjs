import { browserCandidates, startLoginCapture } from "./lib/browser.mjs";
import { seal, unseal } from "./lib/dpapi.mjs";
import { ensureKey } from "./lib/keys.mjs";
import { passwordLogin } from "./lib/password.mjs";
import { imageFetch } from "./lib/watermark.mjs";
import {
  ENDPOINTS,
  buildAuthorizeUrl,
  cleanDetail,
  createPkce,
  exchangeCode,
  fetchPoolUsage,
  identityFromTokens,
  keyFingerprint,
  normalizeApiKey,
  probeApiKey,
  refreshPasswordTokens,
  refreshTokens,
} from "./lib/protocol.mjs";
import { poolsOf, toUsage } from "./lib/quota.mjs";
import {
  CHAT_MODELS,
  NPM,
  catalogModels,
  createCatalog,
  fellBack,
  filterByPlan,
  mergeCatalog,
  normalizeModel,
  toConfigModel,
  toProviderModel,
} from "./lib/models.mjs";

const PROVIDER_ID = "sensenova-token-plan-plus";
const PROVIDER_NAME = "SenseNova Token Plan+";
const EARLY_MS = 10 * 60 * 1000;
const DEFAULT_QUOTA_TTL_MS = 60_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 8 * 60 * 1000;
const FALLBACK_TOKEN_LIFETIME_MS = 3 * 3600 * 1000;

const PROTOCOLS = {
  chat: { npm: NPM, video: true },
  anthropic: { npm: "@ai-sdk/anthropic", video: false },
  responses: { npm: "@ai-sdk/openai", video: false },
};

const lifetimeOf = (expiresIn) =>
  Number.isFinite(Number(expiresIn)) && Number(expiresIn) > 0
    ? Number(expiresIn) * 1000
    : FALLBACK_TOKEN_LIFETIME_MS;

function optionEnabled(magpie, options, key, fallback = false) {
  try {
    const value = magpie?.option?.(PROVIDER_ID, key);
    if (typeof value === "boolean") return value;
  } catch {}
  return typeof options?.[key] === "boolean" ? options[key] : fallback;
}

function browserAvailable() {
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  try {
    return browserCandidates().length > 0;
  } catch {
    return false;
  }
}

export async function SenseNovaTokenPlanPlusPlugin({ client, magpie } = {}, options = {}) {
  const baseURL =
    typeof options.baseURL === "string" && options.baseURL.trim()
      ? options.baseURL.trim().replace(/\/+$/, "")
      : ENDPOINTS.api;
  const browserPath =
    typeof options.browser === "string" && options.browser.trim() ? options.browser.trim() : undefined;
  const quotaTtlMs =
    Number.isFinite(Number(options.quotaTtlMs)) && Number(options.quotaTtlMs) > 0
      ? Number(options.quotaTtlMs)
      : DEFAULT_QUOTA_TTL_MS;
  const loginTimeoutMs =
    Number.isFinite(Number(options.loginTimeoutMs)) && Number(options.loginTimeoutMs) > 0
      ? Number(options.loginTimeoutMs)
      : DEFAULT_LOGIN_TIMEOUT_MS;
  const protocol = Object.hasOwn(PROTOCOLS, options.protocol) ? options.protocol : "chat";
  const wire = { ...PROTOCOLS[protocol], protocol };
  const hostIsMagpie = Boolean(magpie);

  const catalog = createCatalog({ baseURL });
  const quotaCache = new Map();
  const planCache = new Map();

  const log = (level, message) => {
    try {
      client?.app?.log?.({ body: { service: PROVIDER_ID, level, message: cleanDetail(message) } });
    } catch {}
  };

  const pruneOn = () => optionEnabled(magpie, options, "prune_old_keys", false);
  const createKeyOn = () => optionEnabled(magpie, options, "create_key", true);
  const watermarkOn = () => optionEnabled(magpie, options, "watermark", false);

  const apiKeyOf = async (auth) => {
    if (!auth) return "";
    const raw = auth.type === "api" ? (auth.key ?? "") : (auth.apiKey ?? "");
    if (!raw) return "";
    if (String(raw).startsWith("dpapi:")) return unseal(raw);
    return normalizeApiKey(raw);
  };

  const refreshTokensFor = (auth, refreshToken) =>
    auth?.tokenHost === "browser" ? refreshTokens(refreshToken) : refreshPasswordTokens(refreshToken);

  const save = async (body) => {
    if (typeof client?.auth?.set !== "function") return false;
    try {
      await client.auth.set({ path: { id: PROVIDER_ID }, body });
      return true;
    } catch {
      return false;
    }
  };

  const bootModels = () => Object.fromEntries(CHAT_MODELS.map((m) => [m.id, toConfigModel(m, wire)]));

  const modelsFrom = (live) =>
    Object.fromEntries(
      mergeCatalog({ live, images: hostIsMagpie }).map((m) => [m.id, toConfigModel(m, wire)]),
    );

  const declareModels = () => modelsFrom(catalog.peek() ?? []);

  const planIds = async (auth) => {
    const sealed = auth?.access ?? "";
    if (!sealed) return null;
    const cached = planCache.get(sealed);
    if (cached && Date.now() - cached.at < quotaTtlMs) return cached.ids;
    let access;
    try {
      access = await unseal(sealed);
    } catch {
      return null;
    }
    try {
      const raw = await fetchPoolUsage(access);
      if (!Array.isArray(raw?.data?.pools) && !Array.isArray(raw?.pools)) return null;
      const ids = new Set(
        poolsOf(raw)
          .flatMap((p) => (Array.isArray(p?.model_ids) ? p.model_ids : []))
          .filter((x) => typeof x === "string" && x),
      );
      planCache.set(sealed, { at: Date.now(), ids });
      if (planCache.size > 8) planCache.clear();
      return ids;
    } catch {
      return null;
    }
  };

  const readUsage = async (getAuth, auth) => {
    const sealed = auth?.access ?? "";
    const hit = quotaCache.get(sealed);
    if (hit && Date.now() - hit.at < quotaTtlMs) return hit.value;

    let access = "";
    try {
      access = await unseal(sealed);
    } catch (e) {
      return { error: cleanDetail(e?.message ?? e), signIn: "expired" };
    }
    try {
      const value = toUsage(await fetchPoolUsage(access), {
        username: auth.username || auth.accountId || "",
      });
      quotaCache.set(sealed, { at: Date.now(), value });
      if (quotaCache.size > 8) quotaCache.clear();
      return value;
    } catch (e) {
      if (e?.status !== 401) return { error: cleanDetail(e?.message ?? e), signIn: "kept" };

      const now = await getAuth();
      if (now?.access && now.access !== auth.access) {
        try {
          const value = toUsage(await fetchPoolUsage(await unseal(now.access)), {
            username: now.username || now.accountId || "",
          });
          quotaCache.set(now.access, { at: Date.now(), value });
          return { ...value, signIn: "renewed" };
        } catch (e2) {
          return { error: cleanDetail(e2?.message ?? e2), signIn: "kept" };
        }
      }
      if (!now?.refresh) return { error: "no refresh token; sign in again", signIn: "expired" };
      try {
        const t = await refreshTokensFor(now, await unseal(now.refresh));
        if (!t?.access_token) throw new Error("refresh returned no access token");
        const next = {
          ...now,
          access: await seal(t.access_token, { log }),
          refresh: await seal(t.refresh_token || (await unseal(now.refresh)), { log }),
          expires: Date.now() + lifetimeOf(t.expires_in),
        };
        if (!(await save(next))) {
          return { error: "renewed, but the new tokens could not be saved; sign in again", signIn: "kept" };
        }
        const value = toUsage(await fetchPoolUsage(t.access_token), {
          username: next.username || next.accountId || "",
        });
        quotaCache.set(next.access, { at: Date.now(), value });
        return { ...value, signIn: "renewed" };
      } catch (e2) {
        if (e2?.invalidGrant) return { error: `${cleanDetail(e2?.message ?? e2)}; sign in again`, signIn: "expired" };
        return { error: cleanDetail(e2?.message ?? e2), signIn: "kept" };
      }
    }
  };

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      const p = (cfg.provider[PROVIDER_ID] ??= {});
      p.name ??= PROVIDER_NAME;
      p.npm ??= wire.npm;
      p.api ??= baseURL;
      p.models = { ...bootModels(), ...(p.models ?? {}) };
    },

    provider: {
      id: PROVIDER_ID,

      async models(provider, { auth } = {}) {
        const declared =
          provider?.models && Object.keys(provider.models).length > 0 ? provider.models : declareModels();
        const fallback = () => fellBack({ ...modelsFrom([]), ...declared });
        if (!auth) return declared;

        let apiKey = "";
        try {
          apiKey = await apiKeyOf(auth);
        } catch (e) {
          log("warn", `sensenova: ${e?.message ?? e}`);
          return fallback();
        }
        if (!apiKey) return {};

        const covered = auth.type === "api" ? null : await planIds(auth);
        if (covered && !covered.size) return {};

        try {
          const live = (await catalog.raw(apiKey)).map((row) => normalizeModel(row)).filter(Boolean);
          const merged = mergeCatalog({ live, planIds: covered, images: hostIsMagpie });
          if (!merged.length) return fallback();
          const visible = covered ? filterByPlan(merged, covered) : merged;
          log("info", `sensenova: ${live.length} live, ${covered?.size ?? "?"} plan, ${visible.length} listed`);
          return Object.fromEntries(
            visible.map((m) => [m.id, toProviderModel(m, PROVIDER_ID, { ...wire, baseURL })]),
          );
        } catch (e) {
          if (e?.status === 401 || e?.status === 403) return {};
          log("warn", `sensenova: keeping declared models (${e?.message ?? e})`);
          return fallback();
        }
      },
    },

    auth: {
      provider: PROVIDER_ID,
      refreshLead: EARLY_MS,
      rotating: true,
      maxConcurrency: 1,

      options: [
        {
          key: "create_key",
          label: "Create an API key on browser sign-in",
          labels: {
            zh: "浏览器登录时自动创建 API Key",
            "zh-TW": "瀏覽器登入時自動建立 API Key",
            ja: "ブラウザーサインイン時に API Key を自動作成",
            de: "Bei Browser-Anmeldung automatisch einen API Key erstellen",
          },
          description: "After a browser sign-in, create a Token Plan API key if this machine has none to reuse.",
          descriptions: {
            zh: "浏览器登录后，如果这台机器上没有可复用的 Key，就在账号里创建一个。",
            "zh-TW": "瀏覽器登入後，如果這台機器上沒有可重用的 Key，就在帳號裡建立一個。",
            ja: "ブラウザーでサインインした後、このマシンに再利用できる Key がなければ、アカウントに 1 つ作成します。",
            de: "Wenn dieser Rechner nach der Browser-Anmeldung keinen wiederverwendbaren Key hat, wird einer auf dem Konto erstellt.",
          },
          default: true,
        },
        {
          key: "prune_old_keys",
          label: "Prune old magpie-plus API keys",
          labels: {
            zh: "清理旧的 magpie-plus API Key",
            "zh-TW": "清理舊的 magpie-plus API Key",
            ja: "古い magpie-plus API Key を削除",
            de: "Alte magpie-plus API Keys löschen",
          },
          description:
            "Keep the newest two keys this sign-in's account created and delete older ones. Manual keys and other accounts' keys are never touched.",
          descriptions: {
            zh: "只保留本账号最新的两个 Key，删除更旧的。手动创建的 Key、以及别的账号的 Key 永不删除。",
            "zh-TW": "只保留本帳號最新的兩個 Key，刪除更舊的。手動建立的 Key、以及別的帳號的 Key 永不刪除。",
            ja: "このアカウントで最新の 2 本だけを残し、それより古いものを削除します。手動で作った Key と別アカウントの Key は削除しません。",
            de: "Behält die zwei neuesten Keys dieses Kontos und löscht ältere. Manuelle Keys und Keys anderer Konten bleiben unberührt.",
          },
          confirm: "Old magpie-plus-* keys of this account will be deleted; manual keys and other accounts' keys are kept.",
          confirms: {
            zh: "本账号较旧的 magpie-plus-* Key 会被删除；手动创建的和别的账号的 Key 会保留。",
            "zh-TW": "本帳號較舊的 magpie-plus-* Key 會被刪除；手動建立的和別的帳號的 Key 會保留。",
            ja: "このアカウントの古い magpie-plus-* Key は削除されます。手動で作った Key と別アカウントの Key は保持されます。",
            de: "Ältere magpie-plus-* Keys dieses Kontos werden gelöscht; manuell erstellte Keys anderer Konten bleiben erhalten.",
          },
        },
        {
          key: "watermark",
          label: "Watermark generated images",
          labels: {
            zh: "生成图片时加水印",
            "zh-TW": "產生圖片時加浮水印",
            ja: "生成画像にウォーターマークを入れる",
            de: "Watermark auf erzeugten Bildern",
          },
          description:
            "SenseNova's image API adds a watermark by default. Leave this off to send watermark:false and draw without one; a request that sets watermark itself keeps its own value.",
          descriptions: {
            zh: "SenseNova 的图片接口默认会打水印。保持关闭时，插件在生图请求里传 watermark:false 去水印；调用方自己指定 watermark 时以它为准。",
            "zh-TW": "SenseNova 的圖片介面預設會加浮水印。保持關閉時，外掛在生圖請求裡傳 watermark:false 去浮水印；呼叫方自己指定 watermark 時以它為準。",
            ja: "SenseNova の画像 API は既定でウォーターマークを付けます。オフのままなら watermark:false を送って付けません。呼び出し側が watermark を指定した場合はそれに従います。",
            de: "SenseNovas Bild-API setzt standardmäßig ein Wasserzeichen. Ausgeschaltet sendet das Plugin watermark:false; ein Aufruf, der watermark selbst setzt, behält seinen Wert.",
          },
          default: false,
        },
      ],

      methods: [
        {
          type: "oauth",
          label: "Browser sign-in (creates an API key)",
          async authorize() {
            if (!browserAvailable()) {
              throw new Error(
                "No Chromium browser found. Use the account password method or an API key instead.",
              );
            }
            const pkce = createPkce();
            const session = await startLoginCapture({
              authorizeUrl: buildAuthorizeUrl(pkce),
              expectedState: pkce.state,
              timeoutMs: loginTimeoutMs,
              browserPath,
              log: (message) => log("info", `sensenova: ${message}`),
            });
            return {
              url: "",
              opened: true,
              instructions:
                "A one-off browser window is open. Sign in to the SenseNova console there; the plugin captures the redirect and creates a magpie-plus API key on this account.",
              method: "auto",
              async callback() {
                try {
                  const { code, state } = await session.result;
                  const tokens = await exchangeCode({ code, verifier: pkce.verifier, state });
                  if (!tokens?.access_token) throw new Error("the token response has no access_token");
                  if (!tokens?.refresh_token) throw new Error("the token response has no refresh_token");
                  const { username, uid } = identityFromTokens(tokens);
                  const accountId = username || uid || `sensenova-${keyFingerprint(tokens.refresh_token)}`;
                  let apiKey = "";
                  if (createKeyOn()) {
                    apiKey = await ensureKey(tokens.access_token, accountId, {
                      baseURL,
                      prune: pruneOn(),
                      log,
                    });
                  }
                  return {
                    type: "success",
                    accountId,
                    uid,
                    username,
                    refresh: await seal(tokens.refresh_token, { log }),
                    access: await seal(tokens.access_token, { log }),
                    expires: Date.now() + lifetimeOf(tokens.expires_in),
                    ...(apiKey ? { apiKey: await seal(apiKey, { log }) } : {}),
                    tokenHost: "browser",
                  };
                } catch (e) {
                  return { type: "failed", error: cleanDetail(e?.message ?? e) };
                } finally {
                  await session.close();
                }
              },
            };
          },
        },
        {
          type: "oauth",
          label: "Account password (headless fallback)",
          prompts: [
            {
              type: "input",
              key: "username",
              message: "Your SenseNova console account",
              validate: (v) => (String(v ?? "").trim() ? undefined : "account is required"),
            },
            {
              type: "password",
              key: "password",
              message: "Your SenseNova console password (sealed to a JWE before it leaves this machine)",
              validate: (v) => (String(v ?? "").trim() ? undefined : "password is required"),
            },
            {
              type: "password",
              key: "apiKey",
              message: "A Token Plan API key (optional; the browser method creates one for you)",
              placeholder: "sk-...",
              validate: (v) => {
                const s = String(v ?? "").trim();
                return s === "" || s.startsWith("sk-") ? undefined : "the key starts with sk-";
              },
            },
          ],
          authorize(inputs) {
            const username = String(inputs?.username ?? "").trim();
            const password = String(inputs?.password ?? "");
            if (!username || !password) throw new Error("enter the console account and password");
            const apiKeyInput = normalizeApiKey(inputs?.apiKey);
            return {
              url: "",
              instructions: "Signs in to the SenseNova console; the password is sealed and never stored.",
              method: "auto",
              async callback() {
                try {
                  const t = await passwordLogin(username, password);
                  if (apiKeyInput) {
                    try {
                      await probeApiKey(apiKeyInput, baseURL);
                    } catch (e) {
                      if (e?.status === 401 || e?.status === 403) {
                        return { type: "failed", error: "the API key was refused; check it and try again" };
                      }
                    }
                  }
                  return {
                    type: "success",
                    accountId: username,
                    uid: username,
                    username,
                    access: await seal(t.access, { log }),
                    refresh: await seal(t.refresh, { log }),
                    expires: t.expires,
                    ...(apiKeyInput ? { apiKey: await seal(apiKeyInput, { log }) } : {}),
                    tokenHost: "password",
                  };
                } catch (e) {
                  return { type: "failed", error: cleanDetail(e?.message ?? e) };
                }
              },
            };
          },
        },
        {
          type: "api",
          label: "API key only (models, no credit pools)",
          keyless: true,
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "Token Plan API key (console → API Keys)",
              placeholder: "sk-...",
              validate: (v) => (normalizeApiKey(v) ? undefined : "API key is required"),
            },
          ],
          async authorize(inputs) {
            const apiKey = normalizeApiKey(inputs?.apiKey);
            if (!apiKey) return { type: "failed", error: "API key is required" };
            try {
              await probeApiKey(apiKey, baseURL);
            } catch (e) {
              if (e?.status === 401 || e?.status === 403) {
                return { type: "failed", error: cleanDetail(e?.message ?? e) };
              }
              log("warn", `sensenova: API key probe did not finish (${e?.message ?? e})`);
            }
            return {
              type: "success",
              key: await seal(apiKey, { log }),
              metadata: { apiKey: undefined, email: `key:${keyFingerprint(apiKey)}` },
            };
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth();
        const apiKey = await apiKeyOf(auth);
        if (!apiKey) return {};
        return { baseURL, apiKey, fetch: imageFetch(fetch, () => !watermarkOn()) };
      },

      async usage(getAuth) {
        const auth = await getAuth();
        if (!auth) return { error: "not signed in" };
        if (auth.type === "api") {
          return {
            error: "This account signed in with an API key only: models work, credit pools are not visible.",
            signIn: "kept",
          };
        }
        if (!auth.access) return { error: "not signed in", signIn: "expired" };
        const value = await readUsage(getAuth, auth);
        if (value?.error) return value;
        return { ...value, user: auth.username || auth.accountId || value.user || "sensenova" };
      },

      async refresh(auth) {
        if (auth?.type !== "oauth" || !auth.access || !auth.refresh) return undefined;
        let refreshToken = "";
        try {
          refreshToken = await unseal(auth.refresh);
        } catch (e) {
          throw Object.assign(new Error(cleanDetail(e?.message ?? e)), { signIn: "expired" });
        }
        if (!refreshToken) throw Object.assign(new Error("no refresh token; sign in again"), { signIn: "expired" });
        try {
          const t = await refreshTokensFor(auth, refreshToken);
          if (!t?.access_token) throw new Error("refresh returned no access_token");
          return {
            access: await seal(t.access_token, { log }),
            refresh: await seal(t.refresh_token || refreshToken, { log }),
            expires: Date.now() + lifetimeOf(t.expires_in),
          };
        } catch (e) {
          const error = new Error(`refresh failed: ${cleanDetail(e?.message ?? e)}`);
          error.dead = Boolean(e?.invalidGrant);
          if (e?.invalidGrant) error.signIn = "expired";
          throw error;
        }
      },
    },
  };
}

export default SenseNovaTokenPlanPlusPlugin;
