// Compte propriétaire de la plateforme : le seul super admin autorisé à créer, désactiver ou
// réactiver les autres super admins (cf. src/actions/platform-admins.ts). Modifiable sans toucher
// au code par la variable d'environnement PLATFORM_OWNER_EMAIL.
export const PLATFORM_OWNER_EMAIL = (process.env.PLATFORM_OWNER_EMAIL || "superadmin@meddoc.com").trim().toLowerCase();

export function isPlatformOwner(user: { role?: string | null; email?: string | null } | null | undefined): boolean {
  return !!user && user.role === "SUPER_ADMIN" && (user.email ?? "").trim().toLowerCase() === PLATFORM_OWNER_EMAIL;
}
