# Receipt Sorter on EveryApp

The Receipt Sorter as an app behind the EveryApp Gateway at
`https://receipts.apps.strinteg.dev`. It replaces the Render service in `../src`
(which is left as it is until this one is in use):

- **Sign-in** is the Gateway's. Clerk is gone; each person is their Gateway account
  and sees only their own receipts. Staff need a Gateway invitation. The app is open
  to everyone in the organization (`access: "everyone"`).
- **Claude** is called through the Gateway's Anthropic provider. The key lives on the
  Gateway, never in the app. Same prompt, models and checks as before.
- **Storage**: receipts and submissions in D1, files in R2, reads on a Cloudflare
  queue (3 at a time, busy errors retried).
- **Image clean-up** (rotate, crop, trim margins, contrast) uses Cloudflare Images
  instead of sharp. The page turns PDFs and iPhone HEIC photos into images in the
  browser before upload, since the server has no PDF renderer.
- **Email-in** uses Cloudflare Email Routing instead of Postmark. Each person's
  address is `receipts+<code>@strinteg.dev`. Mail to the plain address is matched by
  sender, only when the sender's domain passes DKIM, SPF or DMARC. Emailed PDFs stay
  PDFs (a page per receipt) and Claude reads them directly; they can't be rotated or
  cropped in the viewer.
- **Package**: same ZIP (workbook, one PDF of all receipts, each receipt's file).

The expense and vendor lists (`../data`), `../public/app.css`, `../public/logic.js`
and the logos are shared with the Render version. `public/index.html` and
`public/app.js` are this version's.

## One-time setup on the Gateway (Mac mini)

```sh
cd ~/Projects/everyapp-gateway
pnpm everyapp provider add anthropic     # prompts for the Claude API key; skip if already added
```

## Deploy

```sh
cd <this folder>
pnpm install
node ~/Projects/everyapp-gateway/packages/cli/bin/everyapp.js deploy
```

### Email-in (optional)

After the first deploy, in this folder:

```sh
node ~/Projects/everyapp-gateway/packages/cli/bin/everyapp.js email set --inbound receipts@strinteg.dev --enable-email-routing
```

This turns on Cloudflare Email Routing for `strinteg.dev` (it takes over the
domain's MX records). Then in the Cloudflare dashboard, strinteg.dev → Email →
Email Routing → Settings, turn on **Subaddressing** so `receipts+<code>@` reaches
the app.

## Develop

`pnpm test` runs the tests (D1 on node:sqlite, fakes for R2, Images and the queue).
`pnpm dev` runs a local Gateway at `http://receipts.localhost:8787`. Put
`ANTHROPIC_API_KEY` in `.dev.vars` for real reads; without it reads are a canned
example. Locally, Cloudflare Images only resizes and rotates, so crop, trim and
contrast show only after a deploy.
