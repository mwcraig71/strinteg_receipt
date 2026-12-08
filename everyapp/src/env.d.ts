// Bindings come from everyapp.config.ts (cf workers types writes .cloudflare/types);
// these are the ones the app reads, typed here so tests and tsc agree.
interface ReceiptsEnv {
  DB: D1Database;
  files: R2Bucket;
  IMAGES: ImagesBinding;
  READS: Queue<{ id: string }>;
  INBOUND_ADDRESS?: string;
  GATEWAY_URL?: string;
  EVERYAPP_DEV?: string;
}

declare module "*?raw" {
  const text: string;
  export default text;
}
declare module "*?inline" {
  const dataUrl: string;
  export default dataUrl;
}
declare module "../../public/logic.js";
type Bytes = Bytes<ArrayBuffer>;
