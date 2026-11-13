import { Request, Response } from "express";
import Joi from "joi";
import InventoryService, { InventoryViewer } from "../services/inventory.service";
import { INVENTORY_SORTS } from "../repositories/inventory.repository";
import PaginationUtil from "../utils/pagination.util";
import PermissionUtil from "../utils/permission.util";
import ApiError from "../utils/api-error.util";
import LocationService, { type LocationPurpose } from "../services/location.service";
import { locationIdSchema, locationViewerOf } from "./location.controller";
import LedgerService, { ADJUSTMENT_TYPES } from "../services/ledger.service";
import { LEDGER_SOURCES, type LedgerFilters } from "../repositories/ledger.repository";

// Precision against the unit is checked in the service, which knows the unit.
const quantity = Joi.string().trim().min(1).max(20);
const reason = Joi.string().trim().max(200);
export const REASON_CODES = ["DAMAGED", "MISSING", "EXPIRED", "CORRECTION", "FOUND", "OTHER"];
const reasonCode = Joi.string().valid(...REASON_CODES).allow(null).default(null);

function viewerOf(req: Request): InventoryViewer {
  const user = req.user!;
  return {
    id: user.id,
    isAdmin: user.role === "ADMIN",
    canViewCost: PermissionUtil.has(user.role, user.permissions, "COST_VIEW"),
  };
}

/**
 * The location a request is about: `?locationId=` for reads, `{ locationId }`
 * for writes, the default (or the person's own) location when left out.
 */
async function locationOf(req: Request, purpose: LocationPurpose) {
  const raw = purpose === "read" ? req.query.locationId : req.body?.locationId;
  const { value, error } = locationIdSchema.validate(raw);
  if (error) throw new ApiError(400, `"locationId" ${error.message.replace(/^"value" /, "")}`);
  return (await LocationService.resolve(locationViewerOf(req), value, purpose)).id;
}

const MOVEMENT_TYPES = [
  "INITIAL",
  "RESTOCK",
  "ADJUSTMENT",
  "COUNT",
  "WASTE",
  "SALE",
  "RETURN",
  "TRANSFER_OUT",
  "TRANSFER_IN",
  "RECEIPT",
  "PURCHASE_RETURN",
];

const ledgerSchema = Joi.object({
  // One type, or several separated by commas: "SALE,RETURN".
  type: Joi.array().items(Joi.string().valid(...MOVEMENT_TYPES)).single(),
  variantId: Joi.string().max(40),
  productId: Joi.string().max(40),
  locationId: locationIdSchema,
  userId: Joi.string().max(40),
  reasonCode: Joi.string().valid(...REASON_CODES),
  source: Joi.string().valid(...LEDGER_SOURCES),
  from: Joi.date().iso(),
  to: Joi.date().iso(),
});

/**
 * The ledger filters from the query string, limited to the locations this
 * person works at: the one asked for (checked), or every one they can see.
 */
async function ledgerFiltersOf(req: Request): Promise<LedgerFilters> {
  const q = req.query;
  const { value, error } = ledgerSchema.validate({
    type: typeof q.type === "string" ? q.type.split(",").filter(Boolean) : undefined,
    variantId: q.variantId,
    productId: q.productId,
    locationId: q.locationId,
    userId: q.userId,
    reasonCode: q.reasonCode,
    source: q.source,
    from: q.from,
    to: q.to,
  });
  if (error) throw new ApiError(400, error.message);

  const viewer = locationViewerOf(req);
  const { locationId, type, ...rest } = value;
  let scope: Pick<LedgerFilters, "locationId" | "locationIds">;
  if (locationId) scope = { locationId: (await LocationService.resolve(viewer, locationId, "read")).id };
  else {
    const ids = await LocationService.accessibleIds(viewer);
    scope = ids === "all" ? {} : { locationIds: ids };
  }
  return { ...rest, ...scope, types: type, search: PaginationUtil.parseSearch(q.search) };
}

