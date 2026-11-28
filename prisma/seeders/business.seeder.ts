import BusinessRepo from "../../src/repositories/business.repository";
import BusinessService from "../../src/services/business.service";

/**
 * The business the seed adds to: the first one already there, else a new one
 * owned by `ownerId`, named STORE_NAME (or "My Store"), made the way the app
 * makes one (BusinessService.createBusiness): its store profile, "Main store"
 * and units. Its categories come from the category seeder.
 */
export async function seedBusiness(ownerId: string): Promise<string> {
  const existing = await BusinessRepo.firstId();
  if (existing) return existing;
  const name = process.env.STORE_NAME?.trim() || "My Store";
  const business = await BusinessService.createBusiness(ownerId, { name });
  process.stdout.write(`Created the business "${business.name}".\n`);
  return business.id;
}
