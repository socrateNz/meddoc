// Impression ESC/POS en USB direct depuis le navigateur (WebUSB : Chrome, Edge, Chrome Android),
// sans logiciel installé. Exige HTTPS (localhost accepté en dev). Sous Windows, le pilote du
// fabricant garde souvent l'imprimante : claimInterface() échoue alors, et l'appelant bascule sur
// l'impression par le navigateur (cf. html.ts).

// Types WebUSB minimaux (absents de la lib DOM de TypeScript).
type UsbEndpoint = { endpointNumber: number; direction: "in" | "out"; type: "bulk" | "interrupt" | "isochronous" };
type UsbAlternateInterface = { alternateSetting: number; interfaceClass: number; endpoints: UsbEndpoint[] };
type UsbInterface = { interfaceNumber: number; alternates: UsbAlternateInterface[] };
type UsbConfiguration = { configurationValue: number; interfaces: UsbInterface[] };
type UsbTransferResult = { status: "ok" | "stall" | "babble"; bytesWritten: number };

export interface UsbDevice {
  productName?: string;
  manufacturerName?: string;
  vendorId: number;
  productId: number;
  opened: boolean;
  configuration: UsbConfiguration | null;
  open(): Promise<void>;
  close(): Promise<void>;
  forget?(): Promise<void>;
  selectConfiguration(value: number): Promise<void>;
  claimInterface(n: number): Promise<void>;
  releaseInterface(n: number): Promise<void>;
  selectAlternateInterface(n: number, alt: number): Promise<void>;
  transferOut(endpoint: number, data: Uint8Array): Promise<UsbTransferResult>;
}

type UsbFilter = { vendorId?: number; classCode?: number };
interface Usb extends EventTarget {
  getDevices(): Promise<UsbDevice[]>;
  requestDevice(options: { filters: UsbFilter[] }): Promise<UsbDevice>;
}

function usb(): Usb | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as Navigator & { usb?: Usb }).usb ?? null;
}

export function webUsbDisponible(): boolean {
  return typeof window !== "undefined" && "usb" in navigator && window.isSecureContext;
}

export async function imprimanteAppairee(): Promise<UsbDevice | null> {
  const u = usb();
  if (!u || !window.isSecureContext) return null;
  return (await u.getDevices())[0] ?? null;
}

// Ouvre le sélecteur du navigateur (doit suivre un clic). Lève NotFoundError si l'utilisateur le
// ferme sans choisir.
export async function appairerImprimante(): Promise<UsbDevice> {
  const u = usb();
  if (!u) throw new Error("WebUSB n'est pas disponible sur ce navigateur.");
  return u.requestDevice({
    filters: [
      { classCode: 7 }, // classe USB « imprimante »
      // Xprinter et clones courants (certains modèles se déclarent en classe « vendeur »).
      { vendorId: 0x0483 },
      { vendorId: 0x1fc9 },
      { vendorId: 0x0416 },
    ],
  });
}

export function nomImprimante(device: UsbDevice): string {
  return device.productName || device.manufacturerName || "Imprimante USB";
}

// Évènements « connect » / « disconnect » (imprimante branchée / débranchée). Renvoie la
// fonction de désabonnement.
export function surChangementUsb(callback: () => void): () => void {
  const u = usb();
  if (!u) return () => {};
  u.addEventListener("connect", callback);
  u.addEventListener("disconnect", callback);
  return () => {
    u.removeEventListener("connect", callback);
    u.removeEventListener("disconnect", callback);
  };
}

// Interface portant un endpoint OUT « bulk » ; de préférence celle de classe imprimante (7).
function trouverSortie(device: UsbDevice) {
  const candidats: { interfaceNumber: number; alternate: UsbAlternateInterface; endpoint: UsbEndpoint }[] = [];
  for (const itf of device.configuration?.interfaces ?? []) {
    for (const alternate of itf.alternates) {
      const endpoint = alternate.endpoints.find((e) => e.direction === "out" && e.type === "bulk");
      if (endpoint) candidats.push({ interfaceNumber: itf.interfaceNumber, alternate, endpoint });
    }
  }
  return candidats.find((c) => c.alternate.interfaceClass === 7) ?? candidats[0] ?? null;
}

const TAILLE_BLOC = 4096;

export async function envoyerUsb(device: UsbDevice, octets: Uint8Array): Promise<void> {
  await device.open();
  try {
    if (device.configuration === null) await device.selectConfiguration(1);
    const sortie = trouverSortie(device);
    if (!sortie) throw new Error("Aucune sortie d'impression trouvée sur ce périphérique USB.");

    await device.claimInterface(sortie.interfaceNumber);
    try {
      if (sortie.alternate.alternateSetting !== 0) {
        await device.selectAlternateInterface(sortie.interfaceNumber, sortie.alternate.alternateSetting);
      }
      for (let debut = 0; debut < octets.length; debut += TAILLE_BLOC) {
        const res = await device.transferOut(sortie.endpoint.endpointNumber, octets.slice(debut, debut + TAILLE_BLOC));
        if (res.status !== "ok") throw new Error(`Transfert USB refusé (${res.status}).`);
      }
    } finally {
      // Libère l'imprimante pour les autres programmes, même après une erreur.
      await device.releaseInterface(sortie.interfaceNumber).catch(() => {});
    }
  } finally {
    await device.close().catch(() => {});
  }
}
