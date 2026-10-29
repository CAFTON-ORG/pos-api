import prisma from "../../src/utils/prisma";

// A starting set for a general store; archive the ones you don't need.
const CATEGORIES = ["Beverages", "Bakery", "Grocery", "Snacks", "Household", "Apparel", "Hardware"];

/**
 * Creates the starter product categories. Safe to re-run: a category that
 * already exists (any capitalization, active or archived) is left as it is,
 * so an admin's renames and archives aren't undone.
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
