/** What a page holds unless the caller asks otherwise, and the most it ever holds. */
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

/**
 * Every list endpoint reads one page from the database and answers
 * `{ items, total, page, pageSize }` — never every row.
 */
export type Page = { page: number; pageSize: number };

export default class PaginationUtil {
  static parsePage(raw: unknown): number {
    const page = Number(raw);
    return Number.isInteger(page) && page > 0 ? page : 1;
  }

  /** A positive whole number, capped at MAX_PAGE_SIZE; anything else gets the default. */
  static parsePageSize(raw: unknown): number {
    const size = Number(raw);
    return Number.isInteger(size) && size > 0 ? Math.min(size, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE;
  }

  /** Both, from a request's query string. */
  static parse(query: { page?: unknown; pageSize?: unknown }): Page {
    return { page: this.parsePage(query.page), pageSize: this.parsePageSize(query.pageSize) };
  }

  /** Rows to skip to reach the page. */
  static offset({ page, pageSize }: Page): number {
    return (page - 1) * pageSize;
  }

  static parseSearch(raw: unknown): string | undefined {
    const search = typeof raw === "string" ? raw.trim() : "";
    return search.length > 0 ? search : undefined;
  }

  /** "50%_off" → "50\%\_off": a search term matched literally inside a raw ILIKE pattern. */
  static escapeLike(term: string): string {
    return term.replace(/[\\%_]/g, (c) => `\\${c}`);
  }
}
