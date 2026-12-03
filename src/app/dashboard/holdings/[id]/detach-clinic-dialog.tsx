"use client";

// « Détacher » une clinique de sa holding pour en faire un établissement indépendant (cf.
// src/actions/detach-clinic.ts). Le dialogue montre d'abord ce qui ne suit pas automatiquement
// (données au niveau de la holding, liens croisés), puis demande la licence et l'administrateur
// du nouvel établissement.

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, Loader2, Unlink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import SearchSelect from "@/components/ui/search-select";
import { FormMessage } from "@/components/ui/form-message";
import { detachClinic, getDetachPreview } from "@/actions/detach-clinic";

type Preview = NonNullable<Awaited<ReturnType<typeof getDetachPreview>>["data"]>;

const PLAN_OPTIONS = [
  ["TRIAL", "Essai"],
  ["BASIC", "Basique"],
  ["PREMIUM", "Premium"],
  ["ENTERPRISE", "Entreprise"],
] as const;

const ROLE_LABELS: Record<string, string> = { ADMIN: "Administrateur" };

function FindingList({ items }: { items: { label: string; count: number }[] }) {
  return (
    <ul className="mt-1 grid gap-x-4 gap-y-0.5 sm:grid-cols-2">
      {items.map((f) => (
        <li key={f.label} className="flex justify-between gap-2">
          <span>{f.label}</span>
          <span className="font-semibold tabular-nums">{f.count}</span>
        </li>
      ))}
    </ul>
  );
}

