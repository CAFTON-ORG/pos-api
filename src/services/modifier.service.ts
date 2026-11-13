import prisma from "../utils/prisma";
import ModifierRepo, { type ModifierGroupDetail } from "../repositories/modifier.repository";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import { unitFields } from "../repositories/unit.repository";
import { Prisma, type CatalogStatus } from "../generated/prisma/client";

const NOT_FOUND = "Modifier group not found.";

/** Who is asking. A modifier's cost is left out without COST_VIEW. */
export type ModifierViewer = { canViewCost: boolean };

export type ModifierInput = {
  /** Set to update an existing modifier; left out to add one. */
  id?: string;
  name: string;
  priceDelta: number;
  costDelta: number | null;
  /** An add-on or ingredient whose stock this uses. */
  variantId: string | null;
  /** How much of it per item sold, in its unit ("1", "0.018"). Defaults to 1. */
  stockQuantity: string | null;
};

export type ModifierGroupInput = {
  name: string;
  minSelect: number;
  maxSelect: number;
  /** The full list, in order. Existing modifiers left out stop being offered. */
  modifiers: ModifierInput[];
};

const ONE = new Prisma.Decimal(1);

/**
 * Modifier groups: the choices the register offers on a product ("Milk: Oat,
 * Soy"), each adding to the price and, optionally, using an add-on's stock.
 * Admin-managed, like the rest of the catalog.
 */
export default class ModifierService {
  static async list(viewer: ModifierViewer, params: { status: CatalogStatus; search?: string }) {
    return (await ModifierRepo.list(params)).map((g) => this.toGroup(g, viewer));
  }

  static async get(viewer: ModifierViewer, id: string) {
    const group = await ModifierRepo.findById(id);
    if (!group) throw new ApiError(404, NOT_FOUND);
    return this.toGroup(group, viewer);
  }

  static async create(viewer: ModifierViewer, input: ModifierGroupInput) {
    const modifiers = await this.prepare(input);
    const id = await prisma.$transaction(async (tx) => {
      const group = await ModifierRepo.createGroup(tx, this.groupFields(input));
      for (const [index, m] of modifiers.entries()) {
        await ModifierRepo.createModifier(tx, {
          ...this.modifierFields(m, index),
          costDelta: viewer.canViewCost ? m.costDelta : null,
          groupId: group.id,
        });
      }
      return group.id;
    });
    return this.get(viewer, id);
  }

  static async update(viewer: ModifierViewer, id: string, input: ModifierGroupInput) {
    const existing = await ModifierRepo.findById(id);
    if (!existing) throw new ApiError(404, NOT_FOUND);
    const modifiers = await this.prepare(input, existing);

    await prisma.$transaction(async (tx) => {
      await ModifierRepo.updateGroup(tx, id, this.groupFields(input));
      await ModifierRepo.archiveModifiersExcept(
        tx,
        id,
        modifiers.flatMap((m) => (m.id ? [m.id] : [])),
      );
      for (const [index, m] of modifiers.entries()) {
        const fields = this.modifierFields(m, index);
        if (m.id) {
          await ModifierRepo.updateModifier(tx, m.id, {
            ...fields,
            // Without cost visibility the cost stays whatever it was.
            ...(viewer.canViewCost ? { costDelta: m.costDelta } : {}),
            status: "ACTIVE",
          });
        } else {
          await ModifierRepo.createModifier(tx, {
            ...fields,
            costDelta: viewer.canViewCost ? m.costDelta : null,
            groupId: id,
          });
        }
      }
    });
    return this.get(viewer, id);
  }

  /** Archived groups stop being offered on every product, but stay linked so restoring brings them back. */
  static async setStatus(viewer: ModifierViewer, id: string, status: CatalogStatus) {
    if (!(await ModifierRepo.findById(id))) throw new ApiError(404, NOT_FOUND);
    await ModifierRepo.updateGroup(prisma, id, { status });
    return this.get(viewer, id);
  }

