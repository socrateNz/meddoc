import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Utilisateur courant : un état partagé réinitialisé avant chaque test. Le mock est déclaré une seule
// fois (hissé), au lieu d'être réenregistré dans chaque test : c'était la source des rôles qui
// « fuyaient » d'un test à l'autre (un test de pharmacien recevait l'ancien mock de caissier).
const authState = vi.hoisted(() => ({
  user: { id: "user1", role: "CASHIER", organizationId: "org1" } as Record<string, unknown>,
}));
vi.mock("@/lib/auth", () => ({
  getCurrentUser: async () => authState.user,
}));

const DEFAULT_USER = { id: "user1", role: "CASHIER", organizationId: "org1" };

beforeEach(() => {
  vi.resetModules();
  authState.user = DEFAULT_USER;
  // Horloge figée : les calculs de période (aujourd'hui, 30 derniers jours) ne dépendent plus de l'heure réelle.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"));
  vi.doMock("@/middlewares/auditLogger", () => ({ logAuditAction: vi.fn() }));
  vi.doMock("next/cache", () => ({ revalidatePath: vi.fn() }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("payPendingInvoice", () => {
  it("encaisse intégralement une facture en un seul règlement", async () => {
    const pendingInvoiceUpdate = vi.fn(async () => ({}));
    const pharmacyItemUpdate = vi.fn(async () => ({}));

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PENDING",
            patientId: "p1",
            organizationId: "org1",
            items: [{ type: "SERVICE", description: "Frais de consultation", quantity: 1, unitPrice: 1000, amount: 1000 }],
          })),
          update: pendingInvoiceUpdate,
        },
        cashSession: {
          findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })),
        },
        financialTransaction: {
          create: vi.fn(async ({ data }: any) => ({ id: "tx1", ...data })),
          aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
        },
        pharmacyItem: { update: pharmacyItemUpdate },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    const result = await payPendingInvoice("inv1", "sess1", 1000, [
      { type: "SERVICE", description: "Frais de consultation", quantity: 1, unitPrice: 1000, amount: 1000 },
    ]);

    expect(result.success).toBe(true);
    expect(result.data?.remainingDue).toBe(0);
    expect(pendingInvoiceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "inv1" }, data: expect.objectContaining({ status: "PAID", cashSessionId: "sess1" }) })
    );
    expect(pharmacyItemUpdate).not.toHaveBeenCalled();
  });

  it("refuse d'encaisser le ticket d'une autre clinique, sans créer de règlement", async () => {
    authState.user = { id: "user1", role: "CASHIER", organizationId: "org1", organization: { type: "CLINIC" } };
    const create = vi.fn();

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv9",
            status: "PENDING",
            organizationId: "org-autre",
            items: [{ type: "SERVICE", description: "Consultation", quantity: 1, unitPrice: 1000, amount: 1000 }],
          })),
        },
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        financialTransaction: { create },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    const result = await payPendingInvoice("inv9", "sess1", 1000);

    expect(result.success).toBe(false);
    expect(result.error).toBe("Non autorisé. Ce ticket n'appartient pas à votre établissement.");
    expect(create).not.toHaveBeenCalled();
  });

  it("accepte un paiement partiel, passe la facture à PARTIAL et ne débloque pas le labo", async () => {
    const pendingInvoiceUpdate = vi.fn(async () => ({}));
    const financialTransactionCreate = vi.fn(async ({ data }: any) => ({ id: "tx1", ...data }));

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PENDING",
            patientId: null,
            organizationId: "org1",
            items: [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 2, unitPrice: 500, amount: 1000 }],
          })),
          update: pendingInvoiceUpdate,
        },
        cashSession: {
          findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })),
        },
        financialTransaction: {
          create: financialTransactionCreate,
          aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
        },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    const result = await payPendingInvoice("inv1", "sess1", 400);

    expect(result.success).toBe(true);
    expect(result.data?.remainingDue).toBe(600);
    expect(financialTransactionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 400, cashSessionId: "sess1", pendingInvoiceId: "inv1" }) })
    );
    expect(pendingInvoiceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PARTIAL" }) })
    );
  });

  it("chaque règlement porte le cashSessionId de la session réellement ouverte au moment du paiement", async () => {
    const financialTransactionCreate = vi.fn(async ({ data }: any) => ({ id: `tx-${data.cashSessionId}`, ...data }));
    let alreadyPaid = 0;

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: alreadyPaid === 0 ? "PENDING" : "PARTIAL",
            organizationId: "org1",
            items: [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 2, unitPrice: 500, amount: 1000 }],
          })),
          update: vi.fn(async () => ({})),
        },
        cashSession: {
          findUnique: vi.fn(async ({ where }: any) => ({ id: where.id, status: "OPEN", organizationId: "org1" })),
        },
        financialTransaction: {
          create: financialTransactionCreate,
          aggregate: vi.fn(async () => ({ _sum: { amount: alreadyPaid } })),
        },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    const first = await payPendingInvoice("inv1", "sess1", 400);
    expect(first.success).toBe(true);
    alreadyPaid = 400;

    const second = await payPendingInvoice("inv1", "sess2", 600);
    expect(second.success).toBe(true);
    expect(second.data?.remainingDue).toBe(0);

    expect(financialTransactionCreate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ data: expect.objectContaining({ amount: 400, cashSessionId: "sess1" }) })
    );
    expect(financialTransactionCreate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ data: expect.objectContaining({ amount: 600, cashSessionId: "sess2" }) })
    );
  });

  it("refuse un paiement qui dépasse le reste à payer", async () => {
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PARTIAL",
            organizationId: "org1",
            items: [{ type: "SERVICE", description: "Consultation", quantity: 1, unitPrice: 1000, amount: 1000 }],
          })),
        },
        cashSession: {
          findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })),
        },
        financialTransaction: {
          aggregate: vi.fn(async () => ({ _sum: { amount: 400 } })),
        },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    const result = await payPendingInvoice("inv1", "sess1", 900);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/dépasse le reste à payer/);
  });

  it("refuse d'encaisser sans session de caisse ouverte", async () => {
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PENDING", patientId: "p1", organizationId: "org1" })),
        },
        cashSession: {
          findUnique: vi.fn(async () => null),
        },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    const result = await payPendingInvoice("inv1", "sess1", 1000);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Aucune session de caisse ouverte/);
  });

  it("refuse de régler une facture déjà intégralement réglée", async () => {
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PAID" })),
        },
        cashSession: {
          findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })),
        },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    const result = await payPendingInvoice("inv1", "sess1", 500);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/intégralement réglée/);
  });

  it("catégorise un paiement d'examen labo en LAB_EXAM_FEE (pas SERVICE_FEE)", async () => {
    const financialTransactionCreate = vi.fn(async ({ data }: any) => ({ id: "tx1", ...data }));
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PENDING",
            organizationId: "org1",
            items: [{ type: "LAB", description: "Analyse : NFS", quantity: 1, unitPrice: 1500, amount: 1500 }],
          })),
          update: vi.fn(async () => ({})),
        },
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        financialTransaction: {
          create: financialTransactionCreate,
          aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
        },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    const result = await payPendingInvoice("inv1", "sess1", 1500);

    expect(result.success).toBe(true);
    expect(financialTransactionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ category: "LAB_EXAM_FEE" }) })
    );
  });

  it("priorise PHARMACY_SALE sur un panier mixte PHARMACY + LAB", async () => {
    const financialTransactionCreate = vi.fn(async ({ data }: any) => ({ id: "tx1", ...data }));
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PENDING",
            organizationId: "org1",
            items: [
              { type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 1, unitPrice: 500, amount: 500 },
              { type: "LAB", description: "Analyse : NFS", quantity: 1, unitPrice: 1500, amount: 1500 },
            ],
          })),
          update: vi.fn(async () => ({})),
        },
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        financialTransaction: {
          create: financialTransactionCreate,
          aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
        },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    const result = await payPendingInvoice("inv1", "sess1", 2000);

    expect(result.success).toBe(true);
    expect(financialTransactionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ category: "PHARMACY_SALE" }) })
    );
  });

  it("reporte dispensedQuantity vers le nouveau panier lors du premier règlement (correctif reconcileItemsWithPriorDispense)", async () => {
    const pendingInvoiceUpdate = vi.fn(async () => ({}));
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PENDING",
            organizationId: "org1",
            // 3 boîtes déjà remises en pharmacie avant ce tout premier règlement.
            items: [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 5, unitPrice: 500, amount: 2500, dispensedQuantity: 3 }],
          })),
          update: pendingInvoiceUpdate,
        },
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        financialTransaction: {
          create: vi.fn(async ({ data }: any) => ({ id: "tx1", ...data })),
          aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
        },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    // Le caissier ressaisit le même panier (même quantité totale, sans dispensedQuantity — ce
    // champ n'est jamais fourni par l'UI de caisse).
    const result = await payPendingInvoice("inv1", "sess1", 2500, [
      { type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 5, unitPrice: 500, amount: 2500 },
    ]);

    expect(result.success).toBe(true);
    expect(pendingInvoiceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ items: [expect.objectContaining({ dispensedQuantity: 3 })] }) })
    );
  });

  it("refuse un nouveau panier dont la quantité redescend sous ce qui a déjà été remis", async () => {
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PENDING",
            organizationId: "org1",
            items: [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 5, unitPrice: 500, amount: 2500, dispensedQuantity: 3 }],
          })),
          update: vi.fn(async () => ({})),
        },
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        financialTransaction: { aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })) },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    // Le caissier réduit la quantité à 2, alors que 3 ont déjà été physiquement remises.
    const result = await payPendingInvoice("inv1", "sess1", 1000, [
      { type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 2, unitPrice: 500, amount: 1000 },
    ]);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/ne peut pas descendre en dessous/);
  });

  it("refuse de retirer du panier une ligne déjà remise en pharmacie", async () => {
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PENDING",
            organizationId: "org1",
            items: [
              { type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 5, unitPrice: 500, amount: 2500, dispensedQuantity: 3 },
              { type: "SERVICE", description: "Consultation", quantity: 1, unitPrice: 1000, amount: 1000 },
            ],
          })),
          update: vi.fn(async () => ({})),
        },
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        financialTransaction: { aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })) },
      },
    }));
    const { payPendingInvoice } = await import("./finance");

    // Le caissier ressaisit un panier qui a "oublié" la ligne Paracétamol déjà partiellement remise.
    const result = await payPendingInvoice("inv1", "sess1", 1000, [
      { type: "SERVICE", description: "Consultation", quantity: 1, unitPrice: 1000, amount: 1000 },
    ]);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/il ne peut pas être retiré/);
  });
});

