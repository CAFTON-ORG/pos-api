import prisma from "../src/utils/prisma";
import TenantContext from "../src/utils/tenant-context";
import { seedBusiness } from "./seeders/business.seeder";
import { seedAdmin } from "./seeders/admin.seeder";
import { seedCategories } from "./seeders/category.seeder";

/**
 * yarn db:seed: the owner's account (ADMIN_EMAIL), their business, made the
 * way the app makes one (store profile, "Main store", units), and its starter
 * categories. Safe to re-run: an existing account and business are reused,
 * and only missing categories are added.
 */
async function main() {
  process.stdout.write("Starting database seeding...\n");

  try {
    const adminId = await seedAdmin();
    const businessId = await seedBusiness(adminId);
    await TenantContext.run(businessId, async () => {
      // An existing business (the first one) gets the admin as a member if they aren't one yet.
      await seedAdmin();
      await seedCategories();
    });
    process.stdout.write("All seeder modules executed successfully.\n");
  } catch (error) {
    process.stderr.write(`Seeding failed: ${error}\n`);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main();
