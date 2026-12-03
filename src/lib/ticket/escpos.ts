// Encodage ESC/POS d'un ticket (cf. modele.ts) pour imprimante thermique 80 mm : police A,
// 48 colonnes, page de code PC850 (accents français).

import type { LigneTicket } from "./modele";
import type { ImageRaster } from "./raster";

export const LARGEUR_COLONNES = 48;

const ESC = 0x1b;
const GS = 0x1d;
const FS = 0x1c;
const LF = 0x0a;

// Unicode → PC850 (page de code 2 d'ESC t).
const PC850: Record<string, number> = {
  Ç: 0x80, ü: 0x81, é: 0x82, â: 0x83, ä: 0x84, à: 0x85, å: 0x86, ç: 0x87, ê: 0x88, ë: 0x89,
  è: 0x8a, ï: 0x8b, î: 0x8c, ì: 0x8d, Ä: 0x8e, Å: 0x8f, É: 0x90, æ: 0x91, Æ: 0x92, ô: 0x93,
  ö: 0x94, ò: 0x95, û: 0x96, ù: 0x97, ÿ: 0x98, Ö: 0x99, Ü: 0x9a, ø: 0x9b, "£": 0x9c, Ø: 0x9d,
  "×": 0x9e, á: 0xa0, í: 0xa1, ó: 0xa2, ú: 0xa3, ñ: 0xa4, Ñ: 0xa5, "ª": 0xa6, "º": 0xa7,
  "¿": 0xa8, "¡": 0xad, "«": 0xae, "»": 0xaf, Á: 0xb5, Â: 0xb6, À: 0xb7, ã: 0xc6, Ã: 0xc7,
  Ê: 0xd2, Ë: 0xd3, È: 0xd4, Í: 0xd6, Î: 0xd7, Ï: 0xd8, Ó: 0xe0, Ô: 0xe2, Ò: 0xe3, "µ": 0xe6,
  Ú: 0xe9, Û: 0xea, Ù: 0xeb, "§": 0xf5, "°": 0xf8, "²": 0xfd,
};

// Caractères sans équivalent PC850, remplacés avant l'encodage.
const SUBSTITUTS: Record<string, string> = {
  œ: "oe", Œ: "OE", "’": "'", "‘": "'", "“": '"', "”": '"', "–": "-", "—": "-", "…": "...",
  "€": "EUR", " ": " ", " ": " ", " ": " ", "\t": " ",
};

function normaliser(texte: string): string {
  return Array.from(texte, (c) => SUBSTITUTS[c] ?? c).join("").replace(/[\r\n]+/g, " ");
}

function octetPc850(c: string): number {
  const code = c.charCodeAt(0);
  if (code >= 0x20 && code < 0x7f) return code;
  const direct = PC850[c];
  if (direct !== undefined) return direct;
  // Lettre sans son accent (ex. « ő » → « o »), sinon « ? ».
  const base = c.normalize("NFD").replace(/[̀-ͯ]/g, "");
  if (base.length === 1 && base.charCodeAt(0) >= 0x20 && base.charCodeAt(0) < 0x7f) return base.charCodeAt(0);
  return 0x3f;
}

// Coupe un texte en lignes de `largeur` caractères au plus, sur les espaces (un mot plus long
// que la ligne est coupé net). Le retrait de début (espaces) est gardé sur chaque ligne.
export function couperTexte(texte: string, largeur: number): string[] {
  const normalise = normaliser(texte);
  const retrait = normalise.match(/^ */)?.[0] ?? "";
  if (retrait && retrait.length < largeur / 2) {
    return couperTexte(normalise.slice(retrait.length), largeur - retrait.length).map((l) => retrait + l);
  }
  const mots = normalise.split(" ").filter(Boolean);
  const lignes: string[] = [];
  let courante = "";
  for (let mot of mots) {
    while (mot.length > largeur) {
      if (courante) {
        lignes.push(courante);
        courante = "";
      }
      lignes.push(mot.slice(0, largeur));
      mot = mot.slice(largeur);
    }
    if (!mot) continue;
    if (!courante) courante = mot;
    else if (courante.length + 1 + mot.length <= largeur) courante += ` ${mot}`;
    else {
      lignes.push(courante);
      courante = mot;
    }
  }
  if (courante || lignes.length === 0) lignes.push(courante);
  return lignes;
}

