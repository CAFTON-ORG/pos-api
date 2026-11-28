import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import CounterRepo from "./counter.repository";
import PaginationUtil, { Page } from "../utils/pagination.util";
import type { Prisma, StockTransferStatus } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

const transferInclude = {
  fromLocation: { select: { id: true, name: true } },
  toLocation: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
  dispatchedBy: { select: { id: true, name: true } },
  receivedBy: { select: { id: true, name: true } },
  items: {
    orderBy: { sortOrder: "asc" },
    include: {
      variant: {
        select: {
          id: true,
          name: true,
          sku: true,
          unit: { select: { symbol: true, precision: true } },
          product: { select: { name: true } },
        },
      },
    },
  },
} satisfies Prisma.StockTransferInclude;

export type TransferDetail = Prisma.StockTransferGetPayload<{ include: typeof transferInclude }>;

export type TransferLine = { variantId: string; quantitySent: Prisma.Decimal };

export default class TransferRepo {
  static async findById(id: string, db: Db = prisma): Promise<TransferDetail | null> {
    return db.stockTransfer.findUnique({ where: { id }, include: transferInclude });
  }

  /** Holds the transfer until the transaction ends, so it can't be dispatched or received twice at once. */
  static async lock(db: Db, id: string) {
    await db.$queryRaw`SELECT "id" FROM "StockTransfer" WHERE "id" = ${id} AND "businessId" = ${TenantContext.businessId()} FOR UPDATE`;
  }

  /** Newest first. `locationIds` limits it to transfers from or to those locations. */
  static async listPaginated({
    status,
    locationId,
    locationIds,
    ...page
  }: { status?: StockTransferStatus; locationId?: string; locationIds?: string[] } & Page) {
    const touches = (ids: string[]) => ({ OR: [{ fromLocationId: { in: ids } }, { toLocationId: { in: ids } }] });
    const where: Prisma.StockTransferWhereInput = {
      AND: [
        status ? { status } : {},
        locationId ? touches([locationId]) : {},
        locationIds ? touches(locationIds) : {},
      ],
    };
    const [items, total] = await prisma.$transaction([
      prisma.stockTransfer.findMany({
        where,
        include: transferInclude,
        orderBy: [{ number: "desc" }],
        skip: PaginationUtil.offset(page),
        take: page.pageSize,
      }),
      prisma.stockTransfer.count({ where }),
    ]);
    return { items, total };
  }

  static async create(data: {
    fromLocationId: string;
    toLocationId: string;
    note: string | null;
    createdById: string;
    lines: TransferLine[];
  }) {
    const { lines, ...transfer } = data;
    const created = await prisma.$transaction(async (tx) =>
      tx.stockTransfer.create({
        data: {
          ...transfer,
          number: await CounterRepo.next(tx, "STOCK_TRANSFER"),
          items: { create: lines.map((l, i) => ({ ...l, sortOrder: i })) },
        },
      }),
    );
    return (await this.findById(created.id))!;
  }

  /** A draft's new destination, note and lines (replacing the old lines). */
  static async replaceDraft(
    id: string,
    data: { toLocationId?: string; note?: string | null; lines?: TransferLine[] },
  ) {
    const { lines, ...fields } = data;
    await prisma.$transaction(async (tx) => {
      await tx.stockTransfer.update({ where: { id }, data: fields });
      if (lines) {
        await tx.stockTransferItem.deleteMany({ where: { transferId: id } });
        await tx.stockTransferItem.createMany({
          data: lines.map((l, i) => ({ ...l, transferId: id, sortOrder: i })),
        });
      }
    });
    return (await this.findById(id))!;
  }

  static async update(db: Db, id: string, data: Prisma.StockTransferUncheckedUpdateInput) {
    await db.stockTransfer.update({ where: { id }, data });
  }

  static async updateItem(db: Db, id: string, data: Prisma.StockTransferItemUncheckedUpdateInput) {
    await db.stockTransferItem.update({ where: { id }, data });
  }
}
