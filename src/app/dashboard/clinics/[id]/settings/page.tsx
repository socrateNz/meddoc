import { can } from "@/lib/permissions-catalog";
import { getCurrentUser } from "@/lib/auth";
import { ownClinicId } from "@/lib/own-clinic";
import { prisma } from "@/lib/db";
import { redirect } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, Building2, Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import ClinicSettingsForm from "./settings-form";
import IntegrationsCard from "./integrations-card";
import StaffAccessCard from "./staff-access-card";
import ServicesCard from "./services-card";
import PartnersCard from "./partners-card";
import { listIntegrationClients } from "@/actions/integrations";
import { modulesOfUser } from "@/lib/modules-server";
import { MODULES, MODULE_KEYS } from "@/lib/modules";

export default async function ClinicSettingsPage(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const currentUser = await getCurrentUser();
  if (!currentUser) {
    redirect("/login");
  }

  const isHoldingAdmin = currentUser.role === "ADMIN" && currentUser.organization?.type === "HOLDING";
  const isClinicCoordinator = can(currentUser, "clinic.configure") && ownClinicId(currentUser) === params.id;
  const isSuperAdmin = currentUser.role === "SUPER_ADMIN";

  if (!isHoldingAdmin && !isClinicCoordinator && !isSuperAdmin) {
    redirect("/dashboard");
  }

  // Le coordinateur (ou l'admin d'un établissement indépendant) gère les paramètres de sa clinique ;
  // admin de holding et super-admin consultent en lecture seule.
  const canEdit = isClinicCoordinator;

  const queryFilter: any = {
    id: params.id,
    type: "CLINIC"
  };

  if (isHoldingAdmin) {
    queryFilter.parentId = currentUser.organizationId;
  }

  const clinic = await prisma.organization.findFirst({
    where: queryFilter
  });

  if (!clinic) {
    redirect("/dashboard/clinics");
  }

  const [services, partners] = await Promise.all([
    prisma.clinicService.findMany({
      where: { organizationId: clinic.id },
      orderBy: [{ isActive: "desc" }, { name: "asc" }],
      include: { _count: { select: { patients: true } } },
    }),
    prisma.partner.findMany({ where: { organizationId: clinic.id }, orderBy: [{ isActive: "desc" }, { name: "asc" }] }),
  ]);

  // Le super-admin n'a pas accès aux clés d'une clinique (listIntegrationClients le refuse) ; la carte
  // n'existe que si le module Interopérabilité est dans la licence.
  const integrationsRes = isSuperAdmin || !modulesOfUser(currentUser).includes("INTEROPERABILITE") ? null : await listIntegrationClients(clinic.id);

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-4">
        <Link href={`/dashboard/clinics/${params.id}`}>
          <Button variant="ghost" size="icon" className="h-10 w-10 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors">
            <ArrowLeft className="h-5 w-5" />
          </Button>
        </Link>
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-slate-900 dark:text-slate-50 flex items-center gap-2">
            Configuration
          </h1>
          <p className="text-muted-foreground mt-1 flex items-center gap-1.5">
            <Building2 className="h-4 w-4" />
            {clinic.name}
          </p>
        </div>
      </div>

      <div className="max-w-3xl space-y-6">
        <ClinicSettingsForm clinic={{ id: clinic.id, name: clinic.name, logoUrl: clinic.logoUrl, phone: clinic.phone, address: clinic.address, slogan: clinic.slogan }} readOnly={!canEdit} />
        <ServicesCard
          clinicId={clinic.id}
          readOnly={!canEdit}
          services={services.map((s) => ({
            id: s.id,
            name: s.name,
            consultationPrice: s.consultationPrice,
            isTransversal: s.isTransversal,
            isActive: s.isActive,
            patientCount: s._count.patients,
          }))}
        />
        {modulesOfUser(currentUser).includes("LABORATOIRE") && (
          <PartnersCard
            clinicId={clinic.id}
            readOnly={!canEdit}
            partners={partners.map((p) => ({ id: p.id, name: p.name, logoUrl: p.logoUrl, address: p.address, phone: p.phone, email: p.email, billing: p.billing, isActive: p.isActive }))}
          />
        )}
        <StaffAccessCard
          clinicId={clinic.id}
          consultationBilling={clinic.consultationBilling === "ON_ARRIVAL" ? "ON_ARRIVAL" : "ON_CLOSE"}
          readOnly={!canEdit}
        />
        {!isSuperAdmin && (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white/60 dark:bg-slate-900/50 p-5 space-y-3">
            <div>
              <h2 className="font-semibold">Modules de la licence</h2>
              <p className="text-xs text-muted-foreground">Fixés par l&apos;équipe MedDoc pour votre holding. Pour en ajouter, contactez-la.</p>
            </div>
            <ul className="grid sm:grid-cols-2 gap-1.5 text-sm">
              {MODULE_KEYS.map((key) => {
                const on = modulesOfUser(currentUser).includes(key);
                return (
                  <li key={key} className={`flex items-center gap-2 ${on ? "" : "text-muted-foreground line-through"}`}>
                    <span className={`h-2 w-2 rounded-full ${on ? "bg-emerald-500" : "bg-slate-300"}`} />
                    {MODULES[key].label}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {integrationsRes?.success && <IntegrationsCard clinicId={clinic.id} clients={integrationsRes.data} canManage={integrationsRes.canManage} />}
      </div>
    </div>
  );
}
