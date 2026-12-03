"use client";

// Filtre du journal d'audit pour le super admin : toute la plateforme, actions des super admins,
// ou une holding (son personnel et celui de ses cliniques).

import { useRouter } from "next/navigation";
import SearchSelect from "@/components/ui/search-select";

export default function AuditScopeFilter({ value, holdings }: { value: string; holdings: { id: string; name: string; standalone: boolean | null }[] }) {
  const router = useRouter();
  return (
    <SearchSelect
      aria-label="Périmètre du journal"
      value={value || "all"}
      onChange={(e) => {
        const v = e.target.value;
        router.push(v && v !== "all" ? `/dashboard/audit-log?scope=${v}` : "/dashboard/audit-log");
      }}
      className="w-full sm:w-80"
    >
      <option value="all">Toute la plateforme</option>
      <option value="platform">Actions des super admins</option>
      <optgroup label="Holdings et établissements">
        {holdings.map((h) => (
          <option key={h.id} value={h.id}>
            {h.name}
            {h.standalone ? " (indépendant)" : ""}
          </option>
        ))}
      </optgroup>
    </SearchSelect>
  );
}