describe("createCaisseSale", () => {
  it("règle intégralement par défaut quand amountReceived est omis (comportement inchangé)", async () => {
    const pendingInvoiceCreate = vi.fn(async ({ data }: any) => ({ id: "inv1", ...data }));
    const financialTransactionCreate = vi.fn(async ({ data }: any) => ({ id: "tx1", ...data }));

    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        pendingInvoice: { create: pendingInvoiceCreate },
        financialTransaction: { create: financialTransactionCreate },
      },
    }));
    const { createCaisseSale } = await import("./finance");

    const result = await createCaisseSale({
      cashSessionId: "sess1",
      customPatientPhone: "699 11 22 33",
      items: [{ type: "PHARMACY", description: "Paracétamol", quantity: 2, unitPrice: 500, amount: 1000 }],
    });

    expect(result.success).toBe(true);
    expect(pendingInvoiceCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "PAID" }) }));
    expect(financialTransactionCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amount: 1000, pendingInvoiceId: "inv1" }) }));
  });

  it("crée une facture PARTIAL quand amountReceived est inférieur au total du panier", async () => {
    const pendingInvoiceCreate = vi.fn(async ({ data }: any) => ({ id: "inv1", ...data }));
    const financialTransactionCreate = vi.fn(async ({ data }: any) => ({ id: "tx1", ...data }));

    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        pendingInvoice: { create: pendingInvoiceCreate },
        financialTransaction: { create: financialTransactionCreate },
      },
    }));
    const { createCaisseSale } = await import("./finance");

    const result = await createCaisseSale({
      cashSessionId: "sess1",
      customPatientPhone: "699 11 22 33",
      items: [{ type: "PHARMACY", description: "Paracétamol", quantity: 2, unitPrice: 500, amount: 1000 }],
      amountReceived: 400,
    });

    expect(result.success).toBe(true);
    expect(result.data?.remainingDue).toBe(600);
    expect(pendingInvoiceCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "PARTIAL" }) }));
    expect(financialTransactionCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amount: 400 }) }));
  });

  it("crée quand même une FinancialTransaction à 0 FCFA pour une vente 100% à crédit (client comptant)", async () => {
    const pendingInvoiceCreate = vi.fn(async ({ data }: any) => ({ id: "inv1", ...data }));
    const financialTransactionCreate = vi.fn(async ({ data }: any) => ({ id: "tx1", ...data }));

    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        pendingInvoice: { create: pendingInvoiceCreate },
        financialTransaction: { create: financialTransactionCreate },
      },
    }));
    const { createCaisseSale } = await import("./finance");

    const result = await createCaisseSale({
      cashSessionId: "sess1",
      customPatientPhone: "699 11 22 33",
      items: [{ type: "PHARMACY", description: "Paracétamol", quantity: 2, unitPrice: 500, amount: 1000 }],
      amountReceived: 0,
    });

    expect(result.success).toBe(true);
    expect(pendingInvoiceCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "PENDING" }) }));
    // Garde-fou : sans cette transaction (même à 0), le ticket d'une vente 100% à crédit ne peut
    // ni s'afficher ni s'imprimer (InvoiceModal/invoice-pdf.tsx n'ont alors rien à lire).
    expect(financialTransactionCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amount: 0 }) }));
  });

  it("refuse un panier contenant un médicament dont la vente est bloquée, cite le motif et ne crée aucun ticket", async () => {
    const pendingInvoiceCreate = vi.fn();
    const financialTransactionCreate = vi.fn();

    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        pharmacyItem: {
          findMany: vi.fn(async () => [
            { id: "item1", name: "Paracétamol", dosage: "500mg", saleBlockedAt: new Date(), saleBlockedReason: "rappel de lot" },
            { id: "item2", name: "Amoxicilline", dosage: null, saleBlockedAt: null, saleBlockedReason: null },
          ]),
        },
        pendingInvoice: { create: pendingInvoiceCreate },
        financialTransaction: { create: financialTransactionCreate },
      },
    }));
    const { createCaisseSale } = await import("./finance");

    const result = await createCaisseSale({
      cashSessionId: "sess1",
      customPatientPhone: "699 11 22 33",
      items: [
        { type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol (500mg)", quantity: 1, unitPrice: 500, amount: 500 },
        { type: "PHARMACY", pharmacyItemId: "item2", description: "Amoxicilline", quantity: 1, unitPrice: 800, amount: 800 },
      ],
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Vente bloquée par le coordinateur/);
    expect(result.error).toMatch(/Paracétamol \(500mg\)/);
    expect(result.error).toMatch(/rappel de lot/);
    // Seul le produit bloqué est cité : l'autre ligne du panier n'y est pas mêlée.
    expect(result.error).not.toMatch(/Amoxicilline/);
    expect(pendingInvoiceCreate).not.toHaveBeenCalled();
    expect(financialTransactionCreate).not.toHaveBeenCalled();
  });

  it("accepte un panier dont les médicaments ne sont pas bloqués", async () => {
    const pendingInvoiceCreate = vi.fn(async ({ data }: any) => ({ id: "inv1", ...data }));

    vi.doMock("@/lib/db", () => ({
      prisma: {
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        pharmacyItem: {
          findMany: vi.fn(async () => [{ id: "item2", name: "Amoxicilline", dosage: null, saleBlockedAt: null, saleBlockedReason: null }]),
        },
        pendingInvoice: { create: pendingInvoiceCreate },
        financialTransaction: { create: vi.fn(async ({ data }: any) => ({ id: "tx1", ...data })) },
      },
    }));
    const { createCaisseSale } = await import("./finance");

    const result = await createCaisseSale({
      cashSessionId: "sess1",
      customPatientPhone: "699 11 22 33",
      items: [{ type: "PHARMACY", pharmacyItemId: "item2", description: "Amoxicilline", quantity: 1, unitPrice: 800, amount: 800 }],
    });

    expect(result.success).toBe(true);
    expect(pendingInvoiceCreate).toHaveBeenCalled();
  });
});

describe("payPendingInvoice — produits dont la vente est bloquée", () => {
  function mockDb(pendingItems: any[], pharmacyItemFindMany: any) {
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PENDING", patientId: null, organizationId: "org1", items: pendingItems })),
          update: vi.fn(async () => ({})),
        },
        cashSession: { findUnique: vi.fn(async () => ({ id: "sess1", status: "OPEN", organizationId: "org1" })) },
        financialTransaction: {
          create: vi.fn(async ({ data }: any) => ({ id: "tx1", ...data })),
          aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
        },
        pharmacyItem: { findMany: pharmacyItemFindMany },
      },
    }));
  }

  it("refuse d'AJOUTER à un ticket un médicament bloqué (panier modifiable au premier règlement)", async () => {
    const findMany = vi.fn(async () => [
      { id: "itemB", name: "Ibuprofène", dosage: null, saleBlockedAt: new Date(), saleBlockedReason: "produit périmé" },
    ]);
    mockDb([{ type: "SERVICE", description: "Consultation", quantity: 1, unitPrice: 1000, amount: 1000 }], findMany);
    const { payPendingInvoice } = await import("./finance");

    const result = await payPendingInvoice("inv1", "sess1", 1000, [
      { type: "SERVICE", description: "Consultation", quantity: 1, unitPrice: 1000, amount: 1000 },
      { type: "PHARMACY", pharmacyItemId: "itemB", description: "Ibuprofène", quantity: 1, unitPrice: 300, amount: 300 },
    ]);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Vente bloquée par le coordinateur/);
    expect(result.error).toMatch(/produit périmé/);
  });

  it("laisse encaisser tel quel un ticket qui contenait DÉJÀ le produit avant son blocage (pas de patient coincé)", async () => {
    const findMany = vi.fn(async () => []);
    const existing = { type: "PHARMACY" as const, pharmacyItemId: "itemB", description: "Ibuprofène", quantity: 1, unitPrice: 300, amount: 300 };
    mockDb([existing], findMany);
    const { payPendingInvoice } = await import("./finance");

    const result = await payPendingInvoice("inv1", "sess1", 300, [existing]);

    expect(result.success).toBe(true);
    // Rien de nouveau dans le panier : aucune vérification de blocage n'a même besoin d'interroger la base.
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("dispenseAtCashier — remise directe à la caisse", () => {
  function setup(items: any[], user = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" }) {
    authState.user = user;
    const pharmacyItemUpdate = vi.fn(async () => ({}));
    const pendingInvoiceUpdate = vi.fn(async () => ({}));
    const tx = {
      pharmacyItem: {
        findMany: vi.fn(async () => [{ id: "item1", name: "Paracétamol", stockQuantity: 10, reorderLevel: 5 }]),
        update: pharmacyItemUpdate,
      },
      stockPurchase: { findMany: vi.fn(async () => []) },
      pendingInvoice: {
        findUnique: vi.fn(async () => ({ items: structuredClone(items), dispensedAt: null, labConsumablesDispensedAt: null, status: "PENDING" })),
        update: pendingInvoiceUpdate,
      },
      prescription: { update: vi.fn(async () => ({})) },
    };
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PENDING", organizationId: "org1", items, dispensedAt: null, prescriptions: [], labOrders: [] })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    return { pharmacyItemUpdate, pendingInvoiceUpdate };
  }

  it("remet tout le reste des médicaments, même sur un ticket non payé (vente à crédit), sans redemander la référence", async () => {
    const { pharmacyItemUpdate, pendingInvoiceUpdate } = setup([
      { type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 3, unitPrice: 500, amount: 1500, dispensedQuantity: 1 },
      { type: "SERVICE", description: "Consultation", quantity: 1, unitPrice: 2000, amount: 2000 },
    ]);
    const { dispenseAtCashier } = await import("./finance");
    const result = await dispenseAtCashier("inv1");
    expect(result.success).toBe(true);
    expect(pharmacyItemUpdate).toHaveBeenCalledWith({ where: { id: "item1" }, data: { stockQuantity: { decrement: 2 } } });
    expect(pendingInvoiceUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ dispensedAt: expect.any(Date) }) }));
  });

  it("refuse un caissier qui n'est pas pharmacien", async () => {
    const { pharmacyItemUpdate } = setup([{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 1, unitPrice: 500, amount: 500 }], {
      id: "c1",
      role: "CASHIER",
      organizationId: "org1",
    });
    const { dispenseAtCashier } = await import("./finance");
    const result = await dispenseAtCashier("inv1");
    expect(result.success).toBe(false);
    expect(pharmacyItemUpdate).not.toHaveBeenCalled();
  });
});

