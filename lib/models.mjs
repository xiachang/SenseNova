export const NPM = "@ai-sdk/openai-compatible";
export const DEFAULT_BASE_URL = "https://token.sensenova.cn/v1";

const DEFAULT_CONTEXT = 1048576;
const DEFAULT_OUTPUT = 65536;

// Measured `max_tokens` upper bounds; the catalogue understates the DeepSeek models.
export const MEASURED_OUTPUT_LIMITS = {
  "deepseek-flash": 393216,
  "deepseek-v4-flash": 384000,
};

export const CHAT_MODELS = [
  {
    id: "sensenova-6.8-flash-lite",
    name: "SenseNova 6.8 Flash Lite",
    kind: "chat",
    contextLength: 262144,
    maxCompletionTokens: 65536,
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    supportsTools: true,
    reasoning: true,
    efforts: ["none", "low", "medium", "high", "max"],
  },
  {
    id: "sensenova-6.8-flash",
    name: "SenseNova 6.8 Flash",
    kind: "chat",
    contextLength: 262144,
    maxCompletionTokens: 65536,
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    supportsTools: true,
    reasoning: true,
    efforts: ["none", "low", "medium", "high", "max"],
  },
  {
    id: "deepseek-flash",
    name: "DeepSeek V4.1 Flash",
    kind: "chat",
    contextLength: 1048576,
    maxCompletionTokens: 393216,
    inputModalities: ["text", "image", "video"],
    outputModalities: ["text"],
    supportsTools: true,
    reasoning: true,
    efforts: ["none", "low", "high", "max"],
  },
  {
    id: "glm-5.3",
    name: "GLM-5.3",
    kind: "chat",
    contextLength: 1048576,
    maxCompletionTokens: 131072,
    inputModalities: ["text"],
    outputModalities: ["text"],
    supportsTools: true,
    reasoning: true,
    efforts: ["low", "high", "max"],
  },
  {
    id: "glm-5.2",
    name: "GLM-5.2",
    kind: "chat",
    contextLength: 1048576,
    maxCompletionTokens: 131072,
    inputModalities: ["text"],
    outputModalities: ["text"],
    supportsTools: true,
    reasoning: true,
    efforts: ["low", "high", "max"],
  },
  {
    id: "kimi-k3",
    name: "Kimi K3",
    kind: "chat",
    contextLength: 1048576,
    maxCompletionTokens: 65536,
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    supportsTools: true,
    reasoning: true,
    efforts: ["low", "medium", "high", "max"],
  },
];

export const IMAGE_MODELS = [
  {
    id: "sensenova-u1.6-lite",
    name: "SenseNova U1.6 Lite",
    kind: "image",
    contextLength: 262144,
    maxCompletionTokens: 65536,
    inputModalities: ["text", "image"],
    outputModalities: ["image"],
    supportsTools: false,
    reasoning: false,
    efforts: [],
  },
  {
    id: "sensenova-u1.5-lite",
    name: "SenseNova U1.5 Lite",
    kind: "image",
    contextLength: 262144,
    maxCompletionTokens: 65536,
    inputModalities: ["text", "image"],
    outputModalities: ["image"],
    supportsTools: false,
    reasoning: false,
    efforts: [],
  },
  {
    id: "sensenova-u1.5-fast",
    name: "SenseNova U1.5 Fast",
    kind: "image",
    contextLength: 262144,
    maxCompletionTokens: 65536,
    inputModalities: ["text", "image"],
    outputModalities: ["image"],
    supportsTools: false,
    reasoning: false,
    efforts: [],
  },
];

// `/v1/models` lists these but the plan refuses them.
export const STRAY_MODEL_IDS = ["deepseek-v4.1-flash"];

export const CURATED_MODELS = [...CHAT_MODELS, ...IMAGE_MODELS];
const BY_ID = new Map(CURATED_MODELS.map((m) => [m.id, m]));

const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : undefined);
const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
const bool = (v) => (typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : undefined);
const unique = (xs) => [...new Set(xs)];

