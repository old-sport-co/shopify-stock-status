import {render} from 'preact';
import {useState, useEffect, useMemo, useCallback} from 'preact/hooks';

const API_VERSION = '2026-10';
const PAGE_SIZE = 50;
const GQL_PAGE_SIZE = 40;
const MAX_GQL_PAGES = 30;
const STORAGE_KEY_THRESHOLD = 'stock_status_low_threshold';

const LOCATIONS_QUERY = `
  query StockStatusLocations {
    locations(first: 25, includeInactive: false) {
      nodes {
        id
        name
        isActive
      }
    }
  }
`;

const VARIANTS_QUERY = `
  query StockStatusVariants($first: Int!, $after: String) {
    productVariants(first: $first, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        legacyResourceId
        title
        sku
        inventoryPolicy
        product {
          id
          legacyResourceId
          title
          status
          vendor
          productType
          featuredMedia {
            preview {
              image {
                url
                altText
              }
            }
          }
        }
        inventoryItem {
          id
          tracked
          inventoryLevels(first: 10) {
            nodes {
              location {
                id
                name
              }
              quantities(names: ["available", "on_hand", "committed", "incoming"]) {
                name
                quantity
              }
            }
          }
        }
      }
    }
  }
`;

/**
 * @typedef {{ id: string, name: string, isActive: boolean }} LocationItem
 * @typedef {{ available: number, on_hand: number, committed: number, incoming: number }} QtyMap
 * @typedef {{ locationId: string, locationName: string, qty: QtyMap }} LocationLevel
 * @typedef {{
 *   id: string,
 *   legacyId: string,
 *   productId: string,
 *   productLegacyId: string,
 *   productTitle: string,
 *   productStatus: string,
 *   vendor: string,
 *   productType: string,
 *   variantTitle: string,
 *   sku: string,
 *   imageUrl: string | null,
 *   imageAlt: string,
 *   tracked: boolean,
 *   inventoryPolicy: string,
 *   levels: LocationLevel[],
 *   searchBlob: string,
 * }} StockRow
 */

/**
 * @param {Array<{name: string, quantity: number}> | undefined} quantities
 * @returns {QtyMap}
 */
function parseQuantities(quantities) {
  /** @type {QtyMap} */
  const out = {available: 0, on_hand: 0, committed: 0, incoming: 0};
  if (!quantities) return out;
  for (const q of quantities) {
    if (q.name === 'available') out.available = q.quantity;
    else if (q.name === 'on_hand') out.on_hand = q.quantity;
    else if (q.name === 'committed') out.committed = q.quantity;
    else if (q.name === 'incoming') out.incoming = q.quantity;
  }
  return out;
}

/**
 * @param {StockRow} row
 * @param {string} locationFilter
 * @returns {QtyMap}
 */
function getEffectiveQty(row, locationFilter) {
  /** @type {QtyMap} */
  const totals = {available: 0, on_hand: 0, committed: 0, incoming: 0};
  for (const lvl of row.levels) {
    if (locationFilter !== 'all' && lvl.locationId !== locationFilter) continue;
    totals.available += lvl.qty.available;
    totals.on_hand += lvl.qty.on_hand;
    totals.committed += lvl.qty.committed;
    totals.incoming += lvl.qty.incoming;
  }
  return totals;
}

/**
 * @param {StockRow} row
 * @param {QtyMap} qty
 * @param {number} threshold
 * @returns {'untracked' | 'out' | 'low' | 'healthy'}
 */
