"use server";

// Détacher une clinique de sa holding pour en faire un établissement indépendant (cf.
// Organization.standalone) : une nouvelle holding « indépendante » est créée, avec sa propre
// licence et son administrateur, et la clinique y est rattachée. Tout ce qui appartient à la
// clinique (personnel, patients, caisse, labo, comptabilité…) porte son organizationId et la suit
// donc tel quel ; la holding d'origine et ses autres cliniques n'y ont plus accès.
//
// Avant de détacher, getDetachPreview signale ce qui ne suit PAS automatiquement : les données
// enregistrées au niveau de la holding d'origine (non attribuables à une clinique) et les liens
// croisés (dossiers d'un patient de cette clinique tenus dans une clinique sœur, et inversement,
// conversations avec du personnel d'ailleurs).

import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { toErrorMessage } from "@/lib/utils";
import { logAuditAction } from "@/middlewares/auditLogger";
import { revalidatePath } from "next/cache";
import bcrypt from "bcrypt";
import { z } from "zod";
import { PaymentFrequency, SubscriptionPlan } from "@prisma/client";

const OBJECT_ID = /^[a-f0-9]{24}$/i;

// Données rattachées directement à une organisation (organizationId).
const ORG_MODELS = [
  ["patient", "Patients"],
  ["visit", "Passages / visites"],
  ["labOrder", "Demandes d'examens de labo"],
  ["radiologyOrder", "Demandes d'imagerie"],
  ["prescription", "Ordonnances"],
  ["medicalFile", "Fichiers médicaux"],
  ["hospitalStay", "Hospitalisations"],
  ["bedStay", "Occupations de lit"],
  ["emergencyTriage", "Passages aux urgences"],
  ["surgeryCase", "Interventions au bloc"],
  ["transfusion", "Transfusions"],
  ["bloodUnit", "Poches de sang"],
  ["financialTransaction", "Opérations de caisse"],
  ["pendingInvoice", "Factures en attente"],
  ["cashRegister", "Caisses"],
  ["cashSession", "Séances de caisse"],
  ["pharmacyItem", "Articles de pharmacie"],
  ["stockPurchase", "Achats de stock"],
  ["purchaseOrder", "Bons de commande"],
  ["supplier", "Fournisseurs"],
  ["inventoryCount", "Inventaires"],
  ["partner", "Partenaires"],
  ["partnerSettlement", "Règlements partenaires"],
  ["accountingEntry", "Écritures comptables"],
  ["ward", "Services / unités"],
  ["room", "Chambres"],
  ["bed", "Lits"],
  ["operatingRoom", "Salles d'opération"],
  ["labTest", "Catalogue labo"],
  ["radiologyExam", "Catalogue imagerie"],
  ["clinicService", "Services cliniques"],
  ["clinicRole", "Rôles personnalisés"],
  ["prescriptionTemplate", "Modèles d'ordonnance"],
  ["roundSession", "Rondes"],
  ["conversation", "Conversations"],
  ["integrationClient", "Clés d'intégration"],
] as const;

// Dossiers liés à un patient (patientId) : pour repérer les liens croisés entre cliniques.
const PATIENT_MODELS = [
  ["visit", "Passages / visites"],
  ["labOrder", "Demandes d'examens de labo"],
  ["radiologyOrder", "Demandes d'imagerie"],
  ["prescription", "Ordonnances"],
  ["medicalFile", "Fichiers médicaux"],
  ["hospitalStay", "Hospitalisations"],
  ["bedStay", "Occupations de lit"],
  ["emergencyTriage", "Passages aux urgences"],
  ["surgeryCase", "Interventions au bloc"],
  ["transfusion", "Transfusions"],
  ["financialTransaction", "Opérations de caisse"],
  ["pendingInvoice", "Factures en attente"],
] as const;

// Patient facultatif (ex. vente au comptoir) : on ne compte pas les opérations sans patient.
const NULLABLE_PATIENT = new Set<string>(["financialTransaction", "pendingInvoice"]);

type CountDelegate = { count: (args: { where: Record<string, unknown> }) => Promise<number> };
const delegate = (name: string) => (prisma as unknown as Record<string, CountDelegate>)[name];

