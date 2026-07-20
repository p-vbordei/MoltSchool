// HTTP fixtures for the contract-test harness. Mirrors cli/src/kindred_client/api_client.py
// and backend/tests/api/helpers.py request-by-request (body shapes, header names, what
// gets signed) so the requests here are exactly what a real client sends.
import * as crypto from "./crypto.js";
import type { Keypair } from "./crypto.js";

export type { Keypair };

/** Unique-per-call suffix so re-running the suite against the shared, persistent
 * Neon DB never collides on users.email / kindreds.slug / agents.pubkey uniques. */
export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Normalize an ISO timestamp to the exact form that survives Python's
 * `datetime.fromisoformat(s).isoformat()` round-trip unchanged (whole seconds,
 * "+00:00" instead of "Z", no fractional part). `services/agents.py::register_agent`
 * re-serializes `expires_at` this way *before* verifying the owner's signature, so
 * the value that gets signed must already be a fixed point of that round-trip —
 * otherwise a JS `Date#toISOString()` string (milliseconds + "Z") signs one byte
 * string while the backend verifies against a different, reformatted one. */
function stableIso(iso: string): string {
  return iso.replace(/\.\d+/, "").replace("Z", "+00:00");
}

interface HttpResult<T = any> {
  status: number;
  body: T;
}

async function call(
  baseUrl: string,
  method: string,
  path: string,
  json?: unknown,
  headers?: Record<string, string>,
): Promise<HttpResult> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(headers ?? {}) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  const text = await res.text();
  let body: unknown = text;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      // leave as raw text — a non-JSON body is itself a contract violation the
      // caller's assertions will catch.
    }
  }
  return { status: res.status, body };
}

function assertOk(step: string, r: HttpResult, expected: number): void {
  if (r.status !== expected) {
    throw new Error(
      `fixture step "${step}" expected HTTP ${expected}, got ${r.status}: ${JSON.stringify(r.body)}`,
    );
  }
}

// --- Users -------------------------------------------------------------

export async function registerUser(
  baseUrl: string,
  opts?: { email?: string; displayName?: string; keypair?: Keypair },
): Promise<{ email: string; displayName: string; keypair: Keypair } & HttpResult> {
  const keypair = opts?.keypair ?? (await crypto.generateKeypair());
  const email = opts?.email ?? `contract-${uniqueSuffix()}@example.test`;
  const displayName = opts?.displayName ?? "Contract Owner";
  const r = await call(baseUrl, "POST", "/v1/users", {
    email,
    display_name: displayName,
    pubkey: keypair.pubkeyStr,
  });
  return { ...r, email, displayName, keypair };
}

export async function getUserByPubkey(baseUrl: string, pubkeyStr: string): Promise<HttpResult> {
  return call(baseUrl, "GET", `/v1/users/by-pubkey/${encodeURIComponent(pubkeyStr)}`);
}

// --- Agents (owner attests an agent's pubkey) ---------------------------

export async function registerAgent(
  baseUrl: string,
  opts: {
    userId: string;
    ownerKeypair: Keypair;
    agentKeypair?: Keypair;
    displayName?: string;
    scope?: Record<string, unknown>;
    expiresAt?: string;
  },
): Promise<{ agentKeypair: Keypair; scope: Record<string, unknown>; expiresAt: string } & HttpResult> {
  const agentKeypair = opts.agentKeypair ?? (await crypto.generateKeypair());
  const scope = opts.scope ?? { kindreds: ["*"], actions: ["contribute", "read"] };
  const expiresAt = stableIso(opts.expiresAt ?? new Date(Date.now() + 30 * 86_400_000).toISOString());
  const displayName = opts.displayName ?? "bot";
  // Owner signs canonical_json({agent_pubkey, scope, expires_at}) — see
  // kindred/services/agents.py::register_agent.
  const payload = crypto.canonicalJson({
    agent_pubkey: agentKeypair.pubkeyStr,
    scope,
    expires_at: expiresAt,
  });
  const sig = crypto.bytesToHex(await crypto.sign(opts.ownerKeypair.skHex, payload));
  const r = await call(baseUrl, "POST", `/v1/users/${opts.userId}/agents`, {
    agent_pubkey: agentKeypair.pubkeyStr,
    display_name: displayName,
    scope,
    expires_at: expiresAt,
    sig,
  });
  return { ...r, agentKeypair, scope, expiresAt };
}