describe("dispensePendingInvoice", () => {
  it("décrémente le stock, incrémente dispensedQuantity et pose dispensedAt pour un PHARMACIST", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;

    const pharmacyItemUpdate = vi.fn(async () => ({}));
    const pendingInvoiceUpdate = vi.fn(async () => ({}));
    const items = [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 2, unitPrice: 500, amount: 1000 }];

    const tx = {
      pharmacyItem: {
        findMany: vi.fn(async () => [{ id: "item1", name: "Paracétamol", stockQuantity: 10, reorderLevel: 5 }]),
        update: pharmacyItemUpdate,
      },
      stockPurchase: { findMany: vi.fn(async () => []) },
      pendingInvoice: {
        // Relecture fraîche à l'intérieur de la transaction — cf. commentaire de
        // dispensePendingInvoice sur la protection contre les remises concurrentes.
        findUnique: vi.fn(async () => ({ items, dispensedAt: null, labConsumablesDispensedAt: null, status: "PAID" })),
        update: pendingInvoiceUpdate,
      },
      prescription: { update: vi.fn(async () => ({})) },
    };

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PAID",
            organizationId: "org1",
            items,
            prescriptions: [],
            labOrders: [],
          })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { dispensePendingInvoice } = await import("./finance");

    // "inv1" tient déjà en 6 caractères : la référence attendue est son propre id en majuscules.
    const result = await dispensePendingInvoice("inv1", "INV1", [{ index: 0, quantity: 2 }]);

    expect(result.success).toBe(true);
    expect(result.data?.fullyDispensedNow).toBe(true);
    expect(pharmacyItemUpdate).toHaveBeenCalledWith({
      where: { id: "item1" },
      data: { stockQuantity: { decrement: 2 } },
    });
    expect(pendingInvoiceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "inv1" },
        data: expect.objectContaining({
          items: [expect.objectContaining({ pharmacyItemId: "item1", dispensedQuantity: 2 })],
          dispensedAt: expect.any(Date),
        }),
      })
    );
  });

  it("remet une partie seulement d'une ligne : dispensedAt n'est PAS posé, le reste reste disponible", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;

    const pharmacyItemUpdate = vi.fn(async () => ({}));
    const pendingInvoiceUpdate = vi.fn(async () => ({}));
    const items = [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 5, unitPrice: 500, amount: 2500 }];

    const tx = {
      pharmacyItem: {
        findMany: vi.fn(async () => [{ id: "item1", name: "Paracétamol", stockQuantity: 10, reorderLevel: 5 }]),
        update: pharmacyItemUpdate,
      },
      stockPurchase: { findMany: vi.fn(async () => []) },
      pendingInvoice: {
        findUnique: vi.fn(async () => ({ items, dispensedAt: null, labConsumablesDispensedAt: null, status: "PENDING" })),
        update: pendingInvoiceUpdate,
      },
      prescription: { update: vi.fn(async () => ({})) },
    };

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PENDING", // rien reçu — vente à crédit
            organizationId: "org1",
            items,
            prescriptions: [],
            labOrders: [],
          })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { dispensePendingInvoice } = await import("./finance");

    // 3 boîtes sur 5 données lors de cette visite.
    const result = await dispensePendingInvoice("inv1", "INV1", [{ index: 0, quantity: 3 }]);

    expect(result.success).toBe(true);
    expect(result.data?.fullyDispensedNow).toBe(false);
    expect(pharmacyItemUpdate).toHaveBeenCalledWith({ where: { id: "item1" }, data: { stockQuantity: { decrement: 3 } } });
    expect(pendingInvoiceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          items: [expect.objectContaining({ dispensedQuantity: 3 })],
        }),
      })
    );
    // dispensedAt absent de l'appel (pas juste undefined) : pas encore intégralement remis.
    const [[{ data }]] = pendingInvoiceUpdate.mock.calls as any[];
    expect("dispensedAt" in data).toBe(false);
  });

  it("progression sur deux visites : la deuxième complète la ligne et pose dispensedAt", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;

    // État partagé simulant la persistance entre les deux appels successifs.
    const items = [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 5, unitPrice: 500, amount: 2500, dispensedQuantity: 3 }];
    const pendingInvoiceUpdate = vi.fn(async ({ data }: any) => { if (data.items) items[0] = data.items[0]; return {}; });

    const tx = {
      pharmacyItem: {
        findMany: vi.fn(async () => [{ id: "item1", name: "Paracétamol", stockQuantity: 10, reorderLevel: 5 }]),
        update: vi.fn(async () => ({})),
      },
      stockPurchase: { findMany: vi.fn(async () => []) },
      pendingInvoice: {
        findUnique: vi.fn(async () => ({ items, dispensedAt: null, labConsumablesDispensedAt: null, status: "PENDING" })),
        update: pendingInvoiceUpdate,
      },
      prescription: { update: vi.fn(async () => ({})) },
    };

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PENDING", organizationId: "org1", items, prescriptions: [], labOrders: [] })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { dispensePendingInvoice } = await import("./finance");

    // Reste 2 (5 commandées, 3 déjà remises lors d'une visite précédente).
    const result = await dispensePendingInvoice("inv1", "INV1", [{ index: 0, quantity: 2 }]);

    expect(result.success).toBe(true);
    expect(result.data?.fullyDispensedNow).toBe(true);
    expect(pendingInvoiceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ items: [expect.objectContaining({ dispensedQuantity: 5 })], dispensedAt: expect.any(Date) }) })
    );
  });

  it("rejette une quantité demandée supérieure au reste disponible sur une ligne, sans toucher au stock", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;

    const pharmacyItemUpdate = vi.fn(async () => ({}));
    const items = [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 2, unitPrice: 500, amount: 1000, dispensedQuantity: 1 }];

    const tx = {
      pharmacyItem: { findMany: vi.fn(async () => [{ id: "item1", name: "Paracétamol", stockQuantity: 10, reorderLevel: 5 }]), update: pharmacyItemUpdate },
      stockPurchase: { findMany: vi.fn(async () => []) },
      pendingInvoice: {
        findUnique: vi.fn(async () => ({ items, dispensedAt: null, labConsumablesDispensedAt: null, status: "PENDING" })),
        update: vi.fn(async () => ({})),
      },
      prescription: { update: vi.fn(async () => ({})) },
    };

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PENDING", organizationId: "org1", items, prescriptions: [], labOrders: [] })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { dispensePendingInvoice } = await import("./finance");

    // Reste seulement 1 (2 commandées, 1 déjà remise) — on en demande 2.
    const result = await dispensePendingInvoice("inv1", "INV1", [{ index: 0, quantity: 2 }]);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/supérieure au reste disponible/);
    expect(pharmacyItemUpdate).not.toHaveBeenCalled();
  });

  it("rejette un index de ligne invalide ou non PHARMACY", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;

    const items = [
      { type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 2, unitPrice: 500, amount: 1000 },
      { type: "SERVICE", description: "Consultation", quantity: 1, unitPrice: 1000, amount: 1000 },
    ];
    const tx = {
      pharmacyItem: { findMany: vi.fn(async () => [{ id: "item1", name: "Paracétamol", stockQuantity: 10, reorderLevel: 5 }]), update: vi.fn(async () => ({})) },
      stockPurchase: { findMany: vi.fn(async () => []) },
      pendingInvoice: {
        findUnique: vi.fn(async () => ({ items, dispensedAt: null, labConsumablesDispensedAt: null, status: "PENDING" })),
        update: vi.fn(async () => ({})),
      },
      prescription: { update: vi.fn(async () => ({})) },
    };

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PENDING", organizationId: "org1", items, prescriptions: [], labOrders: [] })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { dispensePendingInvoice } = await import("./finance");

    // index 1 pointe vers la ligne SERVICE, pas une ligne PHARMACY.
    const result = await dispensePendingInvoice("inv1", "INV1", [{ index: 1, quantity: 1 }]);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Ligne invalide/);
  });

  it("décrémente les produits consommés d'un examen labo lié, même avec une seule ligne SERVICE dans le panier", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;

    const pharmacyItemUpdates: any[] = [];
    const items = [{ type: "SERVICE", description: "Analyse : Exam A", quantity: 1, unitPrice: 1800, amount: 1800 }];
    const labOrders = [
      {
        id: "order1",
        testDetails: [
          {
            testName: "Exam A",
            basePrice: 500,
            consumables: [
              { pharmacyItemId: "x", name: "Produit X", quantity: 2, unitPrice: 500 },
              { pharmacyItemId: "y", name: "Produit Y", quantity: 1, unitPrice: 300 },
            ],
            totalPrice: 1800,
          },
        ],
      },
    ];
    const tx = {
      pharmacyItem: {
        findMany: vi.fn(async ({ where }: any) => where.id.in.map((id: string) => ({ id, name: `Produit ${id}`, stockQuantity: 10, reorderLevel: 5 }))),
        update: vi.fn(async (args: any) => { pharmacyItemUpdates.push(args); return {}; }),
      },
      stockPurchase: { findMany: vi.fn(async () => []) },
      pendingInvoice: {
        findUnique: vi.fn(async () => ({ items, dispensedAt: null, labConsumablesDispensedAt: null, status: "PARTIAL" })),
        update: vi.fn(async () => ({})),
      },
      prescription: { update: vi.fn(async () => ({})) },
    };

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PARTIAL",
            organizationId: "org1",
            items,
            prescriptions: [],
            labOrders,
          })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { dispensePendingInvoice } = await import("./finance");

    // Aucune ligne PHARMACY dans ce panier (SERVICE seul) : lines vide, seuls les consommables
    // labo sont décomptés.
    const result = await dispensePendingInvoice("inv1", "INV1", []);

    expect(result.success).toBe(true);
    expect(pharmacyItemUpdates).toContainEqual({ where: { id: "x" }, data: { stockQuantity: { decrement: 2 } } });
    expect(pharmacyItemUpdates).toContainEqual({ where: { id: "y" }, data: { stockQuantity: { decrement: 1 } } });
  });

  it("ticket à nombreuses lignes : lectures groupées (produits + lots) et écritures groupées par quantité identique, FEFO respecté, un même produit sur deux lignes additionné", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;

    // a, b, c à 6 unités ; d à 10 ; e à 1 ; "a" apparaît sur deux lignes (4 + 2 = 6).
    const items = [
      { type: "PHARMACY", pharmacyItemId: "a", description: "A", quantity: 4, unitPrice: 100, amount: 400 },
      { type: "PHARMACY", pharmacyItemId: "a", description: "A (bis)", quantity: 2, unitPrice: 100, amount: 200 },
      { type: "PHARMACY", pharmacyItemId: "b", description: "B", quantity: 6, unitPrice: 100, amount: 600 },
      { type: "PHARMACY", pharmacyItemId: "c", description: "C", quantity: 6, unitPrice: 100, amount: 600 },
      { type: "PHARMACY", pharmacyItemId: "d", description: "D", quantity: 10, unitPrice: 100, amount: 1000 },
      { type: "PHARMACY", pharmacyItemId: "e", description: "E", quantity: 1, unitPrice: 100, amount: 100 },
    ];

    const pharmacyItemFindMany = vi.fn(async ({ where }: any) =>
      where.id.in.map((id: string) => ({ id, name: `Produit ${id}`, stockQuantity: 50, reorderLevel: 5 }))
    );
    const pharmacyItemUpdate = vi.fn(async () => ({}));
    const pharmacyItemUpdateMany = vi.fn(async () => ({ count: 0 }));
    // Produit d : deux lots, celui qui périme d'abord (lot-d1, 4 unités) doit être vidé en premier,
    // puis le reste (6 unités) pris sur lot-d2 (qui en compte 20) — consommation partielle.
    // Produit e : un lot de 1 unité, entièrement consommé.
    const lots = [
      { id: "lot-d1", pharmacyItemId: "d", remainingQuantity: 4, purchasePrice: 100 },
      { id: "lot-d2", pharmacyItemId: "d", remainingQuantity: 20, purchasePrice: 120 },
      { id: "lot-e1", pharmacyItemId: "e", remainingQuantity: 1, purchasePrice: 50 },
    ];
    const stockPurchaseFindMany = vi.fn(async () => lots);
    const stockPurchaseUpdate = vi.fn(async () => ({}));
    const stockPurchaseUpdateMany = vi.fn(async () => ({ count: 0 }));

    const tx = {
      pharmacyItem: { findMany: pharmacyItemFindMany, update: pharmacyItemUpdate, updateMany: pharmacyItemUpdateMany },
      stockPurchase: { findMany: stockPurchaseFindMany, update: stockPurchaseUpdate, updateMany: stockPurchaseUpdateMany },
      pendingInvoice: {
        findUnique: vi.fn(async () => ({ items, dispensedAt: null, labConsumablesDispensedAt: null, status: "PAID" })),
        update: vi.fn(async () => ({})),
      },
      prescription: { update: vi.fn(async () => ({})) },
    };

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PAID", organizationId: "org1", items, prescriptions: [], labOrders: [] })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { dispensePendingInvoice } = await import("./finance");

    const result = await dispensePendingInvoice("inv1", "INV1", items.map((it, index) => ({ index, quantity: it.quantity })));

    expect(result.success).toBe(true);

    // Une seule lecture pour tous les produits, une seule pour tous les lots — pas une par ligne.
    expect(pharmacyItemFindMany).toHaveBeenCalledTimes(1);
    expect(pharmacyItemFindMany.mock.calls[0][0].where.id.in.sort()).toEqual(["a", "b", "c", "d", "e"]);
    expect(stockPurchaseFindMany).toHaveBeenCalledTimes(1);

    // Lots : lot-e1 est vidé en entier (updateMany à 0) ; lot-d1 (4) aussi ; lot-d2 est entamé de 6.
    expect(stockPurchaseUpdateMany).toHaveBeenCalledTimes(1);
    const [[fullyConsumedCall]] = stockPurchaseUpdateMany.mock.calls as any[];
    expect(fullyConsumedCall.data).toEqual({ remainingQuantity: 0 });
    expect(fullyConsumedCall.where.id.in.sort()).toEqual(["lot-d1", "lot-e1"]);
    expect(stockPurchaseUpdate).toHaveBeenCalledTimes(1);
    expect(stockPurchaseUpdate).toHaveBeenCalledWith({ where: { id: "lot-d2" }, data: { remainingQuantity: { decrement: 6 } } });

    // Stock agrégé : a, b, c à 6 partagent un seul updateMany ; d (10) et e (1) : un update chacun.
    expect(pharmacyItemUpdateMany).toHaveBeenCalledTimes(1);
    const [[groupedCall]] = pharmacyItemUpdateMany.mock.calls as any[];
    expect(groupedCall.data).toEqual({ stockQuantity: { decrement: 6 } });
    expect(groupedCall.where.id.in.sort()).toEqual(["a", "b", "c"]);
    expect(pharmacyItemUpdate).toHaveBeenCalledWith({ where: { id: "d" }, data: { stockQuantity: { decrement: 10 } } });
    expect(pharmacyItemUpdate).toHaveBeenCalledWith({ where: { id: "e" }, data: { stockQuantity: { decrement: 1 } } });
  });

  it("refuse une remise dont deux lignes du même produit dépassent ensemble le stock, même si chacune passerait isolément", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;

    const items = [
      { type: "PHARMACY", pharmacyItemId: "a", description: "A", quantity: 6, unitPrice: 100, amount: 600 },
      { type: "PHARMACY", pharmacyItemId: "a", description: "A (bis)", quantity: 6, unitPrice: 100, amount: 600 },
    ];
    const tx = {
      // Stock de 10 : chaque ligne (6) passerait seule, mais 12 > 10 au total.
      pharmacyItem: { findMany: vi.fn(async () => [{ id: "a", name: "Produit A", stockQuantity: 10, reorderLevel: 5 }]), update: vi.fn(), updateMany: vi.fn() },
      stockPurchase: { findMany: vi.fn(async () => []), update: vi.fn(), updateMany: vi.fn() },
      pendingInvoice: {
        findUnique: vi.fn(async () => ({ items, dispensedAt: null, labConsumablesDispensedAt: null, status: "PAID" })),
        update: vi.fn(async () => ({})),
      },
      prescription: { update: vi.fn(async () => ({})) },
    };
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PAID", organizationId: "org1", items, prescriptions: [], labOrders: [] })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { dispensePendingInvoice } = await import("./finance");

    const result = await dispensePendingInvoice("inv1", "INV1", [{ index: 0, quantity: 6 }, { index: 1, quantity: 6 }]);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Stock insuffisant pour "Produit A"\. Disponible: 10, Demandé: 12/);
    expect(tx.pharmacyItem.update).not.toHaveBeenCalled();
    expect(tx.pharmacyItem.updateMany).not.toHaveBeenCalled();
  });

  it("ne redécompte pas les consommables labo une deuxième fois sur un appel ultérieur", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;

    const pharmacyItemUpdates: any[] = [];
    const items = [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 2, unitPrice: 500, amount: 1000, dispensedQuantity: 0 }];
    const labOrders = [
      { id: "order1", testDetails: [{ testName: "Exam A", basePrice: 500, consumables: [{ pharmacyItemId: "x", name: "Produit X", quantity: 2, unitPrice: 500 }], totalPrice: 1500 }] },
    ];
    const tx = {
      pharmacyItem: {
        findMany: vi.fn(async ({ where }: any) => where.id.in.map((id: string) => ({ id, name: `Produit ${id}`, stockQuantity: 10, reorderLevel: 5 }))),
        update: vi.fn(async (args: any) => { pharmacyItemUpdates.push(args); return {}; }),
      },
      stockPurchase: { findMany: vi.fn(async () => []) },
      // Consommables labo DÉJÀ réglés lors d'une visite précédente.
      pendingInvoice: {
        findUnique: vi.fn(async () => ({ items, dispensedAt: null, labConsumablesDispensedAt: new Date("2026-01-01"), status: "PENDING" })),
        update: vi.fn(async () => ({})),
      },
      prescription: { update: vi.fn(async () => ({})) },
    };

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PENDING", organizationId: "org1", items, prescriptions: [], labOrders })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { dispensePendingInvoice } = await import("./finance");

    const result = await dispensePendingInvoice("inv1", "INV1", [{ index: 0, quantity: 2 }]);

    expect(result.success).toBe(true);
    // Seule la ligne pharmacie (item1) est décomptée — pas le produit "x" du labo, déjà réglé.
    expect(pharmacyItemUpdates).toEqual([{ where: { id: "item1" }, data: { stockQuantity: { decrement: 2 } } }]);
  });

  it("ne marque une Prescription DISPENSED que lorsque la remise est désormais complète", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;

    const prescriptionUpdate = vi.fn(async () => ({}));
    const items = [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 4, unitPrice: 500, amount: 2000 }];
    const tx = {
      pharmacyItem: { findMany: vi.fn(async () => [{ id: "item1", name: "Paracétamol", stockQuantity: 10, reorderLevel: 5 }]), update: vi.fn(async () => ({})) },
      stockPurchase: { findMany: vi.fn(async () => []) },
      pendingInvoice: {
        findUnique: vi.fn(async () => ({ items, dispensedAt: null, labConsumablesDispensedAt: null, status: "PENDING" })),
        update: vi.fn(async () => ({})),
      },
      prescription: { update: prescriptionUpdate },
    };

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PENDING", organizationId: "org1", items, prescriptions: [{ id: "presc1" }], labOrders: [] })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { dispensePendingInvoice } = await import("./finance");

    // Remise partielle (2 sur 4) : la prescription ne doit PAS être marquée DISPENSED.
    const partial = await dispensePendingInvoice("inv1", "INV1", [{ index: 0, quantity: 2 }]);
    expect(partial.success).toBe(true);
    expect(prescriptionUpdate).not.toHaveBeenCalled();
  });

  it("refuse si l'examen labo lié ne consomme aucun produit (rien à remettre)", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;
    const transactionFn = vi.fn();
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PAID",
            organizationId: "org1",
            items: [{ type: "SERVICE", description: "Analyse : Exam B", quantity: 1, unitPrice: 500, amount: 500 }],
            prescriptions: [],
            labOrders: [{ id: "order1", testDetails: [{ testName: "Exam B", basePrice: 500, consumables: [], totalPrice: 500 }] }],
          })),
        },
        $transaction: transactionFn,
      },
    }));
    const { dispensePendingInvoice } = await import("./finance");

    const result = await dispensePendingInvoice("inv1", "INV1");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/aucun médicament à remettre/);
    expect(transactionFn).not.toHaveBeenCalled();
  });

  it("refuse une CASHIER — la remise est réservée aux pharmacien(ne)s et au coordinateur", async () => {
    const cashierUser = { id: "cash1", role: "CASHIER", organizationId: "org1" };
    authState.user = cashierUser;
    vi.doMock("@/lib/db", () => ({ prisma: {} }));

    const { dispensePendingInvoice } = await import("./finance");
    const result = await dispensePendingInvoice("inv1", "INV1");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/pharmacien/i);
  });

  it("refuse de dispenser une facture déjà remise", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PAID",
            organizationId: "org1",
            dispensedAt: new Date(),
            items: [],
            prescriptions: [],
          })),
        },
      },
    }));

    const { dispensePendingInvoice } = await import("./finance");
    const result = await dispensePendingInvoice("inv1", "INV1");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/déjà été remis/);
  });

  it("refuse de dispenser si la référence saisie ne correspond pas au ticket (sans toucher au stock)", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;

    const transactionFn = vi.fn();
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            status: "PAID",
            organizationId: "org1",
            items: [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 2, unitPrice: 500, amount: 1000 }],
            prescriptions: [],
          })),
        },
        $transaction: transactionFn,
      },
    }));

    const { dispensePendingInvoice } = await import("./finance");
    const result = await dispensePendingInvoice("inv1", "WRONG1");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Référence incorrecte/);
    expect(transactionFn).not.toHaveBeenCalled();
  });
});

