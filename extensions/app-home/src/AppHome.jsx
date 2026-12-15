import {render} from 'preact';
import {useState, useEffect, useMemo, useCallback, useRef} from 'preact/hooks';

const API_VERSION = '2026-10';
const VARIANTS_PER_PRODUCT = 15;
const PRODUCTS_PAGE_SIZE_FAST = 40;
const PRODUCTS_PAGE_SIZE_CONTEXTUAL = 18;
const MAX_PRODUCT_PAGES = 25;
const CACHE_KEY = 'stock_status_products_v2';

const AUD_FORMATTER = new Intl.NumberFormat('en-AU', {
  style: 'currency',
  currency: 'AUD',
});

const GRID_COLS =
  '44px minmax(150px, 1.15fr) minmax(130px, 1fr) minmax(260px, 2.35fr) 92px 136px';

const SHOP_CURRENCY_QUERY = `
  query StockStatusShopCurrency {
    shop {
      currencyCode
    }
  }
`;

const PRODUCTS_QUERY_FAST = `
  query StockStatusProductsFast($first: Int!, $after: String) {
    products(first: $first, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        legacyResourceId
        title
        status
        featuredMedia {
          preview {
            image {
              url
            }
          }
        }
        variants(first: ${VARIANTS_PER_PRODUCT}) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            title
            price
            inventoryQuantity
          }
        }
      }
    }
  }
`;

const PRODUCTS_QUERY_AU = `
  query StockStatusProductsAU($first: Int!, $after: String) {
    products(first: $first, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        legacyResourceId
        title
        status
        featuredMedia {
          preview {
            image {
              url
            }
          }
        }
        variants(first: ${VARIANTS_PER_PRODUCT}) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            title
            price
            inventoryQuantity
            contextualPricing(context: {country: AU}) {
              price {
                amount
              }
            }
          }
        }
      }
    }
  }
`;

const EXTRA_VARIANTS_QUERY_FAST = `
  query ExtraVariantsFast($id: ID!, $after: String!) {
    product(id: $id) {
      variants(first: 50, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          title
          price
          inventoryQuantity
        }
      }
    }
  }
`;

const EXTRA_VARIANTS_QUERY_AU = `
  query ExtraVariantsAU($id: ID!, $after: String!) {
    product(id: $id) {
      variants(first: 50, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          title
          price
          inventoryQuantity
          contextualPricing(context: {country: AU}) {
            price {
              amount
            }
          }
        }
      }
    }
  }
`;

/**
 * @typedef {{ size: string, quantity: number, price: number }} SizeStock
 * @typedef {{
 *   id: string,
 *   legacyId: string,
 *   title: string,
 *   family: string,
 *   variant: string,
 *   status: string,
 *   imageUrl: string | null,
 *   sizes: SizeStock[],
 *   totalQuantity: number,
 *   stockValue: number,
 * }} ProductStockItem
 * @typedef {'family' | 'variant' | 'totalQuantity' | 'stockValue'} SortKey
 */

/**
 * Split Shopify product title into Family and Variant (e.g. "Backless Mini Dress - Vintage White").
 * @param {string} title
 * @returns {{ family: string, variant: string }}
 */
function splitTitle(title) {
  const idx = title.indexOf(' - ');
  if (idx !== -1) {
    return {
      family: title.slice(0, idx).trim(),
      variant: title.slice(idx + 3).trim(),
    };
  }
  return {family: title.trim(), variant: ''};
}

/**
 * @param {any} rawVariant
 * @param {boolean} useContextualAU
 * @returns {SizeStock}
 */
function parseVariant(rawVariant, useContextualAU) {
  const rawPrice = useContextualAU
    ? rawVariant?.contextualPricing?.price?.amount ?? rawVariant?.price
    : rawVariant?.price;
  const price = Number(rawPrice) || 0;
  const quantity = Number(rawVariant?.inventoryQuantity) || 0;
  const rawTitle = rawVariant?.title ?? '';
  const size = rawTitle === 'Default Title' ? 'One Size' : rawTitle;
  return {size, quantity, price};
}