function getStockStatus(row, qty, threshold) {
  if (!row.tracked) return 'untracked';
  if (qty.available <= 0) return 'out';
  if (qty.available <= threshold) return 'low';
  return 'healthy';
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

export default async () => {
  render(<StockStatusApp />, document.body);
};

function StockStatusApp() {
  const [locations, setLocations] = useState(/** @type {LocationItem[]} */ ([]));
  const [rows, setRows] = useState(/** @type {StockRow[]} */ ([]));
  const [loading, setLoading] = useState(true);
  const [loadedCount, setLoadedCount] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [lastUpdated, setLastUpdated] = useState(/** @type {string | null} */ (null));

  const [search, setSearch] = useState('');
  const [locationFilter, setLocationFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [productStatusFilter, setProductStatusFilter] = useState('ACTIVE');
  const [sortBy, setSortBy] = useState('available_asc');
  const [threshold, setThreshold] = useState(5);
  const [page, setPage] = useState(0);

  useEffect(() => {
    (async () => {
      try {
        const saved = await shopify.storage.get(STORAGE_KEY_THRESHOLD);
        if (typeof saved === 'number' && saved >= 0) {
          setThreshold(saved);
        } else if (typeof saved === 'string' && !Number.isNaN(Number(saved))) {
          setThreshold(Math.max(0, Number(saved)));
        }
      } catch (_) {
        // Ignore storage read errors
      }
    })();
  }, []);

  const updateThreshold = useCallback((/** @type {string} */ rawValue) => {
    const parsed = Math.max(0, Math.floor(Number(rawValue) || 0));
    setThreshold(parsed);
    setPage(0);
    shopify.storage.set(STORAGE_KEY_THRESHOLD, parsed).catch(() => {});
  }, []);

  const loadInventory = useCallback(async () => {
    setLoading(true);
    setError(null);
    setLoadedCount(0);
    setTruncated(false);
    shopify.loading(true);

    try {
      const locData = await runGraphQL(LOCATIONS_QUERY);
      /** @type {LocationItem[]} */
      const activeLocations = (locData?.locations?.nodes ?? []).filter(
        (/** @type {any} */ l) => l.isActive,
      );
      setLocations(activeLocations);

      /** @type {StockRow[]} */
      const collected = [];
      /** @type {string | null} */
      let cursor = null;
      let hasNext = true;
      let pageNum = 0;

      while (hasNext && pageNum < MAX_GQL_PAGES) {
        pageNum += 1;
        const data = await runGraphQL(VARIANTS_QUERY, {
          first: GQL_PAGE_SIZE,
          after: cursor,
        });
        const conn = data?.productVariants;
        const nodes = conn?.nodes ?? [];

        for (const v of nodes) {
          const prod = v.product ?? {};
          const img = prod.featuredMedia?.preview?.image;
          const variantTitle = v.title === 'Default Title' ? '' : v.title || '';
          const levels = (v.inventoryItem?.inventoryLevels?.nodes ?? []).map(
            (/** @type {any} */ lvl) => ({
              locationId: lvl.location?.id ?? '',
              locationName: lvl.location?.name ?? 'Unknown',
              qty: parseQuantities(lvl.quantities),
            }),
          );

          collected.push({
            id: v.id,
            legacyId: String(v.legacyResourceId ?? ''),
            productId: prod.id ?? '',
            productLegacyId: String(prod.legacyResourceId ?? ''),
            productTitle: prod.title ?? 'Untitled product',
            productStatus: prod.status ?? 'ACTIVE',
            vendor: prod.vendor ?? '',
            productType: prod.productType ?? '',
            variantTitle,
            sku: v.sku ?? '',
            imageUrl: img?.url ?? null,
            imageAlt: img?.altText ?? prod.title ?? '',
            tracked: Boolean(v.inventoryItem?.tracked),
            inventoryPolicy: v.inventoryPolicy ?? 'DENY',
            levels,
            searchBlob: [
              prod.title,
              variantTitle,
              v.sku,
              prod.vendor,
              prod.productType,
            ]
              .filter(Boolean)
              .join(' ')
              .toLowerCase(),
          });
        }

        setLoadedCount(collected.length);
        hasNext = Boolean(conn?.pageInfo?.hasNextPage);
        cursor = conn?.pageInfo?.endCursor ?? null;
      }

      if (hasNext) {
        setTruncated(true);
      }

      setRows(collected);
      setLastUpdated(new Date().toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'}));
      setPage(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load inventory');
    } finally {
      setLoading(false);
      shopify.loading(false);
    }
  }, []);

  useEffect(() => {
    loadInventory();
  }, [loadInventory]);

  const scopedRows = useMemo(() => {
    return rows
      .filter((r) => {
        if (productStatusFilter === 'ACTIVE') return r.productStatus === 'ACTIVE';
        if (productStatusFilter === 'ACTIVE_DRAFT') {
          return r.productStatus === 'ACTIVE' || r.productStatus === 'DRAFT';
        }
        return true;
      })
      .map((r) => {
        const qty = getEffectiveQty(r, locationFilter);
        const status = getStockStatus(r, qty, threshold);
        return {row: r, qty, status};
      });
  }, [rows, productStatusFilter, locationFilter, threshold]);

  const summary = useMemo(() => {
    let tracked = 0;
    let out = 0;
    let low = 0;
    let healthy = 0;
    let totalAvailable = 0;
    let totalIncoming = 0;

    for (const item of scopedRows) {
      if (item.status === 'untracked') continue;
      tracked += 1;
      if (item.status === 'out') out += 1;
      else if (item.status === 'low') low += 1;
      else healthy += 1;
      totalAvailable += Math.max(0, item.qty.available);
      totalIncoming += Math.max(0, item.qty.incoming);
    }
    return {tracked, out, low, healthy, totalAvailable, totalIncoming};
  }, [scopedRows]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = scopedRows.filter(({row, qty, status}) => {
      if (q && !row.searchBlob.includes(q)) return false;
      if (statusFilter === 'out') return status === 'out';
      if (statusFilter === 'low') return status === 'low';
      if (statusFilter === 'attention') return status === 'out' || status === 'low';
      if (statusFilter === 'healthy') return status === 'healthy';
      if (statusFilter === 'incoming') return qty.incoming > 0;
      if (statusFilter === 'untracked') return status === 'untracked';
      return true;
    });

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortBy === 'available_asc') {
        if (a.row.tracked !== b.row.tracked) return a.row.tracked ? -1 : 1;
        return a.qty.available - b.qty.available || a.row.productTitle.localeCompare(b.row.productTitle);
      }
      if (sortBy === 'available_desc') {
        return b.qty.available - a.qty.available || a.row.productTitle.localeCompare(b.row.productTitle);
      }
      if (sortBy === 'incoming_desc') {
        return b.qty.incoming - a.qty.incoming || a.qty.available - b.qty.available;
      }
      if (sortBy === 'committed_desc') {
        return b.qty.committed - a.qty.committed || a.qty.available - b.qty.available;
      }
      return (
        a.row.productTitle.localeCompare(b.row.productTitle) ||
        a.row.variantTitle.localeCompare(b.row.variantTitle)
      );
    });
    return sorted;
  }, [scopedRows, search, statusFilter, sortBy]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const visibleRows = filteredRows.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const showLocationBreakdown = locations.length > 1 && locationFilter === 'all';

  return (
    <s-page heading="Stock Status" inlineSize="large">
      <s-button
        slot="primary-action"
        variant="primary"
        loading={loading}
        disabled={loading}
        onClick={loadInventory}
      >
        Refresh
      </s-button>

      {error && (
        <s-section>
          <s-banner tone="critical" heading="Could not load inventory">
            <s-paragraph>{error}</s-paragraph>
          </s-banner>
        </s-section>
      )}

      {truncated && (
        <s-section>
          <s-banner tone="info">
            Showing the first {rows.length} variants. Use search or add a server filter if your catalog exceeds {MAX_GQL_PAGES * GQL_PAGE_SIZE} variants.
          </s-banner>
        </s-section>
      )}

      {/* KPI Summary Strip */}
      <s-section accessibilityLabel="Inventory summary">
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(140px, 1fr))" gap="base">
          <s-box padding="base" border="base" borderRadius="base" background="subdued">
            <s-stack direction="block" gap="small-200">
              <s-text color="subdued">Out of stock</s-text>
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-heading>{summary.out}</s-heading>
                <s-badge tone={summary.out > 0 ? 'critical' : 'neutral'}>≤ 0</s-badge>
              </s-stack>
              <s-link
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  setStatusFilter(statusFilter === 'out' ? 'all' : 'out');
                  setPage(0);
                }}
              >
                {statusFilter === 'out' ? 'Show all' : 'Filter'}
              </s-link>
            </s-stack>
          </s-box>

          <s-box padding="base" border="base" borderRadius="base" background="subdued">
            <s-stack direction="block" gap="small-200">
              <s-text color="subdued">Low stock</s-text>
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-heading>{summary.low}</s-heading>
                <s-badge tone={summary.low > 0 ? 'warning' : 'neutral'}>1–{threshold}</s-badge>
              </s-stack>
              <s-link
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  setStatusFilter(statusFilter === 'low' ? 'all' : 'low');
                  setPage(0);
                }}
              >
                {statusFilter === 'low' ? 'Show all' : 'Filter'}
              </s-link>
            </s-stack>
          </s-box>

          <s-box padding="base" border="base" borderRadius="base" background="subdued">
            <s-stack direction="block" gap="small-200">
              <s-text color="subdued">In stock</s-text>
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-heading>{summary.healthy}</s-heading>
                <s-badge tone="success">&gt; {threshold}</s-badge>
              </s-stack>
              <s-link
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  setStatusFilter(statusFilter === 'healthy' ? 'all' : 'healthy');
                  setPage(0);
                }}
              >
                {statusFilter === 'healthy' ? 'Show all' : 'Filter'}
              </s-link>
            </s-stack>
          </s-box>

          <s-box padding="base" border="base" borderRadius="base" background="subdued">
            <s-stack direction="block" gap="small-200">
              <s-text color="subdued">Total available</s-text>
              <s-heading>{summary.totalAvailable.toLocaleString()}</s-heading>
              <s-text color="subdued">{summary.tracked} tracked SKUs</s-text>
            </s-stack>
          </s-box>

          <s-box padding="base" border="base" borderRadius="base" background="subdued">
            <s-stack direction="block" gap="small-200">
              <s-text color="subdued">Incoming units</s-text>
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-heading>{summary.totalIncoming.toLocaleString()}</s-heading>
                {summary.totalIncoming > 0 && <s-badge tone="info">PO / Transfer</s-badge>}
              </s-stack>
              <s-link
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  setStatusFilter(statusFilter === 'incoming' ? 'all' : 'incoming');
                  setPage(0);
                }}
              >
                {statusFilter === 'incoming' ? 'Show all' : 'Filter'}
              </s-link>
            </s-stack>
          </s-box>
        </s-grid>
      </s-section>

      {/* Filters */}
      <s-section accessibilityLabel="Filters">
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(170px, 1fr))" gap="base">
          <s-search-field
            label="Search"
            placeholder="Product, variant, SKU, vendor..."
            value={search}
            onInput={(e) => {
              setSearch(e.currentTarget.value ?? '');
              setPage(0);
            }}
          />

          <s-select
            label="Location"
            value={locationFilter}
            onChange={(e) => {
              setLocationFilter(e.currentTarget.value ?? 'all');
              setPage(0);
            }}
          >
            <s-option value="all" selected={locationFilter === 'all'}>
              All locations ({locations.length})
            </s-option>
            {locations.map((loc) => (
              <s-option key={loc.id} value={loc.id} selected={locationFilter === loc.id}>
                {loc.name}
              </s-option>
            ))}
          </s-select>

          <s-select
            label="Stock status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.currentTarget.value ?? 'all');
              setPage(0);
            }}
          >
            <s-option value="all" selected={statusFilter === 'all'}>All stock states</s-option>
            <s-option value="attention" selected={statusFilter === 'attention'}>
              Needs attention (Out + Low)
            </s-option>
            <s-option value="out" selected={statusFilter === 'out'}>Out of stock (≤ 0)</s-option>
            <s-option value="low" selected={statusFilter === 'low'}>Low stock (1–{threshold})</s-option>
            <s-option value="healthy" selected={statusFilter === 'healthy'}>In stock (&gt; {threshold})</s-option>
            <s-option value="incoming" selected={statusFilter === 'incoming'}>Has incoming</s-option>
            <s-option value="untracked" selected={statusFilter === 'untracked'}>Untracked</s-option>
          </s-select>

          <s-select
            label="Product status"
            value={productStatusFilter}
            onChange={(e) => {
              setProductStatusFilter(e.currentTarget.value ?? 'ACTIVE');
              setPage(0);
            }}
          >
            <s-option value="ACTIVE" selected={productStatusFilter === 'ACTIVE'}>Active only</s-option>
            <s-option value="ACTIVE_DRAFT" selected={productStatusFilter === 'ACTIVE_DRAFT'}>
              Active + Draft
            </s-option>
            <s-option value="ALL" selected={productStatusFilter === 'ALL'}>All products</s-option>
          </s-select>

          <s-select
            label="Sort by"
            value={sortBy}
            onChange={(e) => {
              setSortBy(e.currentTarget.value ?? 'available_asc');
              setPage(0);
            }}
          >
            <s-option value="available_asc" selected={sortBy === 'available_asc'}>
              Available: Low → High
            </s-option>
            <s-option value="available_desc" selected={sortBy === 'available_desc'}>
              Available: High → Low
            </s-option>
            <s-option value="title_asc" selected={sortBy === 'title_asc'}>Product A → Z</s-option>
            <s-option value="incoming_desc" selected={sortBy === 'incoming_desc'}>
              Incoming: High → Low
            </s-option>
            <s-option value="committed_desc" selected={sortBy === 'committed_desc'}>
              Committed: High → Low
            </s-option>
          </s-select>

          <s-number-field
            label="Low stock threshold"
            value={String(threshold)}
            min={0}
            step={1}
            onChange={(e) => updateThreshold(e.currentTarget.value ?? '5')}
          />
        </s-grid>

        <s-box paddingBlockStart="small">
          <s-stack direction="inline" justifyContent="space-between" alignItems="center">
            <s-text color="subdued">
              {loading
                ? `Loading inventory... (${loadedCount} variants loaded)`
                : `Showing ${visibleRows.length} of ${filteredRows.length} matching variants (page ${safePage + 1} of ${totalPages})${lastUpdated ? ` · Updated ${lastUpdated}` : ''}`}
            </s-text>
            {(search || statusFilter !== 'all' || locationFilter !== 'all') && (
              <s-link
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  setSearch('');
                  setStatusFilter('all');
                  setLocationFilter('all');
                  setPage(0);
                }}
              >
                Clear filters
              </s-link>
            )}
          </s-stack>
        </s-box>
      </s-section>

      {/* Stock Table */}
      <s-section padding="none" accessibilityLabel="Stock levels table">
        {loading && rows.length === 0 ? (
          <s-box padding="large">
            <s-stack direction="block" gap="small" alignItems="center">
              <s-spinner size="base" />
              <s-text color="subdued">Loading inventory ({loadedCount} variants)...</s-text>
            </s-stack>
          </s-box>
        ) : visibleRows.length === 0 ? (
          <s-box padding="large">
            <s-stack direction="block" gap="small" alignItems="center">
              <s-heading>No matching variants</s-heading>
              <s-text color="subdued">Try adjusting your search or filter settings.</s-text>
            </s-stack>
          </s-box>
        ) : (
          <s-table
            loading={loading}
            paginate={totalPages > 1}
            hasPreviousPage={safePage > 0}
            hasNextPage={safePage < totalPages - 1}
            onPreviousPage={() => setPage((p) => Math.max(0, p - 1))}
            onNextPage={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
          >
            <s-table-header-row>
              <s-table-header listSlot="primary">Product / Variant</s-table-header>
              <s-table-header>SKU</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header format="numeric">Available</s-table-header>
              <s-table-header format="numeric">Committed</s-table-header>
              <s-table-header format="numeric">On hand</s-table-header>
              <s-table-header format="numeric">Incoming</s-table-header>
              {showLocationBreakdown && <s-table-header>By location</s-table-header>}
            </s-table-header-row>
            <s-table-body>
              {visibleRows.map(({row, qty, status}) => (
                <s-table-row key={row.id}>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small" alignItems="center">
                      {row.imageUrl && (
                        <s-thumbnail src={row.imageUrl} alt={row.imageAlt} size="small" />
                      )}
                      <s-stack direction="block" gap="none">
                        <s-link href={`shopify:admin/products/${row.productLegacyId}`}>
                          {row.productTitle}
                        </s-link>
                        {row.variantTitle && <s-text color="subdued">{row.variantTitle}</s-text>}
                      </s-stack>
                    </s-stack>
                  </s-table-cell>

                  <s-table-cell>
                    <s-text color="subdued">{row.sku || '—'}</s-text>
                  </s-table-cell>

                  <s-table-cell>
                    <s-stack direction="inline" gap="small-200">
                      {status === 'out' && <s-badge tone="critical">Out of stock</s-badge>}
                      {status === 'low' && <s-badge tone="warning">Low stock</s-badge>}
                      {status === 'healthy' && <s-badge tone="success">In stock</s-badge>}
                      {status === 'untracked' && <s-badge tone="neutral">Untracked</s-badge>}
                      {row.inventoryPolicy === 'CONTINUE' && (
                        <s-badge tone="info">Oversell</s-badge>
                      )}
                    </s-stack>
                  </s-table-cell>

                  <s-table-cell>
                    <s-text>{row.tracked ? qty.available : '—'}</s-text>
                  </s-table-cell>

                  <s-table-cell>
                    <s-text color={qty.committed > 0 ? 'base' : 'subdued'}>
                      {row.tracked ? qty.committed : '—'}
                    </s-text>
                  </s-table-cell>

                  <s-table-cell>
                    <s-text color="subdued">{row.tracked ? qty.on_hand : '—'}</s-text>
                  </s-table-cell>

                  <s-table-cell>
                    {qty.incoming > 0 ? (
                      <s-badge tone="info">+{qty.incoming}</s-badge>
                    ) : (
                      <s-text color="subdued">0</s-text>
                    )}
                  </s-table-cell>

                  {showLocationBreakdown && (
                    <s-table-cell>
                      <s-text color="subdued">
                        {row.levels
                          .map((l) => `${l.locationName}: ${l.qty.available}`)
                          .join(' · ') || '—'}
                      </s-text>
                    </s-table-cell>
                  )}
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>
    </s-page>
  );
}