describe("cancelDispense", () => {
  it("réintègre le stock (nouveau lot valorisé au coût moyen), remet dispensedQuantity à 0, dispensedAt à null, et l'ordonnance à SENT_TO_PHARMACY — pour un COORDINATOR", async () => {
    const coordinatorUser = { id: "coord1", role: "COORDINATOR", organizationId: "org1" };
    authState.user = coordinatorUser;

    const pharmacyItemUpdate = vi.fn(async () => ({}));
    const stockPurchaseCreate = vi.fn(async ({ data }: any) => ({ id: "sp1", ...data }));
    const stockAdjustmentCreate = vi.fn(async () => ({}));
    const pendingInvoiceUpdate = vi.fn(async () => ({}));
    const prescriptionUpdate = vi.fn(async () => ({}));
    const items = [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 5, unitPrice: 500, amount: 2500, dispensedQuantity: 2 }];

    const tx = {
      pendingInvoice: {
        findUnique: vi.fn(async () => ({ items, labConsumablesDispensedAt: null })),
        update: pendingInvoiceUpdate,
      },
      // Lots restants valorisés à 300 : coût moyen repris pour le nouveau lot de restitution.
      stockPurchase: { findMany: vi.fn(async () => [{ pharmacyItemId: "item1", remainingQuantity: 5, purchasePrice: 300 }]), create: stockPurchaseCreate },
      pharmacyItem: { update: pharmacyItemUpdate },
      stockAdjustment: { create: stockAdjustmentCreate },
      prescription: { update: prescriptionUpdate },
    };

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({
            id: "inv1",
            organizationId: "org1",
            items,
            prescriptions: [{ id: "presc1", status: "DISPENSED" }],
            labOrders: [],
          })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { cancelDispense } = await import("./finance");

    const result = await cancelDispense("inv1", "erreur du pharmacien");

    expect(result.success).toBe(true);
    expect(pharmacyItemUpdate).toHaveBeenCalledWith({ where: { id: "item1" }, data: { stockQuantity: { increment: 2 } } });
    expect(stockPurchaseCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          pharmacyItemId: "item1",
          quantity: 2,
          remainingQuantity: 2,
          purchasePrice: 300,
          totalCost: 600,
          batchNumber: "ANNULATION-REMISE",
        }),
      })
    );
    expect(stockAdjustmentCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ pharmacyItemId: "item1", quantityDelta: 2, reason: "DISPENSE_CANCELLED" }) })
    );
    expect(pendingInvoiceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          items: [expect.objectContaining({ dispensedQuantity: 0 })],
          dispensedAt: null,
        }),
      })
    );
    expect(prescriptionUpdate).toHaveBeenCalledWith({
      where: { id: "presc1" },
      data: { status: "SENT_TO_PHARMACY", dispensedById: null, dispensedAt: null },
    });
  });

  it("refuse pour un rôle autre que COORDINATOR (ex: le PHARMACIST qui a fait la remise ne peut pas se corriger seul)", async () => {
    const pharmacistUser = { id: "pharma1", role: "PHARMACIST", organizationId: "org1" };
    authState.user = pharmacistUser;
    vi.doMock("@/lib/db", () => ({ prisma: {} }));
    const { cancelDispense } = await import("./finance");

    const result = await cancelDispense("inv1");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/coordonnateur/);
  });

  it("refuse quand rien n'a été remis pour cette facture", async () => {
    const coordinatorUser = { id: "coord1", role: "COORDINATOR", organizationId: "org1" };
    authState.user = coordinatorUser;

    const items = [{ type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 5, unitPrice: 500, amount: 2500, dispensedQuantity: 0 }];
    const tx = {
      pendingInvoice: { findUnique: vi.fn(async () => ({ items, labConsumablesDispensedAt: null })) },
    };
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", organizationId: "org1", items, prescriptions: [], labOrders: [] })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));
    const { cancelDispense } = await import("./finance");

    const result = await cancelDispense("inv1");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/rien à annuler/);
  });
});

