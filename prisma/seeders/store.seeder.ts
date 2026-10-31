import prisma from "../../src/utils/prisma";

/**
 * Creates the store's profile (printed on receipts) from STORE_NAME, or
 * "My Store". Does nothing once it exists — admins edit it in the app.
 */
export async function seedStore() {
  if (await prisma.storeProfile.findUnique({ where: { id: 1 } })) {
    process.stdout.write("Store profile already exists, skipping.\n");
    return;
  }
  const name = process.env.STORE_NAME?.trim() || "My Store";
  await prisma.storeProfile.create({ data: { id: 1, name } });
  process.stdout.write(`Created the store profile "${name}". Add the address and TIN in Settings.\n`);
}
