// The web page's files, bundled into the Worker. css, logic.js and the logos are shared with the
// Render version in ../public; index.html and app.js are this version's (Gateway sign-in, no Clerk).
import INDEX from "../public/index.html?raw";
import APP_JS from "../public/app.js?raw";
import ICON from "../public/everyapp-icon.svg?raw";
import APP_CSS from "../../public/app.css?raw";
import LOGIC_JS from "../../public/logic.js?raw";
import LOGO from "../../public/logo.png?inline";
import LOGO_INVERT from "../../public/logo-invert.png?inline";

const fromDataUrl = (u: string) => { const b = atob(u.slice(u.indexOf(",") + 1)); const out = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i); return out; };

const FILES: Record<string, [BodyInit | (() => BodyInit), string, string]> = {
  "/": [INDEX, "text/html; charset=utf-8", "no-store"],
  "/app.js": [APP_JS, "text/javascript; charset=utf-8", "no-cache"],
  "/app.css": [APP_CSS, "text/css; charset=utf-8", "no-cache"],
  "/logic.js": [LOGIC_JS, "text/javascript; charset=utf-8", "no-cache"],
  "/logo.png": [() => fromDataUrl(LOGO), "image/png", "max-age=86400"],
  "/logo-invert.png": [() => fromDataUrl(LOGO_INVERT), "image/png", "max-age=86400"],
  "/everyapp-icon.svg": [ICON, "image/svg+xml", "max-age=86400"],
};

export function serve(path: string): Response | null {
  const f = FILES[path === "/index.html" ? "/" : path];
  if (!f) return null;
  const body = typeof f[0] === "function" ? f[0]() : f[0];
  return new Response(body, { headers: { "Content-Type": f[1], "Cache-Control": f[2] } });
}
