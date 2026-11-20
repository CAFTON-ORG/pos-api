# Cafton POS API

Backend for one business's point-of-sale web app (Express + Prisma/Postgres + Redis). Not multi-tenant: one business, one set of staff, one catalog, possibly several stores and warehouses (Locations).

## Language

**User**:
A staff account — someone who can sign in to the POS. Every User is created by an Admin (or by the seed script, for the first Admin); there is no self-registration. (The demo seed, `yarn db:seed:demo`, adds a made-up café's staff for development and demos: never in production.) Email is always stored lowercase. Users are never hard-deleted, because sales and other records point at them; they are disabled instead.

**Role**:
`ADMIN` (the store owner/manager: manages employees and everything else) or `EMPLOYEE` (register staff). Stored on the User and carried in the access token. Enforced by `requireRole` on routes and by row-level checks in services.
_Avoid_: Owner, Cashier, Staff as role names — they are job descriptions, not roles here.

**Permission**:
Extra access an Admin grants an Employee on top of their Role: `INVENTORY_VIEW`, `INVENTORY_RESTOCK`, `INVENTORY_ADJUST`, `INVENTORY_TRANSFER`, `COST_VIEW`, `PURCHASING_VIEW`, `PURCHASING_MANAGE`, `SUPPLIER_PAYMENTS`, `CUSTOMERS_MANAGE`, `REPORTS_VIEW`. Admins have all of them without being granted any. Carried in the access token next to the Role and enforced by `requirePermission`, so changing them revokes the User. Some need others, checked whenever they're saved (`PERMISSION_REQUIRES`): restock, adjust and transfer need `INVENTORY_VIEW`; `PURCHASING_MANAGE` needs `PURCHASING_VIEW`; `SUPPLIER_PAYMENTS` needs `PURCHASING_VIEW` and `COST_VIEW`. Editing the catalog itself stays Admin-only and is not a Permission.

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

**Modifier group / Modifier**:
Choices the register offers on a Product ("Milk: Whole, Oat"; "Extras: Extra shot"). A group says how many of its Modifiers a line must pick (min) and may pick (max); a product offers its groups in order. Each Modifier adds to the item's price (never lowers it), may add to its cost, and may use an add-on's stock (a Variant and how much of it per item). Admin-managed like the catalog; archived, never deleted. At checkout the server checks the choices against the product and prices them from the catalog; the sale line copies them, its unit price and cost include them, and every discount, VAT and refund then works on the full line.
_Avoid_: Add-on or Option for the record itself (an add-on is just a modifier that uses stock).

**Unit**:
How a Variant is counted (pc, kg, L). Its precision is how many decimal places a quantity may have: 0 for pc, 3 for kg.

**Archived**:
Hidden from the catalog and the register, but kept. Products, Variants and Categories are archived, never deleted, because stock movements and sales point at them.

**Money and quantities**:
Money is whole centavos (`14500` = ₱145.00). Quantities are decimals at the Unit's precision, never floats, and travel as strings (`"1.500"`).

**Cost**:
What the store pays per unit, as opposed to the selling price. Only Admins and Users granted cost visibility ever see it. Kept by **moving average**: every delivery with a unit cost (a Goods receipt's accepted goods, a restock) averages into it — what was on hand across all Locations at the old cost, plus what arrived at its unit cost. With nothing on hand, or no cost yet, the delivery's unit cost becomes the cost. Each movement keeps its own unit cost, so the history is never lost. Purchasing documents show money only with cost visibility; lines entered without it take the item's current cost.

**File**:
One object in storage (Cloudflare R2): its key, purpose (`PRODUCT_IMAGE` for now), type, size and who uploaded it. Whatever has a file links to its File by id and never stores the key itself. A File is `PENDING` from the moment an upload URL is handed out until something first uses it and the object is confirmed, then `UPLOADED`. Files nothing uses are deleted, object and row together.
_Avoid_: Image, Asset, Attachment for the record itself.

**Location (StockLocation)**:
A place stock is kept: a `STORE` (sells) or a `WAREHOUSE` (only keeps stock; checkout there is refused). Exactly one is the default, always an active store ("Main store" is seeded): where a sale or stock change goes when the request names none. Archived, never deleted, and only once nothing is in stock there and it isn't the default. Admin-managed.
_Avoid_: Branch, Outlet, Site.

**Location access (UserLocation)**:
Which locations an Employee works at. None assigned means the default location only; Admins work everywhere. Reading or changing stock, and ringing up sales, at a location someone doesn't work at is refused (`LocationService.resolve`). Not in the access token, so changing it signs no one out.

**Supplier**:
Who the business buys from: the anchor for purchasing documents. Name unique ignoring case; an optional uppercase code; payment terms in days. Archived, never deleted. Seeing them needs `PURCHASING_VIEW`, changing them `PURCHASING_MANAGE`.
_Avoid_: Vendor.

**Customer**:
Someone who buys, so their sales can be found again. Optional on a Sale. Phone (spaces and dashes removed) and email (lowercase) are unique when set. Anyone signed in can look one up or quick-add one with a name and phone at the register; editing, archiving and seeing what they spend need `CUSTOMERS_MANAGE`. An Admin can change a past sale's customer (logged). Separate from the Senior/PWD name and ID, which belong to the discount.

**Stock level (StockLevel)**:
How much of a Variant is on hand at a Location. Only changes together with a Stock movement, in one transaction, with the row locked.

**Stock movement**:
One entry in the append-only stock ledger: `INITIAL` (opening stock), `RESTOCK` (an unplanned delivery recorded straight onto stock), `RECEIPT` (a confirmed Goods receipt's accepted goods), `ADJUSTMENT` (signed correction), `COUNT` (physical count; records the difference), `WASTE` (spoiled or lost), `SALE`, `RETURN` (back from a void or refund), `TRANSFER_OUT` / `TRANSFER_IN` (a Stock transfer leaving and arriving), `PURCHASE_RETURN` (sent back to a supplier). Records the signed quantity, the balance after it, who did it, who approved it when an Admin let stock go below zero, a reason note, a reason code for hand corrections (`DAMAGED`, `MISSING`, `EXPIRED`, `CORRECTION`, `FOUND`, `OTHER`), and the one document behind it: the sale (plus the refund, for a refund's returns), the transfer, the goods receipt or the purchase return. Only quantities actually received or accepted back ever increase stock: rejected, damaged or not-accepted goods never do.

**Stock transfer**:
Stock sent from one Location to another, numbered `TR-000123`. A draft moves nothing; dispatching takes every line out of the source (`TRANSFER_OUT`) in one transaction; receiving adds what arrived at the destination (`TRANSFER_IN`). Arriving short needs a reason per line, makes it `PARTIALLY_RECEIVED`, and the missing quantity is never added. Needs `INVENTORY_TRANSFER`; dispatching needs to work at the source, receiving at the destination.
_Avoid_: Transaction (that word is for the database).

**Purchase order (PO)**:
What the store ordered from a Supplier, for delivery to a Location, numbered `PO-000123`. Each line copies the item's name, SKU and unit, with the quantity ordered and the agreed unit cost (blank when not known yet). `DRAFT` (changeable, expects nothing) → `ORDERED` (sent) → `PARTIALLY_RECEIVED` → `RECEIVED`; `CLOSED` ends it short, dropping the backorder; `CANCELLED` drops it before anything arrived. Outstanding per line = ordered − received (accepted). Seen by people who work where it's delivered; needs `PURCHASING_VIEW`, changing it `PURCHASING_MANAGE`.
_Avoid_: Order alone (a Sale is never an order), Requisition.

**Goods receipt (GRN)**:
A delivery counted at the door, against a Purchase order or without one, numbered `GRN-000123`. Each line splits what was received into accepted, damaged and rejected (with a reason for anything turned away). A draft changes nothing; confirming adds only the accepted quantity to stock (`RECEIPT`), averages its unit cost into the item's Cost, and fills in the order's received and rejected quantities. More than ordered is refused unless an Admin allows it. Several receipts can fill one order (partial deliveries).
_Avoid_: Delivery receipt (that's the supplier's paper, kept as the receipt's reference).

**Supplier invoice**:
What a Supplier billed, with their invoice number (unique per supplier, stored uppercase). Total = subtotal + VAT; due date defaults to the invoice date plus the supplier's payment terms. Each line is linked to the order and/or receipt line it bills for and matched against them — `QTY_MISMATCH` (not what was accepted), `PRICE_MISMATCH` (not the agreed cost) or `MATCHED` — which flags, never blocks. `UNPAID` → `PARTIALLY_PAID` → `PAID` as payments and credits come in; `VOID` only before anything was paid or credited. Needs `SUPPLIER_PAYMENTS`.

**Supplier payment**:
Money paid to a Supplier, numbered `PAY-000123`, spread across their invoices: allocations must add up to the amount, and none may exceed an invoice's balance (invoices are locked while paying, so two payments can't both use one balance). Voided with a reason, never deleted; voiding gives the invoices their balance back. The cash-out side of cash flow.

**Purchase return**:
Goods sent back to a Supplier, numbered `PR-000123`, each line with a reason (`DEFECTIVE`, `WRONG_ITEM`, `EXPIRED`, `OVER_DELIVERY`, `OTHER`). Lines from stock leave stock when it's sent (`PURCHASE_RETURN`); damaged or rejected goods from a receipt never entered stock, so they're recorded and nothing moves. Settled as a `CREDIT` (on one invoice, or held against the supplier's balance), a `REPLACEMENT` (a draft goods receipt for the same goods, linked) or a `REFUND`. Needs `PURCHASING_MANAGE`; a credit or refund also `SUPPLIER_PAYMENTS`.

**Supplier balance**:
What the store owes a Supplier: the balances of their open invoices, less credits not applied to a particular invoice.

**Sale**:
One checkout at one store Location, with a receipt number that counts up across the business. It copies each item's name, price and cost at that moment, so later catalog changes never rewrite what was sold. Prices come from the catalog, never from the register. Taking the stock, writing the sale and its payments happen in one transaction.
_Avoid_: Order, Transaction.

**Order discount / Line discount**:
A line discount comes off one item; an order discount (an amount or a percentage, always with a reason) comes off the whole sale and is shared across its lines in proportion, so each line knows exactly what was paid for it.

**Senior/PWD discount**:
The Philippine Senior Citizen / PWD discount on the items for that person's own use: VAT comes off first (VAT-registered store), then 20%. Needs their ID number and name. Never combined with another discount on the same item, and a sale with one can't have an order discount.

**VAT-registered**:
A store setting. Prices always include 12% VAT; when the store is registered, each sale records its VATable sales, VAT and VAT-exempt sales for the receipt.

**Notification**:
Something worth knowing, written when it happens (`NotificationService.on…`), never worked out later: stock that just went low or ran out (on the crossing only; written in the stock change's transaction), a refund or void, an invited employee joining, a store setup change. Admins see all; employees only stock alerts, with `INVENTORY_VIEW`. Whoever caused one doesn't get it. Read state is per person.

**Void / Refund (sales return)**:
Admin only. A void cancels a whole sale that has no refunds, always with a reason; nothing left the store, so everything (add-ons a modifier used too) goes back on the shelf with RETURN movements. A refund — a sales return — returns some quantity of some items, paying back each item's share of what was actually paid, with a reason code (`DEFECTIVE`, `WRONG_ITEM`, `CHANGED_MIND`, `EXPIRED`, `OTHER` — which needs a note) and, per line, a disposition: `RESTOCK` (back on the shelf: RETURN), `DAMAGED` (came back unsellable: RETURN then WASTE with reason DAMAGED, so stock doesn't rise but the ledger shows it) or `NOT_RETURNED` (money back, goods kept: nothing moves). Only sellable returns ever increase stock.
_Avoid_: Return alone for a Purchase return (goods sent back to a supplier).

**Sales reports**:
Sales by period, product, category, cashier and payment method, discounts and refunds, and gross profit, for any window (store time zone). Need `REPORTS_VIEW` (store-wide, within the Locations the person works at); gross profit also `COST_VIEW`. Built on the same queries as the dashboard, so they reconcile with the Sales page: voided sales never count, refunds come off the sale they belong to. Items sold without a cost are left out of gross profit and listed separately.

**Business reports**:
The owner's consolidated figures: sales performance (against the period just before), purchasing analysis, inventory valuation (start and end of a period, turnover = cost of goods sold ÷ average stock), profit and loss, revenue vs. expenses by month, and cash flow. Need `REPORTS_VIEW` and `COST_VIEW`; what's owed and paid to suppliers also `SUPPLIER_PAYMENTS`. They only add up what the module reports work out, so they reconcile with them. The app records no operating expenses (rent, payroll): profit stops at **gross profit**, and "expenses" are the cost of goods sold and what suppliers invoiced, shown side by side, never added together. Stock at a past moment is what's on hand now less every movement since, at today's cost.

**Store preferences**:
Defaults that new documents start from, set by Admins in Settings: payment terms for suppliers without their own, the receiving Location for purchase orders and deliveries, whether anyone may receive more than a PO ordered, the low-stock line new items start with, the slow-mover window, and whether a returned item starts on Restock or the cashier picks each time. Changing one never changes a document already made.

## Example dialogue

> Dev: "Can a new cashier just sign in with Google?"
> Domain expert: "Only after an Admin adds them with that email. Google links to the account the Admin made; it never makes one."

> Dev: "If we disable someone mid-shift, how long can they keep working?"
> Domain expert: "Not at all — disabling revokes them, so their very next request fails."
