import prisma from "../../src/utils/prisma";
import { SAMPLE_CATEGORIES } from "../../src/services/business.service";

// A starting set for a general store (the "Store" kind of business); archive the ones you don't need.
const CATEGORIES = SAMPLE_CATEGORIES.RETAIL;

/**
 * Creates the starter product categories in the current business (run inside
 * it: TenantContext.run). Safe to re-run: a category that already exists (any
 * capitalization, active or archived) is left as it is, so an admin's renames
 * and archives aren't undone, and a business that's missing some gets them.
 */
export async function seedCategories() {
  let created = 0;
  for (const name of CATEGORIES) {
    const existing = await prisma.category.findFirst({ where: { name: { equals: name, mode: "insensitive" } } });
    if (existing) continue;
    await prisma.category.create({ data: { name } });
    created++;
  }

  process.stdout.write(`Seeded ${created} categories (${CATEGORIES.length - created} already existed).\n`);
}
