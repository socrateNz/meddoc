"use client";

// Bouton « Imprimer le ticket » (80 mm) : USB direct en ESC/POS quand une imprimante est autorisée
// et branchée sur cet appareil (WebUSB), sinon — ou si l'envoi USB échoue — impression par le
// navigateur, via le pilote installé (cf. src/lib/ticket/).

import { useCallback, useEffect, useState } from "react";
import { Loader2, Printer, Usb } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { LigneTicket } from "@/lib/ticket/modele";
import { encoderEscPos } from "@/lib/ticket/escpos";
import { imprimerViaNavigateur } from "@/lib/ticket/html";
import { rasteriserLogos } from "@/lib/ticket/raster";
import {
  appairerImprimante,
  envoyerUsb,
  imprimanteAppairee,
  nomImprimante,
  surChangementUsb,
  webUsbDisponible,
  type UsbDevice,
} from "@/lib/ticket/webusb";

type EtatUsb =
  | { etat: "inconnu" }
  | { etat: "non-supporte" }
  | { etat: "non-connectee" }
  | { etat: "connectee"; device: UsbDevice };

function estAnnulation(error: unknown) {
  return error instanceof DOMException && error.name === "NotFoundError";
}

interface ImprimerTicketButtonProps {
  lignes: LigneTicket[];
  label?: string;
  className?: string;
  // Texte d'état sous le bouton (clair par défaut, foncé dans une zone sombre).
  tone?: "default" | "dark";
}

export default function ImprimerTicketButton({ lignes, label = "Imprimer le ticket", className, tone = "default" }: ImprimerTicketButtonProps) {
  const [usb, setUsb] = useState<EtatUsb>({ etat: "inconnu" });
  const [enCours, setEnCours] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const rafraichir = useCallback(async () => {
    if (!webUsbDisponible()) return setUsb({ etat: "non-supporte" });
    try {
      const device = await imprimanteAppairee();
      setUsb(device ? { etat: "connectee", device } : { etat: "non-connectee" });
    } catch {
      setUsb({ etat: "non-connectee" });
    }
  }, []);

  useEffect(() => {
    // État lu après le montage : navigator.usb n'existe que dans le navigateur.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void rafraichir();
    return surChangementUsb(() => void rafraichir());
  }, [rafraichir]);

  const imprimer = async () => {
    setMessage(null);
    setEnCours(true);
    try {
      if (usb.etat === "connectee") {
        try {
          await envoyerUsb(usb.device, encoderEscPos(lignes, await rasteriserLogos(lignes)));
          toast.success("Ticket envoyé à l'imprimante.");
          return;
        } catch (error) {
          console.warn("Impression USB directe impossible :", error);
          setMessage("USB direct indisponible : impression via le navigateur.");
        }
      }
      imprimerViaNavigateur(lignes);
    } finally {
      setEnCours(false);
    }
  };

  const connecter = async () => {
    setMessage(null);
    try {
      const device = await appairerImprimante();
      setUsb({ etat: "connectee", device });
      toast.success(`${nomImprimante(device)} connectée.`);
    } catch (error) {
      if (estAnnulation(error)) return; // sélecteur fermé sans choix
      setMessage(error instanceof Error ? error.message : "Connexion de l'imprimante impossible.");
    }
  };

  const oublier = async () => {
    if (usb.etat !== "connectee") return;
    setMessage(null);
    try {
      await usb.device.forget?.();
    } finally {
      await rafraichir();
    }
  };

  const muted = tone === "dark" ? "text-slate-400" : "text-muted-foreground";
  const link = tone === "dark" ? "text-emerald-400 hover:text-emerald-300" : "text-primary hover:underline";

  return (
    <div className="flex flex-col items-end gap-1">
      <Button type="button" onClick={imprimer} disabled={enCours} className={cn("gap-2", className)}>
        {enCours ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />}
        {label}
      </Button>
      <div className={cn("flex items-center gap-1 text-[11px]", muted)}>
        {usb.etat === "non-connectee" && (
          <button type="button" onClick={connecter} className={cn("inline-flex items-center gap-1 font-semibold", link)}>
            <Usb className="h-3 w-3" />
            Connecter l&apos;imprimante USB
          </button>
        )}
        {usb.etat === "connectee" && (
          <>
            <Usb className="h-3 w-3" />
            <span>{nomImprimante(usb.device)} prête</span>
            <button type="button" onClick={oublier} className={cn("font-semibold", link)}>
              (oublier)
            </button>
          </>
        )}
      </div>
      {message && <p className={cn("max-w-64 text-right text-[11px]", tone === "dark" ? "text-amber-300" : "text-amber-700")}>{message}</p>}
    </div>
  );
}
