"use server";

import { assertCan, can, type PermissionSubject } from "@/lib/permissions-catalog";

import { runIdempotent, type IdempotentInput } from "@/lib/idempotency";
import { prisma } from "@/lib/db";
import { assertOrganizationAccess, resolveTargetOrgId } from "@/lib/org-scope";
import { ownClinicId } from "@/lib/own-clinic";
import { Role, Priority, IncidentStatus } from "@prisma/client";
import { getCurrentUser, verifyPatientAccess } from "@/lib/auth";
import { logAuditAction } from "@/middlewares/auditLogger";
import { toErrorMessage } from "@/lib/utils";
import { resolvePage } from "@/lib/pagination";
import {
  createPatientSchema,
  createMedicalRecordSchema,
  createIncidentSchema,
  updateIncidentStatusSchema,
  reassignPatientSchema,
} from "@/validators/patients";
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { nextIpp } from "@/lib/ipp";
import { technicalPatientEmail } from "@/lib/patient-identity";
import { revalidatePath } from "next/cache";
import { billStayToDate, closeOpenSegment } from "@/lib/hospital-stay-db";

// La prise en charge clinique (créer/modifier un patient, un dossier ou un incident) est réservée
// au personnel opérationnel de la clinique — ADMIN (holding) et PHARMACIST restent en lecture seule.

function assertClinicalWriteAccess(role: PermissionSubject) {
  if (!can(role, "records.write")) {
    throw new Error("Non autorisé. Seuls un coordinateur, un médecin ou un infirmier(e) peuvent effectuer cette action.");
  }
}

export async function createPatient(data: Parameters<typeof createPatientOnce>[0] & IdempotentInput) {
  const { idempotencyKey, ...payload } = data;
  return runIdempotent("createPatient", idempotencyKey, payload, () => createPatientOnce(payload));
}

async function createPatientOnce(data: {
  email?: string;
  firstName: string;
  lastName: string;
  phone?: string;
  dateOfBirth: string;
  sex?: string;
  address: string;
  emergencyContact?: string;
  dependencyLevel: number;
  pathologies: string[];
  allergies: string[];
  organizationId?: string;
}) {
  try {
    createPatientSchema.parse(data);
    const activeUser = await getCurrentUser();
    if (!activeUser) {
      throw new Error("Non authentifié.");
    }
    // L'accueil enregistre les nouveaux patients (identité et antécédents déclarés), sans accès au
    // reste du dossier médical.
    assertCan(activeUser, "patients.create", "Non autorisé. Seuls le coordinateur, l'accueil, un médecin ou un infirmier(e) peuvent enregistrer un patient.");

    let targetOrgId = ownClinicId(activeUser);
    if (data.organizationId && data.organizationId !== activeUser.organizationId && activeUser.organization?.type === "HOLDING") {
      // Validate target organization belongs to the holding
      const targetOrg = await prisma.organization.findFirst({
        where: { id: data.organizationId, parentId: activeUser.organizationId }
      });
      if (!targetOrg) {
        throw new Error("Établissement cible invalide ou non autorisé.");
      }
      targetOrgId = data.organizationId;
    }

    const email = data.email?.trim() || null;
    if (email) {
      const existingUser = await prisma.user.findUnique({ where: { email } });
      if (existingUser) throw new Error("Un utilisateur avec cet email existe déjà.");
    }

    // IPP attribué avant la transaction (cf. nextIpp) : jamais deux fois le même numéro.
    const ipp = await nextIpp();

    // Avec e-mail : compte patient avec le mot de passe par défaut, comme avant. Sans e-mail :
    // AUCUN compte de connexion utilisable — adresse technique dérivée de l'IPP (le modèle User
    // exige un e-mail unique), mot de passe aléatoire jamais communiqué, compte inactif (refusé
    // à la connexion par AuthService).
    const hashedPassword = await bcrypt.hash(email ? "patient123" : randomBytes(32).toString("hex"), 10);

    const result = await prisma.$transaction(async (tx) => {
      if (email) {
        // Revérifié dans la transaction : création concurrente avec le même e-mail.
        const existingUser = await tx.user.findUnique({ where: { email } });
        if (existingUser) throw new Error("Un utilisateur avec cet email existe déjà.");
      }

      const user = await tx.user.create({
        data: {
          email: email ?? technicalPatientEmail(ipp),
          passwordHash: hashedPassword,
          firstName: data.firstName,
          lastName: data.lastName,
          role: Role.PATIENT,
          phone: data.phone,
          organizationId: targetOrgId,
          ...(email ? {} : { isActive: false }),
        },
      });

      const patient = await tx.patient.create({
        data: {
          ipp,
          userId: user.id,
          dateOfBirth: new Date(data.dateOfBirth),
          sex: data.sex || null,
          address: data.address,
          emergencyContact: data.emergencyContact,
          dependencyLevel: Number(data.dependencyLevel),
          pathologies: data.pathologies,
          allergies: data.allergies,
          organizationId: targetOrgId,
        },
      });

      return { user, patient };
    });

    // Write Audit Log
    await logAuditAction(
      activeUser.id,
      "CREATE_PATIENT",
      "Patient",
      result.patient.id,
      { ipp: result.patient.ipp, email, lastName: data.lastName, withLogin: !!email }
    );

    revalidatePath("/dashboard/patients");
    return { success: true, data: result };
  } catch (error: any) {
    console.error("Error creating patient:", error);
    return { success: false, error: toErrorMessage(error, "Erreur lors de la création du patient") };
  }
}

