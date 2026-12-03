import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();

// PendingInvoice.lastActivityAt (dernière activité de caisse du ticket) trie l'historique des
// tickets de la caisse. Les nouveaux tickets l'ont dès leur création ; ce script le renseigne pour
// les tickets existants : la plus récente des dates de création, de paiement complet, de clôture et
// de leurs règlements (même partiels).
//
// Sans ce script, rien ne casse : les anciens tickets s'affichent simplement après ceux qui ont
// une date d'activité, par date de création.
// Ré-exécutable sans risque : seuls les tickets encore sans lastActivityAt sont traités.
//
// Usage : node scripts/migrate-invoice-last-activity.mjs            (simulation, n'écrit rien)
//         node scripts/migrate-invoice-last-activity.mjs --apply    (écriture réelle)

const apply = process.argv.includes("--apply");

const missing = { $or: [{ lastActivityAt: { $exists: false } }, { lastActivityAt: null }] };

const count = await prisma.$runCommandRaw({ count: "PendingInvoice", query: missing });
console.log(`Tickets sans date d'activité : ${count.n}`);

if (!apply) {
  console.log("Simulation : rien n'a été écrit. Relancez avec --apply pour renseigner les dates.");
} else if (count.n > 0) {
  await prisma.$runCommandRaw({
    aggregate: "PendingInvoice",
    pipeline: [
      { $match: missing },
      {
        $lookup: {
          from: "FinancialTransaction",
          localField: "_id",
          foreignField: "pendingInvoiceId",
          as: "payments",
        },
      },
      {
        $project: {
          lastActivityAt: {
            // $max ignore les dates absentes (null) : paidAt, closedAt, règlements.
            $max: ["$createdAt", "$paidAt", "$closedAt", { $max: "$payments.createdAt" }],
          },
        },
      },
      { $merge: { into: "PendingInvoice", on: "_id", whenMatched: "merge", whenNotMatched: "discard" } },
    ],
    cursor: {},
  });
  const left = await prisma.$runCommandRaw({ count: "PendingInvoice", query: missing });
  console.log(`Terminé. Tickets encore sans date d'activité : ${left.n}`);
}

await prisma.$disconnect();
