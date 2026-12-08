// Turns uploaded or emailed files into queued receipts.
import { PDFDocument } from "pdf-lib";
import * as db from "./db.ts";
import * as images from "./images.ts";
import * as storage from "./storage.ts";
import type { Row } from "./lists.ts";

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|tiff?|bmp|heic|heif|avif)$/i;
export interface InFile { data: Bytes; name: string; mime: string }
export const isPdf = (f: { name: string; mime: string }) => /pdf/i.test(f.mime) || /\.pdf$/i.test(f.name);
export const isImage = (f: { name: string; mime: string }) => /^image\//i.test(f.mime) || IMAGE_EXT.test(f.name);
const isHeic = (f: { name: string; mime: string }) => /\.(heic|heif)$/i.test(f.name) || /hei[cf]/i.test(f.mime);

type Env = Pick<ReceiptsEnv, "DB" | "files" | "IMAGES" | "READS">;

async function insert(env: Env, user: Row, v: { key: string; thumb?: string | null; mime: string; name: string; source: string; subject?: string | null }) {
  const s = user.settings || {}; const id = db.uuid();
  await db.run(env.DB, `INSERT INTO receipts (id, user_id, source, original_name, file_key, thumb_key, mime, email_subject, purpose, project)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, id, user.id, v.source, v.name, v.key, v.thumb ?? null, v.mime, v.subject ?? null, s.purpose || "project", s.project || "");
  return id;
}

/** Split a PDF into one PDF per page. */
async function splitPdf(data: Bytes): Promise<Bytes[]> {
  const src = await PDFDocument.load(data, { ignoreEncryption: true });
  const out: Bytes[] = [];
  for (let i = 0; i < src.getPageCount(); i++) {
    const one = await PDFDocument.create();
    const [p] = await one.copyPages(src, [i]); one.addPage(p!);
    out.push(await one.save());
  }
  return out;
}

/** Store a receipt image (already upright and flattened by normalizeImage) with its thumbnail. */
export async function storeImage(env: Env, userId: string, img: Bytes) {
  const key = await storage.put(env.files, userId, img, "jpg", "image/jpeg");
  let thumb: string | null = null;
  try { thumb = await storage.put(env.files, userId, await images.thumbnail(env.IMAGES, img), "jpg", "image/jpeg"); } catch (e) { console.warn("thumbnail", (e as Error).message); }
  return { key, thumb };
}

/** files → { ids, skipped:[{name, reason}] }. Queues each new receipt for reading. */
export async function addFiles(env: Env, user: Row, files: InFile[], { source = "upload", subject = null as string | null, splitPages = undefined as boolean | undefined } = {}) {
  const split = splitPages ?? (user.settings?.splitPages !== false);
  const ids: string[] = []; const skipped: { name: string; reason: string }[] = [];
  for (const f of files) {
    try {
      if (isPdf(f) && !/^image\//i.test(f.mime)) {
        // Uploads arrive as page images (the page turns PDFs into images first); a PDF here is
        // usually emailed. It is kept as a PDF, a page per receipt, and Claude reads it as one.
        const parts = split ? await splitPdf(f.data) : [f.data];
        if (!parts.length) throw new Error("empty PDF");
        for (let i = 0; i < parts.length; i++) {
          const key = await storage.put(env.files, user.id, parts[i]!, "pdf", "application/pdf");
          const name = split && parts.length > 1 ? `${f.name} · p${i + 1}` : f.name;
          ids.push(await insert(env, user, { key, mime: "application/pdf", name, source, subject }));
        }
      } else if (isImage(f)) {
        const img = await images.normalizeImage(env.IMAGES, f.data);
        const { key, thumb } = await storeImage(env, user.id, img);
        ids.push(await insert(env, user, { key, thumb, mime: "image/jpeg", name: f.name, source, subject }));
      } else {
        skipped.push({ name: f.name, reason: "Not a PDF or image" });
      }
    } catch (e) {
      console.warn("intake", f.name, (e as Error).message);
      skipped.push({ name: f.name, reason: isHeic(f) ? "This HEIC photo couldn't be opened. Export it as JPEG and try again." : "Couldn't be opened. Re-save it as PDF, JPEG or PNG." });
    }
  }
  if (ids.length) await env.READS.sendBatch(ids.map((id) => ({ body: { id } })));
  return { ids, skipped };
}

/** A receipt that exists only as email text (e-receipts from airlines, Uber, hotels). */
export async function addText(env: Env, user: Row, text: string, { name, subject }: { name: string; subject: string | null }) {
  const key = await storage.put(env.files, user.id, new TextEncoder().encode(text), "txt", "text/plain; charset=utf-8");
  const id = await insert(env, user, { key, mime: "text/plain", name, source: "email", subject });
  await env.READS.send({ id });
  return id;
}
