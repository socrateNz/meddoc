import { describe, it, expect, vi, beforeEach } from "vitest";
import { permissionsOf } from "@/lib/permissions-catalog";

// Coordinateur d'une clinique détachée de son groupe, devenu ADMIN de la nouvelle holding masquée :
// il garde la main sur tout ce qu'il gérait. L'admin d'une holding classique, lui, reste refusé.
const standaloneAdmin = {
  id: "a1",
  role: "ADMIN",
  organizationId: "h1",
  homeClinicId: "c1",
  organization: { type: "HOLDING", standalone: true },
  permissions: [...new Set([...permissionsOf("ADMIN"), ...permissionsOf("COORDINATOR")])],
};
const classicAdmin = { id: "a2", role: "ADMIN", organizationId: "h1", homeClinicId: null, organization: { type: "HOLDING", standalone: false } };

const state = vi.hoisted(() => ({ user: null as Record<string, unknown> | null }));

type Args = { where: { id: string }; data: Record<string, unknown> };
const runCommandRaw = vi.fn();
const db: Record<string, Record<string, unknown> | typeof runCommandRaw> = {};
beforeEach(() => {
  vi.resetModules();
  for (const key of Object.keys(db)) delete db[key];
  runCommandRaw.mockReset().mockResolvedValue({ ok: 1 });
  Object.assign(db, {
    organization: {
      findUnique: vi.fn(async ({ where }: Args) => (where.id === "c1" ? { id: "c1", parentId: "h1" } : { id: where.id, parentId: "h2" })),
      update: vi.fn(async () => ({})),
    },
    $runCommandRaw: runCommandRaw,
  });
  vi.doMock("@/lib/db", () => ({ prisma: db }));
  vi.doMock("@/lib/auth", () => ({ getCurrentUser: vi.fn(async () => state.user) }));
  vi.doMock("@/lib/modules-server", () => ({ assertUserModule: vi.fn(), modulesOfUser: () => [] }));
  vi.doMock("@/middlewares/auditLogger", () => ({ logAuditAction: vi.fn() }));
  vi.doMock("next/cache", () => ({ revalidatePath: vi.fn() }));
});

const product = { name: "Paracétamol", dosage: "500 mg", category: "MEDICATION" as const, reorderLevel: 10, unitPrice: 100 };

describe("admin d'un établissement indépendant", () => {
  it.each([undefined, "c1", "h1"])("crée un produit dans sa clinique (établissement demandé : %s)", async (organizationId) => {
    state.user = standaloneAdmin;
    const { createOrUpdatePharmacyItem } = await import("./finance");
    const res = await createOrUpdatePharmacyItem({ ...product, organizationId });
    expect(res).toMatchObject({ success: true });
    expect(runCommandRaw.mock.calls[0][0].documents[0].organizationId).toEqual({ $oid: "c1" });
  });

  it("ne peut pas créer de produit dans la clinique d'un autre groupe", async () => {
    state.user = standaloneAdmin;
    const { createOrUpdatePharmacyItem } = await import("./finance");
    expect((await createOrUpdatePharmacyItem({ ...product, organizationId: "autre" })).success).toBe(false);
    expect(runCommandRaw).not.toHaveBeenCalled();
  });

  it("bloque la vente d'un produit de sa clinique, pas d'une autre", async () => {
    state.user = standaloneAdmin;
    const { setPharmacyItemSaleBlock } = await import("./stock");
    const update = vi.fn(async () => ({}));
    db.pharmacyItem = { findUnique: vi.fn(async () => ({ id: "i1", name: "X", organizationId: "c1" })), update };
    expect(await setPharmacyItemSaleBlock({ pharmacyItemId: "i1", blocked: true, reason: "Rappel de lot" })).toMatchObject({ success: true });
    db.pharmacyItem = { findUnique: vi.fn(async () => ({ id: "i2", name: "X", organizationId: "autre" })), update };
    expect((await setPharmacyItemSaleBlock({ pharmacyItemId: "i2", blocked: true, reason: "Rappel de lot" })).success).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("gère services, réglages, rôles, partenaires et gardes de sa clinique", async () => {
    state.user = standaloneAdmin;
    db.clinicService = { findFirst: vi.fn(async () => null), create: vi.fn(async ({ data }: Args) => ({ id: "s1", ...data })) };
    db.clinicRole = { upsert: vi.fn(async () => ({})) };
    db.partner = { findFirst: vi.fn(async () => null), create: vi.fn(async ({ data }: Args) => ({ id: "p1", ...data })) };
    db.user = { findUnique: vi.fn(async ({ where }: Args) => ({ organizationId: where.id === "etranger" ? "autre" : "c1" })) };
    db.shift = { create: vi.fn(async ({ data }: Args) => ({ id: "g1", ...data })) };

    const { saveClinicService } = await import("./clinic-services");
    const { setConsultationBilling } = await import("./organizations");
    const { saveBuiltInRole } = await import("./clinic-roles");
    const { savePartner } = await import("./partners");
    const { createShift } = await import("./shifts");
    const shift = { title: "Nuit", startAt: "2026-12-20T20:00:00Z", endAt: "2026-12-21T06:00:00Z" };

    expect(await saveClinicService({ clinicId: "c1", name: "Pédiatrie" })).toMatchObject({ success: true });
    expect(await setConsultationBilling("c1", "ON_ARRIVAL")).toMatchObject({ success: true });
    expect(await saveBuiltInRole("c1", "MEDECIN", ["records.read"])).toMatchObject({ success: true });
    expect(await savePartner({ clinicId: "c1", name: "La Plénitude", billing: "PARTNER" })).toMatchObject({ success: true });
    expect(await createShift({ userId: "membre", ...shift })).toMatchObject({ success: true });

    expect((await saveClinicService({ clinicId: "autre", name: "Pédiatrie" })).success).toBe(false);
    expect((await saveBuiltInRole("h1", "MEDECIN", [])).success).toBe(false);
    expect((await createShift({ userId: "etranger", ...shift })).success).toBe(false);
  });
});

describe("collègues de la clinique", () => {
  it("peuvent toujours écrire à l'admin de leur établissement indépendant", async () => {
    state.user = { id: "m1", role: "MEDECIN", organizationId: "c1", homeClinicId: null, organization: { type: "CLINIC" } };
    const findFirst = vi.fn(async () => ({ id: "a1" }));
    db.user = { findFirst };
    db.conversation = { findFirst: vi.fn(async () => ({ id: "dm1" })) };
    const { createConversation } = await import("./messages");
    expect(await createConversation("a1")).toMatchObject({ success: true });
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        id: "a1",
        OR: [
          { organizationId: "c1" },
          { role: "ADMIN", organization: { type: "HOLDING", standalone: true, children: { some: { id: "c1" } } } },
        ],
      },
    });
  });
});

describe("admin d'une holding classique", () => {
  it("reste en consultation : ni produit, ni service, ni rôle", async () => {
    state.user = classicAdmin;
    const { createOrUpdatePharmacyItem } = await import("./finance");
    const { saveClinicService } = await import("./clinic-services");
    const { saveBuiltInRole } = await import("./clinic-roles");
    expect((await createOrUpdatePharmacyItem({ ...product, organizationId: "c1" })).success).toBe(false);
    expect((await saveClinicService({ clinicId: "c1", name: "Pédiatrie" })).success).toBe(false);
    expect((await saveBuiltInRole("c1", "MEDECIN", [])).success).toBe(false);
    expect(runCommandRaw).not.toHaveBeenCalled();
  });
});
