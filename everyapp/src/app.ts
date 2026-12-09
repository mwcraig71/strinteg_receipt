// The Receipt Sorter's routes. The Gateway signs people in: `user` is the verified Gateway
// identity, and every query is scoped to user.id. Nothing here trusts who a client says it is.
import { gatewayUrl, type EveryAppUser } from "@every-app/sdk/server";
import * as assets from "./assets.ts";
import * as db from "./db.ts";
import { buildPackage, type PackFile } from "./exporter.ts";
import * as images from "./images.ts";
import * as inbound from "./inbound.ts";
import * as intake from "./intake.ts";
import * as lists from "./lists.ts";
import * as reader from "./reader.ts";
import type { Claude } from "./reader.ts";
import * as storage from "./storage.ts";
import type { Row } from "./lists.ts";

export interface Deps {
  /** A Messages API caller for this request, or null for canned reads (local dev without a key). */
  claude: () => Claude | null;
  /** The person's display name from the Gateway's member list, if it has one. */
  nameFor: (user: EveryAppUser) => Promise<string | null>;
}

const MAX_UPLOAD_MB = 25;
const LOCKED = new Set(["submitted"]);
const isDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers });
const err = (status: number, error: string) => json({ error }, status);
class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

const pub = (r: Row) => ({
  id: r.id, source: r.source, name: r.original_name, mime: r.mime, subject: r.email_subject, status: r.status, error: r.read_error,
  readMode: r.read_mode, result: r.result, purpose: r.purpose, project: r.project, edits: r.edits, date: r.receipt_date, total: r.total,
  vendor: r.vendor, model: r.model, cost: r.cost_usd, submissionId: r.submission_id, createdAt: r.created_at,
});

/** The Gateway's origin, for the "All apps" link back to it; null where there's none (tests). */
function gatewayHome(env: ReceiptsEnv): string | null {
  try { return new URL(gatewayUrl(env)).origin; } catch { return null; }
}

function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(5));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** The person's row, made on their first visit from the Gateway identity. */
async function ensureUser(env: ReceiptsEnv, user: EveryAppUser, deps: Deps): Promise<Row> {
  let row = await db.one(env.DB, "SELECT * FROM users WHERE id=?", user.id);
  const name = await deps.nameFor(user).catch(() => null);
  if (!row) {
    await db.run(env.DB, "INSERT INTO users (id, email, name, inbound_token) VALUES (?,?,?,?) ON CONFLICT (id) DO NOTHING", user.id, user.email || null, name, randomToken());
    row = await db.one(env.DB, "SELECT * FROM users WHERE id=?", user.id);
  } else if ((user.email && row.email !== user.email) || (name && row.name !== name)) {
    await db.run(env.DB, "UPDATE users SET email=?, name=COALESCE(?, name) WHERE id=?", user.email || row.email, name, user.id);
    row = { ...row, email: user.email || row.email, name: name || row.name };
  }
  return row!;
}

export async function handle(request: Request, env: ReceiptsEnv, user: EveryAppUser | null, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/everyapp-icon.svg") return assets.serve(path)!;
  if (path === "/healthz") return new Response("ok");
  if (!user) return err(401, "Sign in to continue.");
  if (method === "GET" && !path.startsWith("/api/")) return assets.serve(path) ?? err(404, "Not found.");
  if (!path.startsWith("/api/")) return err(404, "Not found.");

  try {
    const me = await ensureUser(env, user, deps);
    return await api(request, env, me, deps, url);
  } catch (e) {
    if (e instanceof HttpError) return err(e.status, e.message);
    console.error(e);
    return err(500, "Something went wrong on the server. Try again.");
  }
}

async function body(request: Request): Promise<Row> {
  try { const b = await request.json(); return b && typeof b === "object" ? (b as Row) : {}; } catch { return {}; }
}

async function own(env: ReceiptsEnv, me: Row, id: string): Promise<Row> {
  const r = await db.one(env.DB, "SELECT * FROM receipts WHERE id=? AND user_id=?", id, me.id);
  if (!r) throw new HttpError(404, "Receipt not found.");
  return r;
}
const fresh = async (env: ReceiptsEnv, id: string) => pub((await db.one(env.DB, "SELECT * FROM receipts WHERE id=?", id))!);