/**
 * @param {string} query
 * @param {Record<string, unknown>} [variables]
 */
async function runGraphQL(query, variables) {
  const res = await shopify.query(query, {variables, version: API_VERSION});
  if (res.errors && res.errors.length > 0) {
    throw new Error(res.errors.map((e) => e.message).join('; '));
  }
  return /** @type {any} */ (res.data);
}

/**
 * @param {any} productNode
 * @param {boolean} useContextualAU
 * @returns {Promise<ProductStockItem>}
 */
async function buildProductItem(productNode, useContextualAU) {
  const variantNodes = [...(productNode?.variants?.nodes ?? [])];
  let vHasNext = Boolean(productNode?.variants?.pageInfo?.hasNextPage);
  let vCursor = productNode?.variants?.pageInfo?.endCursor ?? null;

  while (vHasNext && vCursor) {
    const extra = await runGraphQL(
      useContextualAU ? EXTRA_VARIANTS_QUERY_AU : EXTRA_VARIANTS_QUERY_FAST,
      {id: productNode.id, after: vCursor},
    );
    const conn = extra?.product?.variants;
    if (conn?.nodes?.length) {
      variantNodes.push(...conn.nodes);
    }
    vHasNext = Boolean(conn?.pageInfo?.hasNextPage);
    vCursor = conn?.pageInfo?.endCursor ?? null;
  }

  const sizes = variantNodes.map((v) => parseVariant(v, useContextualAU));
  let totalQuantity = 0;
  let stockValue = 0;
  for (const s of sizes) {
    const countable = Math.max(0, s.quantity);
    totalQuantity += countable;
    stockValue += countable * s.price;
  }

  const title = productNode?.title ?? 'Untitled';
  const {family, variant} = splitTitle(title);

  return {
    id: productNode.id,
    legacyId: String(productNode.legacyResourceId ?? ''),
    title,
    family,
    variant,
    status: productNode?.status ?? 'ACTIVE',
    imageUrl: productNode?.featuredMedia?.preview?.image?.url ?? null,
    sizes,
    totalQuantity,
    stockValue,
  };
}

export default async () => {
  render(<StockDashboard />, document.body);
};

