import { describe, it, expect, vi, beforeEach } from "vitest";

const cashierUser = { id: "u1", role: "CASHIER", organizationId: "clinicA", organization: { type: "CLINIC" } };

// Utilisateur connecté : un seul mock de @/lib/auth, dont chaque test change l'utilisateur.
// (Re-mocker le module dans un test, par-dessus celui du beforeEach, n'était pas toujours pris
// en compte sous Linux : la CI voyait encore la caissière.)
const authState = vi.hoisted(() => ({ user: null as Record<string, unknown> | null }));
vi.mock("@/lib/auth", () => ({ getCurrentUser: async () => authState.user }));

beforeEach(() => {
  vi.resetModules();
  vi.doMock("@/middlewares/auditLogger", () => ({ logAuditAction: vi.fn() }));
  vi.doMock("next/cache", () => ({ revalidatePath: vi.fn() }));
  authState.user = cashierUser;
});

describe("openRegisterSession", () => {
  it("ouvre normalement une caisse dont hasOpenSession est false", async () => {
    const registerUpdateMany = vi.fn(async () => ({ count: 1 }));
    const sessionCreate = vi.fn(async ({ data }: any) => ({ id: "sess1", ...data }));

    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashRegister: {
          findUnique: vi.fn(async () => ({ id: "reg1", isActive: true, organizationId: "clinicA" })),
          updateMany: registerUpdateMany,
        },
        cashSession: { create: sessionCreate },
      },
    }));
    const { openRegisterSession } = await import("./registers");

    const result = await openRegisterSession({ registerId: "reg1", openingFloat: 5000 });

    expect(result.success).toBe(true);
    expect(registerUpdateMany).toHaveBeenCalledWith({
      where: { id: "reg1", hasOpenSession: false },
      data: { hasOpenSession: true },
    });
    expect(sessionCreate).toHaveBeenCalled();
  });

  it("refuse l'ouverture si la caisse vient d'être ouverte par une autre requête (course concurrente)", async () => {
    const registerUpdateMany = vi.fn(async () => ({ count: 0 }));
    const sessionCreate = vi.fn();

    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashRegister: {
          findUnique: vi.fn(async () => ({ id: "reg1", isActive: true, organizationId: "clinicA" })),
          updateMany: registerUpdateMany,
        },
        cashSession: { create: sessionCreate },
      },
    }));
    const { openRegisterSession } = await import("./registers");

    const result = await openRegisterSession({ registerId: "reg1", openingFloat: 5000 });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/vient d'être ouverte/);
    expect(sessionCreate).not.toHaveBeenCalled();
  });

  it("libère le verrou si la création de la session échoue après une réclamation réussie", async () => {
    const registerUpdateMany = vi.fn(async () => ({ count: 1 }));
    const registerUpdate = vi.fn(async () => ({}));
    const sessionCreate = vi.fn(async () => { throw new Error("Erreur DB inattendue"); });

    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashRegister: {
          findUnique: vi.fn(async () => ({ id: "reg1", isActive: true, organizationId: "clinicA" })),
          updateMany: registerUpdateMany,
          update: registerUpdate,
        },
        cashSession: { create: sessionCreate },
      },
    }));
    const { openRegisterSession } = await import("./registers");

    const result = await openRegisterSession({ registerId: "reg1", openingFloat: 5000 });

    expect(result.success).toBe(false);
    expect(registerUpdate).toHaveBeenCalledWith({ where: { id: "reg1" }, data: { hasOpenSession: false } });
  });
});

describe("correctOpeningFloat", () => {
  it("laisse la caissière elle-même corriger tant qu'aucune transaction n'a encore été enregistrée sur la session", async () => {
    const sessionUpdate = vi.fn(async ({ data }: any) => ({ id: "sess1", ...data }));
    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashSession: {
          findUnique: vi.fn(async () => ({ id: "sess1", organizationId: "clinicA", status: "OPEN", openingFloat: 5000 })),
          update: sessionUpdate,
        },
        financialTransaction: { count: vi.fn(async () => 0) },
      },
    }));
    const { correctOpeningFloat } = await import("./registers");

    const result = await correctOpeningFloat({ sessionId: "sess1", newOpeningFloat: 8000 });

    expect(result.success).toBe(true);
    expect(sessionUpdate).toHaveBeenCalledWith({ where: { id: "sess1" }, data: { openingFloat: 8000 } });
  });

  it("refuse la correction par une caissière dès qu'une transaction existe déjà sur la session", async () => {
    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashSession: {
          findUnique: vi.fn(async () => ({ id: "sess1", organizationId: "clinicA", status: "OPEN", openingFloat: 5000 })),
          update: vi.fn(),
        },
        financialTransaction: { count: vi.fn(async () => 1) },
      },
    }));
    const { correctOpeningFloat } = await import("./registers");

    const result = await correctOpeningFloat({ sessionId: "sess1", newOpeningFloat: 8000 });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/coordinateurs/);
  });

  it("laisse un COORDINATOR corriger même après que des transactions ont déjà été enregistrées", async () => {
    const coordinatorUser = { id: "u2", role: "COORDINATOR", organizationId: "clinicA", organization: { type: "CLINIC" } };
    authState.user = coordinatorUser;

    const sessionUpdate = vi.fn(async ({ data }: any) => ({ id: "sess1", ...data }));
    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashSession: {
          findUnique: vi.fn(async () => ({ id: "sess1", organizationId: "clinicA", status: "OPEN", openingFloat: 5000 })),
          update: sessionUpdate,
        },
        financialTransaction: { count: vi.fn(async () => 3) },
      },
    }));
    const { correctOpeningFloat } = await import("./registers");

    const result = await correctOpeningFloat({ sessionId: "sess1", newOpeningFloat: 8000, reason: "erreur de saisie" });

    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(sessionUpdate).toHaveBeenCalledWith({ where: { id: "sess1" }, data: { openingFloat: 8000 } });
  });

  it("refuse de corriger une session déjà clôturée", async () => {
    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashSession: {
          findUnique: vi.fn(async () => ({ id: "sess1", organizationId: "clinicA", status: "CLOSED", openingFloat: 5000 })),
          update: vi.fn(),
        },
      },
    }));
    const { correctOpeningFloat } = await import("./registers");

    const result = await correctOpeningFloat({ sessionId: "sess1", newOpeningFloat: 8000 });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/déjà clôturée/);
  });
});

describe("closeRegisterSession", () => {
  it("libère le verrou hasOpenSession de la caisse à la fermeture", async () => {
    const cashRegisterUpdate = vi.fn(async () => ({}));

    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashSession: {
          findUnique: vi.fn(async () => ({ id: "sess1", registerId: "reg1", status: "OPEN", organizationId: "clinicA", openingFloat: 5000 })),
          update: vi.fn(async ({ data }: any) => ({ id: "sess1", ...data })),
        },
        financialTransaction: { findMany: vi.fn(async () => []) },
        cashRegister: { update: cashRegisterUpdate },
      },
    }));
    const { closeRegisterSession } = await import("./registers");

    const result = await closeRegisterSession({ sessionId: "sess1", countedAmount: 5000 });

    expect(result.success).toBe(true);
    expect(cashRegisterUpdate).toHaveBeenCalledWith({ where: { id: "reg1" }, data: { hasOpenSession: false } });
  });
});
