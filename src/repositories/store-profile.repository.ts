import prisma from "../utils/prisma";

export type StoreProfileFields = {
  name: string;
  address: string | null;
  tin: string | null;
  phone: string | null;
  receiptHeader: string | null;
  receiptFooter: string | null;
  logoFileId: string | null;
};

// The store has exactly one profile row.
const ID = 1;
// The logo's File, for its URL and to delete it when it's replaced.
const include = { logoFile: { select: { id: true, key: true } } } as const;

export default class StoreProfileRepo {
  static async find() {
    return prisma.storeProfile.findUnique({ where: { id: ID }, include });
  }

  static async upsert(data: StoreProfileFields) {
    return prisma.storeProfile.upsert({ where: { id: ID }, create: { id: ID, ...data }, update: data, include });
  }
}
