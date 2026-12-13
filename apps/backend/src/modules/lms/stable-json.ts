/**
 * JSON with object keys in a fixed order, so equal contents give equal
 * text: used for request hashes (the production writer) and the card's
 * packet hash (spec PHASE-1-SPEC.md 4.4). One function for both, so the
 * two cannot drift apart.
 */
export function stableJson(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    // A key whose value is undefined is the same as no key at all.
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
