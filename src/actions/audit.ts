"use server";

import { can } from "@/lib/permissions-catalog";

import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { resolvePage } from "@/lib/pagination";

// scope (super admin uniquement) : "platform" = actions des super admins ; id d'une holding = actions
// du personnel de cette holding et de ses cliniques ; absent = toute la plateforme.
export async function getAuditLogs(organizationId?: string, options?: { page?: number; pageSize?: number; scope?: string }) {
  const activeUser = await getCurrentUser();
  if (!activeUser || !can(activeUser, "audit.read")) {
    throw new Error("Non autorisé. Réservé aux administrateurs.");
  }

  const userWhere: any = {};
  if (activeUser.role === "SUPER_ADMIN" && !organizationId) {
    const scope = options?.scope;
    if (scope === "platform") userWhere.role = "SUPER_ADMIN";
    else if (scope && /^[a-f0-9]{24}$/i.test(scope)) userWhere.OR = [{ organizationId: scope }, { organization: { parentId: scope } }];
  } else if (organizationId) {
    userWhere.organizationId = organizationId;
  } else if (activeUser.organization?.type === "HOLDING") {
    userWhere.OR = [
      { organizationId: activeUser.organizationId },
      { organization: { parentId: activeUser.organizationId } },
    ];
  } else if (activeUser.organization?.type === "CLINIC") {
    userWhere.organizationId = activeUser.organizationId;
  }

  const { page, pageSize, skip, take } = resolvePage(options);
  const where = { user: userWhere };

  const [logs, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      include: {
        user: {
          select: { firstName: true, lastName: true, email: true, role: true, organization: { select: { name: true } } },
        },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take,
    }),
    prisma.auditLog.count({ where }),
  ]);

  return { success: true, data: logs, total, page, pageSize };
}
