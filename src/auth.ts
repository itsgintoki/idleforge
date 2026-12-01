import { createHash, createHmac, createSecretKey, randomBytes, randomUUID, timingSafeEqual, type KeyObject } from "node:crypto";
import { argon2id, hash, verify } from "argon2";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Router, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { players, playerResources, refreshTokens, type PlayerRole, type PublicPlayer } from "./db/schema.js";
import { isUuid, type Database } from "./infra.js";

export const accessTokenLifetimeSeconds = 15 * 60;
export const tokenIssuer = "idleforge";
export const tokenAudience = "idleforge-api";
export const refreshTokenLifetimeSeconds = 30 * 24 * 60 * 60;
export type AccessTokenClaims = { sub: string; role: PlayerRole; iat: number; exp: number; iss: typeof tokenIssuer; aud: typeof tokenAudience };
export type VerifyAccessToken = (token: string) => AccessTokenClaims | null;
declare module "express-serve-static-core" { interface Request { auth?: AccessTokenClaims; } }

const jwtHeaderB64 = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url");
let cachedSecret = "", cachedKey: KeyObject | undefined;
const hmacKey = (secret: string): KeyObject => secret === cachedSecret && cachedKey ? cachedKey : (cachedSecret = secret, cachedKey = createSecretKey(Buffer.from(secret)));

export function issueAccessToken(player: Pick<PublicPlayer, "id" | "role">, secret: string): string {
  const iat = Math.floor(Date.now() / 1000);
  const input = `${jwtHeaderB64}.${Buffer.from(JSON.stringify({ role: player.role, iat, exp: iat + accessTokenLifetimeSeconds, aud: tokenAudience, iss: tokenIssuer, sub: player.id })).toString("base64url")}`;
  return `${input}.${createHmac("sha256", hmacKey(secret)).update(input).digest("base64url")}`;
}

export function verifyAccessToken(token: string, secret: string): AccessTokenClaims | null {
  if (!secret || typeof token !== "string") return null;
  const d1 = token.indexOf("."), d2 = d1 > 0 ? token.indexOf(".", d1 + 1) : -1;
  if (d2 <= d1 + 1 || d2 + 1 >= token.length || token.indexOf(".", d2 + 1) !== -1) return null;
  const hPart = token.slice(0, d1);
  if (hPart !== jwtHeaderB64) {
    try { const h = JSON.parse(Buffer.from(hPart, "base64url").toString("utf8")) as { alg?: unknown }; if (!h || typeof h !== "object" || h.alg !== "HS256") return null; }
    catch { return null; }
  }
  const sigPart = token.slice(d2 + 1);
  if (sigPart.length !== 43) return null;
  const sigBuf = Buffer.from(sigPart, "base64url");
  const expected = createHmac("sha256", hmacKey(secret)).update(token.slice(0, d2)).digest();
  if (sigBuf.length !== expected.length || !timingSafeEqual(sigBuf, expected)) return null;
  let p: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(token.slice(d1 + 1, d2), "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    p = parsed as Record<string, unknown>;
  } catch { return null; }
  const { sub, role, iat, exp, iss, aud, nbf } = p;
  if (iss !== tokenIssuer || aud !== tokenAudience || (role !== "player" && role !== "admin") || typeof sub !== "string" || !isUuid(sub)) return null;
  if (typeof iat !== "number" || !Number.isInteger(iat) || iat < 0 || typeof exp !== "number" || !Number.isInteger(exp) || exp <= 0) return null;
  const now = Math.floor(Date.now() / 1000);
  if (now >= exp || now - iat > accessTokenLifetimeSeconds || (nbf !== undefined && (typeof nbf !== "number" || now < nbf))) return null;
  return { sub, role, iat, exp, iss, aud };
}

export function createAuthentication(verifyToken: VerifyAccessToken): RequestHandler {
  return (req, res, next) => {
    const auth = req.get("authorization");
    if (auth && auth.length > 7 && auth.slice(0, 7).toLowerCase() === "bearer ") {
      const token = auth.slice(7);
      if (!/\s/.test(token)) { const claims = verifyToken(token); if (claims) { req.auth = claims; return next(); } }
    }
    res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "unauthorized" });
  };
}

const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const signupSchema = z.strictObject({ email: emailSchema, password: z.string().min(12).max(128) });
export const loginSchema = z.strictObject({ email: emailSchema, password: z.string().min(1).max(128) });
export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type SignupResult = { ok: true; player: PublicPlayer } | { ok: false; reason: "email_taken" };
export type LoginResult = { ok: true; player: PublicPlayer } | { ok: false; reason: "invalid_credentials" };
export type RotateRefreshResult = { ok: true; player: PublicPlayer; refreshToken: string; expiresIn: number } | { ok: false; reason: "invalid_refresh_token" };

const dummyHash = "$argon2id$v=19$m=65536,p=4,t=3$NSza1gzBBLGlqWnJo57w7g$FH5lx9pQwiBRvcw25716w/kQYrX9JO75f9wd9p7twe4";
const publicCols = { id: players.id, email: players.email, role: players.role, createdAt: players.createdAt };
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const generateToken = () => randomBytes(32).toString("base64url");
const revokeFamily = (tx: Database, familyId: string) =>
  tx.update(refreshTokens).set({ revokedAt: sql`clock_timestamp()` }).where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));

