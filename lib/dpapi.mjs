const PREFIX = "dpapi:";

// Module-level buffers: Bun's ptr() does not pin memory, so these must outlive the FFI call.
const held = { data: null, inBlob: new Uint8Array(16), outBlob: new Uint8Array(16) };

function fillBlob(target, buf, ptr) {
  const dv = new DataView(target.buffer);
  dv.setUint32(0, buf.length, true);
  dv.setBigUint64(8, BigInt(ptr(buf)), true);
  return target;
}

function readBlob(target, toArrayBuffer, localFree) {
  const dv = new DataView(target.buffer);
  const size = dv.getUint32(0, true);
  const p = dv.getBigUint64(8, true);
  if (!p || !size) return null;
  const out = Buffer.from(new Uint8Array(toArrayBuffer(Number(p), 0, size)));
  localFree(Number(p));
  return out;
}

let apiPromise = null;

function crypt32() {
  if (!apiPromise) {
    apiPromise = (async () => {
      if (process.platform !== "win32") return null;
      const { dlopen, FFIType, ptr, toArrayBuffer } = await import("bun:ffi");
      const { symbols } = dlopen("crypt32.dll", {
        CryptProtectData: {
          args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
          returns: FFIType.bool,
        },
        CryptUnprotectData: {
          args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
          returns: FFIType.bool,
        },
      });
      const { symbols: k32 } = dlopen("kernel32.dll", {
        LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
      });

      return {
        protect(plain) {
          held.data = Buffer.from(plain, "utf8");
          fillBlob(held.inBlob, held.data, ptr);
          const ok = symbols.CryptProtectData(ptr(held.inBlob), null, null, null, null, 0, ptr(held.outBlob));
          const out = ok ? readBlob(held.outBlob, toArrayBuffer, k32.LocalFree) : null;
          held.data = null;
          if (!ok) throw new Error("CryptProtectData failed");
          if (!out) throw new Error("CryptProtectData returned no ciphertext");
          return out;
        },
        unprotect(sealed) {
          held.data = Buffer.from(sealed);
          fillBlob(held.inBlob, held.data, ptr);
          const ok = symbols.CryptUnprotectData(ptr(held.inBlob), null, null, null, null, 0, ptr(held.outBlob));
          const out = ok ? readBlob(held.outBlob, toArrayBuffer, k32.LocalFree) : null;
          held.data = null;
          if (!ok) throw new Error("CryptUnprotectData failed");
          if (!out) throw new Error("CryptUnprotectData returned no plaintext");
          return out;
        },
      };
    })().catch((e) => {
      throw new Error(`DPAPI init failed: ${e?.message ?? e}`);
    });
  }
  return apiPromise;
}

export const isSealed = (value) => typeof value === "string" && value.startsWith(PREFIX);

export async function seal(value, { log } = {}) {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  if (!text) return "";
  let api = null;
  try {
    api = await crypt32();
  } catch (e) {
    log?.("warn", `sensenova: DPAPI unavailable (${e?.message ?? e}); storing plaintext`);
    return text;
  }
  if (!api) return text;
  try {
    return PREFIX + api.protect(text).toString("base64");
  } catch (e) {
    log?.("warn", `sensenova: DPAPI cannot seal (${e?.message ?? e}); storing plaintext`);
    return text;
  }
}

export async function unseal(value) {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  if (!text || !text.startsWith(PREFIX)) return text;
  const api = await crypt32();
  if (!api) throw new Error("DPAPI-sealed credential cannot be opened here");
  try {
    return api.unprotect(Buffer.from(text.slice(PREFIX.length), "base64")).toString("utf8");
  } catch {
    throw new Error("credential decryption failed: sealed by another Windows user or machine");
  }
}
