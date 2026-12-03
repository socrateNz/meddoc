"use client";

import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Printer, Download, Receipt, FileText, CheckCircle2 } from "lucide-react";
import PDFDownloadButton from "@/components/pdf/pdf-download-button";
import { displayPatientEmail } from "@/lib/patient-identity";
import { cleanupPrint, printElement } from "@/lib/print-element";
import { useCurrentUserName } from "@/components/permissions-provider";
import ImprimerTicketButton from "@/components/ticket/imprimer-ticket-button";
import { construireTicket } from "@/lib/ticket/modele";
import { PAYMENT_METHOD_LABELS, type PaymentMethod } from "@/lib/accounting/plan";

interface InvoiceModalProps {
  transaction: any;
  organizationName?: string;
  organizationLogoUrl?: string | null;
  // Téléphone / adresse de la clinique (Paramètres) — lignes omises s'ils ne sont pas renseignés.
  organizationContact?: { phone?: string | null; address?: string | null; slogan?: string | null } | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerBtn?: React.ReactNode;
}

export default function InvoiceModal({ transaction, organizationName, organizationLogoUrl, organizationContact, open: externalOpen, onOpenChange: externalOnOpenChange, triggerBtn }: InvoiceModalProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const [viewFormat, setViewFormat] = useState<"thermal" | "a4">("thermal");

  // Personne qui imprime / télécharge le reçu (pas forcément celle qui a encaissé).
  const printedBy = useCurrentUserName();

  const isControlled = externalOpen !== undefined;
  const open = isControlled ? externalOpen : internalOpen;
  const setOpen = (val: boolean) => {
    if (isControlled && externalOnOpenChange) {
      externalOnOpenChange(val);
    } else {
      setInternalOpen(val);
    }
  };

  // Copie d'impression retirée à la fermeture du ticket (cf. print-element.ts).
  useEffect(() => {
    if (!open) cleanupPrint();
    return () => cleanupPrint();
  }, [open]);

  if (!transaction) return null;

  const formatFCFA = (val: number) => {
    const num = Math.round(Number(val) || 0);
    return num.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ") + " FCFA";
  };

  const isIncome = transaction.type === "INCOME";
  const isPharmacy = transaction.category === "PHARMACY_SALE";
  const docTitle = isIncome ? (isPharmacy ? "FACTURE VENTE PHARMACIE" : "REÇU DE CAISSE") : "PIÈCE DE SORTIE";
  // La référence doit être celle que le pharmacien devra saisir pour finaliser (PendingInvoice.id,
  // cf. dispensePendingInvoice), pas l'id interne de la transaction — les deux documents ont des
  // id Mongo distincts. Repli sur l'id de transaction pour les ventes sans médicament (rien à
  // dispenser côté pharmacie, la référence n'y sert alors qu'à l'affichage du ticket).
  const referenceId = transaction.pendingInvoiceId || transaction.id || "000000";
  const invoiceNum = `FAC-${String(referenceId).slice(-6).toUpperCase()}`;

  const qty = transaction.quantity || 1;
  const unitPrice = transaction.pharmacyItem?.unitPrice || (transaction.amount / qty);

  const rawDate = transaction.createdAt ? new Date(transaction.createdAt) : new Date();

  const formattedDate = new Intl.DateTimeFormat("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(rawDate);

  const formattedTime = new Intl.DateTimeFormat("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(rawDate);

  let itemList: any[] = [];
  if (Array.isArray(transaction.items) && transaction.items.length > 0) {
    itemList = transaction.items;
  } else if (transaction.itemsJson) {
    try {
      const parsed = JSON.parse(transaction.itemsJson);
      if (Array.isArray(parsed) && parsed.length > 0) itemList = parsed;
    } catch (e) {}
  }

  const rawDesc = transaction.description || "";

  // Les transactions créées avant l'ajout de FinancialTransaction.items n'ont pas de panier
  // structuré : on affichait auparavant plusieurs lignes reconstituées en découpant la
  // description résumée sur ses virgules, avec le montant total réparti à parts égales entre
  // elles — des quantités/prix par ligne inventés, pas les vrais. Pire : une description de
  // ligne contenant elle-même une virgule (ex: "400mg, Comprimé") pouvait être scindée en deux
  // fausses lignes. Impossible de reconstituer fiablement le détail réel après coup (la virgule
  // qui sépare les articles dans le résumé est indiscernable d'une virgule à l'intérieur d'une
  // description) — on affiche donc une seule ligne avec le texte complet et le vrai montant
  // total plutôt que des chiffres inventés qui semblent précis mais ne le sont pas (cf. plus
  // bas, repli pour itemList.length === 0).

  if (itemList.length === 0) {
    let desc = rawDesc || "Prestation / Produit";
    desc = desc.replace(/^Vente pharmacie:\s*/i, "").replace(/^\d+\s*x\s*/i, "").trim() || desc;
    itemList = [{
      description: desc,
      quantity: qty,
      unitPrice: unitPrice,
      amount: transaction.amount
    }];
  } else {
    itemList = itemList.map((item: any) => {
      let desc = item.description || "";
      desc = desc.replace(/^Vente pharmacie:\s*/i, "").trim();
      if (item.quantity && item.quantity > 1) {
        desc = desc.replace(new RegExp(`^${item.quantity}\\s*x\\s*`, "i"), "").trim();
      }
      const itemQty = item.quantity || 1;
      const itemPu = item.unitPrice || (item.amount ? Math.round(item.amount / itemQty) : 0);
      return {
        ...item,
        description: desc,
        quantity: itemQty,
        unitPrice: itemPu,
        // Ligne réduite (cf. src/lib/invoice-discount.ts) : son montant net, même à 0 (gratuité).
        amount: Number(item.discount) > 0 ? Number(item.amount) || 0 : item.amount || (itemPu * itemQty)
      };
    });
  }

  const hasPharmacyItem = itemList.some((item: any) => item.type === "PHARMACY");
  // Somme des lignes réellement imprimées ci-dessus — jamais transaction.amount pour le "TOTAL
  // NET" ci-dessous : sur un paiement échelonné, la dernière tranche qui solde la facture porte
  // en `amount` le montant de CETTE tranche (ex: 200 FCFA), alors que `items` contient tout le
  // panier de la facture (ex: 7350 FCFA) — afficher transaction.amount y produisait un total qui
  // ne correspondait pas à la somme des lignes juste au-dessus.
  const itemsTotal = itemList.reduce((sum: number, item: any) => sum + Number(item.amount || 0), 0);
  // Posé par createCaisseSale/payPendingInvoice quand ce règlement ne solde pas intégralement la
  // facture (paiement échelonné / vente à crédit) — absent (undefined) pour les transactions
  // antérieures à cette fonctionnalité, qui gardent l'affichage à une seule ligne "TOTAL NET".
  const hasRemainingDue = Number(transaction.remainingDue) > 0;
  // Clôturé côté caisse (cf. closeUnpaidInvoice) : le solde restant est abandonné, pas juste "pas
  // encore payé" — affiché en rouge plutôt qu'en ambre pour marquer cette différence.
  const isCancelled = transaction.status === "CANCELLED";

  // Moyen de règlement enregistré (absent sur les anciennes transactions : espèces).
  const paymentLabel = PAYMENT_METHOD_LABELS[transaction.paymentMethod as PaymentMethod] ?? "Espèces";
  const clientName = transaction.patient?.user
    ? `${transaction.patient.user.lastName} ${transaction.patient.user.firstName}`
    : transaction.customPatientName || (transaction.customPatientPhone ? "Client comptant" : null);

  // Même ticket, pour l'imprimante thermique (ESC/POS en USB direct ou page 80 mm du navigateur).
  const ticketLines = construireTicket({
    etablissement: organizationName || "MEDDOC - CENTRE MÉDICAL",
    logo: organizationLogoUrl,
    slogan: organizationContact?.slogan,
    adresse: organizationContact?.address,
    telephone: organizationContact?.phone,
    titreDocument: docTitle,
    numero: invoiceNum,
    date: rawDate,
    caissier: transaction.recordedBy ? `${transaction.recordedBy.firstName ?? ""} ${transaction.recordedBy.lastName ?? ""}`.trim() : null,
    imprimePar: printedBy,
    client: clientName,
    telephoneClient: transaction.patient?.user ? null : transaction.customPatientPhone,
    articles: itemList.map((item) => ({
      description: item.description,
      quantite: Number(item.quantity) || 1,
      prixUnitaire: Number(item.unitPrice) || Number(item.amount) || 0,
      montant: Number(item.amount) || 0,
      reduction: Number(item.discount) || 0,
      motifReduction: item.discountReason,
    })),
    totalFacture: hasRemainingDue ? Number(transaction.invoiceTotalAmount) : null,
    regle: hasRemainingDue ? Number(transaction.amount) : null,
    reste: hasRemainingDue ? Number(transaction.remainingDue) : null,
    annule: isCancelled,
    moyenPaiement: paymentLabel,
    pharmacie: hasPharmacyItem,
  });

  const handlePrint = () => {
    const receipt = document.getElementById("printable-receipt");
    if (receipt) printElement(receipt, viewFormat);
    else window.print();
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {triggerBtn && (
        <DialogTrigger render={triggerBtn as any}>
          {triggerBtn}
        </DialogTrigger>
      )}

      <DialogContent className="sm:max-w-[580px] max-h-[92vh] rounded-3xl p-0 overflow-hidden bg-slate-900 border border-slate-800 shadow-2xl flex flex-col text-slate-100">
        {/* Header with Format Switcher */}
        <DialogHeader className="static mt-0 p-5 pb-3 [border-image:none] bg-slate-950 border-b border-slate-800 flex flex-row items-center justify-between">
          <div>
            <DialogTitle className="text-lg font-bold flex items-center gap-2 text-white">
              <Receipt className="h-5 w-5 text-emerald-400" />
              Ticket / Facture de Caisse
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-400 mt-0.5">
              Format ticket thermique 80mm de caisse & export PDF.
            </DialogDescription>
          </div>

          {/* Toggle format buttons */}
          <div className="flex items-center gap-1 bg-slate-900 p-1 rounded-xl border border-slate-800">
            <button
              onClick={() => setViewFormat("thermal")}
              className={`px-3 py-1 text-xs font-semibold rounded-lg transition-all flex items-center gap-1.5 ${
                viewFormat === "thermal"
                  ? "bg-emerald-500 text-slate-950 shadow-xs font-bold"
                  : "text-slate-400 hover:text-white"
              }`}
            >
              <Receipt className="h-3.5 w-3.5" />
              Ticket 80mm
            </button>
            <button
              onClick={() => setViewFormat("a4")}
              className={`px-3 py-1 text-xs font-semibold rounded-lg transition-all flex items-center gap-1.5 ${
                viewFormat === "a4"
                  ? "bg-emerald-500 text-slate-950 shadow-xs font-bold"
                  : "text-slate-400 hover:text-white"
              }`}
            >
              <FileText className="h-3.5 w-3.5" />
              Format A4
            </button>
          </div>
        </DialogHeader>

        {/* Printable View Area */}
        <div className="flex-1 overflow-y-auto p-6 bg-slate-950/60 flex justify-center items-start">
          {viewFormat === "thermal" ? (
            /* POS Thermal Receipt Ticket 80mm (Matches User's Picture) */
            <div
              id="printable-receipt"
              className="w-full max-w-[330px] bg-[#fbfbfa] text-slate-900 font-mono p-5 rounded-sm shadow-2xl border border-slate-300 relative text-xs select-none tracking-tight"
              style={{
                boxShadow: "0 10px 30px rgba(0,0,0,0.5), inset 0 0 100px rgba(0,0,0,0.02)",
              }}
            >
              {/* Receipt Top Jagged Effect / Header */}
              <div className="text-center space-y-1 mb-3">
                <h3 className="text-sm font-extrabold tracking-wider uppercase text-black">*** REÇU DE CAISSE ***</h3>
                {organizationLogoUrl && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={organizationLogoUrl} alt="" className="h-10 w-10 object-contain mx-auto" />
                )}
                <p className="text-xs font-extrabold uppercase text-slate-800">{organizationName || "MEDDOC - CENTRE MÉDICAL"}</p>
                {organizationContact?.slogan && <p className="text-[10px] italic text-slate-700">{organizationContact.slogan}</p>}
                {organizationContact?.address && <p className="text-[10px] text-slate-600">{organizationContact.address}</p>}
                {organizationContact?.phone && <p className="text-[10px] text-slate-600">Tél : {organizationContact.phone}</p>}
              </div>

              {/* Dashed Separator */}
              <div className="border-b border-dashed border-slate-800 my-2" />

              {/* Metadata Info */}
              <div className="space-y-0.5 text-[11px]">
                <div className="flex justify-between font-bold">
                  <span>TICKET: {invoiceNum}</span>
                  <span>DATE: {formattedDate}</span>
                </div>
                <div className="flex justify-between text-slate-700">
                  <span>CAISSE: {transaction.recordedBy ? `${transaction.recordedBy.lastName}` : "Caissier 01"}</span>
                  <span>HEURE: {formattedTime}</span>
                </div>
                {printedBy && <div className="text-slate-700">IMPRIMÉ PAR: {printedBy}</div>}
                {(transaction.patient?.user || transaction.customPatientName || transaction.customPatientPhone) && (
                  <div className="text-slate-800 font-medium truncate pt-0.5">
                    CLIENT: {transaction.patient?.user
                      ? `${transaction.patient.user.lastName} ${transaction.patient.user.firstName}`
                      : (transaction.customPatientName || "Client comptant")}
                    {transaction.customPatientPhone && !transaction.patient?.user ? ` (${transaction.customPatientPhone})` : ""}
                  </div>
                )}
              </div>

              {/* Dashed Separator */}
              <div className="border-b border-dashed border-slate-800 my-2.5" />

              {/* Table Headers */}
              <div className="flex font-bold text-[10px] uppercase border-b border-dashed border-slate-800 pb-1 mb-2">
                <span className="w-10">QTE</span>
                <span className="flex-1">DESIGNATION</span>
                <span className="w-16 text-right">P.U</span>
                <span className="w-18 text-right">TOTAL</span>
              </div>

              {/* Items List */}
              <div className="space-y-2 mb-3">
                {itemList.map((item: any, idx: number) => (
                  <div key={idx} className="flex text-[11px] items-start">
                    <span className="w-10 font-bold text-slate-800">{item.quantity || 1}</span>
                    <span className="flex-1 font-medium text-slate-900 pr-1 break-words">
                      {item.description}
                      {Number(item.discount) > 0 && (
                        <span className="block text-[10px] font-semibold text-slate-700">
                          Réduction -{formatFCFA(item.discount).replace(" FCFA", "")}{item.discountReason ? ` (${item.discountReason})` : ""}
                        </span>
                      )}
                    </span>
                    <span className="w-16 text-right text-slate-700">{formatFCFA(item.unitPrice || item.amount).replace(" FCFA", "")}</span>
                    <span className="w-18 text-right font-bold text-slate-900">{formatFCFA(item.amount).replace(" FCFA", "")}</span>
                  </div>
                ))}
              </div>

              {/* Dashed Separator */}
              <div className="border-b border-dashed border-slate-800 my-2" />

              {/* Totals */}
              <div className="space-y-1 my-2">
                {hasRemainingDue ? (
                  <>
                    <div className="flex justify-between text-[11px] text-slate-700 font-semibold">
                      <span>TOTAL FACTURE :</span>
                      <span>{formatFCFA(transaction.invoiceTotalAmount)}</span>
                    </div>
                    <div className="flex justify-between items-center text-sm font-extrabold pt-1">
                      <span>{isCancelled ? "TOTAL ENCAISSÉ :" : "RÉGLÉ CE JOUR :"}</span>
                      <span className="text-base text-black">{formatFCFA(transaction.amount)}</span>
                    </div>
                    <div className={`flex justify-between text-[11px] font-extrabold ${isCancelled ? "text-red-700" : "text-amber-700"}`}>
                      <span>{isCancelled ? "SOLDE ABANDONNÉ :" : "RESTE À PAYER :"}</span>
                      <span>{formatFCFA(transaction.remainingDue)}</span>
                    </div>
                  </>
                ) : (
                  <div className="flex justify-between items-center text-sm font-extrabold pt-1">
                    <span>TOTAL NET :</span>
                    <span className="text-base text-black">{formatFCFA(itemsTotal)}</span>
                  </div>
                )}
                <div className="flex justify-between text-[10px] text-slate-700 font-semibold">
                  <span>MODE PAIEMENT:</span>
                  <span className="uppercase">{paymentLabel}</span>
                </div>
              </div>

              {hasRemainingDue && (
                <div className={`text-center text-[11px] font-extrabold my-2 uppercase tracking-wider border border-dashed rounded py-1 ${isCancelled ? "text-red-800 border-red-600" : "text-amber-800 border-amber-600"}`}>
                  {isCancelled ? "Reste à payer abandonné" : "Paiement partiel — solde à régler"}
                </div>
              )}

              {/* Dashed Separator */}
              <div className="border-b border-dashed border-slate-800 my-3" />

              {/* Barcode representation */}
              <div className="text-center my-3 space-y-1">
                <div className="font-bold text-lg tracking-widest text-black select-none">
                  ||||| | |||| || ||||| ||| ||||
                </div>
                <p className="text-[10px] font-bold tracking-wider text-slate-700">*{invoiceNum}*</p>
              </div>

              {/* Footer text */}
              <div className="text-center text-[11px] font-bold text-slate-800 mt-4 uppercase tracking-wider">
                * THANK YOU / MERCI *
              </div>
              {hasPharmacyItem && (
                <div className="text-center text-[11px] font-extrabold text-slate-900 mt-2 uppercase tracking-wider">
                  À PRÉSENTER AU COMPTOIR PHARMACIE
                </div>
              )}
            </div>
          ) : (
            /* Standard A4 Preview */
            <div id="printable-receipt" className="w-full bg-white text-slate-900 p-6 rounded-2xl shadow-xl text-xs space-y-5">
              <div className="flex items-start justify-between border-b-2 border-blue-600 pb-4">
                <div className="flex items-center gap-3">
                  {organizationLogoUrl && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={organizationLogoUrl} alt="" className="h-12 w-12 object-contain shrink-0" />
                  )}
                  <div>
                    <h2 className="text-lg font-bold text-blue-700 uppercase tracking-tight">{organizationName || "ÉTABLISSEMENT MÉDICAL"}</h2>
                    <p className="text-xs text-slate-500 mt-0.5">{organizationContact?.slogan || "Plateforme de Gestion Médicale & Pharmacie"}</p>
                  </div>
                </div>
                <div className="text-right">
                  <span className="text-sm font-extrabold tracking-tight uppercase block text-slate-900">{docTitle}</span>
                  <span className="text-xs font-bold text-blue-600 block mt-0.5">N° {invoiceNum}</span>
                  <span className="text-[11px] text-slate-500 block mt-0.5">{formattedDate} - {formattedTime}</span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4 bg-slate-50 p-4 rounded-xl border border-slate-200 text-xs">
                <div>
                  <span className="font-bold text-slate-400 uppercase tracking-wider block text-[10px] mb-1">Client / Patient</span>
                  {transaction.patient?.user ? (
                    <div>
                      <p className="font-bold text-slate-900">{transaction.patient.user.lastName} {transaction.patient.user.firstName}</p>
                      {transaction.patient.ipp && <p className="text-slate-500 font-mono">IPP : {transaction.patient.ipp}</p>}
                      {displayPatientEmail(transaction.patient.user.email) && <p className="text-slate-500">{displayPatientEmail(transaction.patient.user.email)}</p>}
                    </div>
                  ) : (
                    <div>
                      <p className="font-medium text-slate-700">{transaction.customPatientName || "Client comptant / Vente directe"}</p>
                      {transaction.customPatientPhone && <p className="text-slate-500 font-mono">Tél: {transaction.customPatientPhone}</p>}
                    </div>
                  )}
                </div>

                <div>
                  <span className="font-bold text-slate-400 uppercase tracking-wider block text-[10px] mb-1">Émis par</span>
                  <p className="font-bold text-slate-900">
                    {transaction.recordedBy ? `${transaction.recordedBy.firstName} ${transaction.recordedBy.lastName}` : "Personnel de caisse"}
                  </p>
                  <p className="text-slate-500">Mode : {paymentLabel}</p>
                  {printedBy && <p className="text-slate-500">Imprimé par : {printedBy}</p>}
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 overflow-hidden text-xs">
                <div className="grid grid-cols-12 bg-slate-100 p-2.5 font-bold text-slate-600 uppercase tracking-wider text-[10px]">
                  <div className="col-span-6">Désignation / Motif</div>
                  <div className="col-span-2 text-center">Qté</div>
                  <div className="col-span-2 text-right">P.U (FCFA)</div>
                  <div className="col-span-2 text-right">Total FCFA</div>
                </div>

                {itemList.map((item: any, idx: number) => (
                  <div key={idx} className="grid grid-cols-12 p-3 font-medium border-t border-slate-100 items-center">
                    <div className="col-span-6 font-semibold text-slate-900">
                      {item.description}
                      {Number(item.discount) > 0 && (
                        <span className="block text-xs font-medium text-violet-700">
                          Réduction −{formatFCFA(item.discount)}{item.discountReason ? ` (${item.discountReason})` : ""}
                        </span>
                      )}
                    </div>
                    <div className="col-span-2 text-center">{item.quantity || 1}</div>
                    <div className="col-span-2 text-right">{formatFCFA(item.unitPrice || item.amount)}</div>
                    <div className="col-span-2 text-right font-bold text-slate-900">{formatFCFA(item.amount)}</div>
                  </div>
                ))}
              </div>

              <div className="flex justify-end">
                <div className="w-full sm:w-1/2 space-y-2">
                  {hasRemainingDue ? (
                    <>
                      <div className="p-3 rounded-xl border border-slate-200 bg-slate-50 flex justify-between items-center text-xs">
                        <span className="font-bold uppercase text-slate-500">Total facture</span>
                        <span className="font-bold text-slate-800">{formatFCFA(transaction.invoiceTotalAmount)}</span>
                      </div>
                      <div className="p-3.5 rounded-xl border border-blue-500/30 bg-blue-50 text-blue-950 flex justify-between items-center">
                        <span className="font-bold text-sm uppercase">{isCancelled ? "Total encaissé :" : "Réglé ce jour :"}</span>
                        <span className="text-xl font-extrabold text-blue-700">{formatFCFA(transaction.amount)}</span>
                      </div>
                      <div className={`p-3 rounded-xl border flex justify-between items-center ${isCancelled ? "border-red-400/50 bg-red-50 text-red-900" : "border-amber-400/50 bg-amber-50 text-amber-900"}`}>
                        <span className="font-bold text-xs uppercase">{isCancelled ? "Solde abandonné" : "Reste à payer"}</span>
                        <span className="font-extrabold">{formatFCFA(transaction.remainingDue)}</span>
                      </div>
                    </>
                  ) : (
                    <div className="p-3.5 rounded-xl border border-blue-500/30 bg-blue-50 text-blue-950 flex justify-between items-center">
                      <span className="font-bold text-sm uppercase">TOTAL NET :</span>
                      <span className="text-xl font-extrabold text-blue-700">{formatFCFA(itemsTotal)}</span>
                    </div>
                  )}
                </div>
              </div>

              {hasRemainingDue && (
                <div className={`text-center text-xs font-extrabold uppercase tracking-wider border border-dashed rounded-xl py-2 ${isCancelled ? "text-red-800 border-red-500" : "text-amber-800 border-amber-500"}`}>
                  {isCancelled ? "Vente à crédit : reste à payer abandonné" : "Paiement partiel — vente à crédit"}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="p-4 bg-slate-950 border-t border-slate-800 flex items-center justify-between gap-3">
          <Button variant="outline" onClick={() => setOpen(false)} className="rounded-xl border-slate-800 text-slate-300 hover:bg-slate-900">
            Fermer
          </Button>

          <div className="flex items-start gap-2">
            <PDFDownloadButton
              documentName={`Ticket_${invoiceNum}`}
              type="invoice"
              data={{ transaction, organizationName, organizationLogoUrl, organizationContact, printedBy, format: viewFormat }}
              buttonText="Télécharger PDF"
              variant="outline"
              size="default"
              className="rounded-xl border-slate-700 text-slate-200 hover:bg-slate-800"
            />
            {viewFormat === "thermal" ? (
              <ImprimerTicketButton
                lignes={ticketLines}
                label="Imprimer le ticket (80mm)"
                tone="dark"
                className="bg-emerald-500 hover:bg-emerald-600 text-slate-950 font-bold rounded-xl shadow-lg"
              />
            ) : (
              <Button
                onClick={handlePrint}
                className="gap-2 bg-emerald-500 hover:bg-emerald-600 text-slate-950 font-bold rounded-xl shadow-lg"
              >
                <Printer className="h-4 w-4" />
                Imprimer Ticket (A4)
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
