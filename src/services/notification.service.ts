import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import Realtime from "../utils/realtime.util";
import NotificationRepo, { type NotificationViewer } from "../repositories/notification.repository";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import logger from "../utils/logger";
import type { Page } from "../utils/pagination.util";
import type { NotificationCategory, Prisma } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

const peso = (centavos: number) =>
  `₱${(centavos / 100).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * The bell's notifications: written when something happens, read per person.
 * The `on…` methods are called by the code that did the thing; a notification
 * that can't be written is logged and never fails what caused it (except stock
 * alerts, which share the stock change's transaction).
 */
export default class NotificationService {
  static async list(viewer: NotificationViewer, params: { category?: NotificationCategory; unread: boolean } & Page) {
    const [{ items, total }, unreadCount] = await Promise.all([
      NotificationRepo.list(viewer, params),
      NotificationRepo.unreadCount(viewer),
    ]);
    return {
      items: items.map((n) => ({
        id: n.id,
        category: n.category,
        type: n.type,
        title: n.title,
        body: n.body,
        entity: n.entityType && n.entityId ? { type: n.entityType, id: n.entityId } : null,
        createdAt: n.createdAt,
        read: n.reads.length > 0,
      })),
      total,
      unreadCount,
      page: params.page,
      pageSize: params.pageSize,
    };
  }

  static async markRead(viewer: NotificationViewer, id: string) {
    if (!(await NotificationRepo.isVisible(viewer, id))) throw new ApiError(404, "Notification not found.");
    await NotificationRepo.markRead(viewer.id, id);
    return { unreadCount: await NotificationRepo.unreadCount(viewer) };
  }

  static async markAllRead(viewer: NotificationViewer) {
    const marked = await NotificationRepo.markAllRead(viewer);
    return { marked, unreadCount: 0 };
  }

  /**
   * After a stock movement, in its transaction: tells everyone who sees stock
   * when an item just ran out, or just reached its low-stock threshold. Only on
   * the crossing, so an item that stays low doesn't keep notifying.
   */
  static async onStockChange(
    db: Db,
    change: { variantId: string; locationId: string; before: Prisma.Decimal; after: Prisma.Decimal; actorId: string },
  ) {
    const { before, after } = change;
    if (after.gte(before)) return; // Only stock going down can cross a line.

    const variant = await db.productVariant.findUnique({
      where: { id: change.variantId },
      select: {
        name: true,
        trackStock: true,
        lowStockThreshold: true,
        product: { select: { name: true } },
        unit: { select: { symbol: true, precision: true } },
      },
    });
    if (!variant?.trackStock) return;

    const ranOut = before.gt(0) && after.lte(0);
    const threshold = variant.lowStockThreshold;
    const wentLow = !ranOut && threshold !== null && before.gt(threshold) && after.lte(threshold) && after.gt(0);
    if (!ranOut && !wentLow) return;

    const location = await db.stockLocation.findUnique({ where: { id: change.locationId }, select: { name: true } });
    const label = variant.name === "Regular" ? variant.product.name : `${variant.product.name} ${variant.name}`;
    const left = `${QuantityUtil.format(after, variant.unit.precision)} ${variant.unit.symbol}`;

    await NotificationRepo.create(db, {
      category: "STOCK",
      type: ranOut ? "OUT_OF_STOCK" : "LOW_STOCK",
      title: ranOut ? `${label} is out of stock` : `${label} is running low`,
      body: ranOut ? `None left at ${location?.name ?? "the store"}.` : `${left} left at ${location?.name ?? "the store"}.`,
      entityType: "VARIANT",
      entityId: change.variantId,
      permission: "INVENTORY_VIEW",
      actorId: change.actorId,
    });
  }

  static async onSaleRefunded(sale: { id: string; receiptNo: number }, amount: number, reason: string, actorId: string) {
    await this.safely({
      category: "SALES",
      type: "SALE_REFUNDED",
      title: `Receipt #${sale.receiptNo} refunded ${peso(amount)}`,
      body: reason,
      entityType: "SALE",
      entityId: sale.id,
      actorId,
    });
  }

  static async onSaleVoided(sale: { id: string; receiptNo: number; total: number }, reason: string, actorId: string) {
    await this.safely({
      category: "SALES",
      type: "SALE_VOIDED",
      title: `Receipt #${sale.receiptNo} voided (${peso(sale.total)})`,
      body: reason,
      entityType: "SALE",
      entityId: sale.id,
      actorId,
    });
  }

  static async onEmployeeJoined(user: { id: string; name: string; email: string }) {
    await this.safely({
      category: "SYSTEM",
      type: "EMPLOYEE_JOINED",
      title: `${user.name} joined`,
      body: `${user.email} accepted their invite and can sign in now.`,
      entityType: "USER",
      entityId: user.id,
      actorId: user.id,
    });
  }

  static async onStoreSetupChanged(changes: string[], actorId: string) {
    if (changes.length === 0) return;
    await this.safely({
      category: "SYSTEM",
      type: "STORE_SETUP_CHANGED",
      title: "Store setup changed",
      body: changes.join(" "),
      entityType: "SETTINGS",
      actorId,
    });
  }

  /** Admin-only notifications that must never fail what caused them. */
  private static async safely(data: Prisma.NotificationUncheckedCreateInput) {
    try {
      await NotificationRepo.create(prisma, data);
      // The business's open apps refetch their bell; what each person sees is up to the API.
      const { businessId } = TenantContext.current();
      if (businessId) Realtime.toBusiness(businessId, "notifications:changed", { category: data.category });
    } catch (error) {
      logger.error(`[notification] couldn't write ${data.type}: ${(error as Error).message}`);
    }
  }
}
