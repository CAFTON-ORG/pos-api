# Cafton POS API

Backend for a single store's point-of-sale web app (Express + Prisma/Postgres + Redis). Not multi-tenant: one store, one set of staff.

## Language

**User**:
A staff account — someone who can sign in to the POS. Every User is created by an Admin (or by the seed script, for the first Admin); there is no self-registration. Email is always stored lowercase. Users are never hard-deleted, because sales and other records point at them; they are disabled instead.

**Role**:
`ADMIN` (the store owner/manager: manages employees and everything else) or `EMPLOYEE` (register staff). Stored on the User and carried in the access token. Enforced by `requireRole` on routes and by row-level checks in services.
_Avoid_: Owner, Cashier, Staff as role names — they are job descriptions, not roles here.

**Permission**:
Extra access an Admin grants an Employee on top of their Role: `INVENTORY_VIEW`, `INVENTORY_RESTOCK`, `INVENTORY_ADJUST`, `COST_VIEW`. Admins have all of them without being granted any. Carried in the access token next to the Role and enforced by `requirePermission`, so changing them revokes the User. Editing the catalog itself stays Admin-only and is not a Permission.

**User status**:
`INVITED` (created by an Admin, hasn't set a password or used Google yet), `ACTIVE` (can sign in), `DISABLED` (blocked; all sessions revoked).

**Auth (UserAuth)**:
One way a User can sign in. `LOCAL` holds a bcrypt password hash; `GOOGLE` holds the Google account's `sub`. A User can have both. Google sign-in only links to an existing User by email; it never creates one.

**Invite**:
The set-password link emailed when an Admin adds a User. Only a SHA-256 hash of its token is stored (Redis, 72 hours). Dead once the User is ACTIVE.

**Session (UserSession)**:
One signed-in device, identified by the SHA-256 hash of its refresh token. Rotated on every refresh; a rotated token presented again later is treated as stolen and revokes all of that User's sessions.

**Revoke**:
Signing a User out everywhere, immediately: delete every Session and set a Redis marker that rejects access tokens issued before that moment. Happens on disable, role change, password change/reset, and "sign out everywhere".

**Product**:
What a customer recognizes and asks for ("Iced Coffee"), with a name, optional category and photo. It is never sold directly: its Variants are.

**Variant (ProductVariant)**:
One sellable item of a Product ("16 oz"). Carries the unit, SKU, barcode, price and cost, and whether its stock is tracked. A Product with a single size still has one Variant. SKU is always stored uppercase.
_Avoid_: Item or SKU for the record itself; the SKU is just one of its codes.

**Unit**:
How a Variant is counted (pc, kg, L). Its precision is how many decimal places a quantity may have: 0 for pc, 3 for kg.

**Archived**:
Hidden from the catalog and the register, but kept. Products, Variants and Categories are archived, never deleted, because stock movements and sales point at them.

**Money and quantities**:
Money is whole centavos (`14500` = ₱145.00). Quantities are decimals at the Unit's precision, never floats, and travel as strings (`"1.500"`).

**Cost**:
What the store pays per unit, as opposed to the selling price. Only Admins and Users granted cost visibility ever see it.

**File**:
One object in storage (Cloudflare R2): its key, purpose (`PRODUCT_IMAGE` for now), type, size and who uploaded it. Whatever has a file links to its File by id and never stores the key itself. A File is `PENDING` from the moment an upload URL is handed out until something first uses it and the object is confirmed, then `UPLOADED`. Files nothing uses are deleted, object and row together.
_Avoid_: Image, Asset, Attachment for the record itself.

**Stock location**:
Where stock is kept. There is one, "Main store"; the concept exists so a stockroom or second branch doesn't need a schema change.

**Stock level (StockLevel)**:
How much of a Variant is on hand at a Location. Only changes together with a Stock movement, in one transaction, with the row locked.

**Stock movement**:
One entry in the append-only stock ledger: `INITIAL` (opening stock), `RESTOCK` (goods received), `ADJUSTMENT` (signed correction), `COUNT` (physical count; records the difference), `WASTE` (spoiled or lost) or `SALE`. Records the signed quantity, the balance after it, who did it, and who approved it when an Admin let stock go below zero.
_Avoid_: Transaction (that word is for the database).

**Sale**:
One checkout, with a receipt number that counts up across the store. It copies each item's name, price and cost at that moment, so later catalog changes never rewrite what was sold. Prices come from the catalog, never from the register. Taking the stock, writing the sale and its payments happen in one transaction.
_Avoid_: Order, Transaction.

**Order discount / Line discount**:
A line discount comes off one item; an order discount (an amount or a percentage, always with a reason) comes off the whole sale and is shared across its lines in proportion, so each line knows exactly what was paid for it.

**Senior/PWD discount**:
The Philippine Senior Citizen / PWD discount on the items for that person's own use: VAT comes off first (VAT-registered store), then 20%. Needs their ID number and name. Never combined with another discount on the same item, and a sale with one can't have an order discount.

**VAT-registered**:
A store setting. Prices always include 12% VAT; when the store is registered, each sale records its VATable sales, VAT and VAT-exempt sales for the receipt.

**Void / Refund**:
Admin only, always with a reason. A void cancels a whole sale that has no refunds. A refund returns some quantity of some items, paying back each item's share of what was actually paid. Both put tracked stock back with RETURN movements.

## Example dialogue

> Dev: "Can a new cashier just sign in with Google?"
> Domain expert: "Only after an Admin adds them with that email. Google links to the account the Admin made; it never makes one."

> Dev: "If we disable someone mid-shift, how long can they keep working?"
> Domain expert: "Not at all — disabling revokes them, so their very next request fails."