type ImportedPatient = Omit<Parameters<typeof createPatientOnce>[0], "organizationId"> & { serviceName?: string };

// Import CSV de patients (reprise d'un fichier existant). Chaque ligne passe par la même création
// que le formulaire (IPP, compte, contrôles). Un patient déjà enregistré dans la clinique avec les
// mêmes nom, prénom et date de naissance est signalé et ignoré, jamais créé en double. La colonne
// « Service » confie le dossier au service de ce nom.
export async function importPatients(input: { clinicId: string; items: ImportedPatient[] }) {
  try {
    if (!input.clinicId || !Array.isArray(input.items) || input.items.length === 0) throw new Error("Aucune ligne à importer.");
    if (input.items.length > 2000) throw new Error("2000 lignes au maximum par import.");
    const activeUser = await getCurrentUser();
    if (!activeUser) throw new Error("Non authentifié.");
    // Reprise d'un fichier : coordinateur ou accueil, pas les soignants au quotidien.
    assertCan(activeUser, "patients.import", "Non autorisé. Réservé au coordinateur et à l'accueil.");
    await assertOrganizationAccess(activeUser, input.clinicId);

    const services = await prisma.clinicService.findMany({ where: { organizationId: input.clinicId, isActive: true }, select: { id: true, name: true } });
    const serviceByName = new Map(services.map((s) => [s.name.trim().toLowerCase(), s.id]));
    const existing = await prisma.patient.findMany({
      where: { organizationId: input.clinicId },
      select: { dateOfBirth: true, user: { select: { firstName: true, lastName: true } } },
    });
    const identity = (lastName: string, firstName: string, dob: string | Date) =>
      `${lastName.trim().toLowerCase()}|${firstName.trim().toLowerCase()}|${new Date(dob).toISOString().slice(0, 10)}`;
    const known = new Set(existing.map((p) => identity(p.user.lastName, p.user.firstName, p.dateOfBirth)));

    const failures: { name: string; error: string }[] = [];
    let created = 0;
    for (const item of input.items) {
      const label = `${item.lastName} ${item.firstName}`.trim();
      const parsedDob = new Date(item.dateOfBirth);
      if (Number.isNaN(parsedDob.getTime())) {
        failures.push({ name: label, error: "Date de naissance invalide." });
        continue;
      }
      const key = identity(item.lastName, item.firstName, item.dateOfBirth);
      if (known.has(key)) {
        failures.push({ name: label, error: "Déjà enregistré dans la clinique (même nom, prénom et date de naissance)." });
        continue;
      }
      const serviceId = item.serviceName ? serviceByName.get(item.serviceName.trim().toLowerCase()) : undefined;
      if (item.serviceName && !serviceId) {
        failures.push({ name: label, error: `Service inconnu ou désactivé (« ${item.serviceName} »).` });
        continue;
      }
      const { serviceName: _service, ...patient } = item;
      void _service;
      const res = await createPatientOnce({ ...patient, organizationId: input.clinicId });
      if (!res.success || !res.data) {
        failures.push({ name: label, error: res.error || "Erreur inconnue" });
        continue;
      }
      known.add(key);
      created++;
      if (serviceId) await prisma.patient.update({ where: { id: res.data.patient.id }, data: { serviceId } });
    }

    await logAuditAction(activeUser.id, "IMPORT_PATIENTS_CSV", "Patient", "bulk", { created, failures: failures.length });
    revalidatePath("/dashboard/patients");
    revalidatePath(`/dashboard/clinics/${input.clinicId}/patients`);
    return { success: true as const, data: { created, failures } };
  } catch (error) {
    return { success: false as const, error: toErrorMessage(error, "Erreur lors de l'import des patients.") };
  }
}