export default class InventoryCtrl {
  /** The stock ledger across items and locations. */
  static async ledger(req: Request, res: Response) {
    try {
      const filters = await ledgerFiltersOf(req);
      return res.json({ message: await LedgerService.list(viewerOf(req), { ...filters, ...PaginationUtil.parse(req.query) }) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  /** Only the hand corrections (adjustments, counts, waste): Stock Adjustments' audit trail. */
  static async adjustments(req: Request, res: Response) {
    try {
      const filters = await ledgerFiltersOf(req);
      const types = filters.types?.filter((t) => ADJUSTMENT_TYPES.includes(t)) ?? ADJUSTMENT_TYPES;
      return res.json({
        message: await LedgerService.list(viewerOf(req), { ...filters, types, ...PaginationUtil.parse(req.query) }),
      });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async summary(req: Request, res: Response) {
    try {
      return res.json({ message: await InventoryService.summary(viewerOf(req), await locationOf(req, "read")) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async list(req: Request, res: Response) {
    const { filter = "all", categoryId, sort, dir } = req.query;

    const schema = Joi.object({
      filter: Joi.string().valid("all", "low", "out", "reorder"),
      categoryId: Joi.string(),
      sort: Joi.string()
        .valid(...INVENTORY_SORTS)
        .default("urgency"),
      dir: Joi.string().valid("asc", "desc").default("asc"),
    });

    const { value, error } = schema.validate({ filter, categoryId, sort, dir });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await InventoryService.list(viewerOf(req), {
        locationId: await locationOf(req, "read"),
        ...PaginationUtil.parse(req.query),
        search: PaginationUtil.parseSearch(req.query.search),
        categoryId: categoryId as string | undefined,
        filter: filter as any,
        sort: value.sort,
        dir: value.dir,
      });
      return res.json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async movements(req: Request, res: Response) {
    try {
      const page = PaginationUtil.parse(req.query);
      return res.json({ message: await InventoryService.movements(viewerOf(req), req.params.id, page) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async restock(req: Request, res: Response) {
    const schema = Joi.object({
      quantity: quantity.required(),
      // Centavos per unit, the same cap as a product's cost.
      unitCost: Joi.number().integer().min(0).max(10_000_000).allow(null),
      reason: reason.allow("", null),
    });

    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const movement = await InventoryService.restock(viewerOf(req), await locationOf(req, "stock"), req.params.id, {
        quantity: value.quantity,
        unitCost: value.unitCost ?? null,
        reason: value.reason || null,
      });
      return res.status(201).json({ message: movement });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async receive(req: Request, res: Response) {
    const schema = Joi.object({
      reference: Joi.string().trim().max(60).allow("", null),
      note: Joi.string().trim().max(200).allow("", null),
      lines: Joi.array()
        .items(
          Joi.object({
            variantId: Joi.string().required(),
            quantity: quantity.required(),
            unitCost: Joi.number().integer().min(0).max(10_000_000).allow(null),
          }),
        )
        .min(1)
        .max(200)
        .required(),
    });

    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await InventoryService.receive(viewerOf(req), await locationOf(req, "stock"), {
        reference: value.reference || null,
        note: value.note || null,
        lines: value.lines.map((l: any) => ({ ...l, unitCost: l.unitCost ?? null })),
      });
      return res.status(201).json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async count(req: Request, res: Response) {
    const schema = Joi.object({
      reason: reason.min(1).required(),
      reasonCode,
      lines: Joi.array()
        .items(Joi.object({ variantId: Joi.string().required(), countedQty: quantity.required() }))
        .min(1)
        .max(500)
        .required(),
    });

    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.status(201).json({ message: await InventoryService.count(viewerOf(req), await locationOf(req, "stock"), value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async adjust(req: Request, res: Response) {
    const schema = Joi.object({
      type: Joi.string().valid("ADJUSTMENT", "WASTE", "COUNT").required(),
      quantity: quantity.when("type", { is: "COUNT", then: Joi.forbidden(), otherwise: Joi.required() }),
      countedQty: quantity.when("type", { is: "COUNT", then: Joi.required(), otherwise: Joi.forbidden() }),
      // Every manual change says why; it's what the history is for.
      reason: reason.min(1).required(),
      reasonCode,
      override: Joi.boolean().default(false),
    });

    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const locationId = await locationOf(req, "stock");
      return res.status(201).json({ message: await InventoryService.adjust(viewerOf(req), locationId, req.params.id, value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
