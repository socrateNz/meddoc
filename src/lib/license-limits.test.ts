import { describe, it, expect, vi, beforeEach } from "vitest";

type Org = { id: string; type: "HOLDING" | "CLINIC"; maxClinics: number; maxUsers: number; parent: { id: string; maxClinics: number; maxUsers: number } | null };

function mockDb({ clinics = 0, users = 0 }: { clinics?: number; users?: number } = {}) {
  const holding: Org = { id: "h1", type: "HOLDING", maxClinics: 2, maxUsers: 10, parent: null };
  const clinic: Org = { id: "c1", type: "CLINIC", maxClinics: 1, maxUsers: 10, parent: { id: "h1", maxClinics: 2, maxUsers: 10 } };
  const userCount = vi.fn(async () => users);
  const prisma = {
    organization: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (where.id === "h1" ? holding : where.id === "c1" ? clinic : null)),
      count: vi.fn(async () => clinics),
    },
    user: { count: userCount },
  };
  vi.doMock("@/lib/db", () => ({ prisma }));
  return { userCount };
}

beforeEach(() => {
  vi.resetModules();
});

describe("assertCanAddClinic", () => {
  it("accepte sous la limite", async () => {
    mockDb({ clinics: 1 });
    const { assertCanAddClinic } = await import("./license-limits");
    await expect(assertCanAddClinic("h1")).resolves.toBeUndefined();
  });

  it("refuse à la limite", async () => {
    mockDb({ clinics: 2 });
    const { assertCanAddClinic } = await import("./license-limits");
    await expect(assertCanAddClinic("h1")).rejects.toThrow("2 clinique(s) sur 2 autorisée(s)");
  });
});

describe("assertCanAddUser", () => {
  it("applique la limite de la holding à un compte de clinique", async () => {
    mockDb({ users: 10 });
    const { assertCanAddUser } = await import("./license-limits");
    await expect(assertCanAddUser("c1")).rejects.toThrow("10 utilisateur(s) actif(s) sur 10 autorisé(s)");
  });

  it("accepte sous la limite", async () => {
    mockDb({ users: 9 });
    const { assertCanAddUser } = await import("./license-limits");
    await expect(assertCanAddUser("c1")).resolves.toBeUndefined();
  });

  it("ne compte que les comptes actifs du personnel de toute la holding", async () => {
    const { userCount } = mockDb({ users: 0 });
    const { assertCanAddUser } = await import("./license-limits");
    await assertCanAddUser("c1");
    expect(userCount).toHaveBeenCalledWith({
      where: {
        isActive: true,
        role: { notIn: ["PATIENT", "FAMILY", "SUPER_ADMIN"] },
        OR: [{ organizationId: "h1" }, { organization: { parentId: "h1" } }],
      },
    });
  });
});
