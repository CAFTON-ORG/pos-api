import prisma from "../utils/prisma";
import type { FilePurpose } from "../generated/prisma/client";

export default class FileRepo {
  static async create(data: {
    key: string;
    purpose: FilePurpose;
    contentType: string;
    size: number;
    uploadedById: string;
  }) {
    return prisma.file.create({ data });
  }

  /** With the product using it, if any — a file belongs to at most one. */
  static async findById(id: string) {
    return prisma.file.findUnique({ where: { id }, include: { product: { select: { id: true } } } });
  }

  static async markUploaded(id: string) {
    await prisma.file.update({ where: { id }, data: { status: "UPLOADED", uploadedAt: new Date() } });
  }

  static async delete(id: string) {
    await prisma.file.deleteMany({ where: { id } });
  }

  /**
   * Files nothing uses that were created before [cutoff]: uploads that never
   * finished or were never saved to a product, and photos a product dropped
   * without its delete going through. One batch at a time, in id order:
   * pass the last id seen to get the next batch.
   */
  static async listUnused(cutoff: Date, batch: { take: number; afterId?: string }) {
    return prisma.file.findMany({
      where: {
        createdAt: { lt: cutoff },
        product: { is: null },
        ...(batch.afterId && { id: { gt: batch.afterId } }),
      },
      orderBy: { id: "asc" },
      take: batch.take,
      select: { id: true, key: true },
    });
  }
}
