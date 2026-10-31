import UnitRepo from "../repositories/unit.repository";
import CategoryRepo from "../repositories/category.repository";
import ApiError from "../utils/api-error.util";
import type { Page } from "../utils/pagination.util";
import type { CatalogStatus, Category } from "../generated/prisma/client";

const CATEGORY_NOT_FOUND = "Category not found.";

type CategoryWithCount = Category & { _count: { products: number } };

/** Units of measure and product categories. */
export default class CatalogService {
  static async listUnits() {
    return UnitRepo.list();
  }

  static async listCategories(params: { status: CatalogStatus; search?: string } & Page) {
    const { items, total } = await CategoryRepo.listPaginated(params);
    return { items: items.map(this.toCategory), total, page: params.page, pageSize: params.pageSize };
  }

  static async createCategory(name: string) {
    await this.assertNameFree(name.trim());
    return this.toCategory(await CategoryRepo.create(name.trim()));
  }

  static async updateCategory(id: string, input: { name?: string; status?: CatalogStatus }) {
    const category = await CategoryRepo.findById(id);
    if (!category) throw new ApiError(404, CATEGORY_NOT_FOUND);

    const name = input.name?.trim();
    if (name !== undefined) await this.assertNameFree(name, id);

    const products = category._count.products;
    if (input.status === "ARCHIVED" && products > 0) {
      throw new ApiError(
        409,
        `${products} active ${products === 1 ? "product is" : "products are"} still in this category. Move or archive ${products === 1 ? "it" : "them"} first.`,
      );
    }

    return this.toCategory(await CategoryRepo.update(id, { name, status: input.status }));
  }

  private static async assertNameFree(name: string, exceptId?: string) {
    const existing = await CategoryRepo.findByName(name);
    if (existing && existing.id !== exceptId) throw new ApiError(409, `A category named "${existing.name}" already exists.`);
  }

  private static toCategory(category: CategoryWithCount) {
    return {
      id: category.id,
      name: category.name,
      status: category.status,
      productCount: category._count.products,
    };
  }
}
