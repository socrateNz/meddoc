import { describe, it, expect, vi, beforeEach } from "vitest";

const authState = vi.hoisted(() => ({
  user: { id: "sa1", role: "SUPER_ADMIN", organizationId: null } as Record<string, unknown> | null,
}));
vi.mock("@/lib/auth", () => ({ getCurrentUser: async () => authState.user }));

const CLINIC = "a".repeat(24);
const HOLDING = "b".repeat(24);
const SIBLING = "c".repeat(24);

type Options = { candidate?: Record<string, unknown> | null; standalone?: boolean; movedMeanwhile?: boolean; emailTaken?: boolean; holdingLevelPatients?: number; heldElsewhereVisits?: number };

function mockDb(options: Options = {}) {
  const { candidate = null, standalone = false, movedMeanwhile = false, emailTaken = false, holdingLevelPatients = 0, heldElsewhereVisits = 0 } = options;
  const parent = { id: HOLDING, name: "Groupe commun", standalone, plan: "PREMIUM", subscriptionStatus: "ACTIVE", disabledModules: ["BLOC"], maxUsers: 50 };
  const orgCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "d".repeat(24), ...data }));
  const orgUpdate = vi.fn(async () => ({}));
  const userCreate = vi.fn(async () => ({}));
  const userUpdate = vi.fn(async () => ({}));
  const count = (fn?: (where: Record<string, unknown>) => number) => ({ count: vi.fn(async ({ where }: { where: Record<string, unknown> }) => (fn ? fn(where) : 0)) });
  const prisma: Record<string, unknown> = {
    organization: {
      findUnique: vi.fn(async ({ select }: { select: Record<string, unknown> }) =>
        select.parent
          ? { id: CLINIC, name: "Hôpital Saint-Luc", type: "CLINIC", parentId: HOLDING, parent }
          : { parentId: movedMeanwhile ? "e".repeat(24) : HOLDING },
      ),
      findMany: vi.fn(async () => [{ id: SIBLING }]),
      create: orgCreate,
      update: orgUpdate,
    },
    patient: {
      findMany: vi.fn(async () => [{ id: "p1" }]),
      count: vi.fn(async ({ where }: { where: Record<string, unknown> }) => (where.organizationId === HOLDING ? holdingLevelPatients : 0)),
    },
    visit: count((where) => (typeof where.organizationId === "object" ? heldElsewhereVisits : 0)),
    user: {
      findMany: vi.fn(async ({ where }: { where: { organizationId: string } }) =>
        where.organizationId === HOLDING ? [{ firstName: "Awa", lastName: "Diop", role: "ADMIN", email: "x@y.z" }] : [{ id: "u1" }],
      ),
      findUnique: vi.fn(async () => (emailTaken ? { id: "other" } : null)),
      count: vi.fn(async () => 14),
      create: userCreate,
      update: userUpdate,
      findFirst: vi.fn(async () => candidate),
    },
    conversationParticipant: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  // Tous les autres modèles comptés par l'aperçu : aucune donnée.
  for (const m of ["labOrder", "radiologyOrder", "prescription", "medicalFile", "hospitalStay", "bedStay", "emergencyTriage", "surgeryCase", "transfusion", "bloodUnit", "financialTransaction", "pendingInvoice", "cashRegister", "cashSession", "pharmacyItem", "stockPurchase", "purchaseOrder", "supplier", "inventoryCount", "partner", "partnerSettlement", "accountingEntry", "ward", "room", "bed", "operatingRoom", "labTest", "radiologyExam", "clinicService", "clinicRole", "prescriptionTemplate", "roundSession", "conversation", "integrationClient"]) {
    prisma[m] = count();
  }
  vi.doMock("@/lib/db", () => ({ prisma }));
  return { orgCreate, orgUpdate, userCreate, userUpdate };
}

const INPUT = {
  clinicId: CLINIC,
  name: "Hôpital Saint-Luc",
  plan: "BASIC" as const,
  paymentAmount: 150000,
  paymentFrequency: "MONTHLY" as const,
  adminFirstName: "Jean",
  adminLastName: "Mbarga",
  adminEmail: "Admin@SaintLuc.cm",
};

beforeEach(() => {
  vi.resetModules();
  authState.user = { id: "sa1", role: "SUPER_ADMIN", organizationId: null };
  vi.doMock("@/middlewares/auditLogger", () => ({ logAuditAction: vi.fn() }));
  vi.doMock("next/cache", () => ({ revalidatePath: vi.fn() }));
  vi.doMock("bcrypt", () => ({ default: { hash: vi.fn(async () => "hash") } }));
});