export async function signup(db: Database, input: SignupInput): Promise<SignupResult> {
  const passwordHash = await hash(input.password, { type: argon2id });
  return db.transaction(async (tx): Promise<SignupResult> => {
    const [player] = await tx.insert(players).values({ email: input.email, passwordHash, role: "player" }).onConflictDoNothing({ target: players.email }).returning(publicCols);
    if (!player) return { ok: false, reason: "email_taken" };
    await tx.insert(playerResources).values({ playerId: player.id });
    return { ok: true, player };
  });
}

export async function login(db: Database, input: LoginInput): Promise<LoginResult> {
  const [player] = await db.select().from(players).where(eq(players.email, input.email)).limit(1);
  if (!(await verify(player?.passwordHash ?? dummyHash, input.password)) || !player) return { ok: false, reason: "invalid_credentials" };
  return { ok: true, player: { id: player.id, email: player.email, role: player.role, createdAt: player.createdAt } };
}

export async function issueRefreshToken(db: Database, playerId: string, ttlSeconds = refreshTokenLifetimeSeconds) {
  const refreshToken = generateToken(), familyId = randomUUID(), expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  await db.insert(refreshTokens).values({ playerId, familyId, tokenHash: hashToken(refreshToken), expiresAt });
  return { refreshToken, familyId, expiresAt };
}

export async function rotateRefreshToken(db: Database, token: string, ttlSeconds = refreshTokenLifetimeSeconds): Promise<RotateRefreshResult> {
  const tokenHash = hashToken(token);
  return db.transaction(async (tx): Promise<RotateRefreshResult> => {
    const [row] = await tx.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, tokenHash)).for("update");
    if (!row) return { ok: false, reason: "invalid_refresh_token" };
    if (row.revokedAt !== null) { await revokeFamily(tx, row.familyId); return { ok: false, reason: "invalid_refresh_token" }; }
    if (row.expiresAt.getTime() <= Date.now()) return { ok: false, reason: "invalid_refresh_token" };
    const [player] = await tx.select(publicCols).from(players).where(eq(players.id, row.playerId));
    if (!player) return { ok: false, reason: "invalid_refresh_token" };
    const refreshToken = generateToken();
    const [rep] = await tx.insert(refreshTokens).values({ playerId: row.playerId, familyId: row.familyId, tokenHash: hashToken(refreshToken), expiresAt: new Date(Date.now() + ttlSeconds * 1000) }).returning({ id: refreshTokens.id });
    await tx.update(refreshTokens).set({ revokedAt: sql`clock_timestamp()`, replacedBy: rep?.id ?? null }).where(eq(refreshTokens.id, row.id));
    return { ok: true, player, refreshToken, expiresIn: ttlSeconds };
  });
}

export async function revokeRefreshToken(db: Database, token: string): Promise<void> {
  const [row] = await db.select({ familyId: refreshTokens.familyId }).from(refreshTokens).where(eq(refreshTokens.tokenHash, hashToken(token)));
  if (row) await revokeFamily(db, row.familyId);
}

export type AuthDependencies = {
  signup: (input: SignupInput) => Promise<SignupResult>;
  login: (input: LoginInput) => Promise<LoginResult>;
  issueAccessToken: (player: PublicPlayer) => string;
  issueRefreshToken: (playerId: string) => Promise<{ refreshToken: string; expiresIn: number }>;
  rotateRefreshToken: (token: string) => Promise<RotateRefreshResult>;
  revokeRefreshToken: (token: string) => Promise<void>;
};
const refreshRequestSchema = z.strictObject({ refreshToken: z.string().min(1).max(512) });

export function createAuthRouter(deps: AuthDependencies) {
  const router = Router();
  const replyTokens = (res: Response, player: PublicPlayer, refreshToken: string, refreshExpiresIn: number) =>
    res.set("Cache-Control", "no-store").status(200).json({ accessToken: deps.issueAccessToken(player), refreshToken, tokenType: "Bearer", expiresIn: accessTokenLifetimeSeconds, refreshExpiresIn, player });

  router.post("/signup", async (req, res) => {
    const p = signupSchema.safeParse(req.body);
    if (!p.success) return void res.status(400).json({ error: "invalid_input" });
    const r = await deps.signup(p.data);
    res.status(r.ok ? 201 : 409).json(r.ok ? { player: r.player } : { error: r.reason });
  });
  router.post("/login", async (req, res) => {
    const p = loginSchema.safeParse(req.body);
    if (!p.success) return void res.status(400).json({ error: "invalid_input" });
    const r = await deps.login(p.data);
    if (!r.ok) return void res.status(401).json({ error: r.reason });
    const ref = await deps.issueRefreshToken(r.player.id);
    replyTokens(res, r.player, ref.refreshToken, ref.expiresIn);
  });
  router.post("/refresh", async (req, res) => {
    const p = refreshRequestSchema.safeParse(req.body);
    if (!p.success) return void res.status(400).json({ error: "invalid_input" });
    const r = await deps.rotateRefreshToken(p.data.refreshToken);
    if (!r.ok) return void res.status(401).json({ error: r.reason });
    replyTokens(res, r.player, r.refreshToken, r.expiresIn);
  });
  router.post("/logout", async (req, res) => {
    const p = refreshRequestSchema.safeParse(req.body);
    if (!p.success) return void res.status(400).json({ error: "invalid_input" });
    await deps.revokeRefreshToken(p.data.refreshToken);
    res.status(204).end();
  });
  return router;
}
