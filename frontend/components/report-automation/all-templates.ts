// Loads EVERY page of a paginated template list (the API returns at most 100 rows per page), so nothing disappears because it is beyond the first page. There is no cap on the number of pages.

export interface TemplatePage<T> {
  items: T[];
  pagination: { page: number; pageSize: number; totalItems: number; totalPages: number };
}

/** The API's own maximum rows per request; the number of REQUESTS follows the server's totalPages. */
export const TEMPLATE_PAGE_SIZE = 100;

export async function fetchEveryPage<T extends { id: string }>(load: (page: number, pageSize: number) => Promise<TemplatePage<T>>): Promise<T[]> {
  const byId = new Map<string, T>(); // a row that moves between pages while we read (a sync running) is kept once
  for (let page = 1; ; page++) {
    const result = await load(page, TEMPLATE_PAGE_SIZE);
    for (const item of result.items) byId.set(item.id, item);
    if (result.items.length === 0 || page >= result.pagination.totalPages) return [...byId.values()];
  }
}