describe("closeUnpaidInvoice", () => {
  it("clôture un ticket PENDING sans toucher au stock ni créer d'écriture financière", async () => {
    const pendingInvoiceUpdate = vi.fn(async () => ({ id: "inv1", status: "CANCELLED" }));
    // Aucune propriété pharmacyItem/stockPurchase/financialTransaction sur ce mock : la clôture
    // doit se limiter à un seul document PendingInvoice, sans jamais y toucher.
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PENDING", organizationId: "org1" })),
          update: pendingInvoiceUpdate,
        },
      },
    }));
    const { closeUnpaidInvoice } = await import("./finance");

    const result = await closeUnpaidInvoice("inv1");

    expect(result.success).toBe(true);
    expect(pendingInvoiceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "inv1" },
        data: expect.objectContaining({ status: "CANCELLED", closedById: "user1" }),
      })
    );
  });

  it("clôture aussi un ticket PARTIAL", async () => {
    const pendingInvoiceUpdate = vi.fn(async () => ({ id: "inv1", status: "CANCELLED" }));
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PARTIAL", organizationId: "org1" })),
          update: pendingInvoiceUpdate,
        },
      },
    }));
    const { closeUnpaidInvoice } = await import("./finance");

    const result = await closeUnpaidInvoice("inv1");

    expect(result.success).toBe(true);
    expect(pendingInvoiceUpdate).toHaveBeenCalled();
  });

  it("refuse de clôturer une facture déjà PAID", async () => {
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PAID", organizationId: "org1" })),
          update: vi.fn(async () => ({})),
        },
      },
    }));
    const { closeUnpaidInvoice } = await import("./finance");

    const result = await closeUnpaidInvoice("inv1");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/déjà réglée intégralement ou déjà clôturée/);
  });

  it("refuse de clôturer une facture déjà CANCELLED", async () => {
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "CANCELLED", organizationId: "org1" })),
          update: vi.fn(async () => ({})),
        },
      },
    }));
    const { closeUnpaidInvoice } = await import("./finance");

    const result = await closeUnpaidInvoice("inv1");

    expect(result.success).toBe(false);
  });

  it("refuse un rôle non autorisé (ex: un rôle sans accès caisse)", async () => {
    authState.user = { id: "doc1", role: "PATIENT", organizationId: "org1" };
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PENDING", organizationId: "org1" })),
          update: vi.fn(async () => ({})),
        },
      },
    }));
    const { closeUnpaidInvoice } = await import("./finance");

    const result = await closeUnpaidInvoice("inv1");

    expect(result.success).toBe(false);
  });
});

describe("listPendingInvoices — forme de computeDispenseLines", () => {
  it("expose cartLines (index/dispensedQuantity/remainingQuantity) et labLines regroupées", async () => {
    const items = [
      { type: "PHARMACY", pharmacyItemId: "item1", description: "Paracétamol", quantity: 5, unitPrice: 500, amount: 2500, dispensedQuantity: 2 },
      { type: "SERVICE", description: "Consultation", quantity: 1, unitPrice: 1000, amount: 1000 },
    ];
    const labOrders = [
      { testDetails: [{ testName: "Exam A", consumables: [{ pharmacyItemId: "x", name: "Produit X", quantity: 2 }] }] },
    ];

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findMany: vi.fn(async () => [{ id: "inv1", organizationId: "org1", items, labOrders, createdAt: new Date() }]),
          count: vi.fn(async () => 1),
        },
        financialTransaction: { findMany: vi.fn(async () => []) },
      },
    }));
    const { listPendingInvoices } = await import("./finance");

    // activeUser par défaut (beforeEach global) : CASHIER — couvert par REGISTER_READ_ROLES.
    const result = await listPendingInvoices("org1");

    expect(result.success).toBe(true);
    const invoice = (result.data as any[])[0];
    expect(invoice.cartLines).toEqual([
      { index: 0, pharmacyItemId: "item1", description: "Paracétamol", quantity: 5, dispensedQuantity: 2, remainingQuantity: 3 },
    ]);
    expect(invoice.labLines).toEqual([{ description: "Produit X", quantity: 2 }]);
  });
});

describe("listFinancialTransactions", () => {
  it("attache invoiceTotalAmount et remainingDue à une transaction liée à une facture pas intégralement soldée (paiement échelonné)", async () => {
    const adminUser = { id: "admin1", role: "ADMIN", organizationId: "org1", organization: { type: "CLINIC" } };
    authState.user = adminUser;

    const items = [
      { type: "PHARMACY", pharmacyItemId: "item1", description: "Ceftriaxone", quantity: 1, unitPrice: 800, amount: 800 },
      { type: "PHARMACY", pharmacyItemId: "item2", description: "Atenor", quantity: 1, unitPrice: 1000, amount: 1000 },
    ];
    // Ce règlement précis (la dernière tranche imprimée) ne porte que 200 FCFA, alors que le
    // panier complet de la facture (déjà stocké sur `items`, cf. payPendingInvoice) totalise
    // 1800 FCFA — exactement le cas signalé (le reçu affichait 200 au lieu de 1800).
    const transaction = { id: "tx1", amount: 200, items, pendingInvoiceId: "inv1", pendingInvoice: { status: "PARTIAL", createdAt: new Date() } };

    const groupByCall = vi.fn(async () => [{ pendingInvoiceId: "inv1", _sum: { amount: 1600 } }]);
    vi.doMock("@/lib/db", () => ({
      prisma: {
        financialTransaction: {
          findMany: vi.fn(async () => [transaction]),
          count: vi.fn(async () => 1),
          aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
          groupBy: groupByCall,
        },
      },
    }));
    const { listFinancialTransactions } = await import("./finance");

    const result = await listFinancialTransactions({ organizationId: "org1" });

    expect(result.success).toBe(true);
    expect(groupByCall).toHaveBeenCalledWith(
      expect.objectContaining({ where: { pendingInvoiceId: { in: ["inv1"] } } })
    );
    const enriched = (result.data as any).transactions[0];
    expect(enriched.invoiceTotalAmount).toBe(1800);
    // 1600 déjà encaissé au total (toutes tranches confondues) sur une facture de 1800 : il reste 200 dus.
    expect(enriched.remainingDue).toBe(200);
    expect(enriched.status).toBe("PARTIAL");
    // Le montant de CETTE transaction précise reste inchangé (jamais écrasé par le cumul).
    expect(enriched.amount).toBe(200);
  });

  it("laisse une transaction sans facture liée inchangée (pas d'appel groupBy inutile)", async () => {
    const adminUser = { id: "admin1", role: "ADMIN", organizationId: "org1", organization: { type: "CLINIC" } };
    authState.user = adminUser;

    const transaction = { id: "tx1", amount: 5000, items: [], pendingInvoiceId: null };
    const groupByCall = vi.fn(async () => []);
    vi.doMock("@/lib/db", () => ({
      prisma: {
        financialTransaction: {
          findMany: vi.fn(async () => [transaction]),
          count: vi.fn(async () => 1),
          aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
          groupBy: groupByCall,
        },
      },
    }));
    const { listFinancialTransactions } = await import("./finance");

    const result = await listFinancialTransactions({ organizationId: "org1" });

    expect(result.success).toBe(true);
    expect(groupByCall).not.toHaveBeenCalled();
    const passthrough = (result.data as any).transactions[0];
    expect(passthrough).toEqual(transaction);
  });
});

