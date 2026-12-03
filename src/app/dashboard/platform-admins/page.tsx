import { redirect } from "next/navigation";
import { ShieldCheck } from "lucide-react";
import { getCurrentUser } from "@/lib/auth";
import { listPlatformAdmins } from "@/actions/platform-admins";
import { isPlatformOwner } from "@/lib/platform-owner";
import { Badge } from "@/components/ui/badge";
import NewPlatformAdminDialog from "./new-platform-admin-dialog";
import PlatformAdminToggle from "./platform-admin-toggle";

export const dynamic = "force-dynamic";

const dateFmt = new Intl.DateTimeFormat("fr-FR", { day: "2-digit", month: "short", year: "numeric" });
const dateTimeFmt = new Intl.DateTimeFormat("fr-FR", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

export default async function PlatformAdminsPage() {
  const currentUser = await getCurrentUser();
  if (!currentUser || currentUser.role !== "SUPER_ADMIN") redirect("/dashboard");

  const { data: admins, error } = await listPlatformAdmins();
  // Seul le compte propriétaire crée, désactive ou réactive les super admins.
  const isOwner = isPlatformOwner(currentUser);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="flex items-center gap-3 text-3xl font-bold tracking-tight">
            <ShieldCheck className="h-8 w-8 text-primary" />
            Super admins
          </h1>
          <p className="text-muted-foreground mt-1">
            Comptes de l&apos;équipe de la plateforme : accès total à toutes les holdings, licences et données.
          </p>
        </div>
        {isOwner && <NewPlatformAdminDialog />}
      </div>

      {!isOwner && (
        <p className="rounded-xl border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
          Seul le compte propriétaire de la plateforme peut créer, désactiver ou réactiver un super admin.
        </p>
      )}

      {error ? (
        <p className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">{error}</p>
      ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/40 text-left text-xs uppercase tracking-wider text-muted-foreground">
                  <th className="px-4 py-2.5 font-medium">Nom</th>
                  <th className="px-4 py-2.5 font-medium">Email</th>
                  <th className="px-4 py-2.5 font-medium">Statut</th>
                  <th className="px-4 py-2.5 font-medium">Dernière activité</th>
                  <th className="px-4 py-2.5 font-medium">Créé le</th>
                  <th className="px-4 py-2.5"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {admins.map((a) => (
                  <tr key={a.id} className="border-b last:border-0">
                    <td className="px-4 py-3 font-semibold">
                      {a.firstName} {a.lastName}
                      {a.id === currentUser.id && <span className="ml-2 text-xs font-normal text-muted-foreground">(vous)</span>}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">{a.email}</td>
                    <td className="px-4 py-3">
                      {a.isActive ? (
                        <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-emerald-700">Actif</Badge>
                      ) : (
                        <Badge variant="secondary">Désactivé</Badge>
                      )}
                      {a.isActive && a.requiresPasswordChange && (
                        <span className="ml-2 text-xs text-amber-600">mot de passe provisoire</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">{a.lastActiveAt ? dateTimeFmt.format(a.lastActiveAt) : "—"}</td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">{dateFmt.format(a.createdAt)}</td>
                    <td className="px-4 py-3 text-right">
                      {isOwner && a.id !== currentUser.id && <PlatformAdminToggle userId={a.id} name={`${a.firstName} ${a.lastName}`} isActive={a.isActive} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
