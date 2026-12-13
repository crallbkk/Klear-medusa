// Backend calls. Never puts the secret or card content in an error message.

export class ApiError extends Error {
  /** @param {string} kind short kind for logs: "http_503", "network", "timeout", "bad_json" */
  constructor(kind) {
    super(`backend ${kind}`);
    this.name = "ApiError";
    this.kind = kind;
  }
}

export const FAIL_CODES = ["paper_out", "offline", "other"];

/**
 * @param {{ baseUrl: string, secret: string, timeoutMs?: number, fetchImpl?: typeof fetch }} opts
 */
export function createApi({ baseUrl, secret, timeoutMs = 15000, fetchImpl = fetch }) {
  const origin = baseUrl.replace(/\/+$/, "");

  async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${origin}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${secret}`,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error", // never forward the bearer to another host
      });
    } catch (err) {
      const name = err?.name;
      throw new ApiError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ApiError(`http_${res.status}`);
    }
    return res;
  }

  return {
    /** @returns {Promise<Array<{ print_id: string, card: unknown }>>} */
    async getPending() {
      const res = await call("GET", "/lab-print/pending");
      let json;
      try {
        json = await res.json();
      } catch {
        throw new ApiError("bad_json");
      }
      if (!json || !Array.isArray(json.cards)) throw new ApiError("bad_shape");
      return json.cards;
    },

    async done(printId) {
      const res = await call("POST", `/lab-print/${encodeURIComponent(printId)}/done`, {});
      await res.body?.cancel().catch(() => {});
    },

    /** @param {"paper_out"|"offline"|"other"} code */
    async failed(printId, code) {
      const safe = FAIL_CODES.includes(code) ? code : "other";
      const res = await call("POST", `/lab-print/${encodeURIComponent(printId)}/failed`, { code: safe });
      await res.body?.cancel().catch(() => {});
    },
  };
}
