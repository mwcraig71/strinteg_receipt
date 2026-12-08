import { defineEveryApp } from "@every-app/sdk";

// The Strinteg Receipt Sorter behind the EveryApp Gateway. The Gateway signs
// people in (Clerk is gone) and holds the Claude key (the app never sees it).
// Receipt files live in R2, everything else in D1, and reads run on a queue.
export default defineEveryApp({
  id: "receipts",
  name: "Receipt Sorter",
  description: "Upload or email receipts; Claude reads and sorts them into Strinteg expense types for the ERP.",
  icon: "/everyapp-icon.svg",
  access: "everyone",
  publicAssets: ["/everyapp-icon.svg"],
  resources: {
    d1: ["DB"],
    // Lowercase: the deploy names the build's placeholder bucket after the binding, and
    // bucket names must be lowercase (an upper-case binding fails `cf build`).
    r2: ["files"],
    images: ["IMAGES"],
    queues: [{ name: "READS", consumer: { maxBatchSize: 1, maxConcurrency: 3, maxRetries: 4, retryDelay: 30 } }],
  },
  migrations: { engine: "d1-sql", dir: "migrations" },
  // Reading a large scan and building a package take more than the default CPU.
  limits: { cpuMs: 120000 },
  capabilities: {
    members: { access: "read", why: "Puts each person's name on their expense package." },
  },
  providers: [
    {
      id: "anthropic",
      why: "Claude reads each receipt (Sonnet), re-reads hard ones (Opus) and re-sorts expense types (Haiku). About 3 to 16 cents a receipt.",
    },
  ],
  ai: { models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"] },
  email: { inbound: true },
  features: {
    email: {
      name: "Email receipts in",
      why: "Each person gets an address to send or forward receipts to. Uploading works without it.",
      steps: [
        "Route the address to this app: pnpm everyapp email set --inbound receipts@strinteg.dev --enable-email-routing (run in the app's folder)",
        "In Cloudflare, strinteg.dev → Email → Email Routing → Settings, turn on Subaddressing so receipts+<code>@strinteg.dev reaches the app",
      ],
      settings: [
        {
          name: "INBOUND_ADDRESS",
          how: "The address routed above, e.g. receipts@strinteg.dev",
          default: "receipts@strinteg.dev",
        },
      ],
    },
  },
});
