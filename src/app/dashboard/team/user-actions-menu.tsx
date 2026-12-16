"use client";

import { useState } from "react";
import { MoreHorizontal, Replace, UserX, UserCheck, Stethoscope, Pencil, KeyRound, Layers, ShieldPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import ReassignMemberDialog from "./reassign-member-dialog";
import DeleteMemberAlert from "./delete-member-alert";
import ReactivateMemberAlert from "./reactivate-member-alert";
import ReclassifyRoleDialog from "./reclassify-role-dialog";
import EditMemberDialog from "./edit-member-dialog";
import ResetPasswordAlert from "./reset-password-alert";
import { isClinicStaffRole } from "@/lib/staff-roles";
import StaffServicesDialog from "./staff-services-dialog";
import MemberRolesDialog from "./member-roles-dialog";

interface UserActionsMenuProps {
  member: any;
  isHoldingAdmin: boolean;
  holdingId: string;
  clinics: { id: string; name: string }[];
  currentUserRole?: string;
  // Rôles de la clinique attribuables (fournis seulement au coordinateur qui gère les rôles).
  assignableRoles?: { id: string; name: string }[];
}

export default function UserActionsMenu({ member, isHoldingAdmin, holdingId, clinics, currentUserRole, assignableRoles }: UserActionsMenuProps) {
  const [reassignOpen, setReassignOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [reactivateOpen, setReactivateOpen] = useState(false);
  const [reclassifyOpen, setReclassifyOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [resetPasswordOpen, setResetPasswordOpen] = useState(false);
  const [servicesOpen, setServicesOpen] = useState(false);
  const [rolesOpen, setRolesOpen] = useState(false);
  const userName = `${member.firstName} ${member.lastName}`;

  // COORDINATOR gère le personnel de sa clinique ; ADMIN (holding) gère en plus les coordinateurs —
  // reflète team.ts:assertCanManageStaffMember.
  const canManageStatus =
    (currentUserRole === "COORDINATOR" && isClinicStaffRole(member.role)) ||
    (currentUserRole === "ADMIN" && (member.role === "COORDINATOR" || isClinicStaffRole(member.role)));

  // Bascule Médecin ⇄ Infirmier(e) : seul un COORDINATOR (ou l'ADMIN d'un établissement indépendant :
  // ADMIN sans être admin de holding, rien à réaffecter) peut reclasser son propre personnel
  // clinique (cf. team.ts:reclassifyRole), disponible en permanence (pas qu'au déploiement).
  const managesOwnClinic = currentUserRole === "COORDINATOR" || (currentUserRole === "ADMIN" && !isHoldingAdmin);
  const canReclassify = managesOwnClinic && ["MEDECIN", "CAREGIVER"].includes(member.role) && member.isActive;
  const reclassifyTarget: "MEDECIN" | "CAREGIVER" = member.role === "MEDECIN" ? "CAREGIVER" : "MEDECIN";

  // Services de rattachement : seuls médecins et infirmiers sont cloisonnés par service
  // (cf. src/lib/service-access.ts).
  const canSetServices = canManageStatus && ["MEDECIN", "CAREGIVER"].includes(member.role) && !!member.organizationId;

  // Rôles additionnels (cf. ClinicRole) : membre du personnel de la clinique, hors coordinateur.
  const canSetRoles = !!assignableRoles && isClinicStaffRole(member.role) && !!member.organizationId;

  if (!canManageStatus && !canReclassify && !isHoldingAdmin && !canSetRoles) {
    return null;
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon" className="-mr-2 h-8 w-8 hover:bg-background/50" />}>
          <MoreHorizontal className="h-4 w-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {isHoldingAdmin && member.isActive && (
            <DropdownMenuItem onClick={() => setReassignOpen(true)} className="cursor-pointer">
              <Replace className="mr-2 h-4 w-4" />
              <span>Réaffecter</span>
            </DropdownMenuItem>
          )}
          {canReclassify && (
            <DropdownMenuItem onClick={() => setReclassifyOpen(true)} className="cursor-pointer">
              <Stethoscope className="mr-2 h-4 w-4" />
              <span>Marquer comme {reclassifyTarget === "MEDECIN" ? "Médecin" : "Infirmier(e)"}</span>
            </DropdownMenuItem>
          )}
          {canManageStatus && (
            <DropdownMenuItem onClick={() => setEditOpen(true)} className="cursor-pointer">
              <Pencil className="mr-2 h-4 w-4" />
              <span>Modifier</span>
            </DropdownMenuItem>
          )}
          {canSetServices && (
            <DropdownMenuItem onClick={() => setServicesOpen(true)} className="cursor-pointer">
              <Layers className="mr-2 h-4 w-4" />
              <span>Services rattachés</span>
            </DropdownMenuItem>
          )}
          {canSetRoles && (
            <DropdownMenuItem onClick={() => setRolesOpen(true)} className="cursor-pointer">
              <ShieldPlus className="mr-2 h-4 w-4" />
              <span>Rôles additionnels</span>
            </DropdownMenuItem>
          )}
          {canManageStatus && member.isActive && (
            <DropdownMenuItem onClick={() => setResetPasswordOpen(true)} className="cursor-pointer">
              <KeyRound className="mr-2 h-4 w-4" />
              <span>Réinitialiser le mot de passe</span>
            </DropdownMenuItem>
          )}
          {canManageStatus && (
            member.isActive ? (
              <DropdownMenuItem onClick={() => setDeleteOpen(true)} className="text-red-600 focus:text-red-600 focus:bg-red-50 cursor-pointer">
                <UserX className="mr-2 h-4 w-4" />
                <span>Désactiver</span>
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem onClick={() => setReactivateOpen(true)} className="text-emerald-600 focus:text-emerald-600 focus:bg-emerald-50 cursor-pointer">
                <UserCheck className="mr-2 h-4 w-4" />
                <span>Réactiver</span>
              </DropdownMenuItem>
            )
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Render Modals OUTSIDE the DropdownMenu so they don't unmount when it closes */}
      {isHoldingAdmin && (
        <ReassignMemberDialog 
          open={reassignOpen}
          onOpenChange={setReassignOpen}
          userId={member.id} 
          userName={userName}
          currentOrganizationId={member.organizationId || ""}
          holdingId={holdingId}
          clinics={clinics}
        />
      )}
      <DeleteMemberAlert 
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        userId={member.id} 
        userName={userName} 
      />
      <ReactivateMemberAlert
        open={reactivateOpen}
        onOpenChange={setReactivateOpen}
        userId={member.id}
        userName={userName}
      />
      {canReclassify && (
        <ReclassifyRoleDialog
          open={reclassifyOpen}
          onOpenChange={setReclassifyOpen}
          userId={member.id}
          userName={userName}
          targetRole={reclassifyTarget}
        />
      )}
      {canSetRoles && (
        <MemberRolesDialog
          open={rolesOpen}
          onOpenChange={setRolesOpen}
          userId={member.id}
          userName={userName}
          organizationId={member.organizationId}
          roles={assignableRoles!}
          currentRoleIds={member.extraRoleIds ?? []}
        />
      )}
      {canManageStatus && (
        <>
          <EditMemberDialog member={member} open={editOpen} onOpenChange={setEditOpen} />
          {canSetServices && (
            <StaffServicesDialog
              open={servicesOpen}
              onOpenChange={setServicesOpen}
              userId={member.id}
              userName={userName}
              organizationId={member.organizationId}
              currentServiceIds={member.serviceIds ?? []}
            />
          )}
          <ResetPasswordAlert
            open={resetPasswordOpen}
            onOpenChange={setResetPasswordOpen}
            userId={member.id}
            userName={userName}
          />
        </>
      )}
    </>
  );
}
