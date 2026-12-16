"use server";

import { can } from "@/lib/permissions-catalog";
import { assertCanAddClinic } from "@/lib/license-limits";

import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { ownClinicId } from "@/lib/own-clinic";
import { toErrorMessage } from "@/lib/utils";
import { resolvePage } from "@/lib/pagination";
import { createClinicSchema, updateClinicSchema } from "@/validators/organizations";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { logAuditAction } from "@/middlewares/auditLogger";

export async function getClinics(options?: { page?: number; pageSize?: number }) {
  try {
    const user = await getCurrentUser();
    if (!user || user.role !== "ADMIN" || user.organization?.type !== "HOLDING") {
      throw new Error("Unauthorized");
    }

    if (!user.organizationId) {
       throw new Error("User does not belong to a holding");
    }

    const clinicWhere = { parentId: user.organizationId, type: "CLINIC" as const };
    // Sans option de page : liste complète (sélecteurs). Avec une page : pagination (écran de liste).
    const paged = options !== undefined;
    const { page, pageSize, skip, take } = resolvePage(options);
    const [clinics, total] = await Promise.all([
      prisma.organization.findMany({
        where: clinicWhere,
        include: {
          _count: {
            select: { users: true, patients: true }
          }
        },
        orderBy: {
          name: "asc"
        },
        ...(paged ? { skip, take } : {}),
      }),
      prisma.organization.count({ where: clinicWhere }),
    ]);

    return { clinics, error: null, total, page, pageSize };
  } catch (error: any) {
    console.error("Error fetching clinics:", error);
    return { clinics: [], error: toErrorMessage(error, "Failed to fetch clinics"), total: 0, page: 1, pageSize: 20 };
  }
}

export async function createClinic(data: { name: string }) {
  try {
    createClinicSchema.parse(data);
    const user = await getCurrentUser();
    if (!user || user.role !== "ADMIN" || user.organization?.type !== "HOLDING") {
      throw new Error("Unauthorized");
    }

    if (!user.organizationId) {
      throw new Error("User does not belong to a holding");
    }

    const holding = await prisma.organization.findUnique({ where: { id: user.organizationId }, select: { standalone: true } });
    if (holding?.standalone) {
      throw new Error("Votre compte est un établissement indépendant : il ne comporte qu'une seule structure. Contactez-nous pour passer à un compte groupe.");
    }
    // Nombre maximal de cliniques de la licence (cf. src/lib/license-limits.ts).
    await assertCanAddClinic(user.organizationId);

    const clinic = await prisma.organization.create({
      data: {
        name: data.name,
        type: "CLINIC",
        parentId: user.organizationId
      }
    });

    revalidatePath("/dashboard/clinics");
    return { clinic, error: null };
  } catch (error: any) {
    console.error("Error creating clinic:", error);
    return { clinic: null, error: toErrorMessage(error, "Failed to create clinic") };
  }
}

export async function setClinicActive(id: string, isActive: boolean) {
  try {
    const user = await getCurrentUser();
    if (!user || user.role !== "ADMIN" || user.organization?.type !== "HOLDING") {
      throw new Error("Unauthorized");
    }

    const existing = await prisma.organization.findFirst({
      where: { id, parentId: user.organizationId, type: "CLINIC" }
    });

    if (!existing) {
      throw new Error("Clinic not found or unauthorized");
    }

    const clinic = await prisma.organization.update({
      where: { id },
      data: { isActive }
    });

    revalidatePath(`/dashboard/clinics/${id}`);
    revalidatePath("/dashboard/clinics");
    return { clinic, error: null };
  } catch (error: any) {
    console.error("Error updating clinic status:", error);
    return { clinic: null, error: toErrorMessage(error, "Failed to update clinic status") };
  }
}

// Quand la consultation est facturée : à la clôture par le médecin (défaut) ou dès l'arrivée, le
// patient payant à la caisse avant de voir le médecin. Coordinateur de la clinique uniquement.
export async function setConsultationBilling(clinicId: string, mode: "ON_CLOSE" | "ON_ARRIVAL") {
  try {
    z.object({ clinicId: z.string().min(1), mode: z.enum(["ON_CLOSE", "ON_ARRIVAL"]) }).parse({ clinicId, mode });
    const user = await getCurrentUser();
    if (!user || !can(user, "clinic.configure") || ownClinicId(user) !== clinicId) {
      throw new Error("Non autorisé. Seul le coordinateur de la clinique peut modifier ce réglage.");
    }
    await prisma.organization.update({ where: { id: clinicId }, data: { consultationBilling: mode } });
    await logAuditAction(user.id, "SET_CONSULTATION_BILLING", "Organization", clinicId, { mode });
    revalidatePath(`/dashboard/clinics/${clinicId}`, "layout");
    return { success: true as const };
  } catch (error: any) {
    return { success: false as const, error: toErrorMessage(error, "Erreur lors de l'enregistrement du réglage.") };
  }
}

export async function updateClinic(id: string, data: { name: string; logoUrl?: string; phone?: string; address?: string; slogan?: string }) {
  try {
    const parsed = updateClinicSchema.parse({ id, name: data.name, logoUrl: data.logoUrl || "", phone: data.phone ?? "", address: data.address ?? "", slogan: data.slogan ?? "" });
    const user = await getCurrentUser();
    if (!user) throw new Error("Unauthorized");

    // Le coordinateur gère les paramètres de sa propre clinique ; l'admin de
    // holding garde la main sur toutes les cliniques qu'il détient.
    let existing;
    if (user.role === "ADMIN" && user.organization?.type === "HOLDING") {
      existing = await prisma.organization.findFirst({
        where: { id, parentId: user.organizationId, type: "CLINIC" }
      });
    } else if (can(user, "clinic.configure") && user.organizationId === id) {
      existing = await prisma.organization.findFirst({ where: { id, type: "CLINIC" } });
    } else {
      throw new Error("Unauthorized");
    }

    if (!existing) {
      throw new Error("Clinic not found or unauthorized");
    }

    const clinic = await prisma.organization.update({
      where: { id },
      data: { name: data.name, logoUrl: data.logoUrl || null, phone: parsed.phone || null, address: parsed.address || null, slogan: parsed.slogan || null }
    });

    revalidatePath(`/dashboard/clinics/${id}`);
    revalidatePath("/dashboard/clinics");
    revalidatePath(`/dashboard/clinics/${id}/settings`);
    return { clinic, error: null };
  } catch (error: any) {
    console.error("Error updating clinic:", error);
    return { clinic: null, error: toErrorMessage(error, "Failed to update clinic") };
  }
}