function StockDashboard() {
  const [items, setItems] = useState(/** @type {ProductStockItem[]} */ ([]));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [groupByFamily, setGroupByFamily] = useState(true);
  const [collapsed, setCollapsed] = useState(() => /** @type {Set<string>} */ (new Set()));
  const [sortKey, setSortKey] = useState(/** @type {SortKey} */ ('stockValue'));
  const [sortDesc, setSortDesc] = useState(true);
  const fetchIdRef = useRef(0);

  const fetchProducts = useCallback(async (/** @type {boolean} */ skipCache) => {
    const currentFetchId = ++fetchIdRef.current;
    setLoading(true);
    setError(null);
    shopify.loading(true);

    if (!skipCache) {
      try {
        const cached = /** @type {any} */ (await shopify.storage.get(CACHE_KEY));
        if (
          currentFetchId === fetchIdRef.current &&
          cached &&
          Array.isArray(cached.items) &&
          cached.items.length > 0
        ) {
          setItems(cached.items);
        }
      } catch (_) {
        // Ignore cache errors
      }
    }

    try {
      const shopData = await runGraphQL(SHOP_CURRENCY_QUERY);
      const useContextualAU = shopData?.shop?.currencyCode !== 'AUD';
      const query = useContextualAU ? PRODUCTS_QUERY_AU : PRODUCTS_QUERY_FAST;
      const pageSize = useContextualAU ? PRODUCTS_PAGE_SIZE_CONTEXTUAL : PRODUCTS_PAGE_SIZE_FAST;

      /** @type {ProductStockItem[]} */
      const collected = [];
      /** @type {string | null} */
      let cursor = null;
      let hasNext = true;
      let pageNum = 0;

      while (hasNext && pageNum < MAX_PRODUCT_PAGES) {
        pageNum += 1;
        const data = await runGraphQL(query, {first: pageSize, after: cursor});
        if (currentFetchId !== fetchIdRef.current) return;

        const conn = data?.products;
        const nodes = conn?.nodes ?? [];
        const batch = await Promise.all(
          nodes.map((/** @type {any} */ node) => buildProductItem(node, useContextualAU)),
        );
        if (currentFetchId !== fetchIdRef.current) return;

        collected.push(...batch);
        // Stream results immediately on first load (when no cache was shown yet)
        if (skipCache || pageNum === 1) {
          setItems((prev) => (prev.length === 0 ? [...collected] : prev));
        }

        hasNext = Boolean(conn?.pageInfo?.hasNextPage);
        cursor = conn?.pageInfo?.endCursor ?? null;
      }

      if (currentFetchId !== fetchIdRef.current) return;
      setItems(collected);
      shopify.storage
        .set(CACHE_KEY, {items: collected, updatedAt: Date.now()})
        .catch(() => {});
    } catch (err) {
      if (currentFetchId !== fetchIdRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load products');
    } finally {
      if (currentFetchId === fetchIdRef.current) {
        setLoading(false);
        shopify.loading(false);
      }
    }
  }, []);

  useEffect(() => {
    fetchProducts(false);
  }, [fetchProducts]);

  const toggleSort = useCallback(
    (/** @type {SortKey} */ key) => {
      if (sortKey === key) {
        setSortDesc((d) => !d);
      } else {
        setSortKey(key);
        setSortDesc(key === 'stockValue' || key === 'totalQuantity');
      }
    },
    [sortKey],
  );

  const toggleFamily = useCallback((/** @type {string} */ family) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(family)) next.delete(family);
      else next.add(family);
      return next;
    });
  }, []);

  const totals = useMemo(() => {
    let quantity = 0;
    let stockValue = 0;
    for (const item of items) {
      quantity += item.totalQuantity;
      stockValue += item.stockValue;
    }
    return {quantity, stockValue};
  }, [items]);

  const hasNonActive = useMemo(
    () => items.some((item) => item.status !== 'ACTIVE'),
    [items],
  );

  const sortedFlat = useMemo(() => {
    const dir = sortDesc ? -1 : 1;
    return [...items].sort((a, b) => {
      if (sortKey === 'variant') return a.variant.localeCompare(b.variant) * dir;
      if (sortKey === 'totalQuantity') return (a.totalQuantity - b.totalQuantity) * dir;
      if (sortKey === 'stockValue') return (a.stockValue - b.stockValue) * dir;
      return a.family.localeCompare(b.family) * dir || a.variant.localeCompare(b.variant);
    });
  }, [items, sortKey, sortDesc]);

  const grouped = useMemo(() => {
    /** @type {Map<string, ProductStockItem[]>} */
    const map = new Map();
    for (const item of items) {
      let arr = map.get(item.family);
      if (!arr) {
        arr = [];
        map.set(item.family, arr);
      }
      arr.push(item);
    }

    const dir = sortDesc ? -1 : 1;
    /** @param {ProductStockItem} a @param {ProductStockItem} b */
    const compareRow = (a, b) => {
      if (sortKey === 'variant') return a.variant.localeCompare(b.variant) * dir;
      if (sortKey === 'totalQuantity') return (a.totalQuantity - b.totalQuantity) * dir;
      if (sortKey === 'stockValue') return (a.stockValue - b.stockValue) * dir;
      return a.family.localeCompare(b.family) * dir || a.variant.localeCompare(b.variant);
    };

    const groups = Array.from(map.entries()).map(([family, rows]) => {
      let totalQuantity = 0;
      let stockValue = 0;
      for (const r of rows) {
        totalQuantity += r.totalQuantity;
        stockValue += r.stockValue;
      }
      return {
        family,
        rows: [...rows].sort(compareRow),
        totalQuantity,
        stockValue,
      };
    });

    groups.sort((a, b) => {
      if (sortKey === 'totalQuantity') return (a.totalQuantity - b.totalQuantity) * dir;
      if (sortKey === 'stockValue') return (a.stockValue - b.stockValue) * dir;
      return a.family.localeCompare(b.family) * dir;
    });

    return groups;
  }, [items, sortKey, sortDesc]);

  /** @param {SortKey} key @param {string} label */
  const renderSortLabel = (key, label) => {
    const arrow = sortKey === key ? (sortDesc ? ' ↓' : ' ↑') : ' ↕';
    return `${label}${arrow}`;
  };

  return (
    <s-page heading="Product Stock Dashboard" inlineSize="large">
      <s-button
        slot="primary-action"
        variant="primary"
        loading={loading}
        disabled={loading}
        onClick={() => fetchProducts(true)}
      >
        Refresh
      </s-button>

      {/* Subtitle + Totals + Group toggle */}
      <s-section accessibilityLabel="Summary and controls">
        <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="base">
          <s-text color="subdued">
            Shopify product variants and their retail stock value in the Australian market (AUD)
          </s-text>

          <s-stack direction="inline" gap="base" alignItems="center">
            <s-box padding="small base" border="base" borderRadius="base" background="subdued">
              <s-stack direction="inline" gap="large" alignItems="center">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-text color="subdued">Total units:</s-text>
                  <s-text type="strong" fontVariantNumeric="tabular-nums">
                    {totals.quantity.toLocaleString()}
                  </s-text>
                </s-stack>
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-text color="subdued">Total value:</s-text>
                  <s-text type="strong" fontVariantNumeric="tabular-nums">
                    {AUD_FORMATTER.format(totals.stockValue)}
                  </s-text>
                </s-stack>
              </s-stack>
            </s-box>

            <s-button
              variant={groupByFamily ? 'primary' : 'secondary'}
              onClick={() => setGroupByFamily((v) => !v)}
            >
              Group by family
            </s-button>
          </s-stack>
        </s-stack>
      </s-section>

      {error && (
        <s-section>
          <s-banner tone="critical" heading="Error loading products">
            <s-paragraph>{error}</s-paragraph>
          </s-banner>
        </s-section>
      )}

      {/* Main Stock Table */}
      <s-section padding="none" accessibilityLabel="Product stock table">
        {/* Column Header Row */}
        <s-box padding="small base" background="subdued">
          <s-grid gridTemplateColumns={GRID_COLS} gap="small" alignItems="center">
            <s-box />
            <s-clickable onClick={() => toggleSort('family')}>
              <s-text type="strong">{renderSortLabel('family', 'Family')}</s-text>
            </s-clickable>
            <s-clickable onClick={() => toggleSort('variant')}>
              <s-text type="strong">{renderSortLabel('variant', 'Variant')}</s-text>
            </s-clickable>
            <s-text type="strong">Sizes / Stock</s-text>
            <s-stack direction="inline" justifyContent="end">
              <s-clickable onClick={() => toggleSort('totalQuantity')}>
                <s-text type="strong">{renderSortLabel('totalQuantity', 'Total Units')}</s-text>
              </s-clickable>
            </s-stack>
            <s-stack direction="inline" justifyContent="end">
              <s-clickable onClick={() => toggleSort('stockValue')}>
                <s-text type="strong">{renderSortLabel('stockValue', 'Stock Value (AUD)')}</s-text>
              </s-clickable>
            </s-stack>
          </s-grid>
        </s-box>

        <s-divider />

        {loading && items.length === 0 ? (
          <s-box padding="large">
            <s-stack direction="block" gap="small" alignItems="center">
              <s-spinner size="base" />
              <s-text color="subdued">Loading products...</s-text>
            </s-stack>
          </s-box>
        ) : items.length === 0 ? (
          <s-box padding="large">
            <s-stack direction="block" alignItems="center">
              <s-text color="subdued">No products found.</s-text>
            </s-stack>
          </s-box>
        ) : groupByFamily ? (
          grouped.map((group) => {
            const isCollapsed = collapsed.has(group.family);
            return (
              <s-box key={group.family}>
                <s-clickable
                  background="subdued"
                  padding="small base"
                  inlineSize="100%"
                  onClick={() => toggleFamily(group.family)}
                >
                  <s-stack
                    direction="inline"
                    justifyContent="space-between"
                    alignItems="center"
                    gap="base"
                  >
                    <s-stack direction="inline" gap="small-200" alignItems="center">
                      <s-text color="subdued">{isCollapsed ? '▸' : '▾'}</s-text>
                      <s-text type="strong">{group.family}</s-text>
                      <s-text color="subdued">
                        ({group.rows.length} {group.rows.length === 1 ? 'variant' : 'variants'})
                      </s-text>
                    </s-stack>

                    <s-stack direction="inline" gap="large" alignItems="center">
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-text color="subdued">Total units:</s-text>
                        <s-text type="strong" fontVariantNumeric="tabular-nums">
                          {group.totalQuantity.toLocaleString()}
                        </s-text>
                      </s-stack>
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-text color="subdued">Subtotal:</s-text>
                        <s-text type="strong" fontVariantNumeric="tabular-nums">
                          {AUD_FORMATTER.format(group.stockValue)}
                        </s-text>
                      </s-stack>
                    </s-stack>
                  </s-stack>
                </s-clickable>
                <s-divider />

                {!isCollapsed &&
                  group.rows.map((item) => <ProductRow key={item.id} item={item} />)}
              </s-box>
            );
          })
        ) : (
          sortedFlat.map((item) => <ProductRow key={item.id} item={item} />)
        )}
      </s-section>

      {hasNonActive && (
        <s-box paddingBlockStart="small">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-badge tone="neutral">Note</s-badge>
            <s-text color="subdued">Includes draft/archived products from Shopify.</s-text>
          </s-stack>
        </s-box>
      )}
    </s-page>
  );
}

