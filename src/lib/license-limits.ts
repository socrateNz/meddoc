import { prisma } from "@/lib/db";

// Limites de la licence d'une holding (Organization.maxClinics / maxUsers, réglées par le super
// admin sur la fiche de la holding) : vérifiées avant de créer une clinique, un compte du
// personnel, ou de réactiver un compte désactivé.
//
// Utilisateurs comptés : les comptes ACTIFS du personnel de la holding et de toutes ses cliniques.
// Les comptes patients / proches (portail) et le super admin ne consomment pas de place ; un compte
// désactivé non plus (le désactiver libère sa place).

export const UNLICENSED_ROLES = ["PATIENT", "FAMILY", "SUPER_ADMIN"] as const;

type Holding = { id: string; maxClinics: number; maxUsers: number };

// Holding d'une organisation (elle-même si c'est une holding, sa mère si c'est une clinique).
async function holdingOf(organizationId: string): Promise<Holding | null> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { id: true, type: true, maxClinics: true, maxUsers: true, parent: { select: { id: true, maxClinics: true, maxUsers: true } } },
  });
  if (!org) return null;
  if (org.type === "HOLDING") return { id: org.id, maxClinics: org.maxClinics, maxUsers: org.maxUsers };
  return org.parent;
}

export async function licensedUserCount(holdingId: string): Promise<number> {
  return prisma.user.count({
    where: {
      isActive: true,
      role: { notIn: [...UNLICENSED_ROLES] },
      OR: [{ organizationId: holdingId }, { organization: { parentId: holdingId } }],
    },
  });
}

export async function assertCanAddClinic(holdingId: string) {
  const holding = await holdingOf(holdingId);
  if (!holding) throw new Error("Établissement introuvable.");
  const clinics = await prisma.organization.count({ where: { parentId: holding.id, type: "CLINIC" } });
  if (clinics >= holding.maxClinics) {
    throw new Error(
      `Limite de la licence atteinte : ${clinics} clinique(s) sur ${holding.maxClinics} autorisée(s). Contactez-nous pour augmenter la limite.`,
    );
  }
}

// organizationId : clinique (ou holding) du compte à créer / réactiver.
export async function assertCanAddUser(organizationId: string | null | undefined) {
  if (!organizationId) return;
  const holding = await holdingOf(organizationId);
  if (!holding) return;
  const used = await licensedUserCount(holding.id);
  if (used >= holding.maxUsers) {
    throw new Error(
      `Limite de la licence atteinte : ${used} utilisateur(s) actif(s) sur ${holding.maxUsers} autorisé(s). Désactivez un compte inutilisé ou contactez-nous pour augmenter la limite.`,
    );
  }
}
