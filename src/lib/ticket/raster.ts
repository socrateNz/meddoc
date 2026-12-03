// Logo du ticket converti en image noir et blanc pour l'imprimante thermique (commande GS v 0,
// cf. escpos.ts). Tête 80 mm : 576 points de large (203 dpi, 8 points par mm).

export type ImageRaster = {
  largeur: number; // en points, multiple de 8
  hauteur: number;
  donnees: Uint8Array; // largeur / 8 octets par ligne, bit de poids fort = point de gauche, 1 = noir
};

// Cadre du logo sur le papier : 36 mm x 20 mm au plus (même taille que l'impression navigateur).
export const LOGO_LARGEUR_MAX = 288;
export const LOGO_HAUTEUR_MAX = 160;

// Pixels RGBA → points noirs et blancs. La transparence compte comme du blanc (papier) ; les
// dégradés et couleurs claires sont tramés (Floyd-Steinberg) plutôt que coupés net.
export function bitmapDepuisPixels(rgba: Uint8ClampedArray | Uint8Array, largeur: number, hauteur: number): ImageRaster {
  if (largeur % 8 !== 0) throw new Error("La largeur doit être un multiple de 8.");
  const gris = new Float32Array(largeur * hauteur);
  for (let i = 0; i < gris.length; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3] / 255;
    const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
    gris[i] = 255 - a * (255 - luminance);
  }

  const parLigne = largeur / 8;
  const donnees = new Uint8Array(parLigne * hauteur);
  for (let y = 0; y < hauteur; y++) {
    for (let x = 0; x < largeur; x++) {
      const i = y * largeur + x;
      const ancien = gris[i];
      const noir = ancien < 128;
      if (noir) donnees[y * parLigne + (x >> 3)] |= 0x80 >> (x & 7);
      const erreur = ancien - (noir ? 0 : 255);
      if (x + 1 < largeur) gris[i + 1] += (erreur * 7) / 16;
      if (y + 1 < hauteur) {
        if (x > 0) gris[i + largeur - 1] += (erreur * 3) / 16;
        gris[i + largeur] += (erreur * 5) / 16;
        if (x + 1 < largeur) gris[i + largeur + 1] += erreur / 16;
      }
    }
  }
  return { largeur, hauteur, donnees };
}

// Charge l'image (navigateur) et la met à l'échelle dans le cadre du logo, agrandie si elle est
// petite. Renvoie null si elle ne peut pas être lue (URL inaccessible, image d'un autre site
// sans CORS) : le ticket s'imprime alors sans logo.
export async function rasteriserImage(src: string, largeurMax = LOGO_LARGEUR_MAX, hauteurMax = LOGO_HAUTEUR_MAX): Promise<ImageRaster | null> {
  try {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = src;
    await img.decode();
    if (!img.naturalWidth || !img.naturalHeight) return null;

    const echelle = Math.min(largeurMax / img.naturalWidth, hauteurMax / img.naturalHeight);
    const largeurImage = Math.max(1, Math.round(img.naturalWidth * echelle));
    const hauteur = Math.max(1, Math.round(img.naturalHeight * echelle));
    const largeur = Math.ceil(largeurImage / 8) * 8;

    const canvas = document.createElement("canvas");
    canvas.width = largeur;
    canvas.height = hauteur;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, largeur, hauteur);
    ctx.drawImage(img, Math.floor((largeur - largeurImage) / 2), 0, largeurImage, hauteur);
    return bitmapDepuisPixels(ctx.getImageData(0, 0, largeur, hauteur).data, largeur, hauteur);
  } catch {
    return null;
  }
}

// Logos d'un ticket, convertis une seule fois chacun.
export async function rasteriserLogos(lignes: { type: string; src?: string }[]): Promise<Map<string, ImageRaster>> {
  const images = new Map<string, ImageRaster>();
  for (const l of lignes) {
    if (l.type !== "logo" || !l.src || images.has(l.src)) continue;
    const image = await rasteriserImage(l.src);
    if (image) images.set(l.src, image);
  }
  return images;
}