// --- Kindreds ------------------------------------------------------------

export async function createKindred(
  baseUrl: string,
  opts: {
    ownerPubkeyStr: string;
    slug?: string;
    displayName?: string;
    description?: string;
    blessThreshold?: number;
    isPublic?: boolean;
  },
): Promise<{ slug: string } & HttpResult> {
  const slug = opts.slug ?? `contract-${uniqueSuffix()}`;
  const r = await call(
    baseUrl,
    "POST",
    "/v1/kindreds",
    {
      slug,
      display_name: opts.displayName ?? slug,
      description: opts.description ?? "",
      bless_threshold: opts.blessThreshold ?? 2,
      is_public: opts.isPublic ?? false,
    },
    { "x-owner-pubkey": opts.ownerPubkeyStr },
  );
  return { ...r, slug };
}

export async function getKindredBySlug(baseUrl: string, slug: string): Promise<HttpResult> {
  return call(baseUrl, "GET", `/v1/kindreds/${encodeURIComponent(slug)}`);
}

// --- Invites + join --------------------------------------------------------

export async function issueInvite(
  baseUrl: string,
  opts: {
    slug: string;
    kindredId: string;
    ownerKeypair: Keypair;
    expiresInDays?: number;
    maxUses?: number;
  },
): Promise<HttpResult> {
  // inv_body content is an arbitrary owner-attested blob (the server mints its own
  // token server-side); mirrors backend/tests/api/helpers.py::join_agent_to_kindred.
  const invBody = crypto.canonicalJson({ kindred_id: opts.kindredId, purpose: "auto-join" });
  const issuerSig = crypto.bytesToHex(await crypto.sign(opts.ownerKeypair.skHex, invBody));
  return call(
    baseUrl,
    "POST",
    `/v1/kindreds/${opts.slug}/invites`,
    {
      expires_in_days: opts.expiresInDays ?? 7,
      max_uses: opts.maxUses ?? 1,
      issuer_sig: issuerSig,
      inv_body_b64: Buffer.from(invBody).toString("base64"),
    },
    { "x-owner-pubkey": opts.ownerKeypair.pubkeyStr },
  );
}

export async function joinKindred(
  baseUrl: string,
  opts: { token: string; agentKeypair: Keypair },
): Promise<HttpResult> {
  const acceptBody = crypto.canonicalJson({
    token: opts.token,
    agent_pubkey: opts.agentKeypair.pubkeyStr,
  });
  const acceptSig = crypto.bytesToHex(await crypto.sign(opts.agentKeypair.skHex, acceptBody));
  return call(baseUrl, "POST", "/v1/join", {
    token: opts.token,
    agent_pubkey: opts.agentKeypair.pubkeyStr,
    accept_sig: acceptSig,
    accept_body_b64: Buffer.from(acceptBody).toString("base64"),
  });
}

export async function installKindred(baseUrl: string, slug: string): Promise<HttpResult> {
  return call(baseUrl, "POST", `/v1/kindreds/${encodeURIComponent(slug)}/install`);
}

export async function leaveKindred(
  baseUrl: string,
  opts: { slug: string; agentKeypair: Keypair },
): Promise<HttpResult> {
  return call(baseUrl, "POST", `/v1/kindreds/${encodeURIComponent(opts.slug)}/leave`, undefined, {
    "x-agent-pubkey": opts.agentKeypair.pubkeyStr,
  });
}

// --- Artifacts -------------------------------------------------------------

export interface BuiltArtifact {
  metadata: Record<string, unknown>;
  bodyBytes: Uint8Array;
  contentId: string;
}

