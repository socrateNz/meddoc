// Rendu HTML d'un ticket (cf. modele.ts) pour l'impression par le navigateur, via le pilote de
// l'imprimante installé sur l'appareil : page de 80 mm, sans marge.

import type { LigneTicket } from "./modele";

function echapper(texte: string): string {
  return texte.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function ligneHtml(l: LigneTicket): string {
  const gras = "gras" in l && l.gras ? " gras" : "";
  switch (l.type) {
    case "titre":
      return `<div class="titre">${echapper(l.texte)}</div>`;
    case "centre":
      return `<div class="centre${gras}">${echapper(l.texte)}</div>`;
    case "texte":
      return `<div class="texte${gras}">${echapper(l.texte)}</div>`;
    case "colonnes":
      return `<div class="colonnes${gras}"><span>${echapper(l.gauche)}</span><span class="droite">${echapper(l.droite)}</span></div>`;
    case "logo":
      return /^(data:image\/|https?:\/\/)/i.test(l.src) ? `<div class="logo"><img src="${echapper(l.src)}" alt=""></div>` : "";
    case "separateur":
      return `<div class="separateur"></div>`;
    case "vide":
      return `<div class="vide"></div>`;
  }
}

export function ticketHtml(lignes: LigneTicket[]): string {
  return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<title>Ticket</title>
<style>
  @page { size: 80mm auto; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; color: #000; }
  body { width: 72mm; margin: 0 auto; padding: 2mm 0 6mm; font: 12px/1.35 "Courier New", Consolas, monospace; }
  .titre { text-align: center; font-weight: 700; font-size: 18px; line-height: 1.2; margin-bottom: 1mm; overflow-wrap: anywhere; }
  .centre { text-align: center; overflow-wrap: anywhere; }
  .texte { white-space: pre-wrap; overflow-wrap: anywhere; }
  .gras { font-weight: 700; }
  .colonnes { display: flex; justify-content: space-between; align-items: flex-end; gap: 2mm; }
  .colonnes > span:first-child { overflow-wrap: anywhere; }
  .colonnes .droite { white-space: nowrap; text-align: right; }
  .separateur { border-top: 1px dashed #000; margin: 1.5mm 0; }
  .vide { height: 1em; }
  .logo { text-align: center; margin-bottom: 1mm; }
  .logo img { max-width: 36mm; max-height: 20mm; object-fit: contain; }
</style>
</head>
<body>
${lignes.map(ligneHtml).join("\n")}
</body>
</html>`;
}

const IFRAME_ID = "ticket-impression";

// Imprime le ticket dans un iframe caché : seul le ticket part à l'impression, la page reste
// intacte. L'iframe est retiré après l'impression (« afterprint »), avec un filet de 60 s.
// Sur Android, « afterprint » part dès l'ouverture de l'aperçu, qui se recalcule ensuite
// (cf. src/lib/print-element.ts) : l'iframe y reste jusqu'à l'impression suivante (invisible).
export function imprimerViaNavigateur(lignes: LigneTicket[]): void {
  document.getElementById(IFRAME_ID)?.remove();

  const iframe = document.createElement("iframe");
  iframe.id = IFRAME_ID;
  iframe.setAttribute("aria-hidden", "true");
  iframe.tabIndex = -1;
  // Pas de display:none : certains navigateurs n'impriment pas un iframe non rendu.
  iframe.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;";

  const android = /Android/i.test(navigator.userAgent);
  const retirer = () => iframe.remove();

  iframe.onload = () => {
    const fenetre = iframe.contentWindow;
    if (!fenetre) return retirer();
    if (!android) {
      fenetre.addEventListener("afterprint", retirer, { once: true });
      window.setTimeout(retirer, 60_000);
    }
    fenetre.focus();
    fenetre.print();
  };
  iframe.srcdoc = ticketHtml(lignes);
  document.body.appendChild(iframe);
}
