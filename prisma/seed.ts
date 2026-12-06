import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

// Seed data from doc 08 §1 (fixtures/sp-1042/seed.json).
const MERCHANT = {
  id: "m_demo",
  name: "Demo Retail",
  timezone: "Asia/Kolkata",
  configJson: JSON.stringify({
    follow_up_minutes: 60,
    escalate_after_misses: 2,
    approval_valid_hours: 8,
  }),
};

const ACTORS = [
  { id: "act_asha", name: "Asha", role: "SUPPORT", onDuty: true },
  { id: "act_ravi", name: "Ravi", role: "SUPPORT", onDuty: true },
  { id: "act_meera", name: "Meera", role: "LEAD", onDuty: true },
  { id: "act_dev", name: "Dev", role: "APPROVER", onDuty: true },
];

async function main() {
  await prisma.merchant.upsert({
    where: { id: MERCHANT.id },
    create: MERCHANT,
    update: MERCHANT,
  });

  for (const actor of ACTORS) {
    await prisma.actor.upsert({
      where: { id: actor.id },
      create: { merchantId: MERCHANT.id, ...actor },
      update: { merchantId: MERCHANT.id, ...actor },
    });
  }

  const merchantCount = await prisma.merchant.count();
  const actorCount = await prisma.actor.count();
  console.log(`Seed complete: ${merchantCount} merchant(s), ${actorCount} actor(s).`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
