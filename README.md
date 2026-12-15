# Stock Status (Shopify-Hosted Admin App)

A zero-backend, Shopify-hosted **App Home UI extension** (`admin.app.home.render`) that displays live inventory levels across locations directly inside Shopify Admin using Direct GraphQL Admin API access and Polaris web components.

## Features (v1)
- **At-a-glance KPI strip:** Out of stock, Low stock, In stock, Total available units, and Incoming units (POs/transfers)
- **Live filtering & sorting:** Search by product/variant/SKU/vendor, filter by Location, Stock status, and Product status, sort by available/committed/incoming/name
- **Configurable low-stock threshold:** Persisted per user via `shopify.storage`
- **Direct Admin navigation:** Click any product to jump straight into Shopify Admin

## Deployment
Requires Shopify CLI 5+ and a Service Account token (`SHOPIFY_SERVICE_ACCOUNT_TOKEN`):

```bash
npm install --workspace=extensions/app-home
shopify app build
shopify app deploy --force
```
