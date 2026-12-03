// Ticket de caisse 80 mm : un modèle de lignes indépendant du rendu, imprimé soit en ESC/POS brut
// (USB direct, cf. escpos.ts et webusb.ts), soit en HTML par le navigateur (cf. html.ts).

import { CLINIC_TIMEZONE } from "@/lib/clinic-day";

export type LigneTicket =
  | { type: "titre"; texte: string } // centré, double taille, gras
  | { type: "centre"; texte: string; gras?: boolean }
  | { type: "texte"; texte: string; gras?: boolean }
  | { type: "colonnes"; gauche: string; droite: string; gras?: boolean } // libellé à gauche, valeur à droite
  | { type: "logo"; src: string } // image centrée (data URI ou URL), cf. raster.ts
  | { type: "separateur" }
  | { type: "vide" };

export type ArticleTicket = {
  description: string;
  quantite: number;
  prixUnitaire: number;
  montant: number; // net, après réduction
  reduction?: number;
  motifReduction?: string | null;
};

export type DonneesTicket = {
  etablissement: string;
  logo?: string | null;
  slogan?: string | null;
  adresse?: string | null;
  telephone?: string | null;
  titreDocument: string; // « REÇU DE CAISSE », « FACTURE VENTE PHARMACIE »…
  numero: string;
  date: Date;
  caissier?: string | null;
  imprimePar?: string | null;
  client?: string | null;
  telephoneClient?: string | null;
  articles: ArticleTicket[];
  // Paiement échelonné / vente à crédit : total de la facture, réglé ce jour et reste dû.
  totalFacture?: number | null;
  regle?: number | null;
  reste?: number | null;
  annule?: boolean; // solde abandonné à la clôture du ticket
  moyenPaiement?: string | null;
  pharmacie?: boolean; // ticket à présenter au comptoir pharmacie
};

// toLocaleString("fr-FR") sépare les milliers par des espaces insécables (U+202F, U+00A0) :
// remplacées par des espaces normales, que l'imprimante et la police monospace connaissent.
export function formatMontant(valeur: number): string {
  const n = Math.round(Number(valeur) || 0);
  return `${n.toLocaleString("fr-FR").replace(/[  ]/g, " ")} FCFA`;
}

export function formatDateTicket(date: Date, timeZone: string = CLINIC_TIMEZONE): string {
  return new Intl.DateTimeFormat("fr-FR", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  })
    .format(date)
    .replace(/[  ]/g, " ");
}

export function construireTicket(d: DonneesTicket): LigneTicket[] {
  const lignes: LigneTicket[] = [];
  const ajouter = (l: LigneTicket) => lignes.push(l);

  // En-tête de l'établissement.
  if (d.logo) ajouter({ type: "logo", src: d.logo });
  ajouter({ type: "titre", texte: d.etablissement.toUpperCase() });
  if (d.slogan) ajouter({ type: "centre", texte: d.slogan });
  if (d.adresse) ajouter({ type: "centre", texte: d.adresse });
  if (d.telephone) ajouter({ type: "centre", texte: `Tél : ${d.telephone}` });
  ajouter({ type: "vide" });
  ajouter({ type: "centre", texte: `*** ${d.titreDocument} ***`, gras: true });
  ajouter({ type: "separateur" });

  // Références du ticket.
  ajouter({ type: "colonnes", gauche: "Ticket", droite: d.numero, gras: true });
  ajouter({ type: "colonnes", gauche: "Date", droite: formatDateTicket(d.date) });
  if (d.caissier) ajouter({ type: "colonnes", gauche: "Caisse", droite: d.caissier });
  if (d.imprimePar) ajouter({ type: "colonnes", gauche: "Imprimé par", droite: d.imprimePar });
  if (d.client) ajouter({ type: "texte", texte: `Client : ${d.client}` });
  if (d.telephoneClient) ajouter({ type: "texte", texte: `Tél. client : ${d.telephoneClient}` });
  ajouter({ type: "separateur" });

  // Articles : « qté x désignation ……… montant ».
  for (const a of d.articles) {
    const quantite = a.quantite || 1;
    ajouter({ type: "colonnes", gauche: `${quantite} x ${a.description}`, droite: formatMontant(a.montant) });
    if (quantite > 1) ajouter({ type: "texte", texte: `    P.U. ${formatMontant(a.prixUnitaire)}` });
    if (Number(a.reduction) > 0) {
      ajouter({ type: "texte", texte: `    Réduction -${formatMontant(Number(a.reduction))}${a.motifReduction ? ` (${a.motifReduction})` : ""}` });
    }
  }
  ajouter({ type: "separateur" });

  // Totaux.
  const pieces = d.articles.reduce((s, a) => s + (a.quantite || 1), 0);
  const net = d.articles.reduce((s, a) => s + (Number(a.montant) || 0), 0);
  const reductions = d.articles.reduce((s, a) => s + (Number(a.reduction) || 0), 0);
  ajouter({ type: "colonnes", gauche: "Nombre d'articles", droite: String(pieces) });
  if (reductions > 0) {
    ajouter({ type: "colonnes", gauche: "Sous-total", droite: formatMontant(net + reductions) });
    ajouter({ type: "colonnes", gauche: "Réductions", droite: `-${formatMontant(reductions)}` });
  }

  const partiel = Number(d.reste) > 0;
  if (partiel) {
    ajouter({ type: "colonnes", gauche: "Total facture", droite: formatMontant(Number(d.totalFacture) || net) });
    ajouter({ type: "colonnes", gauche: d.annule ? "TOTAL ENCAISSÉ" : "RÉGLÉ CE JOUR", droite: formatMontant(Number(d.regle) || 0), gras: true });
    ajouter({ type: "colonnes", gauche: d.annule ? "SOLDE ABANDONNÉ" : "RESTE À PAYER", droite: formatMontant(Number(d.reste)), gras: true });
  } else {
    ajouter({ type: "colonnes", gauche: "TOTAL", droite: formatMontant(net), gras: true });
  }

  if (d.moyenPaiement) ajouter({ type: "colonnes", gauche: "Paiement", droite: d.moyenPaiement });
  ajouter({
    type: "colonnes",
    gauche: "Statut",
    droite: partiel ? (d.annule ? "Solde abandonné" : "Paiement partiel") : "Payé",
  });
  ajouter({ type: "separateur" });

  // Pied de ticket.
  ajouter({ type: "centre", texte: "Merci de votre confiance" });
  if (d.pharmacie) ajouter({ type: "centre", texte: "À PRÉSENTER AU COMPTOIR PHARMACIE", gras: true });
  return lignes;
}
