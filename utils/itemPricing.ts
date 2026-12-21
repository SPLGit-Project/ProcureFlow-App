import type { Item, ItemPriceOption } from '../types.ts';

const toSafeNumber = (value: unknown, fallback = 0): number => {
    const parsed = Number(value);
    if (Number.isNaN(parsed)) return fallback;
    return Math.max(0, parsed);
};

const toSafeLabel = (value: unknown, fallback: string): string => {
    const text = String(value || '').trim();
    return text || fallback;
};

const toSafeId = (value: unknown, fallback: string): string => {
    const text = String(value || '').trim();
    return text || fallback;
};

export const normalizeItemPriceOptions = (item?: Partial<Item> | null): ItemPriceOption[] => {
    const specs = (item?.specs && typeof item.specs === 'object') ? item.specs : {};
    const rawOptions = Array.isArray(item?.priceOptions)
        ? item?.priceOptions
        : Array.isArray((specs as Record<string, unknown>)?.priceOptions)
            ? ((specs as Record<string, unknown>).priceOptions as ItemPriceOption[])
            : Array.isArray((specs as Record<string, unknown>)?.price_options)
                ? ((specs as Record<string, unknown>).price_options as ItemPriceOption[])
                : [];

    const mapped = rawOptions
        .map((opt, index) => ({
            id: toSafeId(opt?.id, `opt-${index + 1}`),
            label: toSafeLabel(opt?.label, `Option ${index + 1}`),
            price: toSafeNumber(opt?.price, 0),
            isDefault: Boolean(opt?.isDefault),
            activeFlag: opt?.activeFlag !== false,
            provenance: (['generated', 'explicit', 'legacy_unverified'] as const).includes(opt?.provenance as any)
                ? opt.provenance
                : opt?.id === 'standard' && opt?.label === 'Standard' ? 'legacy_unverified' as const : 'explicit' as const,
        }))
        .filter(opt => opt.activeFlag !== false);

    if (mapped.length === 0) {
        return [{
            id: 'standard',
            label: 'Standard',
            price: toSafeNumber(item?.unitPrice, 0),
            isDefault: true,
            activeFlag: true,
            provenance: 'generated'
        }];
    }

    const hasDefault = mapped.some(opt => opt.isDefault);
    return mapped.map((opt, index) => ({
        ...opt,
        isDefault: hasDefault ? opt.isDefault : index === 0
    }));
};

export const getDefaultItemPriceOption = (item?: Partial<Item> | null): ItemPriceOption => {
    const options = normalizeItemPriceOptions(item);
    return options.find(opt => opt.isDefault) || options[0];
};

export const buildItemSpecsWithPriceOptions = (item: Partial<Item>): Item['specs'] => {
    const nextSpecs = {
        ...(item.specs && typeof item.specs === 'object' ? item.specs : {})
    } as Record<string, unknown>;

    nextSpecs.priceOptions = normalizeItemPriceOptions(item);
    return nextSpecs as Item['specs'];
};


// Item price options are stored against the catalogue item, not each supplier.
// Keep extra options with the item's default supplier until they have an
// explicit supplier identity. The current supplier offer is always the default.
export function getSupplierItemPriceOptions(
    item: Item,
    supplierIds: ReadonlySet<string>,
    supplierPrice: number,
    priceKnown = supplierPrice > 0,
): ItemPriceOption[] {
    const current: ItemPriceOption = {
        id: 'supplier-current',
        label: priceKnown ? 'Current supplier price' : 'Supplier price unavailable',
        price: supplierPrice,
        isDefault: true,
        activeFlag: true,
    };
    if (item.supplierId && !supplierIds.has(item.supplierId)) return [current];

    const specs = item.specs || {};
    const stored = Array.isArray(item.priceOptions) ? item.priceOptions
        : Array.isArray(specs.priceOptions) ? specs.priceOptions
        : Array.isArray(specs.price_options) ? specs.price_options as ItemPriceOption[]
        : [];
    const extras = normalizeItemPriceOptions(item)
        .filter(option => option.id !== current.id && stored.length > 0 &&
            option.provenance !== 'generated')
        .map(option => ({
            ...option,
            label: option.provenance === 'legacy_unverified'
                ? `Legacy price needs review: ${option.label}`
                : item.supplierId
                ? `Additional app price: ${option.label}`
                : `Additional app price, supplier unspecified: ${option.label}`,
            isDefault: false,
        }));
    return [current, ...extras];
}
