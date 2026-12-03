import { can } from "@/lib/permissions-catalog";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { getAuditLogs } from "@/actions/audit";
import { PaginationNav, keepQuery } from "@/components/ui/pagination-nav";
import AuditLogTable from "./audit-log-table";
import AuditScopeFilter from "./audit-scope-filter";

interface AuditLogPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function AuditLogPage({ searchParams }: AuditLogPageProps) {
  const currentUser = await getCurrentUser();
  if (!currentUser) {
    redirect("/login");
  }
  if (!can(currentUser, "audit.read")) {
    redirect("/dashboard");
  }

  const query = await searchParams;
  const page = typeof query.page === "string" ? query.page : undefined;
  const isSuperAdmin = currentUser.role === "SUPER_ADMIN";
  // Super admin : périmètre choisi (toute la plateforme, super admins, ou une holding).
  const scope = isSuperAdmin && typeof query.scope === "string" ? query.scope : undefined;

  const [result, holdings] = await Promise.all([
    getAuditLogs(undefined, { page: Number(page) || 1, scope }),
    isSuperAdmin
      ? prisma.organization.findMany({ where: { type: "HOLDING" }, select: { id: true, name: true, standalone: true }, orderBy: { name: "asc" } })
      : Promise.resolve([]),
  ]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Journal d&apos;audit</h1>
          <p className="text-muted-foreground">
            {isSuperAdmin
              ? "Historique des actions sensibles sur toute la plateforme, 20 entrées par page."
              : "Historique des actions sensibles effectuées sur votre périmètre, 20 entrées par page."}
          </p>
        </div>
        {isSuperAdmin && <AuditScopeFilter value={scope ?? ""} holdings={holdings} />}
      </div>

      <AuditLogTable logs={result.success ? (result.data as any) : []} />
      {result.success && (
        <PaginationNav
          page={result.page}
          pageSize={result.pageSize}
          total={result.total}
          pathname="/dashboard/audit-log"
          query={keepQuery(query)}
          itemLabel="entrée"
        />
      )}
    </div>
  );
}
