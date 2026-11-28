import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { DATABASE_URL } from "../config";
import TenantContext from "./tenant-context";

const adapter = new PrismaPg({ connectionString: DATABASE_URL });

const base = new PrismaClient({ adapter });

/**
 * The models whose rows belong to one business: they have a `businessId`, and
 * inside a business (see TenantContext) every query on them is limited to it.
 * Business, User, Membership and the auth tables are not: code reaches them
 * with its own filters.
 */
export const BUSINESS_OWNED = new Set<string>([
  "Unit",
  "Category",
  "Product",
  "ProductVariant",
  "ModifierGroup",
  "Modifier",
  "ProductModifierGroup",
  "StockLocation",
  "StockLevel",
  "StockMovement",
  "StockTransfer",
  "StockTransferItem",
  "PurchaseOrder",
  "PurchaseOrderItem",
  "GoodsReceipt",
  "GoodsReceiptItem",
  "SupplierInvoice",
  "SupplierInvoiceItem",
  "SupplierPayment",
  "SupplierPaymentAllocation",
  "PurchaseReturn",
  "PurchaseReturnItem",
  "Sale",
  "SaleItem",
  "SaleItemModifier",
  "Payment",
  "Refund",
  "RefundItem",
  "Supplier",
  "Customer",
  "Notification",
  "NotificationRead",
  "File",
  "StoreProfile",
]);

// Which model each relation field points at, for filling in nested creates.
type RuntimeField = { name: string; kind: string; type: string };
const runtimeModels = (
  base as unknown as { _runtimeDataModel?: { models: Record<string, { fields: RuntimeField[] }> } }
)._runtimeDataModel?.models;
if (!runtimeModels) throw new Error("Prisma's runtime data model is missing: utils/prisma.ts needs updating.");
const RELATIONS: Record<string, Record<string, string>> = {};
for (const [model, { fields }] of Object.entries(runtimeModels)) {
  RELATIONS[model] = Object.fromEntries(fields.filter((f) => f.kind === "object").map((f) => [f.name, f.type]));
}
for (const model of BUSINESS_OWNED) {
  if (!runtimeModels[model]?.fields.some((f) => f.name === "businessId")) {
    throw new Error(`${model} is listed as business-owned but has no businessId.`);
  }
}

const WHERE_OPERATIONS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "delete",
  "deleteMany",
  "upsert",
]);

type Data = Record<string, unknown>;
const list = (value: unknown): Data[] =>
  (Array.isArray(value) ? value : [value]).filter((v): v is Data => !!v && typeof v === "object");

/** Gives a row being created its business, refusing one that names another. */
function own(data: Data, model: string, businessId: string) {
  if (data.businessId !== undefined && data.businessId !== businessId) {
    throw new Error(`Refused to write a ${model} into another business.`);
  }
  data.businessId = businessId;
}

/** Fills in the business on every business-owned row created inside `data` (nested writes). */
function fillNested(model: string, data: Data, businessId: string) {
  const relations = RELATIONS[model] ?? {};
  for (const [field, value] of Object.entries(data)) {
    const target = relations[field];
    if (!target || !value || typeof value !== "object") continue;
    const owned = BUSINESS_OWNED.has(target);
    const write = value as Data;
    const created = (rows: unknown) => {
      for (const row of list(rows)) {
        if (owned) own(row, target, businessId);
        fillNested(target, row, businessId);
      }
    };
    created(write.create);
    if (write.createMany && typeof write.createMany === "object") {
      for (const row of list((write.createMany as Data).data)) if (owned) own(row, target, businessId);
    }
    for (const c of list(write.connectOrCreate)) created(c.create);
    for (const u of list(write.upsert)) {
      created(u.create);
      if (u.update && typeof u.update === "object") fillNested(target, u.update as Data, businessId);
    }
    for (const u of list(write.update)) {
      const nested = (u.data ?? u) as Data;
      if (nested && typeof nested === "object") fillNested(target, nested, businessId);
    }
  }
}

/** The same query, limited to `businessId`: filters narrowed, created rows given the business. */
function scope(model: string, operation: string, args: Data | undefined, businessId: string): Data {
  const scoped: Data = { ...(args ?? {}) };
  if (WHERE_OPERATIONS.has(operation)) {
    scoped.where = { ...((scoped.where as Data | undefined) ?? {}), businessId };
  }
  switch (operation) {
    case "create":
      own((scoped.data ??= {}) as Data, model, businessId);
      fillNested(model, scoped.data as Data, businessId);
      break;
    case "createMany":
    case "createManyAndReturn":
      for (const row of list(scoped.data)) own(row, model, businessId);
      break;
    case "upsert":
      own((scoped.create ??= {}) as Data, model, businessId);
      fillNested(model, scoped.create as Data, businessId);
      if (scoped.update) fillNested(model, scoped.update as Data, businessId);
      break;
    case "update":
    case "updateMany":
    case "updateManyAndReturn":
      if (scoped.data) {
        const data = scoped.data as Data;
        if (data.businessId !== undefined && data.businessId !== businessId) {
          throw new Error(`Refused to move a ${model} into another business.`);
        }
        fillNested(model, data, businessId);
      }
      break;
  }
  return scoped;
}

/** The text of a raw query, whichever way it was written. */
function sqlText(args: unknown): string {
  if (typeof args === "string") return args;
  if (Array.isArray(args)) {
    const first = args[0];
    if (typeof first === "string") return first;
    if (Array.isArray(first)) return first.join("?");
    return sqlText(first);
  }
  if (args && typeof args === "object") {
    const sql = args as { sql?: string; strings?: string[] };
    if (typeof sql.sql === "string") return sql.sql;
    if (Array.isArray(sql.strings)) return sql.strings.join("?");
  }
  return "";
}

/** Inside a business, raw SQL can't be limited for it: it has to filter by business itself. */
function checkRaw(operation: string, args: unknown) {
  const { scoped, businessId } = TenantContext.current();
  if (scoped && businessId && !sqlText(args).includes(`"businessId"`)) {
    throw new Error(`${operation} inside a business must filter by "businessId".`);
  }
}

const prisma = base.$extends({
  name: "business-scope",
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        if (!model || !BUSINESS_OWNED.has(model)) return query(args);
        const { scoped, businessId } = TenantContext.current();
        if (!businessId) {
          // A request that hasn't entered a business can't touch any business's rows.
          if (scoped) throw new Error(`${model}.${operation} needs a business, and this request has none.`);
          return query(args);
        }
        return query(scope(model, operation, args as Data, businessId) as typeof args);
      },
    },
    async $queryRaw({ args, query }) {
      checkRaw("$queryRaw", args);
      return query(args);
    },
    async $executeRaw({ args, query }) {
      checkRaw("$executeRaw", args);
      return query(args);
    },
    async $queryRawUnsafe({ args, query }) {
      checkRaw("$queryRawUnsafe", args);
      return query(args);
    },
    async $executeRawUnsafe({ args, query }) {
      checkRaw("$executeRawUnsafe", args);
      return query(args);
    },
  },
  // The extension only narrows queries, so the client's types stay those of PrismaClient.
}) as unknown as PrismaClient;

export default prisma;
