import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createSign } from "crypto";
import { Hono } from "hono";
import { createCfAccessVerifier, parseCfAccessConfig } from "./cf-access.js";
import { mountWebUI } from "./web.js";
import { SearchIndex } from "./search.js";

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-123";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" } as JsonWebKey;
const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;

function sign(payload: Record<string, unknown>, opts: { kid?: string; key?: typeof privateKey } = {}) {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: opts.kid ?? "k1", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const s = createSign("RSA-SHA256").update(`${header}.${body}`).sign(opts.key ?? privateKey).toString("base64url");
    return `${header}.${body}.${s}`;
}
const now = Math.floor(Date.now() / 1000);
const good = { iss: `https://${TEAM}`, aud: [AUD], exp: now + 600, iat: now, email: "Me@Example.com", sub: "u1" };

function verifier(emails: string[] = []) {
    return createCfAccessVerifier({ teamDomain: TEAM, audiences: [AUD], allowedEmails: emails, fetchKeys: async () => [jwk] });
}

test("accepts a valid Access token", async () => {
    assert.deepEqual(await verifier().verify(sign(good)), { email: "me@example.com", sub: "u1" });
});

test("rejects wrong signature, audience, issuer, expiry, kid and alg", async () => {
    const v = verifier();
    assert.equal(await v.verify(sign(good, { key: other })), null);
    assert.equal(await v.verify(sign({ ...good, aud: ["other"] })), null);
    assert.equal(await v.verify(sign({ ...good, iss: "https://evil.cloudflareaccess.com" })), null);
    assert.equal(await v.verify(sign({ ...good, exp: now - 120 })), null);
    assert.equal(await v.verify(sign(good, { kid: "nope" })), null);
    const [, body, sig] = sign(good).split(".");
    const none = Buffer.from(JSON.stringify({ alg: "none", kid: "k1" })).toString("base64url");
    assert.equal(await v.verify(`${none}.${body}.${sig}`), null);
    assert.equal(await v.verify("garbage"), null);
    assert.equal(await v.verify(undefined), null);
});

test("email allowlist", async () => {
    assert.ok(await verifier(["me@example.com"]).verify(sign(good)));
    assert.equal(await verifier(["you@example.com"]).verify(sign(good)), null);
});

test("config parsing", () => {
    assert.equal(parseCfAccessConfig({}), null);
    assert.throws(() => parseCfAccessConfig({ CF_ACCESS_AUD: "x" }));
    const cfg = parseCfAccessConfig({ CF_ACCESS_TEAM_DOMAIN: "https://t.cloudflareaccess.com/", CF_ACCESS_AUD: "a, b", CF_ACCESS_EMAILS: "A@x.se" })!;
    assert.equal(cfg.teamDomain, "t.cloudflareaccess.com");
    assert.deepEqual(cfg.audiences, ["a", "b"]);
    assert.deepEqual(cfg.allowedEmails, ["a@x.se"]);
});

test("web UI in Access mode: JWT header or cookie required, password login disabled", async () => {
    const app = new Hono();
    const vault = { listNotesWithMtime: async () => [] } as any;
    const index = new SearchIndex();
    index.state = "ready";
    mountWebUI(app, { vault, searchIndex: index, vaultName: "T", cfAccess: verifier(), baseUrl: "https://h.example", readOnly: false, writeFolders: null });
    assert.equal((await app.request("https://h.example/web/api/notes")).status, 401);
    assert.equal((await app.request("https://h.example/web/")).status, 403);
    const hdr = await app.request("https://h.example/web/api/notes", { headers: { "cf-access-jwt-assertion": sign(good) } });
    assert.equal(hdr.status, 200);
    const cookie = await app.request("https://h.example/web/api/notes", { headers: { cookie: `CF_Authorization=${sign(good)}` } });
    assert.equal(cookie.status, 200);
    const bad = await app.request("https://h.example/web/api/notes", { headers: { "cf-access-jwt-assertion": sign(good, { key: other }) } });
    assert.equal(bad.status, 401);
    const login = await app.request("https://h.example/web/login", { method: "POST", body: new URLSearchParams({ password: "" }) });
    assert.equal(login.status, 303);
    assert.equal(login.headers.get("set-cookie"), null);
    const logout = await app.request("https://h.example/web/logout", { method: "POST" });
    assert.equal(logout.headers.get("location"), "/cdn-cgi/access/logout");
});
