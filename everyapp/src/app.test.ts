import { describe, expect, it } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import { PDFDocument } from "pdf-lib";
import type { EveryAppUser } from "@every-app/sdk/server";
import { handle, type Deps } from "./app.ts";
import { handleEmail } from "./inbound.ts";
import { handleMessage } from "./queue.ts";
import { tilePlan } from "./images.ts";
import type { Claude } from "./reader.ts";
import { fakeEnv, JPEG } from "./test/fakes.ts";

const pat = { id: "u_pat", email: "pat@strinteg.com", orgId: "o1", orgRole: "member" } as EveryAppUser;
const sam = { id: "u_sam", email: "sam@strinteg.com", orgId: "o1", orgRole: "member" } as EveryAppUser;

const READ = {
  merchant: "THE HOME DEPOT #3612", vendor: "Home Depot", date: "2026-11-03", receipt_type: "retail", subtotal: 93.81, tax: 6.8, tip: null, total: 100.61, read_quality: "good",
  lines: [
    { description: "FLAGGING TAPE", amount: 52.86, kind: "item", category: "Field Supplies (Direct)", confidence: 0.9 },
    { description: "TAPE MEASURE", amount: 40.95, kind: "item", category: "Field Supplies (Direct)", confidence: 0.9 },
    { description: "SALES TAX", amount: 6.8, kind: "tax", category: "Field Supplies (Direct)", confidence: 1 },
  ],
};

