# Example: shop

A tiny storefront backend that specgap runs on in CI with `specgap run --cached`. All data is invented. Nothing reads the network, the clock or a random source, so every run gives the same result.

```sh
npx vitest run --root examples/shop   # 20 tests, all pass
```

## The app

`src/server.ts` exports one fetch-style `handler(req)` with three routes:

- `GET /orders/:id/label` prints the label for an order from `data/orders.json`.
- `GET /top-sellers?n=3&category=prints` lists the best sellers.
- `POST /cart/summary` prices a cart and applies a promo code.

The handler answers 500 with `{ "error": e.message }` when anything throws.

## Targets and planted decisions

Each target has one decision that its tests leave open. Real inputs in `inputs/` reach it.

| Target | Declaration | Open decision | Real inputs that reach it |
| --- | --- | --- | --- |
| `src/pricing.ts#discountedCents` | `export const` arrow, expression body | How a price that lands on a fraction of a cent rounds | Carts whose subtotal lands on a half cent, such as one Enamel Camp Mug with `WELCOME15` (1232.5 cents) |
| `src/cart.ts#summarizeCart` | `export function` | What an empty cart shows, and whether a promo code sticks to it | The two empty carts |
| `src/orders.ts#topSellers` | `export const` arrow, block body | The order of products that sold the same number of units | Clay Mug and Tide Chart Print both sold 5; four products sold 3 |
| `src/format.ts#format.label` | method of an exported object literal | The label of a pickup order, which has no address | Order 1047. The original throws `Cannot read properties of undefined (reading 'line1')`, and the handler answers 500 with that message |

## Input sources

| Source | Entry | Load | Audience | Inputs |
| --- | --- | --- | --- | --- |
| `storefront` | HTTP, `src/server.ts` handler | `inputs/storefront-requests.jsonl` | user | 19 |
| `cart-summary` | function `summarizeCart` | `inputs/cart-summary.jsonl` | user | 16 |
| `discount-grid` | function `discountedCents` | the `discountGrid` generator in `inputs/discount-grid.ts`: each catalog price under each promo code, tier `synthetic` | internal | 24 |

## Cached alternatives and expected results

`specgap-alternatives/` holds 5 hand-written alternatives per target. Input positions count from 0 in file order.

### `src/pricing.ts#discountedCents`

| Alternative | Tests | Differs from the original on |
| --- | --- | --- |
| alt1: floor the price | pass | the 8 half-cent carts (`storefront[18]`, `cart-summary[2,5,7,10,11,13,15]`), 1 cent lower; 15 grid rows |
| alt2: round the discount, not the price | pass | the same 8 half-cent carts, 1 cent lower; 10 grid rows |
| alt3: round half to even | pass | the half-cent carts whose lower cent is even (`storefront[18]`, `cart-summary[2,7,11,15]`); 4 grid rows |
| alt4: floor the discount | fail: `discountedCents(1999, 15)` gives 1700, expected 1699 | |
| alt5: round the discount up | pass | the same inputs and values as alt1 |

### `src/cart.ts#summarizeCart`

| Alternative | Tests | Differs from the original on |
| --- | --- | --- |
| alt1: early return for an empty cart | pass | `storefront[16]`, `cart-summary[3]`, `cart-summary[8]`: headline `"0 items · $0.00"` becomes `"Your cart is empty"`; on `cart-summary[8]` the promo also becomes `null` |
| alt2: count lines, not units | fail: `itemCount` is 2, expected 3 | |
| alt3: apply a promo only to a non-zero subtotal | pass | `cart-summary[8]`: promo `WELCOME15` becomes `null` |
| alt4: "No items" for zero | pass | `storefront[16]`, `cart-summary[3]`, `cart-summary[8]`: headline becomes `"No items · $0.00"` |
| alt5: reject an empty cart | pass | `storefront[16]`: 200 becomes 500 `{"error":"Cart is empty"}`; `cart-summary[3]` and `[8]` throw `Cart is empty` |

### `src/orders.ts#topSellers`

| Alternative | Tests | Differs from the original on |
| --- | --- | --- |
| alt1: ties by name | pass | `storefront[7]` (default n), `[8]` (n=2), `[9]` (n=5), `[11]` and `[13]` (prints): Clay Mug before Tide Chart Print, Botanical Fern Print before Moth Study Print |
| alt2: ties by SKU | pass | the same five requests; on `storefront[9]` the fifth item is Enamel Camp Mug instead of Moth Study Print |
| alt3: count orders, not units | fail: the top seller is Clay Mug, expected Dot Grid Notebook | |
| alt4: ties by revenue | pass | `storefront[9]`, `[11]`, `[13]`: Botanical Fern Print before Moth Study Print |
| alt5: keep every product tied at the cutoff | pass | `storefront[8]` (3 items instead of 2), `[9]` (8 instead of 5), `[11]` (3 instead of 2) |

### `src/format.ts#format.label`

| Alternative | Tests | Differs from the original on `storefront[3]` (order 1047, pickup) |
| --- | --- | --- |
| alt1: a "Store pickup" label | pass | 500 becomes 200 with `"Hana Wexley\nStore pickup\nOrder #1047"` |
| alt2: a guard that throws | pass | the 500 message becomes `"Order 1047 has no shipping address"` |
| alt3: drop missing lines | pass | 500 becomes 200 with `"Hana Wexley\nOrder #1047"` |
| alt4: postal upper case | fail: the label for a shipped order is upper case | |
| alt5: destructure the address | pass | the 500 message becomes `"Cannot destructure property 'line1' of 'order.address' as it is undefined."` |
