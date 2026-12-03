import { describe, it, expect, vi, beforeEach } from "vitest";

const ME = "a".repeat(24);
const OTHER = "b".repeat(24);

const authState = vi.hoisted(() => ({ user: null as Record<string, unknown> | null }));
vi.mock("@/lib/auth", () => ({ getCurrentUser: async () => authState.user }));

function mockDb({ passwordOk = true, emailTaken = false, targetRole = "SUPER_ADMIN" }: { passwordOk?: boolean; emailTaken?: boolean; targetRole?: string } = {}) {
  const create = vi.fn(async ({ data }: { data: { email: string } }) => ({ id: OTHER, email: data.email }));
  const update = vi.fn(async () => ({}));
  const prisma = {
    user: {
      findUnique: vi.fn(async ({ where, select }: { where: Record<string, string>; select: Record<string, boolean> }) => {
        if (select.passwordHash) return { passwordHash: "hash" };
        if (where.email) return emailTaken ? { id: "x" } : null;
        return { role: targetRole, email: "other@meddoc.cm" };
      }),
      create,
      update,
    },
  };
  vi.doMock("@/lib/db", () => ({ prisma }));
  vi.doMock("bcrypt", () => ({ default: { compare: vi.fn(async () => passwordOk), hash: vi.fn(async () => "newhash") } }));
  return { create, update };
}

const INPUT = { firstName: "Awa", lastName: "Diop", email: "Awa@MedDoc.cm", currentPassword: "secret" };

beforeEach(() => {
  vi.resetModules();
  authState.user = { id: ME, role: "SUPER_ADMIN", email: "SuperAdmin@meddoc.com", organizationId: null };
  vi.doMock("@/middlewares/auditLogger", () => ({ logAuditAction: vi.fn() }));
  vi.doMock("next/cache", () => ({ revalidatePath: vi.fn() }));
});

describe("createPlatformAdmin", () => {
  it("crée un super admin sans organisation, avec un mot de passe provisoire à changer", async () => {
    const { create } = mockDb();
    const { createPlatformAdmin } = await import("./platform-admins");
    const res = await createPlatformAdmin(INPUT);
    expect(res.error).toBeNull();
    expect(res.data?.email).toBe("awa@meddoc.cm");
    expect(res.data?.password).toMatch(/^[A-Za-z2-9]{12}$/);
    expect(create.mock.calls[0][0].data).toMatchObject({ role: "SUPER_ADMIN", organizationId: null, requiresPasswordChange: true, isActive: true });
  });

  it("exige le mot de passe du super admin connecté", async () => {
    const { create } = mockDb({ passwordOk: false });
    const { createPlatformAdmin } = await import("./platform-admins");
    const res = await createPlatformAdmin(INPUT);
    expect(res.error).toBe("Mot de passe incorrect.");
    expect(create).not.toHaveBeenCalled();
  });

  it("refusé à un administrateur de holding", async () => {
    authState.user = { id: ME, role: "ADMIN", organizationId: "h", organization: { type: "HOLDING" } };
    const { create } = mockDb();
    const { createPlatformAdmin } = await import("./platform-admins");
    const res = await createPlatformAdmin(INPUT);
    expect(res.error).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
  });

  it("refusé à un super admin qui n'est pas le compte propriétaire", async () => {
    authState.user = { id: ME, role: "SUPER_ADMIN", email: "autre@meddoc.com", organizationId: null };
    const { create } = mockDb();
    const { createPlatformAdmin } = await import("./platform-admins");
    const res = await createPlatformAdmin(INPUT);
    expect(res.error).toMatch(/propriétaire/);
    expect(create).not.toHaveBeenCalled();
  });

  it("refuse un email déjà utilisé", async () => {
    const { create } = mockDb({ emailTaken: true });
    const { createPlatformAdmin } = await import("./platform-admins");
    const res = await createPlatformAdmin(INPUT);
    expect(res.error).toMatch(/existe déjà/);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("setPlatformAdminActive", () => {
  it("désactive un autre super admin", async () => {
    const { update } = mockDb();
    const { setPlatformAdminActive } = await import("./platform-admins");
    const res = await setPlatformAdminActive(OTHER, false);
    expect(res.error).toBeNull();
    expect(update).toHaveBeenCalledWith({ where: { id: OTHER }, data: { isActive: false } });
  });

  it("refusé à un super admin qui n'est pas le compte propriétaire", async () => {
    authState.user = { id: ME, role: "SUPER_ADMIN", email: "autre@meddoc.com", organizationId: null };
    const { update } = mockDb();
    const { setPlatformAdminActive } = await import("./platform-admins");
    const res = await setPlatformAdminActive(OTHER, false);
    expect(res.error).toMatch(/propriétaire/);
    expect(update).not.toHaveBeenCalled();
  });

  it("interdit de se désactiver soi-même", async () => {
    const { update } = mockDb();
    const { setPlatformAdminActive } = await import("./platform-admins");
    const res = await setPlatformAdminActive(ME, false);
    expect(res.error).toMatch(/propre compte/);
    expect(update).not.toHaveBeenCalled();
  });

  it("ne touche pas aux comptes qui ne sont pas super admin", async () => {
    const { update } = mockDb({ targetRole: "ADMIN" });
    const { setPlatformAdminActive } = await import("./platform-admins");
    const res = await setPlatformAdminActive(OTHER, false);
    expect(res.error).toBe("Compte introuvable.");
    expect(update).not.toHaveBeenCalled();
  });
});
