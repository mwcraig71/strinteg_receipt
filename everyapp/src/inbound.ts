// Receipts emailed to the app through Cloudflare Email Routing (replaces the Postmark webhook).
// Each person has an address like receipts+<their code>@strinteg.dev. Mail sent to the plain
// address is matched to a person by the sender's email, when the sender's domain vouches for it.
import PostalMime, { type Address } from "postal-mime";
import * as db from "./db.ts";
import * as intake from "./intake.ts";
import type { Row } from "./lists.ts";

type Env = Pick<ReceiptsEnv, "DB" | "FILES" | "IMAGES" | "READS" | "INBOUND_ADDRESS">;
export interface InboundMessage { from: string; to: string; raw: ReadableStream<Uint8Array> | Bytes | string }

export function htmlToText(html: string | undefined) {
  return String(html || "").replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<\/t[dh]>/gi, "\t").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*/g, "\n").trim();
}

export function addressFor(env: Pick<ReceiptsEnv, "INBOUND_ADDRESS">, user: Row) {
  const plain = (env.INBOUND_ADDRESS || "").trim();
  if (!plain.includes("@")) return "";
  const [local, domain] = plain.split("@");
  return `${local}+${user.inbound_token}@${domain}`;
}

const flat = (list: Address[] | undefined) => (list || []).flatMap((a) => (a.group ? a.group : [a])).map((m) => (m.address || "").toLowerCase());
const tokenOf = (addr: string) => { const m = addr.toLowerCase().match(/^[^@+]+\+([a-z0-9]+)@/); return m ? m[1]! : null; };

/** The sender's own domain passed DKIM, SPF or DMARC, per the receiving server's Authentication-Results. */
function senderVouched(email: { headers: { key: string; value: string }[] }) {
  return email.headers.filter((h) => h.key === "authentication-results" || h.key === "arc-authentication-results")
    .some((h) => /\b(dmarc|dkim|spf)=pass\b/i.test(h.value));
}

async function findUser(env: Env, envelopeTo: string, email: Awaited<ReturnType<PostalMime["parse"]>>, sender: string): Promise<{ user: Row | null; why?: string }> {
  const tokens = [envelopeTo, ...flat(email.to), ...flat(email.cc)].map(tokenOf).filter(Boolean) as string[];
  for (const t of tokens) { const u = await db.one(env.DB, "SELECT * FROM users WHERE inbound_token=?", t); if (u) return { user: u }; }
  if (!sender) return { user: null };
  const u = await db.one(env.DB, "SELECT * FROM users WHERE lower(email)=?", sender);
  if (u && !senderVouched(email)) return { user: null, why: "Sender couldn't be verified; send to your personal address instead" };
  return { user: u };
}

export async function handleEmail(env: Env, message: InboundMessage): Promise<string> {
  const email = await PostalMime.parse(message.raw as never);
  const sender = ((email.from && !email.from.group ? email.from.address : "") || message.from || "").toLowerCase().trim();
  const subject = email.subject || "";
  const log = async (user: Row | null, outcome: string, ids: string[] = []) => {
    console.log(`inbound from=${sender} to=${message.to} user=${user?.email || "none"} attachments=${email.attachments.length} outcome="${outcome}"`);
    await db.run(env.DB, "INSERT INTO inbound_log (id, user_id, sender, subject, outcome, receipt_ids) VALUES (?,?,?,?,?,?)", db.uuid(), user?.id || null, sender, subject, outcome, ids);
    return outcome;
  };
  const { user, why } = await findUser(env, message.to, email, sender);
  if (!user) return log(null, why || "Sender not recognized");
  const atts = email.attachments.filter((a) => {
    const f = { name: a.filename || "attachment", mime: a.mimeType || "" };
    if (!intake.isPdf(f) && !intake.isImage(f)) return false;
    // skip logos and signature images embedded in the email body
    const size = typeof a.content === "string" ? a.content.length : a.content.byteLength;
    if (a.contentId && size < 25000 && !intake.isPdf(f)) return false;
    return true;
  });
  if (atts.length) {
    const files = atts.map((a) => ({ name: a.filename || "attachment", mime: a.mimeType || "", data: typeof a.content === "string" ? new TextEncoder().encode(a.content) : new Uint8Array(a.content) }));
    const { ids, skipped } = await intake.addFiles(env, user, files, { source: "email", subject });
    return log(user, ids.length ? `${ids.length} receipt${ids.length > 1 ? "s" : ""} added${skipped.length ? `, ${skipped.length} skipped` : ""}` : "Attachments could not be opened", ids);
  }
  const text = (email.text && email.text.trim()) || htmlToText(email.html);
  if (text && /\$\s?\d|\d+\.\d{2}\b/.test(text)) {
    const id = await intake.addText(env, user, `From: ${sender}\nSubject: ${subject}\nDate: ${email.date || ""}\n\n${text}`, { name: subject || "Emailed receipt", subject });
    return log(user, "Receipt added from email text", [id]);
  }
  return log(user, "No receipt found (no attachment or amounts)");
}