export default function DetachClinicDialog({ clinicId, clinicName }: { clinicId: string; clinicName: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ id: string; name: string; email: string; existing: boolean } | null>(null);
  // Administrateur : id d'un responsable existant de la clinique, ou "new" pour créer un compte.
  const [adminChoice, setAdminChoice] = useState<string>("new");

  const [name, setName] = useState(clinicName);
  const [plan, setPlan] = useState("BASIC");
  const [expiresAt, setExpiresAt] = useState("");
  const [price, setPrice] = useState("");
  const [frequency, setFrequency] = useState("MONTHLY");
  const [nextPayment, setNextPayment] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [confirmed, setConfirmed] = useState(false);

  const openDialog = async () => {
    setOpen(true);
    setDone(null);
    setError(null);
    setConfirmed(false);
    setName(clinicName);
    setPreview(null);
    setLoadingPreview(true);
    const res = await getDetachPreview(clinicId);
    setLoadingPreview(false);
    if (res.error || !res.data) {
      setError(res.error ?? "Analyse impossible.");
      return;
    }
    setPreview(res.data);
    setPlan(res.data.holding.plan);
    // Un responsable est déjà en place : proposé par défaut plutôt qu'un nouveau compte.
    setAdminChoice(res.data.adminCandidates[0]?.id ?? "new");
  };

  const hasWarnings =
    !!preview &&
    (preview.holdingLevel.length > 0 || preview.heldElsewhere.length > 0 || preview.foreignHere.length > 0 || preview.mixedConversations > 0);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const amount = price.trim() === "" ? null : Number(price.replace(/\s/g, ""));
    if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
      setError("Prix de la licence invalide.");
      return;
    }
    setSaving(true);
    const res = await detachClinic({
      clinicId,
      name,
      plan: plan as (typeof PLAN_OPTIONS)[number][0],
      licenseExpiresAt: expiresAt ? new Date(expiresAt) : null,
      paymentAmount: amount,
      paymentFrequency: frequency as "MONTHLY" | "YEARLY",
      nextPaymentDate: nextPayment ? new Date(nextPayment) : null,
      ...(adminChoice === "new"
        ? { adminFirstName: firstName, adminLastName: lastName, adminEmail: email }
        : { adminUserId: adminChoice }),
    });
    setSaving(false);
    if (res.error || !res.holding || !res.admin) {
      setError(res.error ?? "Le détachement a échoué.");
      return;
    }
    setDone({ ...res.holding, ...res.admin });
    router.refresh();
  };

  return (
    <>
      <Button variant="ghost" size="sm" onClick={openDialog} className="h-8 gap-1.5 text-xs text-amber-700 hover:text-amber-800" title="Faire de cette clinique un établissement indépendant">
        <Unlink className="h-3.5 w-3.5" />
        Détacher
      </Button>
      <Dialog open={open} onOpenChange={(v) => !saving && setOpen(v)}>
        <DialogContent className="sm:max-w-2xl rounded-2xl">
          {done ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2 text-emerald-600">
                  <CheckCircle2 className="h-5 w-5" />
                  Établissement indépendant créé
                </DialogTitle>
                <DialogDescription>
                  <strong>{done.name}</strong> a son propre compte. Son personnel continue de se connecter comme avant.
                </DialogDescription>
              </DialogHeader>
              {done.existing ? (
                <p className="text-sm">
                  <strong>{done.email}</strong> en est maintenant l&apos;administrateur, avec ses identifiants habituels. S&apos;il est
                  connecté, ses nouveaux droits s&apos;appliquent au plus tard à sa prochaine connexion.
                </p>
              ) : (
                <>
                  <div className="rounded-lg border bg-muted/40 px-3 py-2.5 font-mono text-sm">
                    <p>email: <strong>{done.email}</strong></p>
                    <p>mot de passe: <strong>admin123</strong></p>
                  </div>
                  <p className="text-xs text-muted-foreground">Identifiants de son administrateur ; un nouveau mot de passe lui sera demandé à la première connexion.</p>
                </>
              )}
              <DialogFooter>
                <Button variant="outline" onClick={() => setOpen(false)}>Fermer</Button>
                <Button asChild><Link href={`/dashboard/holdings/${done.id}`}>Voir sa fiche</Link></Button>
              </DialogFooter>
            </>
          ) : (
            <form onSubmit={submit} className="space-y-5">
              <DialogHeader>
                <DialogTitle>Détacher « {clinicName} »</DialogTitle>
                <DialogDescription>
                  La clinique devient un établissement indépendant, avec sa propre licence et son administrateur. Son personnel,
                  ses patients, sa caisse et le reste la suivent ; la holding d&apos;origine et ses autres cliniques n&apos;y ont plus accès.
                </DialogDescription>
              </DialogHeader>

              {loadingPreview && (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" /> Analyse des données de la clinique…
                </p>
              )}

              {preview && (
                <div className="space-y-3 text-sm">
                  <p className="text-muted-foreground">
                    Part avec la clinique : <strong className="text-foreground">{preview.staffCount}</strong> membre(s) du personnel et{" "}
                    <strong className="text-foreground">{preview.patientCount}</strong> patient(s). Holding d&apos;origine :{" "}
                    <strong className="text-foreground">{preview.holding.name}</strong> ({preview.siblingCount} autre(s) clinique(s)).
                  </p>

                  {!hasWarnings && (
                    <p className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
                      <CheckCircle2 className="h-4 w-4 shrink-0" /> Aucune donnée partagée avec le reste de la holding : le détachement est propre.
                    </p>
                  )}

                  {preview.holdingLevel.length > 0 && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                      <p className="flex items-center gap-2 font-semibold"><AlertTriangle className="h-4 w-4" /> Données au niveau de la holding (restent à la holding)</p>
                      <p className="mt-1 text-xs">Enregistrées sans clinique : on ne peut pas savoir à quel établissement elles appartiennent.</p>
                      <FindingList items={preview.holdingLevel} />
                    </div>
                  )}

                  {preview.heldElsewhere.length > 0 && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                      <p className="flex items-center gap-2 font-semibold"><AlertTriangle className="h-4 w-4" /> Dossiers de ses patients tenus ailleurs dans la holding</p>
                      <p className="mt-1 text-xs">Ils restent là où ils ont été faits : cette clinique ne les verra plus.</p>
                      <FindingList items={preview.heldElsewhere} />
                    </div>
                  )}

                  {preview.foreignHere.length > 0 && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                      <p className="flex items-center gap-2 font-semibold"><AlertTriangle className="h-4 w-4" /> Dossiers tenus ici pour des patients d&apos;autres cliniques</p>
                      <p className="mt-1 text-xs">Ils partent avec cette clinique.</p>
                      <FindingList items={preview.foreignHere} />
                    </div>
                  )}

                  {preview.mixedConversations > 0 && (
                    <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                      <AlertTriangle className="mr-1.5 inline h-4 w-4" />
                      <strong>{preview.mixedConversations}</strong> conversation(s) de messagerie avec des personnes extérieures à la clinique : leurs
                      participants continueront de voir les messages déjà échangés.
                    </p>
                  )}

                  {preview.holdingUsers.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                      Comptes de la holding d&apos;origine, qui perdront l&apos;accès à cette clinique :{" "}
                      {preview.holdingUsers.map((u) => `${u.firstName} ${u.lastName} (${ROLE_LABELS[u.role] ?? u.role})`).join(", ")}.
                    </p>
                  )}
                </div>
              )}

              {preview && (
                <>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5 sm:col-span-2">
                      <Label htmlFor="detach-name">Nom de l&apos;établissement *</Label>
                      <Input id="detach-name" required minLength={2} value={name} onChange={(e) => setName(e.target.value)} />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="detach-plan">Forfait *</Label>
                      <SearchSelect id="detach-plan" value={plan} onChange={(e) => setPlan(e.target.value)} className="w-full">
                        {PLAN_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </SearchSelect>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="detach-expires">Expiration de la licence</Label>
                      <Input id="detach-expires" type="date" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
                      <p className="text-xs text-muted-foreground">Vide = licence illimitée.</p>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="detach-price">Prix de la licence (FCFA)</Label>
                      <Input id="detach-price" inputMode="numeric" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="ex: 150000" />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="detach-frequency">Fréquence de facturation</Label>
                      <SearchSelect id="detach-frequency" value={frequency} onChange={(e) => setFrequency(e.target.value)} className="w-full">
                        <option value="MONTHLY">Mensuelle</option>
                        <option value="YEARLY">Annuelle</option>
                      </SearchSelect>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="detach-next">Date du prochain paiement</Label>
                      <Input id="detach-next" type="date" value={nextPayment} onChange={(e) => setNextPayment(e.target.value)} />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <p className="text-sm font-medium text-muted-foreground">Administrateur de l&apos;établissement</p>
                    {preview.adminCandidates.length > 0 && (
                      <div className="space-y-1.5">
                        <SearchSelect id="detach-admin" value={adminChoice} onChange={(e) => setAdminChoice(e.target.value)} className="w-full">
                          {preview.adminCandidates.map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.firstName} {u.lastName} — {u.role === "ADMIN" ? "administrateur" : "coordinateur"} ({u.email})
                            </option>
                          ))}
                          <option value="new">Créer un nouveau compte administrateur</option>
                        </SearchSelect>
                        {adminChoice !== "new" && (
                          <p className="text-xs text-muted-foreground">
                            Il garde son compte et ses identifiants, et devient administrateur de l&apos;établissement (gestion de
                            l&apos;équipe, des rôles et des paramètres). S&apos;il était coordinateur, pensez à nommer un autre coordinateur si besoin.
                          </p>
                        )}
                      </div>
                    )}
                    {adminChoice === "new" && (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="detach-first">Prénom *</Label>
                        <Input id="detach-first" required minLength={2} value={firstName} onChange={(e) => setFirstName(e.target.value)} />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="detach-last">Nom *</Label>
                        <Input id="detach-last" required minLength={2} value={lastName} onChange={(e) => setLastName(e.target.value)} />
                      </div>
                      <div className="space-y-1.5 sm:col-span-2">
                        <Label htmlFor="detach-email">Email de connexion *</Label>
                        <Input id="detach-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="admin@hopital.com" />
                      </div>
                    </div>
                    )}
                  </div>

                  <label className="flex items-start gap-2 text-sm">
                    <input type="checkbox" className="mt-0.5" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                    <span>Je confirme le détachement de « {clinicName} » de la holding {preview.holding.name}.</span>
                  </label>
                </>
              )}

              {error && <FormMessage type="error" text={error} />}

              <DialogFooter>
                <Button type="button" variant="outline" disabled={saving} onClick={() => setOpen(false)}>Annuler</Button>
                <Button type="submit" disabled={saving || !preview || !confirmed} className="gap-1.5 bg-amber-600 text-white hover:bg-amber-700">
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Unlink className="h-4 w-4" />}
                  Détacher
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