export function normalizeModel(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = text(raw.id) ?? text(raw.model_id) ?? text(raw.model);
  if (!id) return null;

  const curated = BY_ID.get(id);
  const liveIn = list(raw.input_modalities ?? raw.inputModalities) ?? [];
  const liveOut = list(raw.output_modalities ?? raw.outputModalities) ?? [];
  const features = list(raw.supported_features ?? raw.supportedFeatures) ?? [];

  const inputModalities = unique([...(curated?.inputModalities ?? []), ...liveIn]);
  const outputModalities =
    curated?.outputModalities ?? (liveOut.length ? liveOut : ["text"]);
  const kind =
    curated?.kind ??
    (outputModalities.includes("image") && !outputModalities.includes("text") ? "image" : "chat");
  const reasoning =
    kind === "chat"
      ? bool(raw.reasoning) ??
        bool(raw.supports_reasoning) ??
        (features.includes("reasoning") ? true : undefined) ??
        curated?.reasoning ??
        false
      : false;
  const supportsTools =
    kind === "chat"
      ? bool(raw.supports_tools) ??
        bool(raw.supportsTools) ??
        bool(raw.tool_call) ??
        (features.includes("tools") ? true : undefined) ??
        curated?.supportsTools ??
        true
      : false;

  let released = "";
  const created = num(raw.created);
  if (created) {
    const date = new Date(created * 1000);
    if (date.getUTCFullYear() > 2000 && date.getUTCFullYear() < 2200) {
      released = date.toISOString().slice(0, 10);
    }
  }

  return {
    id,
    name: curated?.name ?? text(raw.name) ?? text(raw.model_name) ?? id,
    kind,
    contextLength:
      num(raw.context_length ?? raw.contextLength ?? raw.max_context_tokens) ??
      curated?.contextLength ??
      DEFAULT_CONTEXT,
    maxCompletionTokens:
      MEASURED_OUTPUT_LIMITS[id] ??
      num(
        raw.max_output_length ??
          raw.max_output_tokens ??
          raw.max_completion_tokens ??
          raw.maxCompletionTokens,
      ) ??
      curated?.maxCompletionTokens ??
      DEFAULT_OUTPUT,
    inputModalities: inputModalities.length ? inputModalities : ["text"],
    outputModalities,
    supportsTools,
    reasoning,
    efforts: reasoning ? (curated?.efforts ?? ["none", "low", "high"]) : [],
    released: released || curated?.released || "",
  };
}

