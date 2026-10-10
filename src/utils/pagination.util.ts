export default class PaginationUtil {
  static parsePage(raw: unknown): number {
    const page = Number(raw);
    return Number.isInteger(page) && page > 0 ? page : 1;
  }

  static parseSearch(raw: unknown): string | undefined {
    const search = typeof raw === "string" ? raw.trim() : "";
    return search.length > 0 ? search : undefined;
  }
}
