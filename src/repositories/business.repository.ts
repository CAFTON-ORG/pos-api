import prisma from "../utils/prisma";
import type { Prisma } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

const SLUG_MAX = 48;

/**
 * A lowercase, URL-safe form of a business name: accents dropped, anything
 * else that isn't a–z or 0–9 becomes "-" ("Kapé Kanto" → "kape-kanto").
 * The first-business migration builds the same slug in SQL.
 */
export function slugify(name: string) {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/, "");
  return slug || "business";
}

export default class BusinessRepo {
  /**
   * The oldest business still in use: the one the seed scripts add to. Null
   * before one exists. The server never uses it; requests work in the
   * business their token names.
   */
  static async firstId(db: Db = prisma): Promise<string | null> {
    const business = await db.business.findFirst({
      where: { deletedAt: null },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true },
    });
    return business?.id ?? null;
  }

  static async findById(id: string, db: Db = prisma) {
    return db.business.findUnique({ where: { id } });
  }

  /** Creates a business, with a slug made from its name and unique among businesses ("kape-kanto-2"). */
  static async create(data: { name: string; timezone?: string; currency?: string }, db: Db = prisma) {
    const base = slugify(data.name);
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? "" : `-${n}`;
      const slug = base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, "") + suffix;
      const taken = await db.business.findUnique({ where: { slug }, select: { id: true } });
      if (!taken) return db.business.create({ data: { ...data, slug } });
    }
  }

  static async update(id: string, data: { name?: string; timezone?: string }, db: Db = prisma) {
    return db.business.update({ where: { id }, data });
  }

  /** Deleted by its owner: nobody can work in it any more; its rows wait for the purge. */
  static async archive(id: string, db: Db = prisma) {
    return db.business.update({ where: { id }, data: { status: "ARCHIVED", deletedAt: new Date() } });
  }

  static async hasOwner(businessId: string, db: Db = prisma) {
    return (await db.membership.count({ where: { businessId, role: "OWNER" } })) > 0;
  }
}