describe("detachClinic", () => {
  it("crée un établissement indépendant avec sa licence, y rattache la clinique et crée son administrateur", async () => {
    const { orgCreate, orgUpdate, userCreate } = mockDb();
    const { detachClinic } = await import("./detach-clinic");
    const res = await detachClinic(INPUT);
    expect(res.error).toBeNull();
    const data = orgCreate.mock.calls[0][0].data;
    expect(data).toMatchObject({
      type: "HOLDING",
      standalone: true,
      plan: "BASIC",
      maxClinics: 1,
      maxUsers: 14,
      paymentAmount: 150000,
      paymentFrequency: "MONTHLY",
      // Il garde l'abonnement et les modules dont il disposait.
      subscriptionStatus: "ACTIVE",
      disabledModules: ["BLOC"],
    });
    expect(orgUpdate).toHaveBeenCalledWith({ where: { id: CLINIC }, data: { parentId: "d".repeat(24) } });
    expect((userCreate.mock.calls as unknown as [{ data: unknown }][])[0][0].data).toMatchObject({ email: "admin@saintluc.cm", role: "ADMIN", organizationId: "d".repeat(24), requiresPasswordChange: true });
  });

  it("nomme un responsable existant de la clinique au lieu de créer un compte", async () => {
    const { userCreate, userUpdate } = mockDb({ candidate: { id: "u9", firstName: "Paul", lastName: "Ndi", email: "paul@etarcos.cm", role: "COORDINATOR" } });
    const { detachClinic } = await import("./detach-clinic");
    const res = await detachClinic({ clinicId: CLINIC, name: "Etarcos", plan: "BASIC", adminUserId: "f".repeat(24) });
    expect(res.error).toBeNull();
    expect(res.admin).toEqual({ email: "paul@etarcos.cm", existing: true });
    expect(userCreate).not.toHaveBeenCalled();
    expect(userUpdate).toHaveBeenCalledWith({
      where: { id: "u9" },
      data: { role: "ADMIN", organizationId: "d".repeat(24), extraRoleIds: [], serviceIds: [] },
    });
  });

  it("refuse un responsable qui n'est pas de cette clinique", async () => {
    const { orgCreate } = mockDb({ candidate: null });
    const { detachClinic } = await import("./detach-clinic");
    const res = await detachClinic({ clinicId: CLINIC, name: "Etarcos", plan: "BASIC", adminUserId: "f".repeat(24) });
    expect(res.error).toMatch(/n'appartient pas/);
    expect(orgCreate).not.toHaveBeenCalled();
  });

  it("exige les informations du nouvel administrateur sans responsable choisi", async () => {
    const { orgCreate } = mockDb();
    const { detachClinic } = await import("./detach-clinic");
    const res = await detachClinic({ clinicId: CLINIC, name: "Etarcos", plan: "BASIC" });
    expect(res.error).toBeTruthy();
    expect(orgCreate).not.toHaveBeenCalled();
  });

  it("réservé au super admin", async () => {
    authState.user = { id: "a1", role: "ADMIN", organizationId: HOLDING, organization: { type: "HOLDING" } };
    const { orgCreate } = mockDb();
    const { detachClinic } = await import("./detach-clinic");
    const res = await detachClinic(INPUT);
    expect(res.error).toBeTruthy();
    expect(orgCreate).not.toHaveBeenCalled();
  });

  it("refuse une clinique déjà indépendante", async () => {
    const { orgCreate } = mockDb({ standalone: true });
    const { detachClinic } = await import("./detach-clinic");
    const res = await detachClinic(INPUT);
    expect(res.error).toMatch(/déjà un établissement indépendant/);
    expect(orgCreate).not.toHaveBeenCalled();
  });

  it("refuse un email déjà utilisé", async () => {
    const { orgCreate } = mockDb({ emailTaken: true });
    const { detachClinic } = await import("./detach-clinic");
    const res = await detachClinic(INPUT);
    expect(res.error).toMatch(/existe déjà/);
    expect(orgCreate).not.toHaveBeenCalled();
  });

  it("n'agit pas si la clinique a été déplacée entre-temps (double clic)", async () => {
    const { orgCreate } = mockDb({ movedMeanwhile: true });
    const { detachClinic } = await import("./detach-clinic");
    const res = await detachClinic(INPUT);
    expect(res.error).toMatch(/déjà été déplacée/);
    expect(orgCreate).not.toHaveBeenCalled();
  });
});

describe("getDetachPreview", () => {
  it("signale les données au niveau de la holding et les dossiers tenus ailleurs", async () => {
    mockDb({ holdingLevelPatients: 3, heldElsewhereVisits: 2 });
    const { getDetachPreview } = await import("./detach-clinic");
    const res = await getDetachPreview(CLINIC);
    expect(res.error).toBeNull();
    expect(res.data?.holdingLevel).toEqual([{ label: "Patients", count: 3 }]);
    expect(res.data?.heldElsewhere).toEqual([{ label: "Passages / visites", count: 2 }]);
    expect(res.data?.holdingUsers).toHaveLength(1);
    expect(res.data?.siblingCount).toBe(1);
  });

  it("aucun avertissement quand rien n'est partagé", async () => {
    mockDb();
    const { getDetachPreview } = await import("./detach-clinic");
    const res = await getDetachPreview(CLINIC);
    expect(res.data?.holdingLevel).toEqual([]);
    expect(res.data?.heldElsewhere).toEqual([]);
    expect(res.data?.foreignHere).toEqual([]);
    expect(res.data?.mixedConversations).toBe(0);
  });
});
