// Receipt files in R2, under the owner's id. Keys are made here, never taken from a client.
const safe = (s: string) => String(s).replace(/[^A-Za-z0-9_-]/g, "_");

export async function put(bucket: R2Bucket, userId: string, data: Bytes, ext: string, contentType: string): Promise<string> {
  const key = `${safe(userId)}/${crypto.randomUUID()}.${safe(ext || "bin")}`;
  await bucket.put(key, data, { httpMetadata: { contentType } });
  return key;
}
export async function get(bucket: R2Bucket, key: string): Promise<Bytes> {
  const o = await bucket.get(key);
  if (!o) throw new Error(`stored file missing: ${key}`);
  return new Uint8Array(await o.arrayBuffer());
}
export async function remove(bucket: R2Bucket, ...keys: (string | null | undefined)[]): Promise<void> {
  const k = keys.filter((x): x is string => !!x);
  if (k.length) await bucket.delete(k);
}
