# AI integrations (ChatGPT, MCP)

Branch `electro36` only. This module lets an AI assistant (ChatGPT or an MCP client) work on the catalog of one
business:

- read its products, brands and categories;
- add new products;
- add or replace product photos.

It can never:

- delete a product;
- change the price or stock of an existing product;
- see another business.

## 1. Switching the module on

The module is off for every business unless the server setting `AI_INTEGRATIONS_TENANTS` names it:

```
AI_INTEGRATIONS_TENANTS=electro36          # business slug or id; several separated by commas
```

- Any business not listed gets a 404 on both the admin pages and the API, and sees no menu entry.
- `*` switches it on for every business. Use it only on a development machine.
- Removing a business from the list stops its keys at once.

Other server settings:

| Setting | Default | Use |
|---|---|---|
| `PUBLIC_URL` | taken from the request (always `https` for a public name) | Base address used in photo links and in the OpenAPI file, e.g. `https://caissepro.electro36.ma` |
| `AI_INTEGRATIONS_RATE_PER_MIN` | 120 | Calls per minute per key |
| `AI_INTEGRATIONS_IMAGE_HOSTS` | `oaiusercontent.com` | Hosts a photo may be downloaded from (ChatGPT's file links) |

The database tables come from the migrations `20261230100000_ai_integrations` and `20261231100000_ai_integrations_oauth`. `server/start.mjs` applies it on start.

## 2. Creating a key

In CaissePro, go to **Settings › AI integrations**. Only the business owner sees this page.

1. **New integration**: give it a name, choose the assistant, an expiry (optional) and its permissions.
2. **Create key**: the key (`cpk_…`) is shown **once**. Copy it and keep it secret like a password. Only its SHA-256
   fingerprint is stored.
3. In the list you can:
   - change the permissions (takes effect on the next call);
   - get a **new key** (the old one stops at once);
   - **revoke** the integration (permanent).
4. **Activity log**: every call (allowed or refused) and every change to a key, with date, action, result and
   address.

### Permissions (scopes)

| Scope | Allows | Default |
|---|---|---|
| `products:read` | List and read products (no purchase price) | ✓ |
| `products:read_cost` | Also see purchase prices | sensitive |
| `brands:read` | List brands | ✓ |
| `categories:read` | List categories | ✓ |
| `products:create` | Add products, at 0 DH and with no stock | ✓ |
| `products:set_price` | Give prices to the products it adds | sensitive |
| `products:set_stock` | Give an initial stock to the products it adds (recorded as a stock movement) | sensitive |
| `images:write` | Add or replace a photo (the old photo is kept) | ✓ |

A call outside its permissions gets `403` with `error: "SCOPE_REQUIRED"`. Sending a price or a stock without the
matching permission is refused, never silently ignored.

## 3. Connecting ChatGPT (a GPT with an Action)

1. In ChatGPT: **Explore GPTs › Create › Configure › Actions › Create new action**.
2. **Import from URL**: `https://<your-domain>/api/v1/integration/openapi.json`.
3. **Authentication**: *API Key*, **Auth Type: Bearer**, then paste the `cpk_…` key.
4. Suggested instructions for the GPT:
   - "Before creating a product, call `listBrands` and `listCategories` and use their ids."
   - "Search with `listProducts` first, so you don't create the same product twice."
   - "To set a photo, call `setProductImage` with the image the user attached."
5. Test it with "Which products do we have from Apple?".

ChatGPT passes a picture attached in the conversation through `openaiFileIdRefs`. CaissePro downloads it only from
ChatGPT's file hosts, over HTTPS, with a 15-second limit and 5 MB at most.

### ChatGPT by MCP, with OAuth sign-in

ChatGPT cannot send an API key to an MCP server, so CaissePro has its own OAuth sign-in for it:

1. In ChatGPT on the web, open **chatgpt.com/plugins**, press **+**, then **Add custom MCP server**. Which plans and
   workspaces may do this is decided by OpenAI.
2. Address: `https://<your-domain>/api/v1/integration/mcp`. Authentication: **OAuth**. No key or client ID to enter:
   ChatGPT registers itself.
3. CaissePro opens. Sign in as the owner, tick the permissions, press **Allow**. Sensitive permissions are never
   ticked in advance.
4. The connection appears in **Settings › AI integrations**, where its permissions can be changed or revoked.

How it is protected:

- Codes work once, for 10 minutes, with PKCE (S256). Access tokens last 1 hour and work only on the MCP address.
- Refresh tokens last 30 days and are replaced at each use. One used twice withdraws the whole connection.
- Only fingerprints of codes, tokens and secrets are stored.
- Only ChatGPT's return addresses are accepted. `AI_INTEGRATIONS_OAUTH_REDIRECTS` replaces that list.
- Only the owner of a business named in `AI_INTEGRATIONS_TENANTS` can approve. Revoking, or taking the business off the
  list, stops the tokens at once.

Tested with a script that follows the same steps as ChatGPT. Not yet tested with ChatGPT itself, which needs the
deployed HTTPS address.

### ChatGPT in its own browser, with site tools (WebMCP)

The open CaissePro page offers the catalog tools to the assistant that drives the browser. There is no key: the tools
use the owner's signed-in session, and the assistant only receives their results.

1. In **Settings › AI integrations**, turn on **ChatGPT in the browser (WebMCP)**.
2. In the ChatGPT desktop app, open **View › Browser › New tab**, go to CaissePro and sign in as the owner.
3. The icon in the address bar shows **Available site tools (8)**. Ask ChatGPT for what you need in that chat.

Tools: `list_products`, `get_product`, `list_brands`, `list_categories`, `create_product`, `set_product_image`,
`get_product_images`, and `open_image_upload`. The last one opens a panel with a file field: site tools carry text only,
so a real photo is attached there. `set_product_image` suits only very small images.

How it is protected (`server/src/routes/webmcp.ts`):

- The server decides everything: the business comes from the session, the account must be its owner, the business must
  be in `AI_INTEGRATIONS_TENANTS`, and the owner must have turned access on.
- Same permissions, limits, photo checks, photo history and activity log as MCP. No tool deletes or edits a product.
- The tools disappear on sign-out, while the account is locked for selling, and when access is revoked.

Limits to know:

- **The permissions limit the tools, not the clicks.** An assistant in a browser signed in as the owner can also use the
  pages as the owner can, including editing prices or deleting. ChatGPT's own confirmations are the only guard there.
- The browser must support `document.modelContext` on an HTTPS page (or localhost). ChatGPT's desktop browser does.
  Ordinary Chrome 159 needs `chrome://flags/#enable-webmcp-testing`.
- OpenAI's site tools page speaks only of the desktop app's browser. A Dot also has its own cloud browser, with its own
  sign-in; whether that one offers site tools was not tested.
- The tools exist only while a CaissePro page is open. For work without an open page, use MCP with OAuth.
- WebMCP is still a draft standard and may change.

## 4. Connecting an MCP client

- Address: `https://<your-domain>/api/v1/integration/mcp`
- Transport: streamable HTTP (each `POST` carries one JSON-RPC message and gets its JSON answer; no SSE stream, no
  session).
- Header: `Authorization: Bearer cpk_…`

Example for a client that only speaks stdio (here through `mcp-remote`):

```json
{
  "mcpServers": {
    "caissepro": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://<your-domain>/api/v1/integration/mcp", "--header", "Authorization:${CAISSEPRO_KEY}"],
      "env": { "CAISSEPRO_KEY": "Bearer cpk_..." }
    }
  }
}
```

Tools: `list_products`, `get_product`, `list_brands`, `list_categories`, `create_product`, `set_product_image`
(base64 `dataUrl`), `get_product_images`. A key only sees the tools its permissions allow, and no tool deletes or
edits anything.

## 5. REST API

Base: `https://<your-domain>/api/v1/integration`. Send the key as `Authorization: Bearer cpk_…` (or
`X-API-Key: cpk_…`).

| Method | Path | Scope |
|---|---|---|
| GET | `/me` | (any) – name and permissions of the key |
| GET | `/products?q=&brandId=&categoryId=&barcode=&page=&limit=` | `products:read` |
| GET | `/products/{id}` | `products:read` |
| GET | `/products/{id}/images` | `products:read` – current and previous photos |
| POST | `/products` | `products:create` (+ `set_price` / `set_stock`) |
| POST | `/products/{id}/image` | `images:write` |
| GET | `/brands` | `brands:read` |
| GET | `/categories` | `categories:read` |
| GET | `/openapi.json` | public (no data) |

```bash
curl -H "Authorization: Bearer $KEY" "https://<your-domain>/api/v1/integration/products?q=chargeur"

curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"name":"Câble USB-C vers Lightning 1m","brandId":"…","categoryId":"…","specs":{"longueur":"1m"}}' \
  https://<your-domain>/api/v1/integration/products

curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d "{\"dataUrl\":\"data:image/jpeg;base64,$(base64 -w0 photo.jpg)\"}" \
  https://<your-domain>/api/v1/integration/products/<id>/image
```

`POST /products` accepts only these fields; anything else is refused with `400`:

- `name`, `description`, `barcode`, `sku`, `brandId`, `categoryId`;
- `specs` (30 keys at most), `warrantyValue`, `warrantyUnit`;
- `retailPrice`, `costPrice`, `stockQuantity` (each needs its permission).

## 6. Security and limits

- **Keys**: 256 random bits, stored only as a SHA-256 fingerprint. They can be revoked, replaced, or given an expiry
  of 30, 90 or 365 days. At most 10 active keys per business.
- **Wrong keys**: 30 failures in 15 minutes from one address block that address for the rest of the window.
- **Rate**: 120 calls a minute per key. Adding products and setting photos is also capped at 30 a minute and 500 a
  day per key. Over a limit, the answer is `429` with `Retry-After`.
- **Photos**:
  - WebP, JPEG or PNG only, checked on the file content (not the name or declared type);
  - 5 MB at most, 32 to 8000 pixels a side;
  - the business's storage quota applies;
  - links are accepted only from the hosts in `AI_INTEGRATIONS_IMAGE_HOSTS`, over HTTPS, with no IP addresses and no
    redirects.
- **Old photos are kept**: replacing a photo keeps the previous file and lists it in its history (`ProductImageHistory`,
  `GET /products/{id}/images`). The same applies when the photo of such a product is later changed in CaissePro.
  Kept photos are not counted as unused files.
- **Subscription**: if it is suspended, the API is refused; if it has expired, reads only.
- **Audit**: `IntegrationAuditLog` is only ever added to. It records:
  - every call of a known key: action, status, outcome, product id, short detail, IP;
  - every change to a key: who made it, permissions before and after.
- **Isolation**: a key works only on the `/api/v1/integration` paths; the rest of the CaissePro API refuses it.

## 7. Tests

- `server/test/oauth.test.ts` (12 tests): discovery, HTTPS addresses, registration, consent, PKCE, tokens, refresh and
  reuse, revocation, isolation between businesses.
- `server/test/integrations.test.ts` (25 tests): module switch, keys, permissions, isolation between businesses, no
  delete or edit, prices and stock, photos and their history, link restrictions, rate limits, expired subscription,
  MCP, OpenAPI.
- `server/test/webmcp.test.ts` (9 tests): module switch, owner only, selling mode, on and off, no key, isolation, prices
  and stock, photos, activity log. `web/src/webmcp/register.test.js` (6 tests): registering, removing, errors.
- WebMCP on the local site, 2026-12-25: in Chrome 159 with the flag, all the tools, the photo panel, refusals, revoking,
  selling mode and sign-out; in the ChatGPT desktop app's browser (26.1218), the 8 tools were listed and ChatGPT ran
  `list_brands`, created a product, and was refused a price. Photos were not tried from ChatGPT itself.
- Checked locally in the browser on the development database: creating a key, calls with it (REST and MCP), activity
  log, editing permissions, revoking, French, English and Arabic.
