import PurchaseReportRepo, {
  type PurchaseScope,
  type PurchaseWindow,
} from "../repositories/purchase-report.repository";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import { itemLabel } from "../utils/purchasing.util";
import { startOfToday } from "./supplier-invoice.service";
import { STORE_TIMEZONE } from "../config";
import { Prisma } from "../generated/prisma/client";

/** Money needs COST_VIEW; what's invoiced, paid and owed needs SUPPLIER_PAYMENTS. */
export type PurchaseReportViewer = { canViewCost: boolean; canPay: boolean };

const qty = (v: Prisma.Decimal | null, precision: number) => QuantityUtil.format(v ?? new Prisma.Decimal(0), precision);

/** "2026-03" for the month a moment falls in, in store time. */
const monthOf = (d: Date) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: STORE_TIMEZONE, year: "numeric", month: "2-digit" })
    .format(d)
    .slice(0, 7);

/** Every month from `from`'s to `to`'s (exclusive end), so the chart has no gaps. */
function monthsBetween(w: PurchaseWindow) {
  const months: string[] = [];
  let [year, month] = monthOf(w.from).split("-").map(Number);
  const last = monthOf(new Date(w.to.getTime() - 1));
  for (let guard = 0; guard < 36; guard++) {
    const key = `${year}-${String(month).padStart(2, "0")}`;
    months.push(key);
    if (key === last) break;
    month = month === 12 ? 1 : month + 1;
    if (month === 1) year++;
  }
  return months;
}

/**
 * Purchasing reports for the Purchase Reports page: each answers with `rows`
 * and `totals`, the shape the shared export reads. Consolidated figures (P&L,
 * cash flow) are Business Reports' job.
 */
export default class PurchaseReportService {
  /** What was ordered, accepted, sent back, invoiced and paid in the period. */
  static async summary(viewer: PurchaseReportViewer, s: PurchaseScope, w: PurchaseWindow) {
    const t = await PurchaseReportRepo.summary(s, w);
    const metrics = [
      { key: "ordered", label: "Ordered", ...t.ordered },
      { key: "received", label: "Received (accepted)", ...t.received },
      { key: "returned", label: "Returned to suppliers", ...t.returned },
      ...(viewer.canPay
        ? [
            { key: "invoiced", label: "Invoiced", ...t.invoiced },
            { key: "paid", label: "Paid", ...t.paid },
          ]
        : []),
    ];
    const rows = metrics.map(({ value, ...m }) => ({ ...m, ...(viewer.canViewCost && { value }) }));
    return {
      rows,
      totals: Object.fromEntries(metrics.map((m) => [m.key, viewer.canViewCost ? m.value : m.count])),
    };
  }

  static async bySupplier(viewer: PurchaseReportViewer, s: PurchaseScope, w: PurchaseWindow) {
    const rows = await PurchaseReportRepo.bySupplier(s, w);
    return {
      rows: rows.map(({ ordered, received, returned, ...r }) => ({
        ...r,
        ...(viewer.canViewCost && { ordered, received, returned }),
      })),
      totals: {
        suppliers: rows.length,
        orders: rows.reduce((sum, r) => sum + r.orders, 0),
        receipts: rows.reduce((sum, r) => sum + r.receipts, 0),
        ...(viewer.canViewCost && {
          ordered: rows.reduce((sum, r) => sum + r.ordered, 0),
          received: rows.reduce((sum, r) => sum + r.received, 0),
          returned: rows.reduce((sum, r) => sum + r.returned, 0),
        }),
      },
    };
  }

  /** Per item: ordered and accepted quantities, their value, and the average unit cost paid (accepted value ÷ costed quantity). */
  static async byProduct(viewer: PurchaseReportViewer, s: PurchaseScope, w: PurchaseWindow) {
    const rows = await PurchaseReportRepo.byProduct(s, w);
    const shaped = rows.map((r) => {
      const receivedValue = Number(r.receivedValue ?? 0);
      const costed = r.costedQty?.toNumber() ?? 0;
      return {
        variantId: r.variantId,
        item: itemLabel({ name: r.variant, product: { name: r.product } }),
        unit: r.unit,
        ordered: qty(r.orderedQty, r.precision),
        received: qty(r.receivedQty, r.precision),
        ...(viewer.canViewCost && {
          orderedValue: Number(r.orderedValue ?? 0),
          receivedValue,
          averageUnitCost: costed > 0 ? Math.round(receivedValue / costed) : null,
        }),
      };
    });
    return {
      rows: shaped,
      totals: {
        items: rows.length,
        ...(viewer.canViewCost && {
          orderedValue: rows.reduce((sum, r) => sum + Number(r.orderedValue ?? 0), 0),
          receivedValue: rows.reduce((sum, r) => sum + Number(r.receivedValue ?? 0), 0),
        }),
      },
    };
  }

  /** What's owed to each supplier today, by how late it is. */
  static async balances(viewer: PurchaseReportViewer, s: PurchaseScope) {
    if (!viewer.canPay) throw new ApiError(403, "Supplier balances need permission for supplier payments.");
    const rows = (await PurchaseReportRepo.balances(s, startOfToday())).map((r) => {
      const owed = r.current + r.d1to30 + r.d31to60 + r.d61to90 + r.over90;
      return { ...r, owed, net: owed - r.unappliedCredit };
    });
    const sum = (key: "current" | "d1to30" | "d31to60" | "d61to90" | "over90" | "owed" | "unappliedCredit" | "net") =>
      rows.reduce((total, r) => total + r[key], 0);
    return {
      rows,
      totals: {
        suppliers: rows.length,
        current: sum("current"),
        d1to30: sum("d1to30"),
        d31to60: sum("d31to60"),
        d61to90: sum("d61to90"),
        over90: sum("over90"),
        owed: sum("owed"),
        unappliedCredit: sum("unappliedCredit"),
        net: sum("net"),
      },
    };
  }

  static async returns(viewer: PurchaseReportViewer, s: PurchaseScope, w: PurchaseWindow) {
    const rows = await PurchaseReportRepo.returns(s, w);
    return {
      rows: rows.map(({ value, ...r }) => ({ ...r, ...(viewer.canViewCost && { value }) })),
      totals: {
        returns: rows.reduce((sum, r) => sum + r.returns, 0),
        lines: rows.reduce((sum, r) => sum + r.lines, 0),
        ...(viewer.canViewCost && { value: rows.reduce((sum, r) => sum + r.value, 0) }),
      },
    };
  }

  /** Month by month: what was ordered and accepted (values with COST_VIEW, else how many). */
  static async trend(viewer: PurchaseReportViewer, s: PurchaseScope, w: PurchaseWindow) {
    const { ordered, received } = await PurchaseReportRepo.trend(s, w);
    const rows = monthsBetween(w).map((month) => {
      const o = ordered.get(month) ?? { value: 0, count: 0 };
      const r = received.get(month) ?? { value: 0, count: 0 };
      return {
        month,
        orders: o.count,
        receipts: r.count,
        ...(viewer.canViewCost && { ordered: o.value, received: r.value }),
      };
    });
    return {
      rows,
      totals: {
        orders: rows.reduce((sum, r) => sum + r.orders, 0),
        receipts: rows.reduce((sum, r) => sum + r.receipts, 0),
        ...(viewer.canViewCost && {
          ordered: [...ordered.values()].reduce((sum, m) => sum + m.value, 0),
          received: [...received.values()].reduce((sum, m) => sum + m.value, 0),
        }),
      },
    };
  }
}
