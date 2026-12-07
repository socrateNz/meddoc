import { z } from "zod";

export const pharmacyItemSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(2, "Nom du produit requis"),
  dosage: z.string().optional(),
  category: z.enum(["MEDICATION", "CONSUMABLE", "EQUIPMENT"]).optional(),
  reorderLevel: z.number().min(0),
  unitPrice: z.number().min(0, "Le prix de vente doit être positif"),
  batchNumber: z.string().optional(),
  expiryDate: z.string().optional(),
  supplier: z.string().optional(),
  location: z.string().optional(),
  organizationId: z.string().optional(),
});

// Une ligne importée sans id crée un produit ; avec l'id d'un produit exporté (colonne « ID MedDoc »
// de l'export du stock), elle met à jour ce produit — cf. importPharmacyItems dans
// src/actions/finance.ts. Pas d'organizationId par ligne (imposé une seule fois pour tout le lot).
export const pharmacyItemImportRowSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{24}$/i, "Identifiant MedDoc invalide").optional(),
  name: z.string().min(2, "Nom du produit requis"),
  dosage: z.string().optional(),
  category: z.enum(["MEDICATION", "CONSUMABLE", "EQUIPMENT"]).optional(),
  reorderLevel: z.number().min(0),
  unitPrice: z.number().min(0, "Le prix de vente doit être positif"),
  // Création : amorce le stock au tout premier import. Mise à jour : quantité réelle constatée,
  // appliquée par un inventaire clôturé automatiquement — cf. commentaire sur importPharmacyItems.
  stockQuantity: z.number().min(0).optional(),
  // Vide = non renseigné : le stock initial reste "hérité" (sans lot valorisé), comme si ce
  // champ n'existait pas. Fourni, il crée un lot StockPurchase pour ce stock initial.
  purchasePrice: z.number().min(0).optional(),
  batchNumber: z.string().optional(),
  expiryDate: z.string().optional(),
  supplier: z.string().optional(),
  location: z.string().optional(),
});

export const importPharmacyItemsSchema = z.object({
  items: z.array(pharmacyItemImportRowSchema).min(1, "Aucune ligne à importer"),
  organizationId: z.string().optional(),
});

const invoiceItemSchema = z.object({
  type: z.enum(["PHARMACY", "SERVICE", "LAB"]),
  pharmacyItemId: z.string().optional(),
  description: z.string().min(1),
  quantity: z.number().min(0),
  unitPrice: z.number().min(0),
  amount: z.number().min(0),
  // Réduction accordée sur la ligne (FCFA) et son motif — cf. src/lib/invoice-discount.ts.
  discount: z.number().min(0).optional(),
  discountReason: z.string().max(200).optional(),
});

export const recordExpenseSchema = z.object({
  cashSessionId: z.string().min(1, "Aucune session de caisse ouverte."),
  description: z.string().min(1, "Le motif est requis"),
  amount: z.number().positive("Le montant doit être supérieur à zéro"),
  organizationId: z.string().optional(),
  category: z.string().optional(),
});

// items n'est fourni que pour le tout premier règlement d'une facture encore PENDING (le
// caissier peut alors corriger le panier auto-généré avant d'encaisser) — verrouillé dès
// qu'un premier paiement existe (PARTIAL), cf. payPendingInvoice.
export const payPendingInvoiceSchema = z.object({
  pendingInvoiceId: z.string().min(1),
  cashSessionId: z.string().min(1, "Aucune session de caisse ouverte."),
  amount: z.number().positive("Le montant réglé doit être supérieur à zéro"),
  items: z.array(invoiceItemSchema).min(1, "Le panier de facturation est vide").optional(),
  paymentMethod: z.enum(["CASH", "MOBILE", "CARD", "TRANSFER", "CHEQUE", "OTHER"]).optional(),
});

// Numéro joignable : au moins 8 chiffres, espaces, tirets, points et indicatif « + » tolérés.
export function isValidClientPhone(phone: string | null | undefined): boolean {
  const value = phone?.trim() ?? "";
  return /^[+\d\s().-]+$/.test(value) && value.replace(/\D/g, "").length >= 8;
}

export const createCaisseSaleSchema = z.object({
  cashSessionId: z.string().min(1, "Aucune session de caisse ouverte."),
  items: z.array(invoiceItemSchema).min(1, "Le panier de facturation est vide"),
  patientId: z.string().optional(),
  customPatientName: z.string().optional(),
  customPatientPhone: z.string().optional(),
  organizationId: z.string().optional(),
  // Montant réellement remis par le client maintenant — omis ou égal au total du panier =
  // comportement actuel inchangé (paiement intégral immédiat). Inférieur au total = vente à
  // crédit / paiement partiel : le solde restera dû sur la PendingInvoice créée.
  amountReceived: z.number().min(0).optional(),
  paymentMethod: z.enum(["CASH", "MOBILE", "CARD", "TRANSFER", "CHEQUE", "OTHER"]).optional(),
}).refine((data) => !!data.patientId || isValidClientPhone(data.customPatientPhone), {
  // Client non inscrit : sans numéro, impossible de le rappeler (résultat, solde dû, erreur de
  // caisse). Un patient inscrit a déjà son dossier.
  message: "Le numéro de téléphone du client est obligatoire (au moins 8 chiffres).",
  path: ["customPatientPhone"],
});

export const updateInvoicePatientInfoSchema = z.object({
  pendingInvoiceId: z.string().min(1),
  customPatientName: z.string().optional(),
  customPatientPhone: z.string().optional(),
});

// Remise partielle : { index } repère la ligne dans PendingInvoice.items[] (identité stable, ce
// tableau n'est jamais réordonné/éclaté ailleurs), { quantity } est la quantité remise LORS DE
// CET APPEL uniquement (pas cumulée) — cf. dispensePendingInvoice.
const dispenseLineInputSchema = z.object({
  index: z.number().int().min(0),
  quantity: z.number().min(0),
});

export const dispensePendingInvoiceSchema = z.object({
  pendingInvoiceId: z.string().min(1),
  referenceCode: z.string().min(1, "Le code de référence est requis."),
  lines: z.array(dispenseLineInputSchema).default([]),
});

export const cancelDispenseSchema = z.object({
  pendingInvoiceId: z.string().min(1),
  reason: z.string().optional(),
});

export const changeInvoiceStatusSchema = z.object({
  pendingInvoiceId: z.string().min(1, "Identifiant de la facture requis."),
  newStatus: z.enum(["PENDING", "PARTIAL", "PAID", "CANCELLED"]),
  withdrawPayments: z.boolean().optional(),
  reason: z.string().optional(),
});

export const deletePendingInvoiceSchema = z.object({
  pendingInvoiceId: z.string().min(1, "Identifiant de la facture requis."),
  reason: z.string().optional(),
});



// Réductions posées sur un ticket encore non réglé (cf. applyInvoiceDiscount) : une par ligne
// (index dans le panier), 0 = retirer la réduction de la ligne.
export const applyInvoiceDiscountSchema = z.object({
  pendingInvoiceId: z.string().min(1),
  discounts: z
    .array(z.object({ index: z.number().int().min(0), discount: z.number().min(0), reason: z.string().max(200).optional() }))
    .min(1)
    .max(200),
});
