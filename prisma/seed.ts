import prisma from "../src/utils/prisma";
import { seedAdmin } from "./seeders/admin.seeder";
import { seedCatalog } from "./seeders/catalog.seeder";
import { seedCategories } from "./seeders/category.seeder";
import { seedStore } from "./seeders/store.seeder";

async function main() {
  process.stdout.write("Starting database seeding...\n");

  try {
    await seedCatalog();
    await seedCategories();
    await seedStore();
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
