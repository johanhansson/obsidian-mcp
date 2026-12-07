/**
 * Cloudflare Access JWT verification for the web UI.
 *
 * When the web UI sits behind a Cloudflare Access application, every request
 * carries a signed JWT in the `Cf-Access-Jwt-Assertion` header (and the
 * `CF_Authorization` cookie). We verify it ourselves (RS256 signature against
 * the team's published keys, audience, issuer, expiry) so the origin never
 * trusts a request that did not pass through Access.
 */

import { createPublicKey, createVerify, type KeyObject } from "crypto";

export interface CfAccessConfig {
    /** e.g. "myteam.cloudflareaccess.com" (with or without https://). */
    teamDomain: string;
    /** Application Audience (AUD) tag(s) from the Access application. */
    audiences: string[];
    /** Optional allowlist of emails (lowercase). Empty = any identity Access let through. */
    allowedEmails: string[];
    /** Override for tests. */
    fetchKeys?: () => Promise<JsonWebKey[]>;
    now?: () => number;
}

export interface CfAccessIdentity {
    email?: string;
    sub?: string;
}

const KEY_TTL_MS = 60 * 60 * 1000;

function b64urlJson(part: string): any {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf-8"));
}

export function parseCfAccessConfig(env: NodeJS.ProcessEnv): CfAccessConfig | null {
    const team = env.CF_ACCESS_TEAM_DOMAIN?.trim();
    const aud = env.CF_ACCESS_AUD?.trim();
    if (!team && !aud) return null;
    if (!team || !aud) throw new Error("Set both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD to use Cloudflare Access for the web UI.");
    return {
        teamDomain: team.replace(/^https?:\/\//, "").replace(/\/+$/, ""),
        audiences: aud.split(",").map((s) => s.trim()).filter(Boolean),
        allowedEmails: (env.CF_ACCESS_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    };
}

export function createCfAccessVerifier(cfg: CfAccessConfig) {
    const issuer = `https://${cfg.teamDomain}`;
    const now = cfg.now ?? Date.now;
    const fetchKeys =
        cfg.fetchKeys ??
        (async () => {
            const res = await fetch(`${issuer}/cdn-cgi/access/certs`);
            if (!res.ok) throw new Error(`Access certs fetch failed: HTTP ${res.status}`);
            const body = (await res.json()) as { keys?: JsonWebKey[] };
            return body.keys ?? [];
        });

    let keys = new Map<string, KeyObject>();
    let fetchedAt = 0;
    let inflight: Promise<void> | null = null;

    async function refresh(force: boolean) {
        if (!force && keys.size > 0 && now() - fetchedAt < KEY_TTL_MS) return;
        // Rate-limit forced refreshes (unknown kid) to one per minute.
        if (force && now() - fetchedAt < 60_000 && keys.size > 0) return;
        if (!inflight) {
            inflight = (async () => {
                try {
                    const jwks = await fetchKeys();
                    const next = new Map<string, KeyObject>();
                    for (const jwk of jwks) {
                        const kid = (jwk as { kid?: string }).kid;
                        if (!kid || jwk.kty !== "RSA") continue;
                        next.set(kid, createPublicKey({ key: jwk as any, format: "jwk" }));
                    }
                    if (next.size > 0) {
                        keys = next;
                        fetchedAt = now();
                    }
                } finally {
                    inflight = null;
                }
            })();
        }
        await inflight;
    }

    /** Returns the identity for a valid token, or null. Never throws. */
    async function verify(token: string | undefined): Promise<CfAccessIdentity | null> {
        if (!token) return null;
        const parts = token.split(".");
        if (parts.length !== 3) return null;
        try {
            const header = b64urlJson(parts[0]);
            const payload = b64urlJson(parts[1]);
            if (header.alg !== "RS256" || typeof header.kid !== "string") return null;

            await refresh(false);
            if (!keys.has(header.kid)) await refresh(true);
            const key = keys.get(header.kid);
            if (!key) return null;

            const v = createVerify("RSA-SHA256");
            v.update(`${parts[0]}.${parts[1]}`);
            if (!v.verify(key, Buffer.from(parts[2], "base64url"))) return null;

            const t = Math.floor(now() / 1000);
            if (typeof payload.exp !== "number" || payload.exp < t - 30) return null;
            if (typeof payload.nbf === "number" && payload.nbf > t + 30) return null;
            if (payload.iss !== issuer) return null;
            const aud: string[] = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
            if (!aud.some((a) => cfg.audiences.includes(a))) return null;

            const email = typeof payload.email === "string" ? payload.email.toLowerCase() : undefined;
            if (cfg.allowedEmails.length > 0 && (!email || !cfg.allowedEmails.includes(email))) return null;
            return { email, sub: typeof payload.sub === "string" ? payload.sub : undefined };
        } catch {
            return null;
        }
    }

    return { verify, issuer };
}

export type CfAccessVerifier = ReturnType<typeof createCfAccessVerifier>;