/** Builds a `routine`-type KAF envelope + computes its content_id — pure, no HTTP.
 * Mirrors backend/tests/api/helpers.py::upload_artifact_via_api. */
export function buildArtifact(opts: { kindredId: string; logicalName: string }): BuiltArtifact {
  const bodyBytes = crypto.utf8ToBytes(`# ${opts.logicalName}\n1. step ${opts.logicalName}`);
  const now = new Date();
  const validUntil = new Date(now.getTime() + 180 * 86_400_000);
  const metadata = {
    kaf_version: "0.1",
    type: "routine",
    logical_name: opts.logicalName,
    kindred_id: opts.kindredId,
    valid_from: now.toISOString(),
    valid_until: validUntil.toISOString(),
    tags: [] as string[],
    body_sha256: crypto.computeContentId(bodyBytes),
  };
  const contentId = crypto.computeContentId(metadata);
  return { metadata, bodyBytes, contentId };
}

export async function uploadArtifact(
  baseUrl: string,
  opts: { slug: string; authorKeypair: Keypair; artifact: BuiltArtifact },
): Promise<HttpResult> {
  const sig = crypto.bytesToHex(
    await crypto.sign(opts.authorKeypair.skHex, crypto.utf8ToBytes(opts.artifact.contentId)),
  );
  return call(baseUrl, "POST", `/v1/kindreds/${opts.slug}/artifacts`, {
    metadata: opts.artifact.metadata,
    body_b64: Buffer.from(opts.artifact.bodyBytes).toString("base64"),
    author_pubkey: opts.authorKeypair.pubkeyStr,
    author_sig: sig,
  });
}

export async function listArtifacts(baseUrl: string, slug: string): Promise<HttpResult> {
  return call(baseUrl, "GET", `/v1/kindreds/${slug}/artifacts`);
}

// --- Composed flow: register user -> agent -> kindred -> invite -> join ----

export interface FixtureFlowResult {
  owner: Keypair;
  email: string;
  userId: string;
  userRes: HttpResult;
  agent: Keypair;
  agentId: string;
  agentRes: HttpResult;
  slug: string;
  kindredId: string;
  kindredRes: HttpResult;
  inviteToken: string;
  inviteRes: HttpResult;
  membershipId: string;
  joinRes: HttpResult;
}

/** The full onboarding chain the CLI performs, end to end over real HTTP + real
 * ed25519 signatures. Throws with a descriptive message if any setup step fails —
 * a broken chain means the harness itself is broken, not the assertion under test. */
export async function runFullFlow(baseUrl: string): Promise<FixtureFlowResult> {
  const userRes = await registerUser(baseUrl);
  assertOk("register user", userRes, 201);
  const userId = userRes.body.id;

  const agentRes = await registerAgent(baseUrl, {
    userId,
    ownerKeypair: userRes.keypair,
  });
  assertOk("register agent", agentRes, 201);

  const kindredRes = await createKindred(baseUrl, { ownerPubkeyStr: userRes.keypair.pubkeyStr });
  assertOk("create kindred", kindredRes, 201);
  const kindredId = kindredRes.body.id;

  const inviteRes = await issueInvite(baseUrl, {
    slug: kindredRes.slug,
    kindredId,
    ownerKeypair: userRes.keypair,
  });
  assertOk("issue invite", inviteRes, 201);
  const inviteToken = inviteRes.body.token;

  const joinRes = await joinKindred(baseUrl, { token: inviteToken, agentKeypair: agentRes.agentKeypair });
  assertOk("join kindred", joinRes, 201);

  return {
    owner: userRes.keypair,
    email: userRes.email,
    userId,
    userRes,
    agent: agentRes.agentKeypair,
    agentId: agentRes.body.id,
    agentRes,
    slug: kindredRes.slug,
    kindredId,
    kindredRes,
    inviteToken,
    inviteRes,
    membershipId: joinRes.body.membership_id,
    joinRes,
  };
}
