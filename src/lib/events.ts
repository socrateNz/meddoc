import { EventEmitter } from "events";
import { prisma } from "./db";
import { Role } from "@prisma/client";
import { sendPushToUsers } from "./push";
import { clinicStaffWhere } from "./own-clinic";
import { notificationLinks, type NotificationEntry } from "./notification-links";

class AppEventEmitter extends EventEmitter { }

export const appEvents = new AppEventEmitter();

// Point d'écriture unique pour toute Notification créée par un listener ci-dessous (et par
// src/lib/scheduler.ts, qui l'importe directement — avant cette exportation, le planificateur
// appelait prisma.notification.create en direct et contournait donc silencieusement l'envoi
// push) : persiste en base (comportement inchangé) puis tente un envoi Web Push best-effort pour
// les mêmes destinataires (cf. src/lib/push.ts — respecte mutedNotificationTypes, ne relance
// jamais).
export async function notifyUsers(entries: NotificationEntry[]) {
  if (entries.length === 0) return;
  await prisma.notification.createMany({ data: entries });
  await sendPushToUsers(entries);
}

// Event: Incident Created — alerte les coordinateurs de la clinique du patient concerné
// uniquement (jamais tous les coordinateurs de la plateforme, cf. correctif isolation
// multi-tenant — même mécanique que lab.result.critical/stock.low ci-dessous).
appEvents.on("incident.created", async (data: { incidentId: string; patientId: string; title: string; organizationId: string | null }) => {
  try {
    if (!data.organizationId) return;

    const coordinators = await prisma.user.findMany({
      where: { isActive: true, ...clinicStaffWhere(data.organizationId, [Role.COORDINATOR]) },
      select: { id: true },
    });
    if (coordinators.length === 0) return;

    const patient = await prisma.patient.findUnique({
      where: { id: data.patientId },
      include: { user: true },
    });

    const patientName = patient ? `${patient.user.lastName} ${patient.user.firstName}` : "un patient";

    const notificationsData = coordinators.map((coord) => ({
      userId: coord.id,
      title: `Alerte Incident : ${data.title}`,
      message: `Un nouvel incident concernant le patient ${patientName} a été signalé.`,
      type: "INCIDENT",
      link: notificationLinks.incidents(data.organizationId!),
    }));

    await notifyUsers(notificationsData);

  } catch (error) {
    console.error("Error handling incident.created event:", error);
  }
});

// Event: Appointment Scheduled — alerte le soignant assigné (s'il y en a déjà un) ET, désormais,
// le patient lui-même (son propre compte, cf. Patient.userId) : avant ce correctif, le patient
// n'était jamais informé qu'un rendez-vous avait été fixé pour lui, même en cas de réaffectation
// ultérieure du soignant. caregiverId est maintenant nullable : un rendez-vous peut être créé
// avant qu'un soignant ne soit assigné, le patient doit être prévenu dans tous les cas.
appEvents.on("appointment.scheduled", async (data: { appointmentId: string; patientId: string; caregiverId: string | null; title: string; scheduledAt: string }) => {
  try {
    const patient = await prisma.patient.findUnique({
      where: { id: data.patientId },
      include: { user: true },
    });
    if (!patient) return;

    const patientName = `${patient.user.lastName} ${patient.user.firstName}`;
    const scheduledDate = new Date(data.scheduledAt);
    const dateStr = scheduledDate.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
    const timeStr = scheduledDate.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });

    const entries: NotificationEntry[] = [
      {
        userId: patient.userId,
        title: `Rendez-vous confirmé : ${data.title}`,
        message: `Bonjour ${patient.user.firstName}, votre rendez-vous "${data.title}" est prévu le ${dateStr} à ${timeStr}.`,
        type: "APPOINTMENT",
        link: notificationLinks.portal(),
      },
    ];

    if (data.caregiverId) {
      const caregiver = await prisma.caregiver.findUnique({
        where: { id: data.caregiverId },
        include: { user: true },
      });
      if (caregiver) {
        entries.push({
          userId: caregiver.userId,
          title: `Nouveau Rendez-vous : ${data.title}`,
          message: `Vous avez été assigné(e) à une visite pour le patient ${patientName}.`,
          type: "APPOINTMENT",
          link: notificationLinks.appointments(patient.organizationId),
        });
      }
    }

    await notifyUsers(entries);
  } catch (error) {
    console.error("Error handling appointment.scheduled event:", error);
  }
});

