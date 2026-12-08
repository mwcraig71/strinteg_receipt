// Background reader: every new receipt is queued and read automatically. State lives in D1, so a
// failed or interrupted read is picked up again when the queue redelivers its message.
import * as db from "./db.ts";
import * as images from "./images.ts";
import * as lists from "./lists.ts";
import * as reader from "./reader.ts";
import * as storage from "./storage.ts";
import type { Claude } from "./reader.ts";
import type { Row } from "./lists.ts";

type Env = Pick<ReceiptsEnv, "DB" | "files" | "IMAGES">;
const STALE_MS = 10 * 60e3; // a read still "reading" after this was interrupted

const b64 = (u: Bytes) => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };

async function claim(env: Env, id: string): Promise<Row | null> {
  return db.one(env.DB, `UPDATE receipts SET status='reading', attempts=attempts+1, updated_at=?
    WHERE id=? AND (status='queued' OR (status='reading' AND updated_at < ?)) RETURNING *`,
  db.now(), id, new Date(Date.now() - STALE_MS).toISOString());
}

export async function processOne(env: Env, claude: Claude | null, rec: Row) {
  const file = await storage.get(env.files, rec.file_key);
  const careful = rec.read_mode === "careful";
  let out;
  if (rec.mime.startsWith("text/")) out = await reader.read(claude, { rec, emailText: new TextDecoder().decode(file), careful });
  else if (rec.mime === "application/pdf") out = await reader.read(claude, { rec, pdf: b64(file), careful });
  else {
    const prep = await images.prepare(env.IMAGES, file, rec.edits);
    const { plan, images: imgs } = await images.buildImages(env.IMAGES, prep);
    out = await reader.read(claude, { rec, images: imgs, plan, careful });
  }
  const result = lists.normalize(out.raw);
  await db.run(env.DB, `UPDATE receipts SET status='read', read_error=NULL, result=?, receipt_date=?, total=?, vendor=?, model=?, tokens=?,
      cost_usd=cost_usd+?, read_mode='standard', updated_at=? WHERE id=?`,
  result, result.date || null, result.total ?? null, result.vendor ?? null, out.model, out.usage, Number(out.cost.toFixed(4)), db.now(), rec.id);
}

export function friendly(e: unknown): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const err = e as any; const s = err?.status; const code = String(err?.code || ""); const msg = String(err?.message || e);
  let text;
  if (/not_configured/.test(code) || /not_configured/.test(msg)) text = "The Gateway has no Claude key yet. An admin runs: pnpm everyapp provider add anthropic";
  else if (/app_monthly_cap_exceeded/.test(code + msg)) text = "This app reached its monthly AI spending cap on the Gateway. An admin can raise it.";
  else if (s === 401 || s === 403) text = "The Gateway's Claude API key was rejected. An admin re-adds it: pnpm everyapp provider add anthropic";
  else if (s === 404 && /model/i.test(msg)) text = `The Gateway's Claude key can't use the model "${reader.MODELS.standard}".`;
  else if (s === 400 && /credit|billing|balance/i.test(msg)) text = "The Claude API account is out of credit. Add credit in the Claude Console.";
  else if (s === 429 || s === 529 || s === 503) text = "Claude was busy. It will try again shortly.";
  else if (s === 400 && /image|pdf|document/i.test(msg)) text = "Claude couldn't accept this file. Crop it or re-scan it, then read again.";
  else if (/unsupported image|9412|Input buffer/i.test(msg)) text = "This file couldn't be opened as an image. Re-scan it as PDF or JPEG.";
  else if (!s && /fetch failed|network|timed? ?out/i.test(msg)) text = "The app couldn't reach Claude. Click Read again.";
  else text = "The read failed. Click Read again.";
  return `${text} (Details: ${s ? s + " " : ""}${msg.slice(0, 240)})`;
}

const TRANSIENT = [429, 500, 502, 503, 529];

/** One queue message. Returns a delay in seconds to retry after, or null when done. */
export async function handleMessage(env: Env, claude: Claude | null, id: string): Promise<number | null> {
  const rec = await claim(env, id);
  if (!rec) return null; // deleted, already read, or another delivery has it
  try {
    await processOne(env, claude, rec);
    return null;
  } catch (e) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const status = (e as any)?.status;
    console.error("read failed", rec.id, status || "", (e as Error).message);
    const transient = TRANSIENT.includes(status) && rec.attempts < 4;
    await db.run(env.DB, "UPDATE receipts SET status=?, read_error=?, updated_at=? WHERE id=?",
      transient ? "queued" : rec.result ? "read" : "error", friendly(e), db.now(), rec.id);
    return transient ? 30 * rec.attempts : null;
  }
}
