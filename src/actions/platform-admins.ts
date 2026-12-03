"use server";

// Comptes super admin (équipe de la plateforme) : liste (tout super admin), création et
// désactivation (compte propriétaire seulement, cf. src/lib/platform-owner.ts). Créer un super admin donne un accès total à la plateforme : le mot de passe du
// super admin connecté est redemandé, et le compte créé reçoit un mot de passe provisoire
// aléatoire (affiché une seule fois) à changer à la première connexion.

import { randomInt } from "crypto";
import bcrypt from "bcrypt";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { toErrorMessage } from "@/lib/utils";
import { logAuditAction } from "@/middlewares/auditLogger";
import { isPlatformOwner } from "@/lib/platform-owner";

async function requireSuperAdmin() {
  const user = await getCurrentUser();
  if (!user || user.role !== "SUPER_ADMIN") throw new Error("Non autorisé.");
  return user;
}

// Créer, désactiver ou réactiver un super admin : réservé au compte propriétaire de la plateforme
// (cf. src/lib/platform-owner.ts). Les autres super admins voient seulement la liste.
async function requirePlatformOwner() {
  const user = await requireSuperAdmin();
  if (!isPlatformOwner(user)) throw new Error("Seul le compte propriétaire de la plateforme peut gérer les super admins.");
  return user;
}

async function assertOwnPassword(userId: string, password: string) {
  const me = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
  if (!me?.passwordHash || !(await bcrypt.compare(password, me.passwordHash))) {
    throw new Error("Mot de passe incorrect.");
  }
}

// Mot de passe provisoire lisible (sans caractères ambigus : 0/O, 1/l/I).
function temporaryPassword(length = 12) {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

export async function listPlatformAdmins() {
  try {
    await requireSuperAdmin();
    const admins = await prisma.user.findMany({
      where: { role: "SUPER_ADMIN" },
      select: { id: true, firstName: true, lastName: true, email: true, isActive: true, lastActiveAt: true, createdAt: true, requiresPasswordChange: true },
      orderBy: { createdAt: "asc" },
    });
    return { data: admins, error: null };
  } catch (error) {
    return { data: [], error: toErrorMessage(error, "Impossible de charger les super admins.") };
  }
}

const createSchema = z.object({
  firstName: z.string().trim().min(2, "Prénom requis"),
  lastName: z.string().trim().min(2, "Nom requis"),
  email: z.string().trim().toLowerCase().email("Adresse email invalide"),
  currentPassword: z.string().min(1, "Saisissez votre mot de passe pour confirmer."),
});

export async function createPlatformAdmin(input: z.input<typeof createSchema>) {
  try {
    const me = await requirePlatformOwner();
    const data = createSchema.parse(input);
    await assertOwnPassword(me.id, data.currentPassword);

    const existing = await prisma.user.findUnique({ where: { email: data.email }, select: { id: true } });
    if (existing) throw new Error("Un utilisateur avec cet email existe déjà.");

    const password = temporaryPassword();
    const created = await prisma.user.create({
      data: {
        email: data.email,
        passwordHash: await bcrypt.hash(password, 10),
        firstName: data.firstName,
        lastName: data.lastName,
        role: "SUPER_ADMIN",
        organizationId: null,
        isActive: true,
        requiresPasswordChange: true,
      },
      select: { id: true, email: true },
    });

    await logAuditAction(me.id, "CREATE_SUPER_ADMIN", "User", created.id, { email: created.email });
    revalidatePath("/dashboard/platform-admins");
    return { data: { email: created.email, password }, error: null };
  } catch (error) {
    return { data: null, error: toErrorMessage(error, "La création a échoué.") };
  }
}

export async function setPlatformAdminActive(userId: string, isActive: boolean) {
  try {
    const me = await requirePlatformOwner();
    if (!/^[a-f0-9]{24}$/i.test(userId)) throw new Error("Compte introuvable.");
    if (userId === me.id) throw new Error("Vous ne pouvez pas désactiver votre propre compte.");
    const target = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, email: true } });
    if (!target || target.role !== "SUPER_ADMIN") throw new Error("Compte introuvable.");

    await prisma.user.update({ where: { id: userId }, data: { isActive } });
    await logAuditAction(me.id, isActive ? "REACTIVATE_SUPER_ADMIN" : "DEACTIVATE_SUPER_ADMIN", "User", userId, { email: target.email });
    revalidatePath("/dashboard/platform-admins");
    return { error: null };
  } catch (error) {
    return { error: toErrorMessage(error, "La modification a échoué.") };
  }
}
