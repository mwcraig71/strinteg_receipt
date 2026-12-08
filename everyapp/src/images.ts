// Receipt image clean-up with Cloudflare Images (the IMAGES binding), replacing sharp, pdftoppm
// and heif-convert from the Render version. PDFs and HEIC photos are turned into images by the
// web page before upload; emailed PDFs are kept as PDFs and read by Claude directly.

export const MP = 1.15e6; // Claude scales any image above ~1.15 megapixels down to that size
const MAX_STRIPS = 7;
export const MAX_SIDE = 4200;

export interface Edits { rot?: number; crop?: { x: number; y: number; w: number; h: number } | null; trim?: boolean; enhance?: boolean; boost?: boolean }
export interface Prepared { data: Bytes; width: number; height: number }
export interface Plan { single: boolean; s: number; tiles: [number, number][] }

const stream = (b: Bytes) => new Blob([b]).stream();
const bytes = async (s: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(s).arrayBuffer());
const rot90 = (r: unknown) => ((((Number(r) || 0) % 360) + 360) % 360) as 0 | 90 | 180 | 270;

async function out(t: ImageTransformer, format: "image/jpeg" | "image/png", quality = 90): Promise<Bytes> {
  const res = await t.output({ format, quality });
  return bytes(res.image());
}

export async function info(images: ImagesBinding, data: Bytes): Promise<{ width: number; height: number }> {
  const i = await images.info(stream(data));
  if (!("width" in i)) throw new Error("unsupported image");
  return { width: i.width, height: i.height };
}

/** Upright (EXIF), flattened on white, capped in size, stored as JPEG. */
export async function normalizeImage(images: ImagesBinding, data: Bytes): Promise<Bytes> {
  const t = images.input(stream(data)).transform({ width: MAX_SIDE, height: MAX_SIDE, fit: "scale-down", background: "#ffffff" });
  return out(t, "image/jpeg", 92);
}

/** Stack two receipt images vertically (a two-part receipt or a multi-page folio). */
export async function stack(images: ImagesBinding, a: Bytes, b: Bytes): Promise<Bytes> {
  const [ia, ib] = await Promise.all([info(images, a), info(images, b)]);
  const W = Math.min(ia.width, ib.width);
  const ha = Math.round((ia.height * W) / ia.width);
  const hb = Math.round((ib.height * W) / ib.width);
  const top = images.input(stream(a)).transform({ width: W, fit: "scale-down" });
  const canvas = images.input(stream(await out(top, "image/png")))
    .transform({ width: W, height: ha + hb, fit: "pad", gravity: "top", background: "#ffffff" })
    .draw(images.input(stream(b)).transform({ width: W, fit: "scale-down" }), { top: ha, left: 0 });
  return normalizeImage(images, await out(canvas, "image/png"));
}

/** Apply the person's edits plus clean-up. Returns a PNG and its size. */
export async function prepare(images: ImagesBinding, data: Bytes, edits: Edits = {}): Promise<Prepared> {
  const src = await info(images, data);
  const rot = rot90(edits.rot);
  let W = rot % 180 ? src.height : src.width;
  let H = rot % 180 ? src.width : src.height;
  let t = images.input(stream(data));
  if (rot) t = t.transform({ rotate: rot, background: "#ffffff" });
  const c = edits.crop;
  if (c && c.w > 0.02 && c.h > 0.02) {
    const left = Math.max(0, Math.round(c.x * W)); const top = Math.max(0, Math.round(c.y * H));
    const width = Math.min(W - left, Math.round(c.w * W)); const height = Math.min(H - top, Math.round(c.h * H));
    t = t.transform({ trim: { left, top, width, height } });
    W = width; H = height;
  }
  if (edits.trim !== false) {
    // Trim near-white margins, keeping a small white border (sharp's trim + extend before).
    const keep = Math.round(Math.min(W, H) * 0.015);
    t = t.transform({ trim: { border: { color: "#ffffff", tolerance: 28, keep } } });
  }
  if (edits.enhance !== false) {
    // Grey, stretched contrast and darker mid-tones so faded thermal print turns dark and paper white.
    const boost = !!edits.boost;
    t = t.transform({ saturation: 0, contrast: boost ? 1.9 : 1.35, gamma: boost ? 0.6 : 0.85 });
  }
  const png = await out(t, "image/png");
  const size = await info(images, png);
  return { data: png, width: size.width, height: size.height };
}

