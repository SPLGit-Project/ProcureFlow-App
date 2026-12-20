/** Read all mapping rows in a stable order; do not silently return a partial result. */
export async function readAllSupplierMappings<T>(
  readPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
  pageSize = 1000,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await readPage(from, from + pageSize - 1);
    if (error) throw error;
    if (!data) throw new Error('Supplier mapping read returned no data');
    rows.push(...data);
    if (data.length < pageSize) return rows;
  }
}