function fakeClaude(calls: Record<string, unknown>[] = [], status = 200): Claude {
  return async (body) => {
    calls.push(body as Record<string, unknown>);
    if (status !== 200) return Response.json({ error: { type: "overloaded_error", message: "busy" } }, { status });
    return Response.json({ content: [{ type: "tool_use", name: "record_receipt", input: READ }], usage: { input_tokens: 1000, output_tokens: 500 }, stop_reason: "tool_use" });
  };
}
const deps = (claude: Claude | null = fakeClaude()): Deps => ({ claude: () => claude, nameFor: async (u) => (u.id === pat.id ? "Pat Smith" : null) });
const req = (path: string, init?: RequestInit) => new Request(`https://receipts.apps.strinteg.dev${path}`, init);
const jsonReq = (path: string, method: string, body: unknown) => req(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function upload(env: ReceiptsEnv, user: EveryAppUser, n = 1) {
  const fd = new FormData();
  for (let i = 0; i < n; i++) fd.append("files", new File([JPEG], `r${i}.jpg`, { type: "image/jpeg" }));
  const r = await handle(req("/api/receipts", { method: "POST", body: fd }), env, user, deps());
  return (await r.json()) as { ids: string[]; skipped: unknown[] };
}
async function drain(env: ReceiptsEnv, queue: { sent: { id: string }[] }, claude: Claude | null = fakeClaude()) {
  while (queue.sent.length) await handleMessage(env, claude, queue.sent.shift()!.id);
}

describe("receipts app", () => {
  it("refuses pages and the API without a signed-in Gateway member", async () => {
    const { env } = fakeEnv();
    for (const p of ["/", "/app.js", "/api/me", "/api/receipts"]) expect((await handle(req(p), env, null, deps())).status).toBe(401);
    expect((await handle(req("/everyapp-icon.svg"), env, null, deps())).status).toBe(200);
  });

  it("serves the page without Clerk", async () => {
    const { env } = fakeEnv();
    const html = await (await handle(req("/"), env, pat, deps())).text();
    expect(html).toContain("/app.js");
    expect(html.toLowerCase()).not.toContain("clerk");
    expect((await handle(req("/logo-invert.png"), env, pat, deps())).headers.get("content-type")).toBe("image/png");
  });

  it("makes the person from the Gateway identity, with a personal email address", async () => {
    const { env } = fakeEnv();
    const me = (await (await handle(req("/api/me"), env, pat, deps())).json()) as { user: { email: string; name: string }; inboundAddress: string };
    expect(me.user).toEqual({ email: "pat@strinteg.com", name: "Pat Smith" });
    expect(me.inboundAddress).toMatch(/^receipts\+[0-9a-f]{10}@strinteg\.dev$/);
    const { env: withGateway } = fakeEnv({ GATEWAY_URL: "https://apps.strinteg.dev/" });
    const me2 = (await (await handle(req("/api/me"), withGateway, pat, deps())).json()) as { gatewayUrl: string };
    expect(me2.gatewayUrl).toBe("https://apps.strinteg.dev");
  });

  it("uploads, queues and reads a receipt through Claude", async () => {
    const { env, queue, files } = fakeEnv();
    const { ids } = await upload(env, pat);
    expect(ids).toHaveLength(1);
    expect(queue.sent).toEqual([{ id: ids[0] }]);
    expect(files.store.size).toBe(2); // the image and its thumbnail
    const calls: Record<string, unknown>[] = [];
    await drain(env, queue, fakeClaude(calls));
    expect(calls[0]!.model).toBe("claude-sonnet-5-5");
    const content = (calls[0]!.messages as { content: { type: string }[] }[])[0]!.content;
    expect(content.filter((c) => c.type === "image").length).toBeGreaterThan(1); // overview + strips for a tall scan
    const r = (await (await handle(req(`/api/receipts/${ids[0]}`), env, pat, deps())).json()) as { status: string; total: number; date: string; cost: number };
    expect(r).toMatchObject({ status: "read", total: 100.61, date: "2026-11-03" });
    expect(r.cost).toBeCloseTo(0.007, 4);
  });

  it("retries a busy Claude, then gives up with a plain error", async () => {
    const { env, queue } = fakeEnv();
    const { ids } = await upload(env, pat);
    queue.sent.length = 0;
    const busy = fakeClaude([], 529);
    for (let i = 1; i <= 3; i++) expect(await handleMessage(env, busy, ids[0]!)).toBe(30 * i);
    expect(await handleMessage(env, busy, ids[0]!)).toBeNull();
    const r = (await (await handle(req(`/api/receipts/${ids[0]}`), env, pat, deps())).json()) as { status: string; error: string };
    expect(r.status).toBe("error");
    expect(r.error).toContain("Claude was busy");
  });

  it("keeps each person's receipts to themselves", async () => {
    const { env } = fakeEnv();
    const { ids } = await upload(env, pat);
    expect((await handle(req(`/api/receipts/${ids[0]}`), env, sam, deps())).status).toBe(404);
    expect((await handle(req(`/api/receipts/${ids[0]}/image`), env, sam, deps())).status).toBe(404);
    expect((await handle(jsonReq(`/api/receipts/${ids[0]}`, "PATCH", { project: "x" }), env, sam, deps())).status).toBe(404);
    const del = (await (await handle(jsonReq("/api/receipts/delete", "POST", { ids }), env, sam, deps())).json()) as { deleted: string[] };
    expect(del.deleted).toEqual([]);
    expect(await (await handle(req("/api/receipts"), env, sam, deps())).json()).toEqual([]);
  });

  it("submits checked receipts, locks them and builds the package", async () => {
    const { env, queue } = fakeEnv();
    const { ids } = await upload(env, pat, 2);
    await drain(env, queue);
    for (const id of ids) await handle(jsonReq(`/api/receipts/${id}`, "PATCH", { status: "checked" }), env, pat, deps());
    const period = (await (await handle(req("/api/period?from=2026-11-01&to=2026-11-30"), env, pat, deps())).json()) as { ready: number; readyTotal: number };
    expect(period).toMatchObject({ ready: 2, readyTotal: 201.22 });
    const sub = (await (await handle(jsonReq("/api/submissions", "POST", { from: "2026-11-01", to: "2026-11-30" }), env, pat, deps())).json()) as { id: string; receipt_count: number };
    expect(sub.receipt_count).toBe(2);
    expect((await handle(req(`/api/receipts/${ids[0]}`, { method: "DELETE" }), env, pat, deps())).status).toBe(409);

    const pkg = await handle(req(`/api/submissions/${sub.id}/package`), env, pat, deps());
    expect(pkg.headers.get("content-disposition")).toContain("Receipts_Pat-Smith_2026-11-01_to_2026-11-30.zip");
    const zip = unzipSync(new Uint8Array(await pkg.arrayBuffer()));
    const names = Object.keys(zip).sort();
    expect(names).toEqual([
      "Receipts_Pat-Smith_2026-11-01_to_2026-11-30.xlsx",
      "Receipts_Pat-Smith_2026-11-01_to_2026-11-30_all-receipts.pdf",
      "receipts/01_2026-11-03_Home-Depot_100.61.jpg",
      "receipts/02_2026-11-03_Home-Depot_100.61.jpg",
    ]);
    const pdf = await PDFDocument.load(zip["Receipts_Pat-Smith_2026-11-01_to_2026-11-30_all-receipts.pdf"]!);
    expect(pdf.getPageCount()).toBe(2);
    const sheet = strFromU8(unzipSync(zip["Receipts_Pat-Smith_2026-11-01_to_2026-11-30.xlsx"]!)["xl/sharedStrings.xml"]!);
    expect(sheet).toContain("Field Supplies (Direct)");

    expect((await handle(req(`/api/submissions/${sub.id}/package`), env, sam, deps())).status).toBe(404);
    await handle(req(`/api/submissions/${sub.id}/withdraw`, { method: "POST" }), env, pat, deps());
    expect((await handle(req(`/api/receipts/${ids[0]}`, { method: "DELETE" }), env, pat, deps())).status).toBe(200);
  });

  it("takes emailed attachments at a personal address, PDFs a page per receipt", async () => {
    const { env, queue } = fakeEnv();
    const me = (await (await handle(req("/api/me"), env, pat, deps())).json()) as { inboundAddress: string };
    const doc = await PDFDocument.create(); doc.addPage(); doc.addPage();
    const pdfB64 = btoa(String.fromCharCode(...(await doc.save())));
    const raw = [
      "From: Someone <someone@gmail.com>", `To: ${me.inboundAddress}`, "Subject: Hotel folio", "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: text/plain", "", "See attached.", "--b",
      'Content-Type: application/pdf; name="folio.pdf"', 'Content-Disposition: attachment; filename="folio.pdf"', "Content-Transfer-Encoding: base64", "", pdfB64, "--b--", "",
    ].join("\r\n");
    const outcome = await handleEmail(env, { from: "someone@gmail.com", to: me.inboundAddress, raw });
    expect(outcome).toBe("2 receipts added");
    const calls: Record<string, unknown>[] = [];
    await drain(env, queue, fakeClaude(calls));
    expect(calls).toHaveLength(2);
    const content = (calls[0]!.messages as { content: { type: string }[] }[])[0]!.content;
    expect(content[0]!.type).toBe("document");
    const list = (await (await handle(req("/api/receipts"), env, pat, deps())).json()) as { name: string; mime: string; source: string }[];
    expect(list.map((r) => r.name).sort()).toEqual(["folio.pdf · p1", "folio.pdf · p2"]);
    expect(list[0]).toMatchObject({ mime: "application/pdf", source: "email" });
  });

  it("matches the plain address by sender only when the sender's domain vouches for it", async () => {
    const { env } = fakeEnv();
    await handle(req("/api/me"), env, pat, deps());
    const mail = (auth: string) => [
      ...(auth ? [`Authentication-Results: mx.cloudflare.net; ${auth}`] : []),
      "From: Pat <pat@strinteg.com>", "To: receipts@strinteg.dev", "Subject: Your Uber receipt", "Content-Type: text/plain", "", "Total $23.45 charged to Visa",
    ].join("\r\n");
    expect(await handleEmail(env, { from: "pat@strinteg.com", to: "receipts@strinteg.dev", raw: mail("") })).toMatch(/couldn't be verified/);
    expect(await handleEmail(env, { from: "pat@strinteg.com", to: "receipts@strinteg.dev", raw: mail("dkim=pass header.d=strinteg.com; spf=pass") })).toBe("Receipt added from email text");
    expect(await handleEmail(env, { from: "x@evil.test", to: "receipts@strinteg.dev", raw: mail("dkim=pass").replace("pat@strinteg.com", "x@evil.test") })).toBe("Sender not recognized");
    const log = (await (await handle(req("/api/inbound-log"), env, pat, deps())).json()) as { outcome: string }[];
    expect(log.map((l) => l.outcome)).toContain("Receipt added from email text");
  });

  it("plans strips like the Render version", () => {
    expect(tilePlan(800, 1000).single).toBe(true);
    const p = tilePlan(1700, 5500);
    expect(p.single).toBe(false);
    expect(p.tiles.length).toBeGreaterThan(1);
    expect(p.tiles.at(-1)![1]).toBe(5500);
  });
});