async function periodReceipts(env: ReceiptsEnv, userId: string, from: string, to: string) {
  return db.q(env.DB, "SELECT * FROM receipts WHERE user_id=? AND receipt_date BETWEEN ? AND ? ORDER BY receipt_date, created_at", userId, from, to);
}

async function packFiles(env: ReceiptsEnv, rows: Row[]): Promise<PackFile[]> {
  const out: PackFile[] = [];
  for (const r of rows) {
    const data = await storage.get(env.files, r.file_key);
    if (r.mime.startsWith("text/")) out.push({ kind: "txt", data });
    else if (r.mime === "application/pdf") out.push({ kind: "pdf", data });
    else out.push({ kind: "jpg", data: await images.packageJpeg(env.IMAGES, data, r.edits) });
  }
  return out;
}

async function packageResponse(env: ReceiptsEnv, me: Row, rows: Row[], meta: { from: string; to: string; total: number; submittedAt?: string }) {
  const pkg = await buildPackage(me as { id: string }, rows, await packFiles(env, rows), meta);
  return new Response(pkg.data, { headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${pkg.name}"`, "Cache-Control": "private, no-store" } });
}

async function api(request: Request, env: ReceiptsEnv, me: Row, deps: Deps, url: URL): Promise<Response> {
  const method = request.method;
  const parts = url.pathname.slice("/api/".length).split("/").filter(Boolean);
  const [a, b, c] = parts;
  const idLike = (a === "receipts" || a === "submissions") && b && b !== "delete";
  const route = `${method} /${a ?? ""}${b ? "/" + (idLike ? ":id" : b) : ""}${c ? "/" + c : ""}`;

  switch (route) {
    case "GET /me":
      return json({
        user: { email: me.email, name: me.name }, settings: me.settings, gatewayUrl: gatewayHome(env), inboundAddress: inbound.addressFor(env, me),
        inboundConfigured: !!(env.INBOUND_ADDRESS || "").includes("@"), inboundPlain: (env.INBOUND_ADDRESS || "").trim(),
        reader: deps.claude() ? "claude" : "mock", purposes: lists.PURPOSES, lists: { exp: lists.EXP_TXT, ven: lists.VEN_TXT },
      });
    case "PATCH /me/settings": {
      const bd = await body(request); const s = { ...(me.settings || {}) };
      if (typeof bd.purpose === "string" && lists.PURPOSES.some((p) => p[0] === bd.purpose)) s.purpose = bd.purpose;
      if (typeof bd.project === "string") s.project = bd.project.trim().slice(0, 40);
      if (typeof bd.splitPages === "boolean") s.splitPages = bd.splitPages;
      await db.run(env.DB, "UPDATE users SET settings=? WHERE id=?", s, me.id);
      return json({ settings: s });
    }
    // Connection check: open /api/diag in the browser while signed in.
    case "GET /diag":
      return json({ reader: deps.claude() ? "claude" : "mock", models: reader.MODELS, inboundAddressSet: !!env.INBOUND_ADDRESS, claude: await reader.diag(deps.claude()) });
    case "GET /inbound-log":
      return json(await db.q(env.DB, "SELECT sender, subject, outcome, created_at FROM inbound_log WHERE user_id=? ORDER BY created_at DESC LIMIT 15", me.id));

    case "GET /receipts": {
      const from = isDate(url.searchParams.get("from")) ? url.searchParams.get("from") : "1900-01-01";
      const to = isDate(url.searchParams.get("to")) ? url.searchParams.get("to") : "2999-12-31";
      const rows = await db.q(env.DB, `SELECT * FROM receipts WHERE user_id=? AND ((receipt_date BETWEEN ? AND ?) OR receipt_date IS NULL
          OR status IN ('queued','reading','read','error'))
        ORDER BY receipt_date IS NOT NULL, receipt_date DESC, created_at DESC`, me.id, from, to);
      return json(rows.map(pub));
    }
    case "POST /receipts": {
      let form: FormData;
      try { form = await request.formData(); } catch { return err(400, "Upload failed."); }
      const files: intake.InFile[] = [];
      for (const v of form.getAll("files")) {
        if (typeof v === "string") continue;
        if (v.size > MAX_UPLOAD_MB << 20) return err(400, `Files must be under ${MAX_UPLOAD_MB} MB.`);
        files.push({ data: new Uint8Array(await v.arrayBuffer()), name: v.name || "receipt", mime: v.type || "" });
      }
      if (!files.length) return err(400, "Choose at least one file.");
      if (files.length > 50) return err(400, "Upload at most 50 files at a time.");
      const sp = form.get("splitPages");
      return json(await intake.addFiles(env, me, files, { source: "upload", splitPages: sp == null ? undefined : sp === "true" }));
    }
    case "POST /receipts/delete": {
      const bd = await body(request);
      const ids: string[] = Array.isArray(bd.ids) ? bd.ids.filter((x: unknown) => typeof x === "string").slice(0, 500) : [];
      if (!ids.length) return err(400, "Pick at least one receipt.");
      const rows = await db.q(env.DB, `SELECT id, file_key, thumb_key, status FROM receipts WHERE user_id=? AND id IN (${db.marks(ids.length)})`, me.id, ...ids);
      const ok = rows.filter((r) => !LOCKED.has(r.status));
      if (ok.length) await db.run(env.DB, `DELETE FROM receipts WHERE user_id=? AND id IN (${db.marks(ok.length)})`, me.id, ...ok.map((r) => r.id));
      await storage.remove(env.files, ...ok.flatMap((r) => [r.file_key, r.thumb_key])).catch(() => {});
      return json({ deleted: ok.map((r) => r.id), locked: rows.length - ok.length });
    }
    case "GET /receipts/:id":
      return json(pub(await own(env, me, b!)));
    case "PATCH /receipts/:id": {
      const r = await own(env, me, b!);
      if (LOCKED.has(r.status)) return err(409, "This receipt is part of a submission. Withdraw the submission to change it.");
      const bd = await body(request); const set: Row = {};
      if (bd.result && typeof bd.result === "object") {
        const R = bd.result; set.result = R;
        set.receipt_date = isDate(R.date) ? R.date : null; set.total = typeof R.total === "number" ? R.total : null; set.vendor = R.vendor || null;
      }
      if (typeof bd.purpose === "string" && lists.PURPOSES.some((p) => p[0] === bd.purpose)) set.purpose = bd.purpose;
      if (typeof bd.project === "string") set.project = bd.project.trim().slice(0, 40);
      if (bd.edits && typeof bd.edits === "object") {
        const e = bd.edits;
        set.edits = { rot: (((Number(e.rot) || 0) % 360) + 360) % 360, trim: e.trim !== false, enhance: e.enhance !== false, boost: !!e.boost,
          crop: e.crop && ["x", "y", "w", "h"].every((k) => typeof e.crop[k] === "number") ? { x: e.crop.x, y: e.crop.y, w: e.crop.w, h: e.crop.h } : null };
      }
      if (bd.status === "checked" || bd.status === "read") {
        if (!r.result && !set.result) return err(400, "Read the receipt before marking it checked.");
        set.status = bd.status;
      } else if (set.result && r.status === "checked") set.status = "read";
      const keys = Object.keys(set); // fixed column names from the code above, never from the client
      if (keys.length) await db.run(env.DB, `UPDATE receipts SET ${keys.map((k) => `${k}=?`).join(", ")}, updated_at=? WHERE id=?`, ...keys.map((k) => set[k]), db.now(), r.id);
      return json(await fresh(env, r.id));
    }
    case "DELETE /receipts/:id": {
      const r = await own(env, me, b!);
      if (LOCKED.has(r.status)) return err(409, "This receipt is part of a submission. Withdraw the submission first.");
      await db.run(env.DB, "DELETE FROM receipts WHERE id=? AND user_id=?", r.id, me.id);
      await storage.remove(env.files, r.file_key, r.thumb_key).catch(() => {});
      return json({ ok: true });
    }
    case "POST /receipts/:id/read": {
      const r = await own(env, me, b!);
      if (LOCKED.has(r.status)) return err(409, "This receipt is part of a submission.");
      if (r.status === "reading" || r.status === "queued") return json(pub(r));
      const bd = await body(request);
      await db.run(env.DB, "UPDATE receipts SET status='queued', read_mode=?, read_error=NULL, attempts=0, updated_at=? WHERE id=?", bd.careful ? "careful" : "standard", db.now(), r.id);
      await env.READS.send({ id: r.id });
      return json(await fresh(env, r.id));
    }
    case "POST /receipts/:id/resort": {
      const r = await own(env, me, b!);
      if (!r.result || LOCKED.has(r.status)) return err(409, "Nothing to re-sort.");
      try {
        const out = await reader.resort(deps.claude(), r); const R = r.result;
        out.cats.forEach((o: Row, i: number) => { const l = R.lines[i]; const cat = lists.matchCategory(o?.category); if (l && cat) { l.category = cat; l.confidence = Math.max(0, Math.min(1, Number(o.confidence) || 0.5)); l.reason = String(o.reason || ""); } });
        await db.run(env.DB, "UPDATE receipts SET result=?, status=CASE WHEN status='checked' THEN 'read' ELSE status END, cost_usd=cost_usd+?, updated_at=? WHERE id=?", R, Number(out.cost.toFixed(4)), db.now(), r.id);
        return json(await fresh(env, r.id));
      } catch (e) { console.error("resort", (e as Error).message); return err(502, "Claude couldn't re-sort this receipt right now. Try again in a minute."); }
    }
    case "POST /receipts/:id/join": {
      const ra = await own(env, me, b!);
      const bd = await body(request);
      const rb = typeof bd.with === "string" ? await db.one(env.DB, "SELECT * FROM receipts WHERE id=? AND user_id=?", bd.with, me.id) : null;
      if (!rb || ra.id === rb.id) return err(400, "Pick another receipt to join.");
      if ([ra, rb].some((r) => LOCKED.has(r.status) || !r.mime.startsWith("image/"))) return err(409, "Only unsubmitted scanned receipts can be joined.");
      const pa = await images.prepare(env.IMAGES, await storage.get(env.files, ra.file_key), { rot: ra.edits.rot, trim: false, enhance: false });
      const pb = await images.prepare(env.IMAGES, await storage.get(env.files, rb.file_key), { rot: rb.edits.rot, trim: false, enhance: false });
      const { key, thumb } = await intake.storeImage(env, me.id, await images.stack(env.IMAGES, pa.data, pb.data));
      await db.run(env.DB, `UPDATE receipts SET file_key=?, thumb_key=?, original_name=?, edits='{"rot":0,"crop":null,"trim":true,"enhance":true,"boost":false}', result=NULL, status='queued', read_mode='standard', attempts=0, updated_at=? WHERE id=?`,
        key, thumb, ra.original_name.replace(/ · p\d+$/, "") + " (joined)", db.now(), ra.id);
      await db.run(env.DB, "DELETE FROM receipts WHERE id=? AND user_id=?", rb.id, me.id);
      await storage.remove(env.files, ra.file_key, ra.thumb_key, rb.file_key, rb.thumb_key).catch(() => {});
      await env.READS.send({ id: ra.id });
      return json(await fresh(env, ra.id));
    }
    case "GET /receipts/:id/image": {
      const r = await own(env, me, b!);
      const file = await storage.get(env.files, r.file_key);
      if (r.mime.startsWith("text/")) return new Response(file, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, no-store" } });
      if (r.mime === "application/pdf") return new Response(file, { headers: { "Content-Type": "application/pdf", "Cache-Control": "private, no-store" } });
      let extra = {};
      try { extra = JSON.parse(url.searchParams.get("edits") || "{}"); } catch { /* ignore */ }
      const out = await images.preview(env.IMAGES, file, { ...r.edits, ...extra }, url.searchParams.get("view") === "raw");
      return new Response(out.data, { headers: { "X-Plan": JSON.stringify(out.plan || null), "Cache-Control": "private, no-store", "Content-Type": "image/jpeg" } });
    }
    case "GET /receipts/:id/thumb": {
      const r = await own(env, me, b!);
      if (!r.thumb_key) return new Response(null, { status: 204 });
      return new Response(await storage.get(env.files, r.thumb_key), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" } });
    }

    case "GET /period": {
      const from = url.searchParams.get("from"); const to = url.searchParams.get("to");
      if (!isDate(from) || !isDate(to) || from > to) return err(400, "Pick a valid date range.");
      const rows = await periodReceipts(env, me.id, from, to);
      const undated = await db.one(env.DB, "SELECT count(*) AS n FROM receipts WHERE user_id=? AND receipt_date IS NULL", me.id);
      const by = (s: string) => rows.filter((r) => r.status === s);
      const ready = by("checked");
      return json({ from, to, ready: ready.length, readyTotal: lists.r2(ready.reduce((s, r) => s + (r.total || 0), 0)), needsCheck: by("read").length,
        unread: rows.filter((r) => ["queued", "reading", "error"].includes(r.status)).length, submitted: by("submitted").length, undated: undated?.n ?? 0 });
    }
    case "POST /submissions": {
      const bd = await body(request); const { from, to } = bd;
      if (!isDate(from) || !isDate(to) || from > to) return err(400, "Pick a valid date range.");
      const ready = (await periodReceipts(env, me.id, from, to)).filter((r) => r.status === "checked");
      if (!ready.length) return err(400, "No checked receipts in this date range. Mark receipts checked before submitting.");
      const total = lists.r2(ready.reduce((s, r) => s + (r.total || 0), 0));
      const id = db.uuid();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO submissions (id, user_id, date_from, date_to, receipt_count, total) VALUES (?,?,?,?,?,?)").bind(id, me.id, from, to, ready.length, total),
        env.DB.prepare(`UPDATE receipts SET status='submitted', submission_id=?, updated_at=? WHERE user_id=? AND status='checked' AND id IN (${db.marks(ready.length)})`).bind(id, db.now(), me.id, ...ready.map((r) => r.id)),
      ]);
      return json(await db.one(env.DB, "SELECT * FROM submissions WHERE id=?", id));
    }
    case "GET /submissions":
      return json(await db.q(env.DB, "SELECT * FROM submissions WHERE user_id=? ORDER BY created_at DESC LIMIT 50", me.id));
    case "POST /submissions/:id/withdraw": {
      const s = await db.one(env.DB, "SELECT * FROM submissions WHERE id=? AND user_id=? AND status='submitted'", b, me.id);
      if (!s) return err(404, "Submission not found.");
      await env.DB.batch([
        env.DB.prepare("UPDATE receipts SET status='checked', submission_id=NULL, updated_at=? WHERE submission_id=? AND user_id=?").bind(db.now(), s.id, me.id),
        env.DB.prepare("UPDATE submissions SET status='withdrawn', withdrawn_at=? WHERE id=?").bind(db.now(), s.id),
      ]);
      return json({ ok: true });
    }
    case "GET /submissions/:id/package": {
      const s = await db.one(env.DB, "SELECT * FROM submissions WHERE id=? AND user_id=?", b, me.id);
      if (!s) return err(404, "Submission not found.");
      const rows = await db.q(env.DB, "SELECT * FROM receipts WHERE submission_id=? AND user_id=? ORDER BY receipt_date, created_at", s.id, me.id);
      return packageResponse(env, me, rows, { from: s.date_from, to: s.date_to, total: Number(s.total), submittedAt: String(s.created_at).slice(0, 16).replace("T", " ") + " UTC" });
    }
    // Download a period without submitting (checked and read receipts, nothing locked).
    case "GET /package": {
      const from = url.searchParams.get("from"); const to = url.searchParams.get("to");
      if (!isDate(from) || !isDate(to) || from > to) return err(400, "Pick a valid date range.");
      const rows = (await periodReceipts(env, me.id, from, to)).filter((r) => r.result);
      if (!rows.length) return err(400, "No read receipts in this date range.");
      return packageResponse(env, me, rows, { from, to, total: lists.r2(rows.reduce((s, r) => s + (r.total || 0), 0)) });
    }
  }
  return err(404, "Not found.");
}