describe("getFinanceSummary — revenueByCategory", () => {
  it("regroupe le revenu par catégorie (tout-temps + aujourd'hui) sans passer par le tableau plafonné à 500 lignes", async () => {
    const coordinatorUser = { id: "coord1", role: "COORDINATOR", organizationId: "org1", organization: { type: "CLINIC" } };
    authState.user = coordinatorUser;

    const groupByCalls: any[] = [];
    vi.doMock("@/lib/db", () => ({
      prisma: {
        financialTransaction: {
          findMany: vi.fn(async () => []),
          groupBy: vi.fn(async ({ where }: any) => {
            groupByCalls.push(where);
            // Deuxième appel = "aujourd'hui" (porte un filtre createdAt) ; premier = tout-temps.
            if (where.createdAt) {
              return [{ category: "PHARMACY_SALE", _sum: { amount: 5000 } }];
            }
            return [
              { category: "PHARMACY_SALE", _sum: { amount: 244000 } },
              { category: "LAB_EXAM_FEE", _sum: { amount: 30000 } },
              { category: "SERVICE_FEE", _sum: { amount: 13000 } },
            ];
          }),
        },
        pharmacyItem: {},
        user: { findMany: vi.fn(async () => []) },
        cashSession: { findMany: vi.fn(async () => []) },
        // Coût "Médicament" de la marge simple : lots StockPurchase de la période (inclut les
        // produits amorcés par import CSV avec un prix d'achat, cf. la description de
        // stockPurchaseWhere dans finance.ts) — tout-temps puis aujourd'hui, même discrimination
        // par where.createdAt.
        stockPurchase: {
          aggregate: vi.fn(async ({ where }: any) => ({ _sum: { totalCost: where.createdAt ? 2000 : 100000 } })),
        },
        labOrder: { findMany: vi.fn(async () => []) },
        $runCommandRaw: vi.fn(async () => ({ cursor: { firstBatch: [] } })),
      },
    }));
    const { getFinanceSummary } = await import("./finance");

    const result = await getFinanceSummary("org1");

    expect(result.success).toBe(true);
    expect(groupByCalls).toHaveLength(2);
    expect(result.data?.revenueByCategory).toEqual([
      { category: "PHARMACY_SALE", totalIncome: 244000, todayIncome: 5000 },
      { category: "LAB_EXAM_FEE", totalIncome: 30000, todayIncome: 0 },
      { category: "SERVICE_FEE", totalIncome: 13000, todayIncome: 0 },
    ]);
    // Marge simple : Médicament = revenu - achats de stock de la période ; Examens/Services =
    // aucun coût connu ici (aucun LabOrder mocké) donc marge = 100% du revenu.
    expect(result.data?.profitByCategory).toEqual([
      {
        category: "PHARMACY_SALE", revenue: 244000, cost: 100000, profit: 144000, todayRevenue: 5000, todayCost: 2000, todayProfit: 3000,
        // Aucune vente PHARMACY mockée (financialTransaction.findMany renvoie []) : coût des
        // ventes réalisées à 0, bénéfice réalisé = revenu en totalité.
        soldCost: 0, soldProfit: 244000, todaySoldCost: 0, todaySoldProfit: 5000,
      },
      { category: "LAB_EXAM_FEE", revenue: 30000, cost: 0, profit: 30000, todayRevenue: 0, todayCost: 0, todayProfit: 0 },
      { category: "SERVICE_FEE", revenue: 13000, cost: 0, profit: 13000, todayRevenue: 0, todayCost: 0, todayProfit: 0 },
    ]);
  });

  it("exclut des Dépenses totales/du jour un retrait de caisse déjà absorbé par un achat pharmacie (évite le double comptage)", async () => {
    const coordinatorUser = { id: "coord1", role: "COORDINATOR", organizationId: "org1", organization: { type: "CLINIC" } };
    authState.user = coordinatorUser;

    const now = new Date();
    const transactions = [
      { id: "tx-income", type: "INCOME", amount: 5000, createdAt: now },
      // Retrait "Nouvelle dépense" absorbé par l'achat ci-dessous : ne doit plus compter à part.
      { id: "tx-withdrawal-absorbed", type: "EXPENSE", amount: 500, createdAt: now, absorbedByPurchaseId: "tx-purchase" },
      // Un autre retrait, non lié à un achat : compte normalement.
      { id: "tx-withdrawal-other", type: "EXPENSE", amount: 300, createdAt: now, absorbedByPurchaseId: null },
      // L'achat pharmacie lui-même, coût réel : compte normalement.
      { id: "tx-purchase", type: "EXPENSE", amount: 2000, createdAt: now, absorbedByPurchaseId: null },
    ];

    vi.doMock("@/lib/db", () => ({
      prisma: {
        financialTransaction: {
          findMany: vi.fn(async (args: any) => (args?.where?.category === "PHARMACY_SALE" ? [] : transactions)),
          // Recettes = agrégat par catégorie (tout-temps puis aujourd'hui), plus la liste plafonnée.
          groupBy: vi.fn(async () => [{ category: "SERVICE_FEE", _sum: { amount: 5000 } }]),
        },
        pharmacyItem: {},
        user: { findMany: vi.fn(async () => []) },
        cashSession: { findMany: vi.fn(async () => []) },
        stockPurchase: { aggregate: vi.fn(async () => ({ _sum: { totalCost: 0 } })) },
        labOrder: { findMany: vi.fn(async () => []) },
        $runCommandRaw: vi.fn(async () => ({ cursor: { firstBatch: [] } })),
      },
    }));
    const { getFinanceSummary } = await import("./finance");

    const result = await getFinanceSummary("org1");

    expect(result.success).toBe(true);
    // 300 (retrait non lié) + 2000 (achat, coût réel) — le retrait absorbé (500) est exclu.
    expect(result.data?.totalExpenses).toBe(2300);
    expect(result.data?.todayExpenses).toBe(2300);
    expect(result.data?.totalIncome).toBe(5000);
  });

  it("calcule le coût des examens (marge Examens) depuis testDetails : baseCost du test figé + coût moyen actuel des consommables", async () => {
    const coordinatorUser = { id: "coord1", role: "COORDINATOR", organizationId: "org1", organization: { type: "CLINIC" } };
    authState.user = coordinatorUser;

    const labOrders = [
      {
        createdAt: new Date(), // commande d'aujourd'hui
        testDetails: [
          {
            testName: "NFS",
            basePrice: 1000,
            baseCost: 200,
            consumables: [{ pharmacyItemId: "x", name: "Produit X", quantity: 2, unitPrice: 500 }],
            totalPrice: 2000,
          },
        ],
      },
      {
        createdAt: new Date("2020-01-01"), // commande passée, hors "aujourd'hui"
        testDetails: [{ testName: "Glycémie", basePrice: 500, baseCost: 100, consumables: [], totalPrice: 500 }],
      },
    ];

    vi.doMock("@/lib/db", () => ({
      prisma: {
        financialTransaction: {
          findMany: vi.fn(async () => []),
          groupBy: vi.fn(async ({ where }: any) =>
            where.createdAt ? [{ category: "LAB_EXAM_FEE", _sum: { amount: 2000 } }] : [{ category: "LAB_EXAM_FEE", _sum: { amount: 2500 } }]
          ),
        },
        pharmacyItem: {},
        user: { findMany: vi.fn(async () => []) },
        cashSession: { findMany: vi.fn(async () => []) },
        labOrder: { findMany: vi.fn(async () => labOrders) },
        stockPurchase: {
          // Coût moyen pondéré du produit X : un seul lot restant, 300 FCFA/unité.
          findMany: vi.fn(async () => [{ pharmacyItemId: "x", remainingQuantity: 10, purchasePrice: 300 }]),
          // Aucune vente pharmacie dans ce test (seul LAB_EXAM_FEE est mocké côté revenu) : coût
          // Médicament neutre.
          aggregate: vi.fn(async () => ({ _sum: { totalCost: 0 } })),
        },
        $runCommandRaw: vi.fn(async () => ({ cursor: { firstBatch: [] } })),
      },
    }));
    const { getFinanceSummary } = await import("./finance");

    const result = await getFinanceSummary("org1");

    expect(result.success).toBe(true);
    // Commande d'aujourd'hui : 200 (baseCost) + 2 x 300 (coût moyen produit X) = 800
    // Commande passée : 100 (baseCost) + 0 = 100 → total tout-temps = 900, aujourd'hui = 800
    expect(result.data?.profitByCategory).toEqual([
      { category: "LAB_EXAM_FEE", revenue: 2500, cost: 900, profit: 1600, todayRevenue: 2000, todayCost: 800, todayProfit: 1200 },
    ]);
  });

  it("cashBalance reprend le dernier montant compté d'une caisse sans session ouverte, au lieu de tomber à 0 entre deux sessions", async () => {
    const coordinatorUser = { id: "coord1", role: "COORDINATOR", organizationId: "org1", organization: { type: "CLINIC" } };
    authState.user = coordinatorUser;

    vi.doMock("@/lib/db", () => ({
      prisma: {
        financialTransaction: {
          findMany: vi.fn(async () => []),
          groupBy: vi.fn(async () => []),
        },
        pharmacyItem: {},
        user: { findMany: vi.fn(async () => []) },
        labOrder: { findMany: vi.fn(async () => []) },
        stockPurchase: { aggregate: vi.fn(async () => ({ _sum: { totalCost: 0 } })) },
        cashSession: {
          findMany: vi.fn(async ({ where }: any) => {
            if (where.status === "OPEN") {
              // Caisse A : session ouverte, fond 1000 + 500 encaissés - 200 dépensés = 1300.
              return [
                {
                  registerId: "regA",
                  openingFloat: 1000,
                  transactions: [{ type: "INCOME", amount: 500 }, { type: "EXPENSE", amount: 200 }],
                },
              ];
            }
            // Caisse B : aucune session ouverte, dernière clôture comptée à 14 350.
            // Caisse A a aussi une ancienne session clôturée (comptée 9999) : ne doit PAS être
            // recomptée puisque sa session ouverte fait déjà foi (pas de double comptage).
            return [
              { registerId: "regB", countedAmount: 14350 },
              { registerId: "regA", countedAmount: 9999 },
            ];
          }),
        },
        $runCommandRaw: vi.fn(async () => ({ cursor: { firstBatch: [] } })),
      },
    }));
    const { getFinanceSummary } = await import("./finance");

    const result = await getFinanceSummary("org1");

    expect(result.success).toBe(true);
    expect(result.data?.cashBalance).toBe(1300 + 14350);
  });

  it("le coût Médicament inclut les lots StockPurchase amorcés par import CSV (aucune FinancialTransaction associée), en excluant les ajustements d'inventaire", async () => {
    const coordinatorUser = { id: "coord1", role: "COORDINATOR", organizationId: "org1", organization: { type: "CLINIC" } };
    authState.user = coordinatorUser;

    const stockPurchaseAggregateCalls: any[] = [];
    vi.doMock("@/lib/db", () => ({
      prisma: {
        financialTransaction: {
          findMany: vi.fn(async () => []),
          // Aucune dépense PHARMACY_PURCHASE mockée : le seul achat de la période vient de
          // l'import CSV, qui ne crée jamais de FinancialTransaction (cf. importPharmacyItems).
          groupBy: vi.fn(async ({ where }: any) =>
            where.createdAt ? [] : [{ category: "PHARMACY_SALE", _sum: { amount: 50000 } }]
          ),
        },
        pharmacyItem: {},
        user: { findMany: vi.fn(async () => []) },
        cashSession: { findMany: vi.fn(async () => []) },
        labOrder: { findMany: vi.fn(async () => []) },
        stockPurchase: {
          // Simule le lot créé par importPharmacyItems (prix d'achat renseigné à l'import).
          aggregate: vi.fn(async ({ where }: any) => {
            stockPurchaseAggregateCalls.push(where);
            return { _sum: { totalCost: where.createdAt ? 0 : 30000 } };
          }),
        },
        $runCommandRaw: vi.fn(async () => ({ cursor: { firstBatch: [] } })),
      },
    }));
    const { getFinanceSummary } = await import("./finance");

    const result = await getFinanceSummary("org1");

    expect(result.success).toBe(true);
    // Exclut explicitement les lots créés par un ajustement de surplus d'inventaire (pas un
    // achat) de chaque appel — tout-temps et aujourd'hui.
    expect(stockPurchaseAggregateCalls).toHaveLength(2);
    for (const where of stockPurchaseAggregateCalls) {
      expect(where.batchNumber).toEqual({ not: "AJUSTEMENT-INVENTAIRE" });
    }
    const pharmacyEntry = result.data?.profitByCategory?.find((c: any) => c.category === "PHARMACY_SALE");
    expect(pharmacyEntry).toEqual({
      category: "PHARMACY_SALE",
      revenue: 50000,
      cost: 30000,
      profit: 20000,
      todayRevenue: 0,
      todayCost: 0,
      todayProfit: 0,
      soldCost: 0,
      soldProfit: 50000,
      todaySoldCost: 0,
      todaySoldProfit: 0,
    });
  });

  it("bénéfice sur ventes réalisées : coût des quantités effectivement vendues (coût moyen des lots restants), pas les achats de la période", async () => {
    const coordinatorUser = { id: "coord1", role: "COORDINATOR", organizationId: "org1", organization: { type: "CLINIC" } };
    authState.user = coordinatorUser;

    const yesterday = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    const now = new Date();

    vi.doMock("@/lib/db", () => ({
      prisma: {
        financialTransaction: {
          // 2 ventes PHARMACY_SALE : 10 unités d'item1 hier, puis 5 unités d'item1 + 2 unités
          // d'item2 aujourd'hui.
          findMany: vi.fn(async () => [
            { items: [{ type: "PHARMACY", pharmacyItemId: "item1", quantity: 10 }], createdAt: yesterday },
            {
              items: [
                { type: "PHARMACY", pharmacyItemId: "item1", quantity: 5 },
                { type: "PHARMACY", pharmacyItemId: "item2", quantity: 2 },
              ],
              createdAt: now,
            },
          ]),
          groupBy: vi.fn(async ({ where }: any) =>
            where.createdAt
              ? [{ category: "PHARMACY_SALE", _sum: { amount: 8000 } }]
              : [{ category: "PHARMACY_SALE", _sum: { amount: 20000 } }]
          ),
        },
        pharmacyItem: {},
        user: { findMany: vi.fn(async () => []) },
        cashSession: { findMany: vi.fn(async () => []) },
        labOrder: { findMany: vi.fn(async () => []) },
        stockPurchase: {
          aggregate: vi.fn(async () => ({ _sum: { totalCost: 0 } })),
          // Coût moyen actuel des lots restants (getItemUnitCostMap) : un seul lot par produit.
          findMany: vi.fn(async () => [
            { pharmacyItemId: "item1", remainingQuantity: 100, purchasePrice: 200 },
            { pharmacyItemId: "item2", remainingQuantity: 50, purchasePrice: 1000 },
          ]),
        },
        $runCommandRaw: vi.fn(async () => ({ cursor: { firstBatch: [] } })),
      },
    }));
    const { getFinanceSummary } = await import("./finance");

    const result = await getFinanceSummary("org1");

    expect(result.success).toBe(true);
    const pharmacyEntry = result.data?.profitByCategory?.find((c: any) => c.category === "PHARMACY_SALE");
    // 15 unités d'item1 (10 hier + 5 aujourd'hui) x 200 + 2 unités d'item2 x 1000 = 5000.
    expect(pharmacyEntry?.soldCost).toBe(5000);
    expect(pharmacyEntry?.soldProfit).toBe(20000 - 5000);
    // Aujourd'hui seulement : 5 x 200 + 2 x 1000 = 3000.
    expect(pharmacyEntry?.todaySoldCost).toBe(3000);
    expect(pharmacyEntry?.todaySoldProfit).toBe(8000 - 3000);
  });
});

