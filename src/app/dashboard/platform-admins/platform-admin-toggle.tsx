"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { setPlatformAdminActive } from "@/actions/platform-admins";

export default function PlatformAdminToggle({ userId, name, isActive }: { userId: string; name: string; isActive: boolean }) {
  const router = useRouter();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);

  const toggle = async () => {
    const ok = await confirm(
      isActive
        ? { title: `Désactiver ${name} ?`, description: "Son accès à la plateforme est coupé immédiatement. Vous pourrez le réactiver.", confirmLabel: "Désactiver", destructive: true }
        : { title: `Réactiver ${name} ?`, description: "Il retrouvera un accès total à la plateforme.", confirmLabel: "Réactiver" },
    );
    if (!ok) return;
    setBusy(true);
    const res = await setPlatformAdminActive(userId, !isActive);
    setBusy(false);
    if (res.error) toast.error(res.error);
    else {
      toast.success(isActive ? "Compte désactivé." : "Compte réactivé.");
      router.refresh();
    }
  };

  return (
    <Button variant="ghost" size="sm" disabled={busy} onClick={toggle} className={isActive ? "text-red-600 hover:text-red-700" : ""}>
      {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
      {isActive ? "Désactiver" : "Réactiver"}
    </Button>
  );
}