  /**
   * The groups a product will offer, checked before a product save: each must
   * exist, be listed once, and be active unless the product already had it.
   */
  static async assertAttachable(groupIds: string[], alreadyLinked: string[] = []) {
    if (new Set(groupIds).size !== groupIds.length) throw new ApiError(400, "List each modifier group once.");
    const groups = await ModifierRepo.findByIds(groupIds);
    for (const id of groupIds) {
      const group = groups.find((g) => g.id === id);
      if (!group) throw new ApiError(400, "One of those modifier groups doesn't exist.");
      if (group.status !== "ACTIVE" && !alreadyLinked.includes(id)) {
        throw new ApiError(400, `The ${group.name} modifier group is archived.`);
      }
    }
  }

  /** Checks the limits, the names, that ids belong to this group, and the add-on items and their quantities. */
  private static async prepare(input: ModifierGroupInput, existing?: ModifierGroupDetail) {
    if (input.minSelect > input.maxSelect) {
      throw new ApiError(400, "The minimum to choose can't be more than the maximum.");
    }
    if (input.minSelect > input.modifiers.length) {
      throw new ApiError(400, `Add at least ${input.minSelect} options, or lower the minimum.`);
    }

    const names = new Set<string>();
    for (const m of input.modifiers) {
      const key = m.name.trim().toLowerCase();
      if (names.has(key)) throw new ApiError(400, "Each option needs its own name.");
      names.add(key);
      if (m.id && !existing?.modifiers.some((e) => e.id === m.id)) {
        throw new ApiError(400, "That option doesn't belong to this group.");
      }
    }

    const variantIds = [...new Set(input.modifiers.flatMap((m) => (m.variantId ? [m.variantId] : [])))];
    const variants = await prisma.productVariant.findMany({
      where: { id: { in: variantIds } },
      select: { id: true, name: true, status: true, unit: { select: unitFields }, product: { select: { name: true } } },
    });

    return input.modifiers.map((m) => {
      let stockQuantity = ONE;
      if (m.variantId) {
        const variant = variants.find((v) => v.id === m.variantId);
        if (!variant) throw new ApiError(400, `${m.name.trim()}: that item doesn't exist.`);
        const before = existing?.modifiers.find((e) => e.id === m.id);
        if (variant.status !== "ACTIVE" && before?.variantId !== variant.id) {
          throw new ApiError(400, `${m.name.trim()}: ${variant.product.name} ${variant.name} is archived.`);
        }
        if (m.stockQuantity?.trim()) {
          stockQuantity = QuantityUtil.parse(m.stockQuantity, variant.unit, `${m.name.trim()}: quantity used`);
          if (stockQuantity.lte(0))
            throw new ApiError(400, `${m.name.trim()}: the quantity used must be more than zero.`);
        }
      }
      return { ...m, name: m.name.trim(), stockQuantity };
    });
  }

  private static groupFields(input: ModifierGroupInput) {
    return { name: input.name.trim(), minSelect: input.minSelect, maxSelect: input.maxSelect };
  }

  private static modifierFields(
    m: { name: string; priceDelta: number; variantId: string | null; stockQuantity: Prisma.Decimal },
    index: number,
  ) {
    return {
      name: m.name,
      priceDelta: m.priceDelta,
      variantId: m.variantId,
      stockQuantity: m.stockQuantity,
      sortOrder: index,
    };
  }

  private static toGroup(group: ModifierGroupDetail, viewer: ModifierViewer) {
    return {
      id: group.id,
      name: group.name,
      minSelect: group.minSelect,
      maxSelect: group.maxSelect,
      status: group.status,
      productCount: group._count.products,
      modifiers: group.modifiers
        .filter((m) => m.status === "ACTIVE")
        .map((m) => ({
          id: m.id,
          name: m.name,
          priceDelta: m.priceDelta,
          ...(viewer.canViewCost && { costDelta: m.costDelta }),
          item: m.variant
            ? {
                variantId: m.variant.id,
                label:
                  m.variant.name === "Regular" ? m.variant.product.name : `${m.variant.product.name} ${m.variant.name}`,
                unit: m.variant.unit.symbol,
                quantity: QuantityUtil.format(m.stockQuantity, m.variant.unit.precision),
              }
            : null,
        })),
    };
  }
}
