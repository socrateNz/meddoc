"use server";

import { prisma } from "@/lib/db";
import { assertCanAddUser, UNLICENSED_ROLES } from "@/lib/license-limits";
import { getCurrentUser } from "@/lib/auth";
import { logAuditAction } from "@/middlewares/auditLogger";
import { toErrorMessage } from "@/lib/utils";
import {
  toggleAvailabilitySchema,
  createTeamMemberSchema,
  reassignTeamMemberSchema,
  updateTeamMemberSchema,
  resetTeamMemberPasswordSchema,
} from "@/validators/team";
import { revalidatePath } from "next/cache";
import bcrypt from "bcryptjs";
import { Role } from "@prisma/client";
import { resolvePage } from "@/lib/pagination";
import { ALL_STAFF_ROLES, isClinicStaffRole } from "@/lib/staff-roles";

export async function getTeamMembers(options?: { page?: number; pageSize?: number }) {
  const activeUser = await getCurrentUser();
  if (!activeUser) throw new Error("Non authentifié.");
  const { page, pageSize, skip, take } = resolvePage(options);

  const whereClause: any = {
    role: { in: [...ALL_STAFF_ROLES] },
  };

  if (activeUser.organization?.type === "HOLDING") {
    whereClause.OR = [
      { organizationId: activeUser.organizationId },
      { organization: { parentId: activeUser.organizationId } }
    ];
  } else if (activeUser.organization?.type === "CLINIC") {
    whereClause.organizationId = activeUser.organizationId;
  } else {
    // Tableau `in` vide : ne matche jamais, sans faire planter Prisma sur un ObjectId invalide.
    whereClause.organizationId = { in: [] };
  }

  const [members, total] = await Promise.all([
    prisma.user.findMany({
    where: whereClause,
    include: {
      caregiverProfile: {
        include: {
          _count: {
            select: { appointments: true, tasks: true }
          }
        }
      },
      coordinatorProfile: {
        include: {
          _count: {
            select: { managedPlans: true }
          }
        }
      },
      organization: {
        select: {
          id: true,
          name: true,
          type: true
        }
      }
    },
    orderBy: { lastName: "asc" },
    skip,
    take,
  }),
    prisma.user.count({ where: whereClause }),
  ]);

  return { success: true as const, data: members, total, page, pageSize };
}

export async function toggleAvailability(userId: string, isAvailable: boolean) {
  try {
    toggleAvailabilitySchema.parse({ userId, isAvailable });
    const activeUser = await getCurrentUser();
    if (!activeUser) throw new Error("Non authentifié.");

    const caregiver = await prisma.caregiver.findUnique({
      where: { userId }
    });

    if (!caregiver) {
      throw new Error("Cet utilisateur n'a pas de profil soignant.");
    }

    const updated = await prisma.caregiver.update({
      where: { id: caregiver.id },
      data: { isAvailable }
    });

    await logAuditAction(activeUser.id, "UPDATE_AVAILABILITY", "Caregiver", caregiver.id);
    revalidatePath("/dashboard/team");

    return { success: true, data: updated };
  } catch (error: any) {
    return { success: false, error: toErrorMessage(error, "Erreur lors de la mise à jour.") };
  }
}

