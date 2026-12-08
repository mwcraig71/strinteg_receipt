// Thin D1 helpers. JSON columns are text in D1; rows come back with them parsed.
import type { Row } from "./lists.ts";

const JSON_COLS = ["settings", "result", "edits", "tokens", "receipt_ids"];

export function parseRow(r: Row | null): Row | null {
  if (!r) return null;
  const out: Row = { ...r };
  for (const k of JSON_COLS) if (typeof out[k] === "string") { try { out[k] = JSON.parse(out[k]); } catch { /* keep text */ } }
  return out;
}

export async function q(db: D1Database, sql: string, ...params: unknown[]): Promise<Row[]> {
  const { results } = await db.prepare(sql).bind(...params.map(bindable)).all();
  return (results as Row[]).map((r) => parseRow(r)!);
}
export async function one(db: D1Database, sql: string, ...params: unknown[]): Promise<Row | null> {
  return parseRow((await db.prepare(sql).bind(...params.map(bindable)).first()) as Row | null);
}
export async function run(db: D1Database, sql: string, ...params: unknown[]): Promise<number> {
  const r = await db.prepare(sql).bind(...params.map(bindable)).run();
  return r.meta?.changes ?? 0;
}
function bindable(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v !== null && typeof v === "object") return JSON.stringify(v);
  return v;
}

export const now = () => new Date().toISOString();
export const uuid = () => crypto.randomUUID();
/** "?, ?, ?" for an IN list. */
export const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");
