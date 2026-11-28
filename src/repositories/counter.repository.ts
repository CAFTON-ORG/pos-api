import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import type { CounterKind, Prisma } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

export default class CounterRepo {
  /**
   * The next number for a document of this kind in the current business (1,
   * 2, 3…). Call it inside the transaction that creates the document: the
   * counter row stays locked until it commits, so concurrent documents queue
   * for their numbers, and a rolled-back document gives its number back.
   */
  static async next(db: Db, kind: CounterKind): Promise<number> {
    const businessId = TenantContext.businessId();
    const [row] = await db.$queryRaw<{ value: number }[]>`
      INSERT INTO "BusinessCounter" ("businessId", "kind", "next")
      VALUES (${businessId}, ${kind}::"CounterKind", 2)
      ON CONFLICT ("businessId", "kind") DO UPDATE SET "next" = "BusinessCounter"."next" + 1
      RETURNING "next" - 1 AS "value"`;
    return Number(row.value);
  }
}