export async function createTeamMember(data: any) {
  try {
    createTeamMemberSchema.parse(data);
    const activeUser = await getCurrentUser();
    if (!activeUser) throw new Error("Non authentifié.");

    const { firstName, lastName, email, phone, role, specialties, licenseNumber, organizationId } = data;

    let targetOrgId: string | null | undefined;

    if (activeUser.role === "COORDINATOR") {
      // Le coordinateur ne recrute que pour sa propre clinique, jamais un autre coordinateur ou un admin.
      if (!isClinicStaffRole(role)) {
        throw new Error("Un coordinateur ne peut ajouter que du personnel de clinique (pas de coordinateur ni d'administrateur).");
      }
      targetOrgId = activeUser.organizationId;
    } else if (activeUser.role === "ADMIN" && activeUser.organization?.type === "HOLDING") {
      // L'admin de holding désigne le coordinateur d'une clinique et peut aussi y créer tout le
      // personnel (ex. au démarrage d'une clinique, avant qu'un coordinateur soit en place).
      if (role !== "COORDINATOR" && !isClinicStaffRole(role)) {
        throw new Error("Rôle invalide pour un membre de clinique.");
      }
      if (!organizationId) {
        throw new Error("Veuillez sélectionner la clinique à laquelle affecter ce membre.");
      }
      const targetOrg = await prisma.organization.findFirst({
        where: { id: organizationId, parentId: activeUser.organizationId, type: "CLINIC" }
      });
      if (!targetOrg) {
        throw new Error("Établissement cible invalide ou non autorisé.");
      }
      targetOrgId = organizationId;
    } else {
      throw new Error("Non autorisé. Seul un coordinateur (pour son équipe) ou un administrateur (pour désigner un coordinateur) peut ajouter du personnel.");
    }

    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      throw new Error("Un utilisateur avec cet email existe déjà.");
    }

    // Services de rattachement : seulement pour médecins et infirmiers, et de cette clinique.
    const serviceIds: string[] =
      (role === "MEDECIN" || role === "CAREGIVER") && Array.isArray(data.serviceIds) ? [...new Set<string>(data.serviceIds)] : [];
    if (serviceIds.length > 0) {
      const count = await prisma.clinicService.count({ where: { id: { in: serviceIds }, organizationId: targetOrgId ?? undefined } });
      if (count !== serviceIds.length) throw new Error("Service invalide pour cette clinique.");
    }

    // Nombre maximal d'utilisateurs de la licence (cf. src/lib/license-limits.ts).
    await assertCanAddUser(targetOrgId);

    const defaultPassword = "ChangeMe!123";
    const passwordHash = await bcrypt.hash(defaultPassword, 10);

    const newUser = await prisma.user.create({
      data: {
        firstName,
        lastName,
        email,
        phone: phone || null,
        passwordHash,
        role: role as Role,
        isActive: true,
        requiresPasswordChange: true,
        organizationId: targetOrgId,
        serviceIds,
      }
    });

    if (role === "CAREGIVER" || role === "MEDECIN") {
      await prisma.caregiver.create({
        data: {
          userId: newUser.id,
          specialties: specialties ? [specialties] : ["Généraliste"],
          certifications: [],
          licenseNumber: role === "MEDECIN" ? (licenseNumber || null) : null,
        }
      });
    } else if (role === "COORDINATOR") {
      await prisma.medicalCoordinator.create({
        data: {
          userId: newUser.id,
        }
      });
    }
    // PHARMACIST/CASHIER : pas de profil dédié, un User suffit (ventes/dépenses tracées via
    // FinancialTransaction.recordedBy, sessions de caisse via CashSession.openedBy/closedBy)

    await logAuditAction(activeUser.id, "CREATE_TEAM_MEMBER", "User", newUser.id);
    revalidatePath("/dashboard/team");

    return { success: true, data: newUser };
  } catch (error: any) {
    console.error("Error creating team member:", error);
    return { success: false, error: toErrorMessage(error, "Erreur lors de la création du membre.") };
  }
}

// COORDINATOR gère le personnel de sa propre clinique (MEDECIN/CAREGIVER/PHARMACIST) ; ADMIN
// (holding) ne gère plus que les coordinateurs de ses cliniques enfants (désignation/remplacement).
async function assertCanManageStaffMember(activeUser: any, target: { role: string; organizationId: string | null }) {
  if (activeUser.role === "COORDINATOR") {
    if (target.organizationId !== activeUser.organizationId || !isClinicStaffRole(target.role)) {
      throw new Error("Vous ne pouvez gérer que le personnel de votre clinique (pas un coordinateur ni un administrateur).");
    }
    return;
  }
  if (activeUser.role === "ADMIN" && activeUser.organization?.type === "HOLDING") {
    if (target.role !== "COORDINATOR" && !isClinicStaffRole(target.role)) {
      throw new Error("Un administrateur ne peut gérer que le personnel des cliniques de sa holding.");
    }
    if (!target.organizationId) throw new Error("Ce membre n'appartient pas à votre holding.");
    const targetOrg = await prisma.organization.findFirst({
      where: { id: target.organizationId, parentId: activeUser.organizationId }
    });
    if (!targetOrg) {
      throw new Error("Ce membre n'appartient pas à votre holding.");
    }
    return;
  }
  throw new Error("Non autorisé.");
}

