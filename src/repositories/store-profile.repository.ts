import prisma from "../utils/prisma";

export type StoreProfileFields = {
  name: string;
  address: string | null;
  tin: string | null;
  phone: string | null;
  receiptFooter: string | null;
};

// The store has exactly one profile row.
const ID = 1;

export default class StoreProfileRepo {
  static async find() {
    return prisma.storeProfile.findUnique({ where: { id: ID } });
  }

  static async upsert(data: StoreProfileFields) {
    return prisma.storeProfile.upsert({ where: { id: ID }, create: { id: ID, ...data }, update: data });
  }
}
