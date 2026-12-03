import type { Prisma } from "@prisma/client";

// Tris des listes de tickets de caisse (tickets impayés, historique des tickets) : partagés par
// les actions serveur (src/actions/finance.ts) et les sélecteurs de la caisse.
export const INVOICE_SORTS = {
  activity: { label: "Dernière activité", orderBy: [{ lastActivityAt: "desc" }, { createdAt: "desc" }] },
  recent: { label: "Plus récents", orderBy: [{ createdAt: "desc" }] },
  oldest: { label: "Plus anciens", orderBy: [{ createdAt: "asc" }] },
  paid: { label: "Derniers paiements", orderBy: [{ paidAt: "desc" }, { lastActivityAt: "desc" }, { createdAt: "desc" }] },
} satisfies Record<string, { label: string; orderBy: Prisma.PendingInvoiceOrderByWithRelationInput[] }>;

export type InvoiceSort = keyof typeof INVOICE_SORTS;

// Tri demandé s'il est connu et proposé pour cette liste, sinon le tri par défaut.
export function invoiceOrderBy(sort: string | undefined, allowed: readonly InvoiceSort[], fallback: InvoiceSort) {
  const key = sort && (allowed as readonly string[]).includes(sort) ? (sort as InvoiceSort) : fallback;
  return INVOICE_SORTS[key].orderBy;
}

// Tickets impayés : « derniers paiements » n'a pas de sens (aucun n'est entièrement payé).
export const UNPAID_SORTS = ["recent", "oldest", "activity"] as const satisfies readonly InvoiceSort[];
export const HISTORY_SORTS = ["activity", "recent", "oldest", "paid"] as const satisfies readonly InvoiceSort[];