/** @param {{ item: ProductStockItem }} props */
function ProductRow({item}) {
  return (
    <s-box>
      <s-box padding="small base">
        <s-grid gridTemplateColumns={GRID_COLS} gap="small" alignItems="center">
          <s-box>
            {item.imageUrl ? (
              <s-thumbnail src={item.imageUrl} alt={item.title} size="small" />
            ) : (
              <s-box
                inlineSize="40px"
                blockSize="40px"
                border="base"
                borderRadius="small"
                background="subdued"
              />
            )}
          </s-box>

          <s-link href={`shopify:admin/products/${item.legacyId}`}>
            <s-text type="strong">{item.family}</s-text>
          </s-link>

          <s-text>{item.variant || '—'}</s-text>

          <s-stack direction="inline" gap="small-200" alignItems="center">
            {item.sizes.map((s) => (
              <s-badge key={s.size} tone={s.quantity > 0 ? 'neutral' : 'critical'}>
                {s.size}: {s.quantity}
              </s-badge>
            ))}
          </s-stack>

          <s-stack direction="inline" justifyContent="end">
            <s-text fontVariantNumeric="tabular-nums">{item.totalQuantity.toLocaleString()}</s-text>
          </s-stack>

          <s-stack direction="inline" justifyContent="end">
            <s-text type="strong" fontVariantNumeric="tabular-nums">
              {AUD_FORMATTER.format(item.stockValue)}
            </s-text>
          </s-stack>
        </s-grid>
      </s-box>
      <s-divider />
    </s-box>
  );
}
