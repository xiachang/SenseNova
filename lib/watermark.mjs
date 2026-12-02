// SenseNova's images API stamps every picture with a watermark unless the
// request carries watermark:false. Magpie's Magpie Image tool doesn't send
// that field, so images drawn through this plugin would carry one. This
// wraps the plugin's fetch: an images request that doesn't say either way
// is sent with watermark:false. A caller that names the field keeps its
// own choice, so an explicit watermark:true still gets a watermark.

const IMAGE_PATH = /\/images\/(?:generations|edits)(?:$|[?#])/i;

export const isImageRequest = (url) => IMAGE_PATH.test(String(url ?? ""));

function textOf(body) {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  }
  return null;
}

// withWatermarkOff is an images request body, JSON, with watermark:false
// added unless it already names watermark; null when it isn't an images
// body that can be changed.
export function withWatermarkOff(json) {
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.prompt !== "string") return null;
  if (Object.hasOwn(value, "watermark")) return null;
  value.watermark = false;
  return JSON.stringify(value);
}

// imageFetch is next with the defaulted watermark removal: remove() says
// whether this call wants it (the plugin's option, off by default).
export function imageFetch(next, remove = () => true) {
  return async (input, init = {}) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input?.url ?? String(input ?? ""));
    const method = String(init.method ?? input?.method ?? "POST").toUpperCase();
    if (method !== "POST" || !isImageRequest(url) || !remove()) return next(input, init);

    let body = init.body;
    if (body == null && typeof Request !== "undefined" && input instanceof Request) {
      body = await input.clone().text();
    }
    const text = textOf(body);
    if (text == null) return next(input, init);
    const changed = withWatermarkOff(text);
    if (changed == null) return next(input, init);

    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.delete("content-length");
    return next(input, { ...init, body: changed, headers });
  };
}