// Filtre global de période de la page Finance (cf. src/lib/finance-period.ts).
describe("getFinanceSummary — filtre de période", () => {
  const coordinatorUser = { id: "coord1", role: "COORDINATOR", organizationId: "org1", organization: { type: "CLINIC" } };

  // Client Prisma factice qui garde le `where` de chaque requête, pour vérifier que la période les
  // borne TOUTES (aperçu, dépenses, recettes par catégorie, achats de stock, examens labo).
  function mockDb(overrides: { expenseRows?: any[] } = {}) {
    const calls = {
      transactionFindMany: [] as any[],
      groupBy: [] as any[],
      stockAggregate: [] as any[],
      labFindMany: [] as any[],
    };
    authState.user = coordinatorUser;
    vi.doMock("@/lib/db", () => ({
      prisma: {
        financialTransaction: {
          findMany: vi.fn(async (args: any) => {
            calls.transactionFindMany.push(args);
            return args?.where?.type === "EXPENSE" ? overrides.expenseRows ?? [] : [];
          }),
          groupBy: vi.fn(async (args: any) => {
            calls.groupBy.push(args);
            return [{ category: "PHARMACY_SALE", _sum: { amount: 10000 } }];
          }),
        },
        pharmacyItem: {},
        user: { findMany: vi.fn(async () => []) },
        cashSession: { findMany: vi.fn(async () => []) },
        stockPurchase: {
          aggregate: vi.fn(async (args: any) => {
            calls.stockAggregate.push(args);
            return { _sum: { totalCost: 0 } };
          }),
        },
        labOrder: {
          findMany: vi.fn(async (args: any) => {
            calls.labFindMany.push(args);
            return [];
          }),
        },
        $runCommandRaw: vi.fn(async () => ({ cursor: { firstBatch: [] } })),
      },
    }));
    return calls;
  }

  it("borne par la période l'aperçu, les dépenses, les recettes, les achats de stock et les examens", async () => {
    const calls = mockDb();
    const { getFinanceSummary } = await import("./finance");

    const result = await getFinanceSummary("org1", { preset: "custom", from: "2026-01-10", to: "2026-01-12", tzOffsetMinutes: 0 });

    expect(result.success).toBe(true);
    const bounds = { gte: new Date("2026-01-10T00:00:00.000Z"), lte: new Date("2026-01-12T23:59:59.999Z") };
    // Aperçu + dépenses.
    for (const args of calls.transactionFindMany) expect(args.where.createdAt).toEqual(bounds);
    // Recettes par catégorie : la requête "toute la période" porte exactement les bornes ; celle
    // d'"aujourd'hui" porte l'intersection (vide ici : la période est déjà terminée).
    expect(calls.groupBy[0].where.createdAt).toEqual(bounds);
    expect(calls.stockAggregate[0].where.createdAt).toEqual(bounds);
    expect(calls.labFindMany[0].where.createdAt).toEqual(bounds);
    expect(result.data?.period).toMatchObject({ preset: "custom", from: "2026-01-10", to: "2026-01-12" });
  });

  it("sans période : aucun filtre de date sur les requêtes 'tout-temps' (comportement inchangé)", async () => {
    const calls = mockDb();
    const { getFinanceSummary } = await import("./finance");

    await getFinanceSummary("org1");

    for (const args of calls.transactionFindMany) expect(args.where.createdAt).toBeUndefined();
    expect(calls.groupBy[0].where.createdAt).toBeUndefined();
    expect(calls.stockAggregate[0].where.createdAt).toBeUndefined();
    expect(calls.labFindMany[0].where.createdAt).toBeUndefined();
  });

  it("une période terminée avant aujourd'hui produit un filtre 'aujourd'hui' vide (début > fin)", async () => {
    const calls = mockDb();
    const { getFinanceSummary } = await import("./finance");

    await getFinanceSummary("org1", { preset: "custom", from: "2026-01-10", to: "2026-01-12", tzOffsetMinutes: 0 });

    const todayFilter = calls.groupBy[1].where.createdAt;
    expect(todayFilter.gte.getTime()).toBeGreaterThan(todayFilter.lte.getTime());
  });

  it("dates futures : la fin est ramenée à aujourd'hui, jamais au-delà", async () => {
    const calls = mockDb();
    const { getFinanceSummary } = await import("./finance");

    const result = await getFinanceSummary("org1", { preset: "custom", from: "2026-01-10", to: "2999-12-31", tzOffsetMinutes: 0 });

    expect(result.data?.period.to).toBe(result.data?.period.today);
    expect(calls.groupBy[0].where.createdAt.lte.getTime()).toBeLessThan(Date.now() + 24 * 3600 * 1000);
  });

  it("les jours suivent le fuseau de l'utilisateur : UTC+1 décale les bornes d'une heure", async () => {
    const calls = mockDb();
    const { getFinanceSummary } = await import("./finance");

    await getFinanceSummary("org1", { preset: "custom", from: "2026-01-10", to: "2026-01-10", tzOffsetMinutes: -60 });

    expect(calls.groupBy[0].where.createdAt).toEqual({
      gte: new Date("2026-01-09T23:00:00.000Z"),
      lte: new Date("2026-01-10T22:59:59.999Z"),
    });
  });

  it("le total des dépenses couvre TOUTES les lignes de la période, pas seulement les 500 plus récentes", async () => {
    // 1200 dépenses de 100 : l'ancien calcul, sur la liste plafonnée à 500, aurait donné 50 000.
    const expenseRows = Array.from({ length: 1200 }, () => ({ type: "EXPENSE", amount: 100, absorbedByPurchaseId: null, createdAt: new Date("2026-01-11") }));
    mockDb({ expenseRows });
    const { getFinanceSummary } = await import("./finance");

    const result = await getFinanceSummary("org1", { preset: "custom", from: "2026-01-01", to: "2026-01-31", tzOffsetMinutes: 0 });

    expect(result.data?.totalExpenses).toBe(120000);
  });

  it("les recettes de la période = somme des agrégats par catégorie", async () => {
    mockDb();
    const { getFinanceSummary } = await import("./finance");

    const result = await getFinanceSummary("org1", { preset: "custom", from: "2026-01-01", to: "2026-01-31", tzOffsetMinutes: 0 });

    expect(result.data?.totalIncome).toBe(10000);
  });
});