export async function createMedicalRecord(data: Parameters<typeof createMedicalRecordOnce>[0] & IdempotentInput) {
  const { idempotencyKey, ...payload } = data;
  return runIdempotent("createMedicalRecord", idempotencyKey, payload, () => createMedicalRecordOnce(payload));
}

async function createMedicalRecordOnce(data: {
  patientId: string;
  title: string;
  description: string;
  documentUrl?: string;
}) {
  try {
    createMedicalRecordSchema.parse(data);
    const activeUser = await getCurrentUser();
    if (!activeUser) {
      throw new Error("Non authentifié.");
    }
    assertClinicalWriteAccess(activeUser);

    const hasAccess = await verifyPatientAccess(data.patientId, activeUser);
    if (!hasAccess) {
      throw new Error("Non autorisé. Ce patient ne fait pas partie de votre établissement.");
    }

    const patient = await prisma.patient.findUnique({
      where: { id: data.patientId },
      include: { carePlans: true }
    });
    const isDischarged = (patient as any)?.status === "DISCHARGED" || (patient?.carePlans && patient.carePlans.length > 0 && !patient.carePlans.some((cp: any) => cp.status === "ACTIVE"));
    if (isDischarged) {
      throw new Error("Ce dossier patient est clôturé. Veuillez réouvrir les soins pour ajouter des documents.");
    }

    const record = await prisma.medicalRecord.create({
      data: {
        patientId: data.patientId,
        title: data.title,
        description: data.description,
        documentUrl: data.documentUrl || null,
        createdById: activeUser.id,
      },
    });

    // Write Audit Log
    await logAuditAction(
      activeUser.id,
      "CREATE_MEDICAL_RECORD",
      "MedicalRecord",
      record.id,
      { patientId: data.patientId, title: data.title }
    );

    revalidatePath(`/dashboard/patients/${data.patientId}`);
    return { success: true, data: record };
  } catch (error: any) {
    console.error("Error creating medical record:", error);
    return { success: false, error: toErrorMessage(error, "Erreur lors de la création du document médical") };
  }
}