// Modifie les informations de contact/profil d'un membre déjà créé — jamais son rôle ni son
// établissement, qui suivent leurs propres actions dédiées (reclassifyRole, reassignTeamMember).
export async function updateTeamMember(data: {
  userId: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  specialties?: string;
  licenseNumber?: string;
}) {
  try {
    updateTeamMemberSchema.parse(data);
    const activeUser = await getCurrentUser();
    if (!activeUser) throw new Error("Non authentifié.");

    const target = await prisma.user.findUnique({ where: { id: data.userId }, include: { caregiverProfile: true } });
    if (!target) throw new Error("Utilisateur introuvable.");
    await assertCanManageStaffMember(activeUser, target);

    const existingWithEmail = await prisma.user.findUnique({ where: { email: data.email } });
    if (existingWithEmail && existingWithEmail.id !== data.userId) {
      throw new Error("Un autre utilisateur utilise déjà cet email.");
    }

    const updatedUser = await prisma.user.update({
      where: { id: data.userId },
      data: {
        firstName: data.firstName,
        lastName: data.lastName,
        email: data.email,
        phone: data.phone || null,
      },
    });

    if (target.caregiverProfile && (data.specialties !== undefined || data.licenseNumber !== undefined)) {
      await prisma.caregiver.update({
        where: { id: target.caregiverProfile.id },
        data: {
          ...(data.specialties !== undefined ? { specialties: data.specialties ? [data.specialties] : [] } : {}),
          ...(target.role === "MEDECIN" && data.licenseNumber !== undefined ? { licenseNumber: data.licenseNumber || null } : {}),
        },
      });
    }

    await logAuditAction(activeUser.id, "UPDATE_TEAM_MEMBER", "User", data.userId);
    revalidatePath("/dashboard/team");
    revalidatePath("/dashboard/clinics/[id]/team", "page");

    return { success: true, data: updatedUser };
  } catch (error: any) {
    return { success: false, error: toErrorMessage(error, "Erreur lors de la modification du membre.") };
  }
}

// Remet le mot de passe par défaut (même convention que createTeamMember) et force le
// changement à la prochaine connexion — aucun canal d'envoi d'email n'existe pour ce compte,
// le coordinateur/administrateur communique donc ce mot de passe de vive voix ou par SMS.
export async function resetTeamMemberPassword(userId: string) {
  try {
    resetTeamMemberPasswordSchema.parse({ userId });
    const activeUser = await getCurrentUser();
    if (!activeUser) throw new Error("Non authentifié.");

    const target = await prisma.user.findUnique({ where: { id: userId } });
    if (!target) throw new Error("Utilisateur introuvable.");
    await assertCanManageStaffMember(activeUser, target);

    const defaultPassword = "ChangeMe!123";
    const passwordHash = await bcrypt.hash(defaultPassword, 10);

    await prisma.user.update({
      where: { id: userId },
      data: { passwordHash, requiresPasswordChange: true },
    });

    await logAuditAction(activeUser.id, "RESET_TEAM_MEMBER_PASSWORD", "User", userId);
    revalidatePath("/dashboard/team");
    revalidatePath("/dashboard/clinics/[id]/team", "page");

    return { success: true, data: { defaultPassword } };
  } catch (error: any) {
    return { success: false, error: toErrorMessage(error, "Erreur lors de la réinitialisation du mot de passe.") };
  }
}

export async function deactivateTeamMember(userId: string) {
  try {
    const activeUser = await getCurrentUser();
    if (!activeUser) throw new Error("Non authentifié.");

    const target = await prisma.user.findUnique({ where: { id: userId } });
    if (!target) throw new Error("Utilisateur introuvable.");
    await assertCanManageStaffMember(activeUser, target);

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { isActive: false }
    });

    if (updatedUser.role === "CAREGIVER" || updatedUser.role === "MEDECIN") {
      const caregiver = await prisma.caregiver.findUnique({ where: { userId } });
      if (caregiver) {
        await prisma.caregiver.update({
          where: { id: caregiver.id },
          data: { isAvailable: false }
        });
      }
    }

    await logAuditAction(activeUser.id, "DEACTIVATE_TEAM_MEMBER", "User", userId);
    revalidatePath("/dashboard/team");

    return { success: true, data: updatedUser };
  } catch (error: any) {
    return { success: false, error: toErrorMessage(error, "Erreur lors de la désactivation.") };
  }
}

