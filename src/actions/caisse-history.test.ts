import { describe, it, expect, vi, beforeEach } from "vitest";

type QueryArgs = { where: Record<string, unknown>; skip?: number; take?: number };

const coordinator = { id: "coord1", role: "COORDINATOR", organizationId: "org1", organization: { type: "CLINIC" } };

function mockDb() {
  const findMany = vi.fn(async (_args: QueryArgs) => [] as unknown[]);
  const count = vi.fn(async (_args: QueryArgs) => 0);
  // Recherche par numéro de ticket : identifiants dont la fin correspond.
  const runCommandRaw = vi.fn(async (_cmd: unknown) => ({ cursor: { firstBatch: [{ s: "6650aa00000000000a0ae6f1" }] } }));
  vi.doMock("@/lib/db", () => ({
    prisma: {
      pendingInvoice: { findMany, count },
      financialTransaction: { findMany: vi.fn(async () => []) },
      $runCommandRaw: runCommandRaw,
    },
  }));
  return { findMany, count, runCommandRaw };
}

beforeEach(() => {
  vi.resetModules();
  vi.doMock("@/middlewares/auditLogger", () => ({ logAuditAction: vi.fn() }));
  vi.doMock("next/cache", () => ({ revalidatePath: vi.fn() }));
  vi.doMock("@/lib/auth", () => ({ getCurrentUser: vi.fn(async () => coordinator) }));
});

describe("listCaisseHistoryInvoices — pagination côté serveur", () => {
  it("renvoie une page de 20 par défaut et le total réel de la base", async () => {
    const { findMany, count } = mockDb();
    count.mockResolvedValueOnce(1432);
    findMany.mockResolvedValueOnce([]);

    const { listCaisseHistoryInvoices } = await import("./finance");
    const res = await listCaisseHistoryInvoices("org1");

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 0, take: 20 }));
    expect(res).toMatchObject({ success: true, total: 1432, page: 1, pageSize: 20 });
  });

  it("calcule le décalage (skip) à partir du numéro de page", async () => {
    const { findMany } = mockDb();

    const { listCaisseHistoryInvoices } = await import("./finance");
    await listCaisseHistoryInvoices("org1", { page: 3 });

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 40, take: 20 }));
  });

  it("borne la taille de page à 20 maximum, quelle que soit la demande", async () => {
    const { findMany } = mockDb();

    const { listCaisseHistoryInvoices } = await import("./finance");
    const res = await listCaisseHistoryInvoices("org1", { pageSize: 500 });

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 20 }));
    expect(res).toMatchObject({ pageSize: 20 });
  });

  it("filtre par statut côté serveur, et n'ajoute aucun filtre pour 'ALL' (absence de statut)", async () => {
    const { findMany, count } = mockDb();

    const { listCaisseHistoryInvoices } = await import("./finance");
    await listCaisseHistoryInvoices("org1", { status: "PAID" });
    expect(findMany.mock.calls[0][0].where).toMatchObject({ status: "PAID" });
    expect(count.mock.calls[0][0].where).toMatchObject({ status: "PAID" });

    await listCaisseHistoryInvoices("org1", {});
    expect(findMany.mock.calls[1][0].where).not.toHaveProperty("status");
  });

  it("ignore un statut inconnu plutôt que de l'envoyer à la base", async () => {
    const { findMany } = mockDb();

    const { listCaisseHistoryInvoices } = await import("./finance");
    await listCaisseHistoryInvoices("org1", { status: "N'IMPORTE_QUOI" });

    expect(findMany.mock.calls[0][0].where).not.toHaveProperty("status");
  });

  it("applique la recherche sur le nom, le téléphone et le client de passage, et non sur le seul lot chargé", async () => {
    const { findMany, count } = mockDb();

    const { listCaisseHistoryInvoices } = await import("./finance");
    await listCaisseHistoryInvoices("org1", { search: "  Mballa " });

    const where = findMany.mock.calls[0][0].where as { AND: Array<{ OR: unknown[] }> };
    expect(where.AND[0].OR).toEqual(
      expect.arrayContaining([
        { customPatientName: { contains: "Mballa", mode: "insensitive" } },
        { customPatientPhone: { contains: "Mballa" } },
      ])
    );
    expect(count.mock.calls[0][0].where).toEqual(where);
  });

  it("trie par dernière activité (paiement, clôture...) puis par date de création", async () => {
    const { findMany } = mockDb();
    const { listCaisseHistoryInvoices } = await import("./finance");
    await listCaisseHistoryInvoices("org1");
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: [{ lastActivityAt: "desc" }, { createdAt: "desc" }] }));
  });

  it("cherche chaque mot séparément (prénom + nom)", async () => {
    const { findMany } = mockDb();
    const { listCaisseHistoryInvoices } = await import("./finance");
    await listCaisseHistoryInvoices("org1", { search: "Bb mballa" });
    const where = findMany.mock.calls[0][0].where as { AND: Array<{ OR: unknown[] }> };
    expect(where.AND).toHaveLength(2);
    expect(where.AND[0].OR).toContainEqual({ customPatientName: { contains: "Bb", mode: "insensitive" } });
    expect(where.AND[1].OR).toContainEqual({ customPatientName: { contains: "mballa", mode: "insensitive" } });
  });

  it("trouve un ticket par son numéro (#0AE6F1 ou TCK-0AE6F1)", async () => {
    for (const search of ["#0AE6F1", "TCK-0AE6F1"]) {
      const { findMany, runCommandRaw } = mockDb();
      const { listCaisseHistoryInvoices } = await import("./finance");
      await listCaisseHistoryInvoices("org1", { search });
      expect(JSON.stringify(runCommandRaw.mock.calls[0][0])).toContain("0ae6f1$");
      expect(findMany.mock.calls[0][0].where).toMatchObject({ organizationId: "org1", AND: [{ id: { in: ["6650aa00000000000a0ae6f1"] } }] });
      vi.resetModules();
    }
  });

  it("6 caractères sans préfixe : le ticket OU un bout de nom / téléphone", async () => {
    const { findMany } = mockDb();
    const { listCaisseHistoryInvoices } = await import("./finance");
    await listCaisseHistoryInvoices("org1", { search: "699244" });
    const where = findMany.mock.calls[0][0].where as { AND: Array<{ OR: Array<Record<string, unknown>> }> };
    expect(where.AND[0].OR[0]).toEqual({ id: { in: ["6650aa00000000000a0ae6f1"] } });
    expect(where.AND[0].OR[1]).toHaveProperty("AND");
  });
});