// Utilisé notamment par le Dashboard Médecin ("mes notes cliniques / historique de mes
// consultations") : listMedicalRecords({ createdById: currentUser.id }).
export async function listMedicalRecords(options?: { patientId?: string; createdById?: string; organizationId?: string; page?: number; pageSize?: number }) {
  try {
    const activeUser = await getCurrentUser();
    if (!activeUser) throw new Error("Non authentifié.");
    assertClinicalWriteAccess(activeUser);

    const where: any = {};
    if (options?.patientId) where.patientId = options.patientId;
    if (options?.createdById) where.createdById = options.createdById;

    const targetOrgId = await resolveTargetOrgId(activeUser, options?.organizationId);
    if (targetOrgId) {
      if (activeUser.organization?.type === "HOLDING") {
        where.patient = { OR: [{ organizationId: targetOrgId }, { organization: { parentId: targetOrgId } }] };
      } else {
        where.patient = { organizationId: targetOrgId };
      }
    } else {
      where.patient = { organizationId: { in: [] } };
    }

    const { page, pageSize, skip, take } = resolvePage(options);
    const [records, total] = await Promise.all([
      prisma.medicalRecord.findMany({
        where,
        include: {
          patient: { include: { user: { select: { firstName: true, lastName: true } } } },
          createdBy: { select: { firstName: true, lastName: true } },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      prisma.medicalRecord.count({ where }),
    ]);

    return { success: true as const, data: records, total, page, pageSize };
  } catch (error: any) {
    return { success: false as const, error: toErrorMessage(error, "Erreur lors du chargement des dossiers médicaux.") };
  }
}

export async function createIncident(data: Parameters<typeof createIncidentOnce>[0] & IdempotentInput) {
  const { idempotencyKey, ...payload } = data;
  return runIdempotent("createIncident", idempotencyKey, payload, () => createIncidentOnce(payload));
}

async function createIncidentOnce(data: {
  patientId: string;
  reportedById: string;
  title: string;
  description: string;
  priority: Priority;
}) {
  try {
    createIncidentSchema.parse(data);
    const activeUser = await getCurrentUser();
    if (!activeUser) {
      throw new Error("Non authentifié.");
    }
    assertClinicalWriteAccess(activeUser);

    const hasAccess = await verifyPatientAccess(data.patientId, activeUser);
    if (!hasAccess) {
      throw new Error("Non autorisé. Ce patient ne fait pas partie de votre établissement.");
    }

    const patient = await prisma.patient.findUnique({
      where: { id: data.patientId },
      include: { carePlans: true }
    });
    const isDischarged = (patient as any)?.status === "DISCHARGED" || (patient?.carePlans && patient.carePlans.length > 0 && !patient.carePlans.some((cp: any) => cp.status === "ACTIVE"));
    if (isDischarged) {
      throw new Error("Ce dossier patient est clôturé. Veuillez réouvrir les soins pour enregistrer un incident.");
    }

    const incident = await prisma.incident.create({
      data: {
        patientId: data.patientId,
        reportedById: data.reportedById,
        title: data.title,
        description: data.description,
        priority: data.priority,
        status: IncidentStatus.OPEN,
      },
    });

    // Emit event for notification
    try {
      const { appEvents } = await import("@/lib/events");
      appEvents.emit("incident.created", {
        incidentId: incident.id,
        patientId: incident.patientId,
        title: incident.title,
        organizationId: patient?.organizationId || null,
      });
    } catch (e) {
      console.error("Failed to emit incident.created event:", e);
    }

    // Write Audit Log
    await logAuditAction(
      activeUser.id,
      "CREATE_INCIDENT",
      "Incident",
      incident.id,
      { patientId: data.patientId, priority: data.priority, title: data.title }
    );

    revalidatePath(`/dashboard/patients/${data.patientId}`);
    revalidatePath("/dashboard/incidents");
    return { success: true, data: incident };
  } catch (error: any) {
    console.error("Error creating incident:", error);
    return { success: false, error: toErrorMessage(error, "Erreur lors de la création de l'incident") };
  }
}

export async function updateIncidentStatus(incidentId: string, status: IncidentStatus) {
  try {
    updateIncidentStatusSchema.parse({ incidentId, status });
    const activeUser = await getCurrentUser();
    if (!activeUser) {
      throw new Error("Non authentifié.");
    }
    assertClinicalWriteAccess(activeUser);

    // Verify incident belongs to a patient the user can access
    const existingIncident = await prisma.incident.findUnique({ where: { id: incidentId } });
    if (!existingIncident) {
      throw new Error("Incident introuvable.");
    }

    const hasAccess = await verifyPatientAccess(existingIncident.patientId, activeUser);
    if (!hasAccess) {
      throw new Error("Non autorisé. Ce patient ne fait pas partie de votre établissement.");
    }

    const updated = await prisma.incident.update({
      where: { id: incidentId },
      data: { status },
    });

    // Write Audit Log
    await logAuditAction(
      activeUser.id,
      "UPDATE_INCIDENT_STATUS",
      "Incident",
      incidentId,
      { status }
    );

    revalidatePath("/dashboard/incidents");
    if (updated.patientId) {
      revalidatePath(`/dashboard/patients/${updated.patientId}`);
    }
    return { success: true, data: updated };
  } catch (error: any) {
    console.error("Error updating incident status:", error);
    return { success: false, error: toErrorMessage(error, "Erreur lors de la mise à jour de l'incident") };
  }
}

export async function getClinicPatients(clinicId: string) {
  const activeUser = await getCurrentUser();
  if (!activeUser || activeUser.role !== "ADMIN" || activeUser.organization?.type !== "HOLDING") {
    throw new Error("Non authentifié ou non autorisé.");
  }

  // Verify clinic ownership
  const clinic = await prisma.organization.findFirst({
    where: { id: clinicId, parentId: activeUser.organizationId, type: "CLINIC" }
  });

  if (!clinic) {
    throw new Error("Clinique introuvable ou non autorisée.");
  }

  const patients = await prisma.patient.findMany({
    where: { organizationId: clinicId },
    include: {
      user: {
        select: {
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          avatarUrl: true,
        }
      },
      incidents: {
        where: { status: { not: "RESOLVED" } },
        orderBy: { createdAt: "desc" },
        take: 1
      }
    },
    orderBy: {
      user: { lastName: "asc" }
    }
  });

  return { success: true, data: patients, clinicName: clinic.name };
}

export async function reassignPatient(patientId: string, newOrganizationId: string) {
  try {
    reassignPatientSchema.parse({ patientId, newOrganizationId });
    const activeUser = await getCurrentUser();
    if (!activeUser || activeUser.role !== "ADMIN" || activeUser.organization?.type !== "HOLDING") {
      throw new Error("Non autorisé. Seul un administrateur de Holding peut réaffecter un patient.");
    }

    // Verify the target organization belongs to the holding (or IS the holding)
    let isTargetValid = false;
    if (newOrganizationId === activeUser.organizationId) {
      isTargetValid = true;
    } else {
      const targetOrg = await prisma.organization.findUnique({
        where: { id: newOrganizationId }
      });
      if (targetOrg && targetOrg.parentId === activeUser.organizationId) {
        isTargetValid = true;
      }
    }

    if (!isTargetValid) {
      throw new Error("L'organisation cible n'appartient pas à votre holding.");
    }

    // Update patient and its user record
    const updatedPatient = await prisma.$transaction(async (tx) => {
      const existing = await tx.patient.findUnique({ where: { id: patientId }, select: { bedId: true } });

      // Un lit appartient à une clinique précise : le libérer avant de réaffecter le patient
      // ailleurs, sinon il reste marqué occupé indéfiniment (cf. assignPatientToBed).
      if (existing?.bedId) {
        await tx.bed.update({ where: { id: existing.bedId }, data: { status: "AVAILABLE" } });
      }

      // Le séjour en cours appartient à la clinique d'origine : ses nuitées dues lui sont
      // facturées et il est clôturé. La clinique d'arrivée en ouvrira un nouveau à l'affectation
      // d'un lit (cf. src/lib/hospital-stay-db.ts).
      const openStay = await closeOpenSegment(tx, patientId, "CLINIC_CHANGE");
      if (openStay) {
        await billStayToDate(tx, { stayId: openStay.id, userId: activeUser.id });
        await tx.hospitalStay.update({ where: { id: openStay.id }, data: { status: "CLOSED", dischargedAt: new Date() } });
      }

      const p = await tx.patient.update({
        where: { id: patientId },
        // Les services appartiennent à la clinique d'origine : le dossier arrive sans service.
        data: { organizationId: newOrganizationId, bedId: null, serviceId: null }
      });
      await tx.user.update({
        where: { id: p.userId },
        data: { organizationId: newOrganizationId }
      });
      return p;
    });

    await logAuditAction(activeUser.id, "REASSIGN_PATIENT", "Patient", patientId, { newOrganizationId });
    
    revalidatePath("/dashboard/patients");
    revalidatePath(`/dashboard/patients/${patientId}`);

    return { success: true, data: updatedPatient };
  } catch (error: any) {
    return { success: false, error: toErrorMessage(error, "Erreur lors de la réaffectation.") };
  }
}