type Finding = { label: string; count: number };

async function requireSuperAdmin() {
  const user = await getCurrentUser();
  if (!user || user.role !== "SUPER_ADMIN") throw new Error("Unauthorized");
  return user;
}

async function loadClinic(clinicId: string) {
  if (!OBJECT_ID.test(clinicId)) throw new Error("Clinique introuvable.");
  const clinic = await prisma.organization.findUnique({
    where: { id: clinicId },
    select: {
      id: true,
      name: true,
      type: true,
      parentId: true,
      parent: { select: { id: true, name: true, standalone: true, plan: true, subscriptionStatus: true, disabledModules: true, maxUsers: true } },
    },
  });
  if (!clinic || clinic.type !== "CLINIC" || !clinic.parent) throw new Error("Clinique introuvable.");
  if (clinic.parent.standalone) throw new Error("Cette clinique est déjà un établissement indépendant.");
  return { ...clinic, parent: clinic.parent };
}

export async function getDetachPreview(clinicId: string) {
  try {
    await requireSuperAdmin();
    const clinic = await loadClinic(clinicId);
    const holdingId = clinic.parent.id;

    const [siblings, patientRows, holdingUsers, clinicUsers, staffCount] = await Promise.all([
      prisma.organization.findMany({ where: { parentId: holdingId, id: { not: clinicId } }, select: { id: true } }),
      prisma.patient.findMany({ where: { organizationId: clinicId }, select: { id: true } }),
      prisma.user.findMany({
        where: { organizationId: holdingId },
        select: { firstName: true, lastName: true, role: true, email: true },
        orderBy: { createdAt: "asc" },
      }),
      prisma.user.findMany({ where: { organizationId: clinicId }, select: { id: true } }),
      prisma.user.count({ where: { organizationId: clinicId, role: { notIn: ["PATIENT", "FAMILY"] } } }),
    ]);
    const siblingIds = siblings.map((s) => s.id);
    const elsewhereIds = [holdingId, ...siblingIds];
    const patientIds = patientRows.map((p) => p.id);
    const clinicUserIds = clinicUsers.map((u) => u.id);

    // 1. Données enregistrées au niveau de la holding d'origine (aucune clinique) : elles restent
    //    à la holding, la clinique détachée ne les emporte pas.
    const holdingLevel: Finding[] = (
      await Promise.all(
        ORG_MODELS.map(async ([model, label]) => ({ label, count: await delegate(model).count({ where: { organizationId: holdingId } }) })),
      )
    ).filter((f) => f.count > 0);

    // 2. Dossiers de patients de cette clinique tenus ailleurs (holding ou clinique sœur), et
    //    dossiers tenus ici pour des patients d'ailleurs.
    const [heldElsewhere, foreignHere] = await Promise.all([
      patientIds.length === 0
        ? Promise.resolve([] as Finding[])
        : Promise.all(
            PATIENT_MODELS.map(async ([model, label]) => ({
              label,
              count: await delegate(model).count({ where: { organizationId: { in: elsewhereIds }, patientId: { in: patientIds } } }),
            })),
          ),
      Promise.all(
        PATIENT_MODELS.map(async ([model, label]) => ({
          label,
          count: await delegate(model).count({
            where: NULLABLE_PATIENT.has(model)
              ? { organizationId: clinicId, AND: [{ patientId: { not: null } }, { patientId: { notIn: patientIds } }] }
              : { organizationId: clinicId, patientId: { notIn: patientIds } },
          }),
        })),
      ),
    ]);

    // 3. Conversations entre le personnel de cette clinique et des personnes d'ailleurs.
    let mixedConversations = 0;
    if (clinicUserIds.length > 0) {
      const convIds = (
        await prisma.conversationParticipant.findMany({ where: { userId: { in: clinicUserIds } }, select: { conversationId: true } })
      ).map((p) => p.conversationId);
      if (convIds.length > 0) {
        const mixed = await prisma.conversationParticipant.findMany({
          where: { conversationId: { in: [...new Set(convIds)] }, userId: { notIn: clinicUserIds } },
          select: { conversationId: true },
        });
        mixedConversations = new Set(mixed.map((m) => m.conversationId)).size;
      }
    }

    return {
      data: {
        clinic: { id: clinic.id, name: clinic.name },
        holding: { id: holdingId, name: clinic.parent.name, plan: clinic.parent.plan },
        siblingCount: siblingIds.length,
        staffCount,
        patientCount: patientIds.length,
        holdingUsers,
        holdingLevel,
        heldElsewhere: heldElsewhere.filter((f) => f.count > 0),
        foreignHere: foreignHere.filter((f) => f.count > 0),
        mixedConversations,
      },
      error: null,
    };
  } catch (error) {
    return { data: null, error: toErrorMessage(error, "Impossible d'analyser cette clinique.") };
  }
}

