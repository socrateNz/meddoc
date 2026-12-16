import type { Prisma, Role } from "@prisma/client";

// Établissement indépendant (cf. Organization.standalone) : une holding masquée et sa clinique
// unique. Son ADMIN est rattaché à la HOLDING, mais c'est lui qui fait tourner la clinique — par
// exemple l'ancien coordinateur d'une clinique détachée de son groupe (cf. detach-clinic.ts). Il a
// donc, en plus des siennes, les permissions du coordinateur (cf. permissions-server.ts), et « sa
// clinique » est la clinique unique, pas la holding.
// L'admin d'une holding classique n'est pas concerné : il consulte ses cliniques.

type OrgUser = {
  role?: string | null;
  organizationId?: string | null;
  // Clinique d'un établissement indépendant, ajoutée par getCurrentUser (cf. src/lib/auth.ts).
  homeClinicId?: string | null;
  organization?: { type?: string | null; standalone?: boolean | null } | null;
};

export function isStandaloneAdmin(user: OrgUser | null | undefined): boolean {
  return user?.role === "ADMIN" && user.organization?.type === "HOLDING" && user.organization.standalone === true;
}

// Clinique que l'utilisateur gère lui-même : à comparer à la clinique d'un produit, d'un service,
// d'un partenaire... (jamais `user.organizationId` directement, qui serait la holding masquée).
export function ownClinicId(user: OrgUser | null | undefined): string | null {
  return user?.homeClinicId ?? user?.organizationId ?? null;
}

// Admin de l'établissement indépendant dont c'est la clinique (aucun pour une holding classique).
function standaloneAdminOf(clinicId: string): Prisma.UserWhereInput {
  return { role: "ADMIN", organization: { type: "HOLDING", standalone: true, children: { some: { id: clinicId } } } };
}

// Tous les comptes d'une clinique, l'admin de l'établissement indépendant compris.
export function clinicMembersWhere(clinicId: string): Prisma.UserWhereInput {
  return { OR: [{ organizationId: clinicId }, standaloneAdminOf(clinicId)] };
}

// Personnel d'une clinique ayant l'un de ces rôles. Quand le coordinateur en fait partie, l'admin
// d'un établissement indépendant aussi : il tient ce rôle dans sa clinique.
export function clinicStaffWhere(clinicId: string, roles: readonly Role[]): Prisma.UserWhereInput {
  const staff: Prisma.UserWhereInput = { organizationId: clinicId, role: { in: [...roles] } };
  if (!roles.includes("COORDINATOR")) return staff;
  return { OR: [staff, standaloneAdminOf(clinicId)] };
}