export async function reactivateTeamMember(userId: string) {
  try {
    const activeUser = await getCurrentUser();
    if (!activeUser) throw new Error("Non authentifié.");

    const target = await prisma.user.findUnique({ where: { id: userId } });
    if (!target) throw new Error("Utilisateur introuvable.");
    await assertCanManageStaffMember(activeUser, target);
    // Un compte réactivé reprend une place de la licence.
    if (!target.isActive && !(UNLICENSED_ROLES as readonly string[]).includes(target.role)) {
      await assertCanAddUser(target.organizationId);
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { isActive: true }
    });

    await logAuditAction(activeUser.id, "REACTIVATE_TEAM_MEMBER", "User", userId);
    revalidatePath("/dashboard/team");

    return { success: true, data: updatedUser };
  } catch (error: any) {
    return { success: false, error: toErrorMessage(error, "Erreur lors de la réactivation.") };
  }
}

export async function getClinicTeam(clinicId: string, options?: { page?: number; pageSize?: number }) {
  const activeUser = await getCurrentUser();
  if (!activeUser || activeUser.role !== "ADMIN" || activeUser.organization?.type !== "HOLDING") {
    throw new Error("Non authentifié ou non autorisé.");
  }

  // Verify that this clinic belongs to the active user's holding
  const clinic = await prisma.organization.findFirst({
    where: { id: clinicId, parentId: activeUser.organizationId, type: "CLINIC" }
  });

  if (!clinic) {
    throw new Error("Clinique introuvable ou non autorisée.");
  }

  const { page, pageSize, skip, take } = resolvePage(options);
  const clinicMembers = {
    organizationId: clinicId,
    role: { in: [...ALL_STAFF_ROLES] as Role[] },
  };
  const [members, total] = await Promise.all([
  prisma.user.findMany({
    where: clinicMembers,
    include: {
      caregiverProfile: {
        include: {
          _count: {
            select: { appointments: true, tasks: true }
          }
        }
      },
      coordinatorProfile: {
        include: {
          _count: {
            select: { managedPlans: true }
          }
        }
      }
    },
    orderBy: { lastName: "asc" },
    skip,
    take,
  }),
    prisma.user.count({ where: clinicMembers }),
  ]);

  return { success: true as const, data: members, total, page, pageSize, clinicName: clinic.name };
}

export async function reassignTeamMember(userId: string, newOrganizationId: string) {
  try {
    reassignTeamMemberSchema.parse({ userId, newOrganizationId });
    const activeUser = await getCurrentUser();
    if (!activeUser || activeUser.role !== "ADMIN" || activeUser.organization?.type !== "HOLDING") {
      throw new Error("Non autorisé. Seul un administrateur de Holding peut réaffecter le personnel.");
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

    // Update user
    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { organizationId: newOrganizationId }
    });

    await logAuditAction(activeUser.id, "REASSIGN_TEAM_MEMBER", "User", userId, { newOrganizationId });
    revalidatePath("/dashboard/team");

    return { success: true, data: updatedUser };
  } catch (error: any) {
    return { success: false, error: toErrorMessage(error, "Erreur lors de la réaffectation.") };
  }
}

// Bascule non destructive entre Médecin et Infirmier(e) : ne touche jamais User.role en masse
// (voir plan de bascule). Ne modifie pas la ligne Caregiver liée — Appointment/Contract/CareTask
// restent intacts, réversible à tout moment.
export async function reclassifyRole(userId: string, newRole: "MEDECIN" | "CAREGIVER") {
  try {
    if (newRole !== "MEDECIN" && newRole !== "CAREGIVER") {
      throw new Error("Rôle cible invalide.");
    }
    const activeUser = await getCurrentUser();
    if (!activeUser) throw new Error("Non authentifié.");

    const target = await prisma.user.findUnique({ where: { id: userId } });
    if (!target) throw new Error("Utilisateur introuvable.");
    if (target.role !== "MEDECIN" && target.role !== "CAREGIVER") {
      throw new Error("Cette action ne s'applique qu'aux médecins et infirmier(e)s.");
    }
    await assertCanManageStaffMember(activeUser, target);

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { role: newRole },
    });

    await logAuditAction(activeUser.id, "RECLASSIFY_ROLE", "User", userId, {
      from: target.role,
      to: newRole,
    });
    revalidatePath("/dashboard/team");
    revalidatePath("/dashboard/clinics/[id]/team", "page");

    return { success: true, data: updatedUser };
  } catch (error: any) {
    return { success: false, error: toErrorMessage(error, "Erreur lors du changement de rôle.") };
  }
}

