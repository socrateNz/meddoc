import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { SignJWT, jwtVerify } from "jose";

const ACCESS = "secret-acces-pour-les-tests-du-middleware";
const REFRESH = "secret-refresh-pour-les-tests-du-middleware";
const key = (secret: string) => new TextEncoder().encode(secret);
const session = { userId: "u1", email: "caisse@example.test", role: "CASHIER", organizationId: "c1", organizationType: "CLINIC" };

// `expiresIn` en secondes ; négatif : jeton déjà expiré.
const sign = (secret: string, expiresIn: number) =>
  new SignJWT(session)
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(Math.floor(Date.now() / 1000) + expiresIn)
    .sign(key(secret));

async function run(cookies: Record<string, string>, { action = true, path = "/dashboard/clinics/c1/caisse" } = {}) {
  const { middleware } = await import("./middleware");
  const cookie = Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; ");
  return middleware(
    new NextRequest(`https://meddoc.test${path}`, {
      method: action ? "POST" : "GET",
      headers: { cookie, ...(action ? { "next-action": "abc123" } : {}) },
    })
  );
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("JWT_SECRET", ACCESS);
  vi.stubEnv("JWT_REFRESH_SECRET", REFRESH);
});

describe("middleware — cookie qui survit à son JWT", () => {
  it("action serveur, jeton expiré et refreshToken valide : renouvelle le jeton au lieu de répondre 401", async () => {
    const expired = await sign(ACCESS, -1);
    const res = await run({ token: expired, refreshToken: await sign(REFRESH, 3600) });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
    const renewed = res.cookies.get("token")?.value;
    expect(renewed).toBeTruthy();
    expect((await jwtVerify(renewed!, key(ACCESS))).payload).toMatchObject(session);
    // L'action lit le cookie de la REQUÊTE (getCurrentUser) : il doit porter le nouveau jeton.
    const forwarded = res.headers.get("x-middleware-request-cookie");
    expect(forwarded).toContain(`token=${renewed}`);
    expect(forwarded).not.toContain(expired);
  });

  it("page, jeton expiré et refreshToken valide : pas de renvoi vers /login", async () => {
    const res = await run({ token: await sign(ACCESS, -1), refreshToken: await sign(REFRESH, 3600) }, { action: false });
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.cookies.get("token")?.value).toBeTruthy();
  });

  it("jeton encore valide : passe sans être renouvelé", async () => {
    const res = await run({ token: await sign(ACCESS, 600), refreshToken: await sign(REFRESH, 3600) });
    expect(res.status).toBe(200);
    expect(res.cookies.get("token")).toBeUndefined();
  });

  it("jeton expiré sans refreshToken valide : 401 pour une action et une API, /login pour une page", async () => {
    const token = await sign(ACCESS, -1);
    expect((await run({ token })).status).toBe(401);
    expect((await run({ token, refreshToken: await sign(REFRESH, -1) })).status).toBe(401);
    expect((await run({ token }, { action: false, path: "/api/patients" })).status).toBe(401);

    const page = await run({ token }, { action: false });
    expect(page.status).toBe(307);
    expect(page.headers.get("location")).toBe("https://meddoc.test/login");
  });
});