export function extractModels(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];
  return rows
    .map((row) => {
      try {
        return normalizeModel(row);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export const isChatModel = (m) => m?.kind === "chat" && (m.outputModalities ?? ["text"]).includes("text");
export const isImageModel = (m) =>
  m?.kind === "image" ||
  ((m?.outputModalities ?? []).includes("image") && !(m?.outputModalities ?? []).includes("text"));

export function catalogModels(models, { images = true } = {}) {
  return (models ?? []).filter(
    (m) => !STRAY_MODEL_IDS.includes(m?.id) && (isChatModel(m) || (images && isImageModel(m))),
  );
}

// Image models are billed from the plan but their ids may be missing from the
// text pool's model_ids; keep them rather than hiding them.
export function filterByPlan(models, covered) {
  const ids = covered instanceof Set ? covered : new Set(covered ?? []);
  return (models ?? []).filter((m) => isImageModel(m) || ids.has(m?.id));
}

function mergeModel(curated, live) {
  return {
    ...curated,
    name: curated.name ?? live.name,
    contextLength: live.contextLength ?? curated.contextLength,
    maxCompletionTokens: live.maxCompletionTokens ?? curated.maxCompletionTokens,
    released: live.released || curated.released,
  };
}

export function mergeCatalog({ live = [], planIds = null, images = true } = {}) {
  const byId = new Map();
  for (const m of CURATED_MODELS) byId.set(m.id, normalizeModel(m));

  for (const row of live) {
    const m = normalizeModel(row);
    if (!m) continue;
    const existing = byId.get(m.id);
    byId.set(m.id, existing ? mergeModel(existing, m) : m);
  }

  if (planIds) {
    for (const id of planIds) {
      if (byId.has(id)) continue;
      const curated = BY_ID.get(id);
      if (curated) byId.set(id, normalizeModel(curated));
    }
  }

  return catalogModels([...byId.values()], { images });
}

export function createCatalog({
  baseURL = DEFAULT_BASE_URL,
  timeoutMs = 15000,
  refreshMs = 6 * 3600_000,
  fetchImpl,
} = {}) {
  const root = baseURL.replace(/\/+$/, "");
  const doFetch = fetchImpl ?? fetch;
  let lastCached = null;
  const buckets = new Map();

  const bucketFor = (apiKey) => {
    let bucket = buckets.get(apiKey);
    if (!bucket) {
      bucket = { cached: null, raw: null, fetchedAt: 0, inflight: null, emptyAt: 0 };
      buckets.set(apiKey, bucket);
    }
    return bucket;
  };

  const load = async (apiKey) => {
    if (!apiKey) throw new Error("no API key");
    const bucket = bucketFor(apiKey);
    const now = Date.now();
    if (bucket.cached && now - bucket.fetchedAt < refreshMs) return bucket.cached;
    if (bucket.inflight) return bucket.inflight;
    if (bucket.emptyAt && now - bucket.emptyAt < 30_000) return bucket.cached ?? [];

    bucket.inflight = (async () => {
      try {
        const res = await doFetch(`${root}/models`, {
          headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          const err = new Error(`GET /models -> HTTP ${res.status}`);
          err.status = res.status;
          throw err;
        }
        const body = await res.json();
        const rawRows = (Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : []).filter(Boolean);
        const models = extractModels(body);
        if (models.length) {
          bucket.cached = models;
          bucket.raw = rawRows;
          bucket.fetchedAt = Date.now();
          bucket.emptyAt = 0;
          lastCached = models;
        } else {
          bucket.emptyAt = Date.now();
        }
        return models.length ? models : (bucket.cached ?? []);
      } catch (e) {
        if (bucket.cached) return bucket.cached;
        throw e;
      } finally {
        bucket.inflight = null;
      }
    })();

    return bucket.inflight;
  };

  return {
    baseURL: root,
    peek: () => lastCached,
    async raw(apiKey) {
      await load(apiKey);
      return bucketFor(apiKey).raw ?? [];
    },
    load,
  };
}

const hasNonTextInput = (m) => (m.inputModalities ?? []).some((x) => x !== "text");

function modalityFlags(modalities) {
  const l = list(modalities) ?? ["text"];
  return {
    text: l.includes("text"),
    image: l.includes("image"),
    audio: l.includes("audio"),
    video: l.includes("video"),
    pdf: l.includes("pdf"),
  };
}

const DOC_EFFORTS = {
  "glm-5.3": ["low", "high", "max"],
  "deepseek-flash": ["none", "low", "high", "max"],
  "deepseek-v4-flash": ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  "kimi-k3": ["low", "medium", "high", "max"],
};
const COMMON_EFFORTS = ["none", "low", "high"];

// Only documented tiers; an undocumented tier can 400 mid-task.
function effortsOf(m) {
  if (DOC_EFFORTS[m.id]) return DOC_EFFORTS[m.id];
  const efforts = Array.isArray(m.efforts) && m.efforts.length ? m.efforts : COMMON_EFFORTS;
  return efforts.filter((x) => COMMON_EFFORTS.includes(x));
}

function variantsOf(m, protocol = "chat") {
  if (m.reasoning !== true) return {};
  const efforts = effortsOf(m);
  const out = {};
  for (const level of efforts) {
    if (protocol === "responses") {
      if (level === "none") out[level] = { reasoningEffort: "none" };
      continue;
    }
    if (protocol === "anthropic") {
      if (level === "minimal" || level === "xhigh") continue;
      out[level] =
        level === "none"
          ? { thinking: { type: "disabled" } }
          : { thinking: { type: "enabled" }, output_config: { effort: level } };
      continue;
    }
    out[level] = { reasoningEffort: level };
  }
  return out;
}

function inputsFor(m, video) {
  const inputs = m.inputModalities ?? ["text"];
  return video === false ? inputs.filter((x) => x !== "video") : inputs;
}

export function toConfigModel(m, { video = true, protocol = "chat" } = {}) {
  const inputs = inputsFor(m, video);
  const out = {
    name: m.name,
    reasoning: m.reasoning === true,
    tool_call: m.supportsTools === true,
    attachment: hasNonTextInput({ inputModalities: inputs }),
    modalities: { input: inputs, output: m.outputModalities },
    limit: { context: m.contextLength, output: m.maxCompletionTokens },
  };
  const variants = variantsOf(m, protocol);
  if (Object.keys(variants).length) out.variants = variants;
  return out;
}

export function toProviderModel(
  m,
  providerID,
  { baseURL = DEFAULT_BASE_URL, npm = NPM, video = true, protocol = "chat" } = {},
) {
  const inputs = inputsFor(m, video);
  return {
    id: m.id,
    providerID,
    name: m.name,
    api: { id: m.id, url: baseURL.replace(/\/+$/, ""), npm },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.contextLength, output: m.maxCompletionTokens },
    modalities: { input: inputs, output: m.outputModalities },
    capabilities: {
      temperature: true,
      reasoning: m.reasoning === true,
      attachment: hasNonTextInput({ inputModalities: inputs }),
      toolcall: m.supportsTools === true,
      input: modalityFlags(inputs),
      output: modalityFlags(m.outputModalities),
      interleaved: false,
    },
    release_date: m.released ?? "",
    variants: variantsOf(m, protocol),
  };
}

export function fellBack(map) {
  return { ...map, [Symbol.for("magpie.fellBack")]: true };
}