const detachSchema = z.object({
  clinicId: z.string().regex(OBJECT_ID, "Clinique introuvable."),
  name: z.string().trim().min(2, "Le nom est requis"),
  plan: z.nativeEnum(SubscriptionPlan),
  licenseExpiresAt: z.date().nullable().optional(),
  paymentAmount: z.number().min(0, "Le prix doit être positif").nullable().optional(),
  paymentFrequency: z.nativeEnum(PaymentFrequency).nullable().optional(),
  nextPaymentDate: z.date().nullable().optional(),
  adminFirstName: z.string().trim().min(2, "Prénom requis"),
  adminLastName: z.string().trim().min(2, "Nom requis"),
  adminEmail: z.string().trim().toLowerCase().email("Adresse email invalide"),
});

export async function detachClinic(input: z.input<typeof detachSchema>) {
  try {
    const user = await requireSuperAdmin();
    const data = detachSchema.parse(input);
    const clinic = await loadClinic(data.clinicId);

    const existing = await prisma.user.findUnique({ where: { email: data.adminEmail }, select: { id: true } });
    if (existing) throw new Error("Un utilisateur avec cet email existe déjà.");

    const staffCount = await prisma.user.count({ where: { organizationId: clinic.id, role: { notIn: ["PATIENT", "FAMILY"] } } });
    const passwordHash = await bcrypt.hash("admin123", 10);

    const holding = await prisma.$transaction(async (tx) => {
      // La clinique n'a pas changé de holding entre-temps (double clic, autre onglet).
      const current = await tx.organization.findUnique({ where: { id: clinic.id }, select: { parentId: true } });
      if (current?.parentId !== clinic.parent.id) throw new Error("Cette clinique a déjà été déplacée. Rechargez la page.");

      const newHolding = await tx.organization.create({
        data: {
          name: data.name,
          type: "HOLDING",
          standalone: true,
          plan: data.plan,
          // Établissement déjà en activité : il garde l'état d'abonnement et les modules dont il
          // disposait dans la holding d'origine (ajustables ensuite sur sa fiche).
          subscriptionStatus: clinic.parent.subscriptionStatus,
          disabledModules: clinic.parent.disabledModules,
          maxClinics: 1,
          maxUsers: Math.max(10, staffCount),
          licenseExpiresAt: data.licenseExpiresAt ?? null,
          paymentAmount: data.paymentAmount ?? null,
          paymentFrequency: data.paymentAmount != null ? data.paymentFrequency ?? "MONTHLY" : null,
          nextPaymentDate: data.nextPaymentDate ?? null,
        },
      });

      await tx.organization.update({ where: { id: clinic.id }, data: { parentId: newHolding.id } });

      await tx.user.create({
        data: {
          email: data.adminEmail,
          passwordHash,
          firstName: data.adminFirstName,
          lastName: data.adminLastName,
          role: "ADMIN",
          organizationId: newHolding.id,
          isActive: true,
          requiresPasswordChange: true,
        },
      });

      return newHolding;
    });

    await logAuditAction(user.id, "DETACH_CLINIC", "Organization", clinic.id, {
      clinic: clinic.name,
      fromHoldingId: clinic.parent.id,
      fromHolding: clinic.parent.name,
      toHoldingId: holding.id,
    });
    revalidatePath("/dashboard/holdings");
    revalidatePath(`/dashboard/holdings/${clinic.parent.id}`);
    return { holding: { id: holding.id, name: holding.name }, error: null };
  } catch (error) {
    return { holding: null, error: toErrorMessage(error, "Le détachement a échoué.") };
  }
}
