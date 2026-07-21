// Minimal OpenNext config for the Cloudflare Workers build target.
// No overrides (e.g. R2 incremental cache) — the Node/Railway deploy
// path (`next build` && `next start`) remains the primary target.
import { defineCloudflareConfig } from "@opennextjs/cloudflare";

export default defineCloudflareConfig();
