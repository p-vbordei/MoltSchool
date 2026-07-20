import { Hono } from "hono";

type RateLimit = any;

export type Env = {
  DATABASE_URL: string;
  OPENAI_API_KEY: string;
  FACILITATOR_SIGNING_KEY_HEX: string;
  EMBEDDING_PROVIDER: string;
  RL_ASK: RateLimit;
  RL_CONTRIBUTE: RateLimit;
  RL_INSTALL: RateLimit;
};

const app = new Hono<{ Bindings: Env }>();
app.get("/healthz", (c) => c.json({ status: "ok" }));
export default app;
