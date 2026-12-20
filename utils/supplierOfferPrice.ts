import type { Item, SupplierProductMap, SupplierStockSnapshot } from '../types.ts';
import { resolveStockPool } from './stockOffers.ts';

/** Null means the selected offer has no trustworthy price; zero is a valid price. */
export function getKnownSupplierOfferPrice(item: Item, supplierId: string,
  suppliers: Array<{ id: string; name: string }>, mappings: SupplierProductMap[], snapshots: SupplierStockSnapshot[]): number | null {
  return getKnownPoolPrice(resolveStockPool(item.id, supplierId, suppliers, mappings, snapshots, item));
}

export function getKnownPoolPrice(pool: ReturnType<typeof resolveStockPool>): number | null {
  if (!pool.mapping || !pool.snapshot || pool.hasConflict || pool.hasPriceConflict) return null;
  const raw = pool.snapshot.sellPrice ?? pool.snapshot.unitPrice;
  if (raw == null) return null;
  const price = Number(raw);
  return Number.isFinite(price) && price >= 0 ? price : null;
}
