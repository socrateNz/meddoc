"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, CheckCircle2, Copy, Loader2, Plus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormMessage } from "@/components/ui/form-message";
import { createPlatformAdmin } from "@/actions/platform-admins";

export default function NewPlatformAdminDialog() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ email: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const openDialog = () => {
    setFirstName("");
    setLastName("");
    setEmail("");
    setCurrentPassword("");
    setError(null);
    setCreated(null);
    setCopied(false);
    setOpen(true);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    const res = await createPlatformAdmin({ firstName, lastName, email, currentPassword });
    setSaving(false);
    setCurrentPassword("");
    if (res.error || !res.data) {
      setError(res.error ?? "La création a échoué.");
      return;
    }
    setCreated(res.data);
    router.refresh();
  };

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(`email: ${created.email}\nmot de passe: ${created.password}`);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Copie impossible : sélectionnez le texte manuellement.");
    }
  };

  return (
    <>
      <Button className="gap-2" onClick={openDialog}>
        <Plus className="h-4 w-4" />
        Nouveau super admin
      </Button>
      <Dialog open={open} onOpenChange={(v) => !saving && setOpen(v)}>
        <DialogContent className="sm:max-w-md rounded-2xl">
          {created ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2 text-emerald-600">
                  <CheckCircle2 className="h-5 w-5" /> Super admin créé
                </DialogTitle>
                <DialogDescription>
                  Mot de passe provisoire, affiché <strong>une seule fois</strong> : transmettez-le par un canal sûr. Un nouveau mot de
                  passe sera demandé à la première connexion.
                </DialogDescription>
              </DialogHeader>
              <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3 py-2.5 font-mono text-sm">
                <div className="min-w-0">
                  <p className="truncate">email: <strong>{created.email}</strong></p>
                  <p>mot de passe: <strong>{created.password}</strong></p>
                </div>
                <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0" onClick={copy} title="Copier les identifiants">
                  {copied ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}
                </Button>
              </div>
              <DialogFooter>
                <Button onClick={() => setOpen(false)}>Fermer</Button>
              </DialogFooter>
            </>
          ) : (
            <form onSubmit={submit} className="space-y-4">
              <DialogHeader>
                <DialogTitle>Nouveau super admin</DialogTitle>
                <DialogDescription>
                  Ce compte aura un accès total à la plateforme : toutes les holdings, licences et données. À réserver à
                  l&apos;équipe MedDoc.
                </DialogDescription>
              </DialogHeader>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="sa-first">Prénom *</Label>
                  <Input id="sa-first" required minLength={2} value={firstName} onChange={(e) => setFirstName(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="sa-last">Nom *</Label>
                  <Input id="sa-last" required minLength={2} value={lastName} onChange={(e) => setLastName(e.target.value)} />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sa-email">Email de connexion *</Label>
                <Input id="sa-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sa-password">Votre mot de passe *</Label>
                <Input id="sa-password" type="password" required autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
                <p className="text-xs text-muted-foreground">Pour confirmer que c&apos;est bien vous.</p>
              </div>
              {error && <FormMessage type="error" text={error} />}
              <DialogFooter>
                <Button type="button" variant="outline" disabled={saving} onClick={() => setOpen(false)}>Annuler</Button>
                <Button type="submit" disabled={saving} className="gap-1.5">
                  {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                  Créer le compte
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