// Event: Critical Lab Result — alerte le prescripteur et les coordinateurs de la clinique.
appEvents.on("lab.result.critical", async (data: {
  labOrderId: string;
  labResultId: string;
  patientId: string;
  orderedById: string;
  organizationId: string | null;
  testName: string;
  value: string;
}) => {
  try {
    const patient = await prisma.patient.findUnique({
      where: { id: data.patientId },
      include: { user: true },
    });
    const patientName = patient ? `${patient.user.lastName} ${patient.user.firstName}` : "un patient";

    const recipientIds = new Set<string>([data.orderedById]);
    if (data.organizationId) {
      const coordinators = await prisma.user.findMany({
        where: { isActive: true, ...clinicStaffWhere(data.organizationId, [Role.COORDINATOR]) },
        select: { id: true },
      });
      coordinators.forEach((c) => recipientIds.add(c.id));
    }

    await notifyUsers(
      Array.from(recipientIds).map((userId) => ({
        userId,
        title: `Résultat critique : ${data.testName}`,
        message: `Valeur critique détectée (${data.value}) pour ${patientName}. Vérification urgente requise.`,
        type: "LAB_CRITICAL",
        link: notificationLinks.labOrder(data.labOrderId),
      }))
    );
  } catch (error) {
    console.error("Error handling lab.result.critical event:", error);
  }
});

// Event: Interaction médicamenteuse à risque élevé (vérification IA, consultative) — alerte le
// prescripteur et les coordinateurs de la clinique. Même mécanique que lab.result.critical.
appEvents.on("prescription.interaction.high", async (data: {
  prescriptionId: string;
  patientId: string;
  prescribedById: string;
  organizationId: string | null;
  warnings: { drugs: string[]; description: string }[];
}) => {
  try {
    const patient = await prisma.patient.findUnique({
      where: { id: data.patientId },
      include: { user: true },
    });
    const patientName = patient ? `${patient.user.lastName} ${patient.user.firstName}` : "un patient";
    const summary = data.warnings?.[0]?.description || "Risque d'interaction médicamenteuse détecté.";

    const recipientIds = new Set<string>([data.prescribedById]);
    if (data.organizationId) {
      const coordinators = await prisma.user.findMany({
        where: { isActive: true, ...clinicStaffWhere(data.organizationId, [Role.COORDINATOR]) },
        select: { id: true },
      });
      coordinators.forEach((c) => recipientIds.add(c.id));
    }

    await notifyUsers(
      Array.from(recipientIds).map((userId) => ({
        userId,
        title: `Interaction médicamenteuse à risque élevé`,
        message: `${summary} (patient : ${patientName}). Vérification IA consultative — à valider cliniquement.`,
        type: "DRUG_INTERACTION",
        link: notificationLinks.patient(data.patientId, data.organizationId),
      }))
    );
  } catch (error) {
    console.error("Error handling prescription.interaction.high event:", error);
  }
});

// Event: Rupture de stock (franchissement du seuil de réapprovisionnement) — alerte
// COORDINATOR + PHARMACIST de la clinique. Émis par les actions qui décrémentent
// PharmacyItem.stockQuantity (finance.ts, lab.ts, stock.ts) ou par le planificateur en filet
// de sécurité (src/lib/scheduler.ts:checkLowStock).
appEvents.on("stock.low", async (data: {
  pharmacyItemId: string;
  itemName: string;
  stockQuantity: number;
  reorderLevel: number;
  organizationId: string | null;
}) => {
  try {
    if (!data.organizationId) return;

    const recipients = await prisma.user.findMany({
      where: { isActive: true, ...clinicStaffWhere(data.organizationId, [Role.COORDINATOR, Role.PHARMACIST]) },
      select: { id: true },
    });
    if (recipients.length === 0) return;

    await notifyUsers(
      recipients.map((r) => ({
        userId: r.id,
        title: `Rupture de stock : ${data.itemName}`,
        message: `Stock restant : ${data.stockQuantity} (seuil de réapprovisionnement : ${data.reorderLevel}). Pensez à commander.`,
        type: "STOCK_LOW",
        link: notificationLinks.pharmacy(data.organizationId!),
      }))
    );
  } catch (error) {
    console.error("Error handling stock.low event:", error);
  }
});

// Event: Expiration de lot proche — alerte COORDINATOR + PHARMACIST. Émis uniquement par le
// planificateur (rien ne "se déclenche" quand un lot vieillit).
appEvents.on("stock.expiring", async (data: {
  pharmacyItemId: string;
  itemName: string;
  expiryDate: string;
  organizationId: string | null;
}) => {
  try {
    if (!data.organizationId) return;

    const recipients = await prisma.user.findMany({
      where: { isActive: true, ...clinicStaffWhere(data.organizationId, [Role.COORDINATOR, Role.PHARMACIST]) },
      select: { id: true },
    });
    if (recipients.length === 0) return;

    const expiryStr = new Date(data.expiryDate).toLocaleDateString("fr-FR");
    await notifyUsers(
      recipients.map((r) => ({
        userId: r.id,
        title: `Expiration proche : ${data.itemName}`,
        message: `Un lot expire le ${expiryStr}. Vérifiez le stock et priorisez son écoulement (FEFO).`,
        type: "STOCK_EXPIRY",
        link: notificationLinks.pharmacy(data.organizationId!),
      }))
    );
  } catch (error) {
    console.error("Error handling stock.expiring event:", error);
  }
});
