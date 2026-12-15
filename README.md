# Stock Status (Shopify-Hosted Admin App)

A zero-backend, Shopify-hosted **App Home UI extension** (`admin.app.home.render`) that displays live product stock levels by family, colorway variant, size breakdown, and AUD retail stock value directly inside Shopify Admin.

## Features
- **Grouped by family (collapsible):** Automatically splits product titles (`Family - Variant`) with per-family unit totals and AUD subtotals, plus a toggle for flat table view
- **Size / stock breakdown:** Inline size pills with out-of-stock (`0`) sizes highlighted in red
- **Sortable columns:** Sort by Family, Variant, Total Units, or Stock Value (AUD) (default: Stock Value descending)
- **Fast loading:** Queries `products` with scalar variant fields (~3 GraphQL requests instead of 20+ variant-level inventory joins), streams first page immediately, and caches the last snapshot in `shopify.storage` for instant repeat opens
- **Direct Admin links:** Click any product family name to open the product directly in Shopify Admin

## Deployment
Requires Shopify CLI 5+ and a Service Account token (`SHOPIFY_SERVICE_ACCOUNT_TOKEN`):

```bash
npm install --workspace=extensions/app-home
shopify app build
shopify app deploy --allow-updates
```