/** How the prepared image is sent: one image if small, otherwise an overview plus overlapping full-resolution strips. */
export function tilePlan(W: number, H: number, maxStrips = MAX_STRIPS): Plan {
  const single: Plan = { single: true, s: Math.min(1, Math.sqrt(MP / (W * H))), tiles: [[0, H]] };
  if (W * H <= MP * 1.3) return single;
  let s = Math.min(1, 1400 / W); let n = 1; let thSrc = H;
  for (let k = 0; k < 12; k++) {
    const w = W * s; const h = H * s; const th = MP / w; const ov = th * 0.12;
    n = Math.max(1, Math.ceil((h - ov) / (th - ov))); thSrc = Math.min(H, th / s);
    if (n <= maxStrips) break; s *= 0.85;
  }
  if (n <= 1) return single;
  const step = (H - thSrc) / (n - 1); const tiles: [number, number][] = [];
  for (let i = 0; i < n; i++) { const y = Math.round(i * step); tiles.push([y, Math.min(H, Math.round(y + thSrc))]); }
  return { single: false, s, tiles };
}

async function jpeg(images: ImagesBinding, data: Bytes, width: number, height: number, crop?: { top: number; height: number; width: number }) {
  let t = images.input(stream(data));
  if (crop) t = t.transform({ trim: { left: 0, top: crop.top, width: crop.width, height: crop.height } });
  t = t.transform({ width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)), fit: "squeeze" });
  return out(t, "image/jpeg", 90);
}

const b64 = (u: Bytes) => {
  let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};

/** Images to send to Claude for a prepared receipt, base64 JPEGs. */
export async function buildImages(images: ImagesBinding, prep: Prepared): Promise<{ plan: Plan; images: string[] }> {
  const plan = tilePlan(prep.width, prep.height);
  const blobs: Bytes[] = [];
  if (plan.single) {
    blobs.push(await jpeg(images, prep.data, prep.width * plan.s, prep.height * plan.s));
  } else {
    const so = Math.sqrt(MP / (prep.width * prep.height));
    blobs.push(await jpeg(images, prep.data, prep.width * so, prep.height * so));
    for (const [y0, y1] of plan.tiles) {
      blobs.push(await jpeg(images, prep.data, prep.width * plan.s, (y1 - y0) * plan.s, { top: y0, height: y1 - y0, width: prep.width }));
    }
  }
  return { plan, images: blobs.map(b64) };
}

/** Preview for the web page: prepared image (or the rotated original, for cropping), at most 1600 px wide. */
export async function preview(images: ImagesBinding, data: Bytes, edits: Edits, raw: boolean): Promise<{ data: Bytes; plan: (Plan & { width: number; height: number }) | null }> {
  if (raw) {
    let t = images.input(stream(data));
    const rot = rot90(edits.rot);
    if (rot) t = t.transform({ rotate: rot, background: "#ffffff" });
    t = t.transform({ width: 1600, height: 4000, fit: "scale-down" });
    return { data: await out(t, "image/jpeg", 85), plan: null };
  }
  const prep = await prepare(images, data, edits);
  const plan = tilePlan(prep.width, prep.height);
  const t = images.input(stream(prep.data)).transform({ width: 1600, height: 6000, fit: "scale-down" });
  return { data: await out(t, "image/jpeg", 85), plan: { ...plan, width: prep.width, height: prep.height } };
}

/** The receipt as it goes into the package: edits applied, no contrast change, at most 1800 px wide. */
export async function packageJpeg(images: ImagesBinding, data: Bytes, edits: Edits): Promise<Bytes> {
  const prep = await prepare(images, data, { ...edits, enhance: false, boost: false });
  const t = images.input(stream(prep.data)).transform({ width: 1800, height: 6000, fit: "scale-down" });
  return out(t, "image/jpeg", 82);
}

export async function thumbnail(images: ImagesBinding, data: Bytes): Promise<Bytes> {
  const t = images.input(stream(data)).transform({ width: 120, height: 150, fit: "cover", gravity: "top" });
  return out(t, "image/jpeg", 70);
}