// Libellé à gauche, valeur alignée à droite ; le libellé passe à la ligne si besoin, la valeur
// reste sur la dernière ligne.
export function lignesColonnes(gauche: string, droite: string, largeur: number = LARGEUR_COLONNES): string[] {
  const valeur = normaliser(droite).slice(0, largeur);
  const place = largeur - valeur.length - 1;
  const libelle = place > 0 ? couperTexte(gauche, place) : [];
  if (place <= 0 || libelle.length === 0) return [...couperTexte(gauche, largeur), valeur.padStart(largeur)];
  const derniere = libelle.pop() as string;
  return [...libelle, derniere.padEnd(largeur - valeur.length) + valeur];
}

// Texte brut (une chaîne par ligne imprimée), sans les commandes : sert aussi aux contrôles.
export function lignesTexte(l: LigneTicket, largeur: number = LARGEUR_COLONNES): string[] {
  switch (l.type) {
    case "titre":
      // Double largeur : moitié moins de caractères par ligne.
      return couperTexte(l.texte, Math.floor(largeur / 2));
    case "centre":
    case "texte":
      return couperTexte(l.texte, largeur);
    case "colonnes":
      return lignesColonnes(l.gauche, l.droite, largeur);
    case "logo":
      return [];
    case "separateur":
      return ["-".repeat(largeur)];
    case "vide":
      return [""];
  }
}

// Hauteur max d'un bloc d'image (GS v 0) : les petites imprimantes ont une mémoire tampon réduite.
const BANDE_IMAGE = 128;

function encoderImage(cmd: (...b: number[]) => void, image: ImageRaster) {
  const parLigne = image.largeur / 8;
  for (let y = 0; y < image.hauteur; y += BANDE_IMAGE) {
    const h = Math.min(BANDE_IMAGE, image.hauteur - y);
    // GS v 0 m xL xH yL yH : image matricielle, x en octets par ligne, y en points.
    cmd(GS, 0x76, 0x30, 0, parLigne & 0xff, parLigne >> 8, h & 0xff, h >> 8);
    cmd(...image.donnees.subarray(y * parLigne, (y + h) * parLigne));
  }
}

// images : logos déjà convertis en noir et blanc (cf. raster.ts), par src ; une ligne « logo »
// sans image prête est ignorée.
export function encoderEscPos(lignes: LigneTicket[], images: ReadonlyMap<string, ImageRaster> = new Map()): Uint8Array {
  const octets: number[] = [];
  const cmd = (...b: number[]) => octets.push(...b);
  const ecrire = (texte: string) => {
    for (const c of texte) octets.push(octetPc850(c));
    octets.push(LF);
  };

  cmd(ESC, 0x40); // ESC @ : initialisation
  // FS . : quitte le mode chinois (double octet), actif par défaut sur les Xprinter : sans cela,
  // chaque octet accentué était lu avec le suivant comme un caractère chinois (« Tél » → « T俵 »).
  cmd(FS, 0x2e);
  cmd(ESC, 0x74, 2); // ESC t 2 : page de code PC850

  for (const l of lignes) {
    if (l.type === "logo") {
      const image = images.get(l.src);
      if (image) {
        cmd(ESC, 0x61, 1);
        encoderImage(cmd, image);
        cmd(LF);
      }
      continue;
    }
    const centre = l.type === "titre" || l.type === "centre";
    const gras = l.type === "titre" || ("gras" in l && !!l.gras);
    cmd(ESC, 0x61, centre ? 1 : 0); // ESC a n : alignement
    cmd(ESC, 0x45, gras ? 1 : 0); // ESC E n : gras
    if (l.type === "titre") cmd(GS, 0x21, 0x11); // GS ! : double hauteur et largeur
    for (const t of lignesTexte(l)) ecrire(t);
    if (l.type === "titre") cmd(GS, 0x21, 0x00);
  }

  cmd(ESC, 0x45, 0, ESC, 0x61, 0);
  cmd(ESC, 0x64, 4); // ESC d 4 : avance de 4 lignes
  cmd(GS, 0x56, 66, 0); // GS V 66 0 : coupe partielle (ignorée sans massicot)
  return Uint8Array.from(octets);
}
