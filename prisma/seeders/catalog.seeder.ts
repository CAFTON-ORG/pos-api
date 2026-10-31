import prisma from "../../src/utils/prisma";

const UNITS = [
  { name: "Piece", symbol: "pc", precision: 0 },
  { name: "Kilogram", symbol: "kg", precision: 3 },
  { name: "Gram", symbol: "g", precision: 0 },
  { name: "Liter", symbol: "L", precision: 3 },
  { name: "Milliliter", symbol: "mL", precision: 0 },
  { name: "Meter", symbol: "m", precision: 2 },
];

const MAIN_STORE = "Main store";

/**
 * Creates the units of measure and the store's one stock location. Safe to
 * re-run: existing rows (matched by symbol / name) are left as they are, so
 * an admin's later edits aren't overwritten.
 */
export async function seedCatalog() {
  for (const unit of UNITS) {
    await prisma.unit.upsert({ where: { symbol: unit.symbol }, update: {}, create: unit });
  }

  await prisma.stockLocation.upsert({
    where: { name: MAIN_STORE },
    update: {},
    create: { name: MAIN_STORE, isDefault: true },
  });

  process.stdout.write(`Seeded ${UNITS.length} units and the "${MAIN_STORE}" location.\n`);
}
