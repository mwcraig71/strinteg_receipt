// In-memory stand-ins for the Worker's bindings: D1 on node:sqlite, R2, Images, a queue.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const JPEG = Uint8Array.from(atob("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAA8ACgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP//Z"), (c) => c.charCodeAt(0));

class Stmt {
  constructor(private db: DatabaseSync, private sql: string, private params: unknown[] = []) {}
  bind(...p: unknown[]) { return new Stmt(this.db, this.sql, p); }
  private st() { return this.db.prepare(this.sql); }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async all() { return { results: this.st().all(...(this.params as any[])) }; }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async first() { return this.st().get(...(this.params as any[])) ?? null; }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async run() { const r = /\breturning\b/i.test(this.sql) ? { changes: this.st().all(...(this.params as any[])).length } : this.st().run(...(this.params as any[])); return { meta: { changes: Number(r.changes) } }; }
}
export function fakeD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../../migrations/0001_init.sql", import.meta.url), "utf8"));
  return {
    prepare: (sql: string) => new Stmt(db, sql),
    batch: async (stmts: Stmt[]) => { db.exec("BEGIN"); try { const out = []; for (const s of stmts) out.push(await s.run()); db.exec("COMMIT"); return out; } catch (e) { db.exec("ROLLBACK"); throw e; } },
  } as unknown as D1Database;
}

export function fakeR2(): R2Bucket & { store: Map<string, Bytes> } {
  const store = new Map<string, Bytes>();
  return {
    store,
    put: async (k: string, v: Bytes) => { store.set(k, new Uint8Array(v)); return {}; },
    get: async (k: string) => (store.has(k) ? { arrayBuffer: async () => store.get(k)!.slice().buffer } : null),
    delete: async (k: string | string[]) => { for (const x of [k].flat()) store.delete(x); },
  } as unknown as R2Bucket & { store: Map<string, Bytes> };
}

/** Records every transform; output is the input bytes unchanged (tests use a real JPEG). */
export function fakeImages(size = { width: 1000, height: 2000 }) {
  const calls: object[][] = [];
  const read = async (s: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(s).arrayBuffer());
  const transformer = (src: Promise<Bytes>, list: object[]): ImageTransformer => ({
    transform: (t: object) => transformer(src, [...list, t]),
    draw: () => transformer(src, [...list, { draw: true }]),
    output: async () => { calls.push(list); const b = await src; return { image: () => new Blob([b]).stream(), response: () => new Response(b), contentType: () => "image/jpeg" }; },
  }) as unknown as ImageTransformer;
  const images = {
    info: async () => ({ format: "image/jpeg", fileSize: 1, ...size }),
    input: (s: ReadableStream<Uint8Array>) => transformer(read(s), []),
  } as unknown as ImagesBinding;
  return { images, calls };
}

export function fakeQueue() {
  const sent: { id: string }[] = [];
  return { sent, send: async (b: { id: string }) => { sent.push(b); }, sendBatch: async (m: { body: { id: string } }[]) => { sent.push(...m.map((x) => x.body)); } } as unknown as Queue<{ id: string }> & { sent: { id: string }[] };
}

export function fakeEnv(extra: Partial<ReceiptsEnv> = {}) {
  const img = fakeImages();
  const env = { DB: fakeD1(), files: fakeR2(), IMAGES: img.images, READS: fakeQueue(), INBOUND_ADDRESS: "receipts@strinteg.dev", ...extra };
  return { env: env as ReceiptsEnv, files: env.files as ReturnType<typeof fakeR2>, queue: env.READS as ReturnType<typeof fakeQueue>, imageCalls: img.calls };
}