describe("listFinancialTransactions / listCashSessions — filtre de période", () => {
  it("le journal applique les jours de l'utilisateur (fuseau) et ramène une fin future à aujourd'hui", async () => {
    const adminUser = { id: "admin1", role: "ADMIN", organizationId: "org1", organization: { type: "CLINIC" } };
    authState.user = adminUser;
    const findMany = vi.fn(async () => []);
    vi.doMock("@/lib/db", () => ({
      prisma: {
        financialTransaction: {
          findMany,
          count: vi.fn(async () => 0),
          aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
          groupBy: vi.fn(async () => []),
        },
      },
    }));
    const { listFinancialTransactions } = await import("./finance");

    await listFinancialTransactions({ organizationId: "org1", dateFrom: "2026-01-10", dateTo: "2999-12-31", tzOffsetMinutes: -60 });

    const and = (findMany.mock.calls as any)[0][0].where.AND;
    const gte = and.find((c: any) => c.createdAt?.gte)?.createdAt.gte as Date;
    const lte = and.find((c: any) => c.createdAt?.lte)?.createdAt.lte as Date;
    expect(gte.toISOString()).toBe("2026-01-09T23:00:00.000Z");
    // Fin future : ramenée à la fin d'aujourd'hui (heure locale UTC+1), donc dans les 25 prochaines heures.
    expect(lte.getTime()).toBeLessThan(Date.now() + 25 * 3600 * 1000);
  });

  it("sans dates, le journal n'ajoute aucun filtre createdAt", async () => {
    const adminUser = { id: "admin1", role: "ADMIN", organizationId: "org1", organization: { type: "CLINIC" } };
    authState.user = adminUser;
    const findMany = vi.fn(async () => []);
    vi.doMock("@/lib/db", () => ({
      prisma: {
        financialTransaction: {
          findMany,
          count: vi.fn(async () => 0),
          aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
          groupBy: vi.fn(async () => []),
        },
      },
    }));
    const { listFinancialTransactions } = await import("./finance");

    await listFinancialTransactions({ organizationId: "org1" });

    const and = (findMany.mock.calls as any)[0][0].where.AND;
    expect(and.some((c: any) => c.createdAt)).toBe(false);
  });

  it("les sessions de caisse ne gardent que celles ouvertes pendant la période", async () => {
    const adminUser = { id: "admin1", role: "ADMIN", organizationId: "org1", organization: { type: "CLINIC" } };
    authState.user = adminUser;
    const findMany = vi.fn(async () => []);
    vi.doMock("@/lib/db", () => ({ prisma: { cashSession: { findMany } } }));
    const { listCashSessions } = await import("./registers");

    await listCashSessions("org1", { preset: "custom", from: "2026-01-10", to: "2026-01-12", tzOffsetMinutes: 0 });

    expect((findMany.mock.calls as any)[0][0].where.openedAt).toEqual({
      gte: new Date("2026-01-10T00:00:00.000Z"),
      lte: new Date("2026-01-12T23:59:59.999Z"),
    });
  });
});

describe("changeInvoiceStatus", () => {
  // Deux règlements : l'un encaissé sur une session encore ouverte, l'autre sur une session déjà
  // clôturée. Mock de transaction Prisma qui enregistre les écritures sans jamais rien supprimer.
  function reversalTx(options: { alreadyDetached?: string[] } = {}) {
    const created: any[] = [];
    const detached: any[] = [];
    const tx = {
      financialTransaction: {
        findMany: vi.fn(async () => [
          { id: "pay-open", type: "INCOME", amount: 3000, description: "Vente comptant", patientId: "p1", customPatientName: null, customPatientPhone: null, organizationId: "org1", cashSessionId: "sess-open", cashSession: { status: "OPEN" } },
          { id: "pay-closed", type: "INCOME", amount: 2000, description: "Acompte", patientId: "p1", customPatientName: null, customPatientPhone: null, organizationId: "org1", cashSessionId: "sess-closed", cashSession: { status: "CLOSED" } },
        ]),
        updateMany: vi.fn(async ({ where, data }: any) => {
          if (options.alreadyDetached?.includes(where.id)) return { count: 0 };
          detached.push({ where, data });
          return { count: 1 };
        }),
        create: vi.fn(async ({ data }: any) => {
          created.push(data);
          return { id: `rev-${created.length}`, ...data };
        }),
        deleteMany: vi.fn(),
        delete: vi.fn(),
      },
      pendingInvoice: { update: vi.fn(async () => ({ id: "inv1", status: "PENDING" })) },
    };
    return { tx, created, detached };
  }

  it("contrepasse les règlements au lieu de les supprimer quand le coordonnateur remet la facture à non payé", async () => {
    authState.user = { id: "coord1", role: "COORDINATOR", organizationId: "org1" };
    const { tx, created, detached } = reversalTx();

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PAID", organizationId: "org1", payments: [] })),
        },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));

    const { changeInvoiceStatus } = await import("./finance");
    const result = await changeInvoiceStatus({
      pendingInvoiceId: "inv1",
      newStatus: "PENDING",
      withdrawPayments: true,
      reason: "Erreur d'enregistrement caisse",
    });

    expect(result.success).toBe(true);
    // Aucune transaction financière n'est physiquement supprimée.
    expect(tx.financialTransaction.deleteMany).not.toHaveBeenCalled();
    expect(tx.financialTransaction.delete).not.toHaveBeenCalled();

    // Le règlement d'origine est détaché du ticket (sort des calculs de montant réglé) et marqué
    // contrepassé — montant et session inchangés (ni amount ni cashSessionId dans la mise à jour).
    expect(detached).toHaveLength(2);
    expect(detached[0]).toEqual({
      where: { id: "pay-open", pendingInvoiceId: "inv1" },
      data: { pendingInvoiceId: null, reversedAt: expect.any(Date), reversedById: "coord1", reversedFromInvoiceId: "inv1" },
    });
    for (const d of detached) {
      expect(d.data).not.toHaveProperty("amount");
      expect(d.data).not.toHaveProperty("cashSessionId");
    }

    // Écriture inverse : même montant, EXPENSE / REVERSAL, session d'origine si encore
    // ouverte, sinon hors session (la session clôturée n'est jamais modifiée).
    expect(created).toEqual([
      expect.objectContaining({ type: "EXPENSE", category: "REVERSAL", amount: 3000, cashSessionId: "sess-open", reversalOfId: "pay-open", recordedById: "coord1" }),
      expect.objectContaining({ type: "EXPENSE", category: "REVERSAL", amount: 2000, cashSessionId: null, reversalOfId: "pay-closed", recordedById: "coord1" }),
    ]);
    expect(created[0].description).toContain("Erreur d'enregistrement caisse");
    expect(created.every((c) => !("pendingInvoiceId" in c))).toBe(true);

    expect(tx.pendingInvoice.update).toHaveBeenCalledWith({
      where: { id: "inv1" },
      data: expect.objectContaining({ status: "PENDING", paidAt: null, cashSessionId: null }),
    });
  });

  it("ne contrepasse jamais deux fois un règlement déjà détaché par une annulation concurrente", async () => {
    authState.user = { id: "coord1", role: "COORDINATOR", organizationId: "org1" };
    const { tx, created } = reversalTx({ alreadyDetached: ["pay-open"] });

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: { findUnique: vi.fn(async () => ({ id: "inv1", status: "PAID", organizationId: "org1", payments: [] })) },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));

    const { changeInvoiceStatus } = await import("./finance");
    const result = await changeInvoiceStatus({ pendingInvoiceId: "inv1", newStatus: "PENDING" });

    expect(result.success).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0].reversalOfId).toBe("pay-closed");
  });

  it("refuse de modifier le ticket d'une autre clinique, sans rien écrire", async () => {
    authState.user = { id: "coord1", role: "COORDINATOR", organizationId: "org1", organization: { type: "CLINIC" } };
    const transaction = vi.fn();

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: { findUnique: vi.fn(async () => ({ id: "inv9", status: "PAID", organizationId: "org-autre", payments: [] })) },
        $transaction: transaction,
      },
    }));

    const { changeInvoiceStatus } = await import("./finance");
    const result = await changeInvoiceStatus({ pendingInvoiceId: "inv9", newStatus: "PENDING" });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Non autorisé. Ce ticket n'appartient pas à votre établissement.");
    expect(transaction).not.toHaveBeenCalled();
  });

  it("ne touche à aucun règlement si l'annulation des paiements n'est pas demandée", async () => {
    authState.user = { id: "coord1", role: "COORDINATOR", organizationId: "org1" };
    const { tx, created } = reversalTx();

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: { findUnique: vi.fn(async () => ({ id: "inv1", status: "PARTIAL", organizationId: "org1", payments: [] })) },
        $transaction: vi.fn(async (fn: any) => fn(tx)),
      },
    }));

    const { changeInvoiceStatus } = await import("./finance");
    const result = await changeInvoiceStatus({ pendingInvoiceId: "inv1", newStatus: "PAID", withdrawPayments: false });

    expect(result.success).toBe(true);
    expect(tx.financialTransaction.findMany).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it("refuse la modification pour un caissier standard", async () => {
    const cashierUser = { id: "cashier1", role: "CASHIER", organizationId: "org1" };
    authState.user = cashierUser;

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PAID", organizationId: "org1" })),
        },
      },
    }));

    const { changeInvoiceStatus } = await import("./finance");

    const result = await changeInvoiceStatus({
      pendingInvoiceId: "inv1",
      newStatus: "PENDING",
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Non autorisé/);
  });
});

describe("deletePendingInvoice", () => {
  const coordUser = { id: "coord1", role: "COORDINATOR", organizationId: "org1" };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("contrepasse les paiements (sans les supprimer) puis supprime le ticket pour un coordonnateur", async () => {
    const deleteManyTx = vi.fn();
    const deleteTx = vi.fn();
    const created: any[] = [];
    const updateManyPrescriptions = vi.fn(async () => ({ count: 1 }));
    const updateManyLabOrders = vi.fn(async () => ({ count: 1 }));
    const deleteInvoice = vi.fn(async () => ({ id: "inv1" }));

    authState.user = coordUser;
    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PAID", organizationId: "org1" })),
        },
        $transaction: vi.fn(async (cb: any) =>
          cb({
            financialTransaction: {
              findMany: vi.fn(async () => [
                { id: "pay1", type: "INCOME", amount: 5000, description: "Vente", patientId: null, customPatientName: "Client", customPatientPhone: null, organizationId: "org1", cashSessionId: "sess-closed", cashSession: { status: "CLOSED" } },
              ]),
              updateMany: vi.fn(async () => ({ count: 1 })),
              create: vi.fn(async ({ data }: any) => {
                created.push(data);
                return { id: "rev1", ...data };
              }),
              deleteMany: deleteManyTx,
              delete: deleteTx,
            },
            prescription: { updateMany: updateManyPrescriptions },
            labOrder: { updateMany: updateManyLabOrders },
            pendingInvoice: { delete: deleteInvoice },
          })
        ),
      },
    }));

    const { deletePendingInvoice } = await import("./finance");

    const result = await deletePendingInvoice({
      pendingInvoiceId: "inv1",
      reason: "Erreur de doublon",
    });

    expect(result.success).toBe(true);
    expect(deleteManyTx).not.toHaveBeenCalled();
    expect(deleteTx).not.toHaveBeenCalled();
    expect(created).toEqual([
      expect.objectContaining({ type: "EXPENSE", category: "REVERSAL", amount: 5000, cashSessionId: null, reversalOfId: "pay1", customPatientName: "Client" }),
    ]);
    expect(created[0].description).toContain("ticket supprimé : Erreur de doublon");
    expect(deleteInvoice).toHaveBeenCalledWith({ where: { id: "inv1" } });
  });

  it("refuse la suppression pour un caissier standard", async () => {
    const cashierUser = { id: "cashier1", role: "CASHIER", organizationId: "org1" };
    authState.user = cashierUser;

    vi.doMock("@/lib/db", () => ({
      prisma: {
        pendingInvoice: {
          findUnique: vi.fn(async () => ({ id: "inv1", status: "PENDING", organizationId: "org1" })),
        },
      },
    }));

    const { deletePendingInvoice } = await import("./finance");

    const result = await deletePendingInvoice({
      pendingInvoiceId: "inv1",
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Non autorisé/);
  });
});


