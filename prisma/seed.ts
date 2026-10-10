import prisma from "../src/utils/prisma";
import { seedAdmin } from "./seeders/admin.seeder";

async function main() {
  process.stdout.write("Starting database seeding...\n");

  try {
    await seedAdmin();
    process.stdout.write("All seeder modules executed successfully.\n");
  } catch (error) {
    process.stderr.write(`Seeding failed: ${error}\n`);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main();
