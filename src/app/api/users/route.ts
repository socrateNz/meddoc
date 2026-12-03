import { NextResponse } from "next/server";
import { rateLimitOrResponse } from "@/middlewares/rateLimiter";
import { requireApiUser } from "@/lib/api-auth";
import { parsePagination } from "@/lib/pagination";
import { prisma } from "@/lib/db";
import { Prisma } from "@prisma/client";

// Aucun hash de mot de passe ne doit jamais sortir de cette route.
const PUBLIC_USER_FIELDS = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  role: true,
  phone: true,
  isActive: true,
  organizationId: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

export async function GET(req: Request) {
  try {
    const limited = await rateLimitOrResponse(req, 60, 60000);
    if (limited) return limited;

    const auth = await requireApiUser(["ADMIN", "COORDINATOR"]);
    if ("response" in auth) return auth.response;
    const { user } = auth;
    const { page, pageSize, skip, take } = parsePagination(new URL(req.url).searchParams);

    const where: Prisma.UserWhereInput =
      user.organization?.type === "HOLDING"
        ? { OR: [{ organizationId: user.organizationId }, { organization: { parentId: user.organizationId } }] }
        : { organizationId: user.organizationId };

    const [items, total] = await Promise.all([
      prisma.user.findMany({ where, select: PUBLIC_USER_FIELDS, orderBy: { lastName: "asc" }, skip, take }),
      prisma.user.count({ where }),
    ]);

    return NextResponse.json({ data: items, total, page, pageSize });
  } catch {
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 });
  }
}

// Pas de création de compte par cette API : elle passe par l'écran Équipe (createTeamMember, qui
// contrôle le rôle, la clinique et la limite de la licence). L'ancien POST acceptait n'importe quel
// rôle, y compris SUPER_ADMIN, sans organisation ni limite.
