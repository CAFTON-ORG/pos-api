# Cafton POS API

Backend for a single store's point-of-sale web app (Express + Prisma/Postgres + Redis). Not multi-tenant: one store, one set of staff.

## Language

**User**:
A staff account — someone who can sign in to the POS. Every User is created by an Admin (or by the seed script, for the first Admin); there is no self-registration. Email is always stored lowercase. Users are never hard-deleted, because sales and other records point at them; they are disabled instead.

**Role**:
`ADMIN` (the store owner/manager: manages employees and everything else) or `EMPLOYEE` (register staff). Stored on the User and carried in the access token. Enforced by `requireRole` on routes and by row-level checks in services.
_Avoid_: Owner, Cashier, Staff as role names — they are job descriptions, not roles here.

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

## Example dialogue

> Dev: "Can a new cashier just sign in with Google?"
> Domain expert: "Only after an Admin adds them with that email. Google links to the account the Admin made; it never makes one."

> Dev: "If we disable someone mid-shift, how long can they keep working?"
> Domain expert: "Not at all — disabling revokes them, so their very next request fails."
