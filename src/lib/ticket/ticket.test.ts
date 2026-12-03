import { describe, it, expect } from "vitest";
import { construireTicket, formatMontant, type DonneesTicket } from "./modele";
import { encoderEscPos, lignesTexte, lignesColonnes, couperTexte, LARGEUR_COLONNES } from "./escpos";
import { ticketHtml } from "./html";

export const TICKET_EXEMPLE: DonneesTicket = {
  etablissement: "Clinique Sainte-Thérèse de Yaoundé",
  slogan: "Votre santé, notre priorité",
  adresse: "Rue 1.234, Bastos — Yaoundé",
  telephone: "+237 6 99 00 00 00",
  titreDocument: "REÇU DE CAISSE",
  numero: "FAC-0AE6F1",
  date: new Date("2026-12-03T08:21:20Z"),
  caissier: "Aïcha Ngono",
  imprimePar: "Éloïse Mbarga",
  client: "Ndongo Bérénice",
  telephoneClient: "699 11 22 33",
  articles: [
    { description: "Analyse : Numération formule sanguine complète avec plaquettes (tarif Clinique Œuvre Sœurs)", quantite: 1, prixUnitaire: 8000, montant: 6500, reduction: 1500, motifReduction: "Geste commercial" },
    { description: "Paracétamol 500 mg, comprimé", quantite: 3, prixUnitaire: 250, montant: 750 },
    { description: "Consultation — Médecine générale", quantite: 1, prixUnitaire: 10000, montant: 10000 },
    { description: "Échographie abdominale « complète »", quantite: 1, prixUnitaire: 125000, montant: 125000 },
  ],
  totalFacture: 142250,
  regle: 100000,
  reste: 42250,
  moyenPaiement: "Mobile Money",
  pharmacie: true,
};

// Décode les octets texte d'un flux ESC/POS en lignes (commandes retirées) — contrôle seulement.
function lignesImprimees(octets: Uint8Array): number[][] {
  const lignes: number[][] = [];
  let courante: number[] = [];
  for (let i = 0; i < octets.length; i++) {
    const b = octets[i];
    if (b === 0x1b) {
      const c = octets[i + 1];
      i += c === 0x40 ? 1 : 2; // ESC @ : 1 octet, ESC t/a/E/d n : 2 octets
    } else if (b === 0x1d) {
      i += octets[i + 1] === 0x56 ? 3 : 2; // GS V m n, GS ! n
    } else if (b === 0x0a) {
      lignes.push(courante);
      courante = [];
    } else courante.push(b);
  }
  return lignes;
}

describe("ticket thermique", () => {
  const lignes = construireTicket(TICKET_EXEMPLE);

  it("formate les montants sans espaces insécables", () => {
    expect(formatMontant(142250)).toBe("142 250 FCFA");
  });

  it("aucune ligne ESC/POS ne dépasse 48 colonnes (24 en double largeur)", () => {
    for (const l of lignes) {
      const max = l.type === "titre" ? LARGEUR_COLONNES / 2 : LARGEUR_COLONNES;
      for (const t of lignesTexte(l)) expect(t.length).toBeLessThanOrEqual(max);
    }
    for (const ligne of lignesImprimees(encoderEscPos(lignes))) expect(ligne.length).toBeLessThanOrEqual(LARGEUR_COLONNES);
  });

  it("encode les accents en PC850", () => {
    const octets = Array.from(encoderEscPos([{ type: "texte", texte: "éèêàçÉÀôùûîï«»×°" }]));
    const attendu = [0x82, 0x8a, 0x88, 0x85, 0x87, 0x90, 0xb7, 0x93, 0x97, 0x96, 0x8c, 0x8b, 0xae, 0xaf, 0x9e, 0xf8];
    expect(octets.slice(octets.indexOf(0x82), octets.indexOf(0x82) + attendu.length)).toEqual(attendu);
    // Commandes d'en-tête (ESC @, ESC t 2) et de fin (ESC d 4, GS V 66 0).
    expect(octets.slice(0, 5)).toEqual([0x1b, 0x40, 0x1b, 0x74, 2]);
    expect(octets.slice(-7)).toEqual([0x1b, 0x64, 4, 0x1d, 0x56, 66, 0]);
  });

  it("remplace les caractères absents de PC850", () => {
    const octets = encoderEscPos([{ type: "texte", texte: "Œuvre – 5 € …" }]);
    const texte = String.fromCharCode(...lignesImprimees(octets)[0]);
    expect(texte).toBe("OEuvre - 5 EUR ...");
  });

  it("aligne la valeur à droite et renvoie le libellé long à la ligne", () => {
    const [l1, l2] = lignesColonnes("1 x Analyse : Numération formule sanguine complète", "6 500 FCFA");
    expect(l1.length).toBeLessThanOrEqual(LARGEUR_COLONNES);
    expect(l2).toHaveLength(LARGEUR_COLONNES);
    expect(l2.endsWith("6 500 FCFA")).toBe(true);
    expect(couperTexte("abc def", 3)).toEqual(["abc", "def"]);
  });

  it("contient les totaux et le statut de paiement", () => {
    const texte = lignes.flatMap((l) => lignesTexte(l)).join("\n");
    expect(texte).toMatch(/RESTE À PAYER\s+42 250 FCFA/);
    expect(texte).toMatch(/Sous-total\s+143 750 FCFA/);
    expect(texte).toMatch(/Statut\s+Paiement partiel/);
    expect(texte).toMatch(/Nombre d'articles\s+6/);
    expect(texte).toContain("03/12/2026 09:21:20"); // heure de la clinique (UTC+1)
    expect(lignes[1]).toEqual({ type: "centre", texte: "Votre santé, notre priorité" });
  });

  it("échappe le texte dans la page HTML", () => {
    const html = ticketHtml([{ type: "texte", texte: "<script>x</script> & co" }]);
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt; &amp; co");
    expect(html).toContain("size: 80mm auto");
  });
});
