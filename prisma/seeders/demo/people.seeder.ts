import prisma from "../../../src/utils/prisma";
import PasswordUtil from "../../../src/utils/password.util";
import { slugify } from "../../../src/repositories/business.repository";
import MembershipRepo from "../../../src/repositories/membership.repository";
import TenantContext from "../../../src/utils/tenant-context";
import SettingsService from "../../../src/services/settings.service";
import LocationService, { type LocationViewer } from "../../../src/services/location.service";
import CustomerService from "../../../src/services/customer.service";
import type { MembershipStatus, Permission, Role } from "../../../src/generated/prisma/client";
import { DEMO_OWNER_EMAIL } from "./guard";
import type { Random } from "./clock";

/** Every demo account's password, unless DEMO_PASSWORD says otherwise. For development only. */
export const demoPassword = () => process.env.DEMO_PASSWORD || "demo1234";

type StaffKey = "owner" | "cashier" | "lead" | "stock" | "books" | "kiosk" | "former" | "invited";
type StaffDef = {
  email: string;
  name: string;
  role: Role;
  status: MembershipStatus;
  permissions: Permission[];
  /** Where they work (employees). The kiosk is added when it opens. */
  at: ("main" | "commissary" | "kiosk")[];
  /** What they do, for the list printed at the end. */
  job: string;
};

/**
 * The café's people. Each has a different set of permissions, so signing in
 * as each one shows what that role sees. `@example.com` is reserved for
 * examples (RFC 2606): no mail can reach a real person.
 */
export const STAFF: Record<StaffKey, StaffDef> = {
  owner: {
    email: DEMO_OWNER_EMAIL,
    name: "Bea Santos",
    role: "ADMIN",
    status: "ACTIVE",
    permissions: [],
    at: [],
    job: "Owner (admin): everything",
  },
  cashier: {
    email: "demo.cashier@example.com",
    name: "Paolo Reyes",
    role: "EMPLOYEE",
    status: "ACTIVE",
    permissions: [],
    at: ["main"],
    job: "Cashier at Main store: the Register and their own sales",
  },
  lead: {
    email: "demo.lead@example.com",
    name: "Migs Dela Cruz",
    role: "EMPLOYEE",
    status: "ACTIVE",
    permissions: ["INVENTORY_VIEW", "INVENTORY_ADJUST", "REPORTS_VIEW"],
    at: ["main", "kiosk"],
    job: "Shift lead: stock (view, adjust, count) and reports",
  },
  stock: {
    email: "demo.stock@example.com",
    name: "Rina Villanueva",
    role: "EMPLOYEE",
    status: "ACTIVE",
    permissions: [
      "INVENTORY_VIEW",
      "INVENTORY_RESTOCK",
      "INVENTORY_ADJUST",
      "INVENTORY_TRANSFER",
      "COST_VIEW",
      "PURCHASING_VIEW",
      "PURCHASING_MANAGE",
    ],
    at: ["main", "commissary", "kiosk"],
    job: "Inventory & purchasing: orders, deliveries, transfers, costs",
  },
  books: {
    email: "demo.books@example.com",
    name: "Carlo Mendoza",
    role: "EMPLOYEE",
    status: "ACTIVE",
    permissions: ["PURCHASING_VIEW", "SUPPLIER_PAYMENTS", "COST_VIEW", "REPORTS_VIEW"],
    at: ["main", "commissary", "kiosk"],
    job: "Bookkeeper: supplier invoices and payments, reports",
  },
  kiosk: {
    email: "demo.kiosk@example.com",
    name: "Jasmine Cruz",
    role: "EMPLOYEE",
    status: "ACTIVE",
    permissions: [],
    at: ["kiosk"],
    job: "Cashier at the Katipunan kiosk",
  },
  former: {
    email: "demo.former@example.com",
    name: "Leo Garcia",
    role: "EMPLOYEE",
    status: "ACTIVE",
    permissions: [],
    at: ["main"],
    job: "Former cashier (disabled: can't sign in)",
  },
  invited: {
    email: "demo.invited@example.com",
    name: "Ana Lim",
    role: "EMPLOYEE",
    status: "INVITED",
    permissions: [],
    at: ["main"],
    job: "Invited, hasn't accepted yet",
  },
};

export type Person = { id: string; name: string };
export type Customer = { id: string; name: string; special: { type: "SENIOR" | "PWD"; idNumber: string } | null };

export type People = {
  owner: Person;
  cashier: Person;
  lead: Person;
  stock: Person;
  books: Person;
  former: Person;
  /** Set when the kiosk opens. */
  kiosk: Person | null;
  locations: { main: string; commissary: string; kiosk: string | null };
  customers: Customer[];
};

/** How the owner acts in the services: an admin who sees costs and handles supplier money. */
export const ownerViewer = (people: People) => ({
  id: people.owner.id,
  isAdmin: true,
  canViewInventory: true,
  canViewCost: true,
  canPay: true,
  canManage: true,
});

/** How the inventory & purchasing clerk acts: an employee, so their location access is checked as in the app. */
export const stockViewer = (people: People): LocationViewer & { canPay: boolean } => ({
  id: people.stock.id,
  isAdmin: false,
  canViewInventory: true,
  canViewCost: true,
  canPay: false,
});

/**
 * A demo account, reused when it already exists (the same people can work at
 * two demo businesses). Accounts that have signed in get the demo password;
 * an invited one has no way to sign in yet.
 */
async function account(def: { email: string; name: string; status: MembershipStatus }): Promise<Person> {
  const existing = await prisma.user.findUnique({ where: { email: def.email } });
  if (existing) return { id: existing.id, name: existing.name };
  const signedIn = def.status !== "INVITED";
  const user = await prisma.user.create({
    data: {
      email: def.email,
      name: def.name,
      ...(signedIn && {
        emailVerifiedAt: new Date(),
        auths: { create: { provider: "LOCAL", passwordHash: await PasswordUtil.hash(demoPassword()) } },
      }),
    },
  });
  return { id: user.id, name: user.name };
}

/** Creates (or reuses) a demo account and makes it a member of the current business, as STAFF says. */
async function createStaff(key: Exclude<StaffKey, "owner">): Promise<Person> {
  const def = STAFF[key];
  const person = await account(def);
  await MembershipRepo.create({
    userId: person.id,
    businessId: TenantContext.businessId(),
    role: def.role,
    status: def.status,
    permissions: def.permissions,
  });
  return person;
}

/** Adds locations to a member of the current business (keeping the ones they have). */
async function assign(userId: string, locationIds: string[]) {
  const membership = await MembershipRepo.find(userId, TenantContext.businessId());
  if (!membership) return;
  await prisma.membershipLocation.createMany({
    data: locationIds.map((locationId) => ({ membershipId: membership.id, locationId })),
    skipDuplicates: true,
  });
}

/**
 * Who owns a demo business: the demo owner, or, when they already own one,
 * an owner of its own ("demo.owner.<slug>@example.com"), with the demo owner
 * working there as a cashier. So one person is OWNER of one demo business
 * and EMPLOYEE of the other, for trying the business switcher.
 */
export async function demoOwner(businessName: string): Promise<{ owner: Person; alsoCashier: Person | null }> {
  const first = await account(STAFF.owner);
  const ownsOne = (await MembershipRepo.countOwned(first.id)) > 0;
  if (!ownsOne) return { owner: first, alsoCashier: null };
  const owner = await account({
    ...STAFF.owner,
    email: `demo.owner.${slugify(businessName)}@example.com`,
    name: `Owner of ${businessName}`,
  });
  return { owner, alsoCashier: first };
}

/** The landing page's example café (pos-web `features/landing/lib/sample-cafe.ts`). */
const STORE = {
  name: "Kapé Kanto",
  address: "12 Maginhawa St., Quezon City",
  tin: "000-123-456-00000",
  phone: "0917 555 0142",
  receiptHeader: "Open daily, 7 AM to 9 PM",
  receiptFooter: "Salamat po! Come back soon.",
  invoiceTitle: "SALES INVOICE",
  showZeroRated: false,
};

/** Regulars; the seniors and PWDs carry the ID their discount is recorded with. */
const CUSTOMERS: { name: string; email?: boolean; special?: { type: "SENIOR" | "PWD"; idNumber: string } }[] = [
  { name: "Andrea Bautista", email: true },
  { name: "Joshua Tan" },
  { name: "Camille Ramos", email: true },
  { name: "Mark Anthony Flores" },
  { name: "Patricia Gomez", email: true },
  { name: "Kevin Aquino" },
  { name: "Bianca Torres", email: true },
  { name: "Rafael Santiago" },
  { name: "Nicole Mendoza" },
  { name: "Justin Navarro", email: true },
  { name: "Kimberly Castillo" },
  { name: "Paulo Fernandez" },
  { name: "Sofia Villareal", email: true },
  { name: "Gabriel Rivera" },
  { name: "Isabel Morales", email: true },
  { name: "Daniel Ocampo" },
  { name: "Hannah Lim", email: true },
  { name: "Christian Pascual" },
  { name: "Erika Domingo" },
  { name: "Miguel Salazar", email: true },
  { name: "Angela Cruz" },
  { name: "Ramon Dizon" },
  { name: "Lolita Garcia", special: { type: "SENIOR", idNumber: "QC-SC-0012345" } },
  { name: "Ernesto Valdez", special: { type: "SENIOR", idNumber: "QC-SC-0048211" } },
  { name: "Corazon Reyes", special: { type: "SENIOR", idNumber: "QC-SC-0103877" } },
  { name: "Rogelio Manalo", special: { type: "SENIOR", idNumber: "QC-SC-0091530" } },
  { name: "Jerome Sison", special: { type: "PWD", idNumber: "13-7404-000-1234567" } },
  { name: "Maricel Aguilar", special: { type: "PWD", idNumber: "13-7404-000-7654321" } },
];
/** Customers who stopped coming: archived near the end. */
const ARCHIVED_CUSTOMERS = ["Daniel Ocampo", "Ramon Dizon"];

/**
 * The store, its locations, the staff and the customers, as they were on the
 * first day of the history (#47). The kiosk and its cashier come later
 * (`openKiosk`), and the invited employee near the end (`inviteEmployee`).
 * Staff are written directly rather than invited through EmployeeService,
 * which would email them.
 */
export async function seedPeople(
  random: Random,
  { owner, alsoCashier }: { owner: Person; alsoCashier: Person | null },
): Promise<People> {
  const admin = { id: owner.id, isAdmin: true, canViewInventory: true, canViewCost: true };

  await SettingsService.updateStore(owner.id, STORE);
  await SettingsService.updateSetup(owner.id, { vatRegistered: true, allowNegativeStock: false });
  await SettingsService.updatePreferences(owner.id, { defaultPaymentTermsDays: 30, slowMoverDays: 30 });

  const main = await prisma.stockLocation.findFirstOrThrow({ where: { isDefault: true } });
  await LocationService.update(admin, main.id, { code: "MAIN", address: STORE.address, phone: STORE.phone });
  const commissary = await LocationService.create(admin, {
    name: "Commissary",
    code: "COM",
    type: "WAREHOUSE",
    address: "Unit 4, 88 Kalayaan Ave., Quezon City",
  });
  // A summer pop-up that closed before the history starts: archived, kept for its name.
  const popup = await LocationService.create(admin, { name: "Teachers Village pop-up", code: "TVP", type: "STORE" });
  await LocationService.archive(admin, popup.id);

  const where = { main: main.id, commissary: commissary.id };
  const staff: Partial<Record<StaffKey, Person>> = { owner };
  for (const key of ["cashier", "lead", "stock", "books", "former"] as const) {
    staff[key] = await createStaff(key);
    await assign(
      staff[key]!.id,
      STAFF[key].at.flatMap((place) => (place === "kiosk" ? [] : [where[place]])),
    );
  }

  if (alsoCashier) {
    await MembershipRepo.create({
      userId: alsoCashier.id,
      businessId: TenantContext.businessId(),
      role: "EMPLOYEE",
      status: "ACTIVE",
    });
    await assign(alsoCashier.id, [main.id]);
  }

  const customerViewer = { id: owner.id, isAdmin: true, canManage: true };
  const customers: Customer[] = [];
  for (const def of CUSTOMERS) {
    const words = def.name.toLowerCase().split(" ");
    const created = await CustomerService.create(customerViewer, {
      name: def.name,
      phone: `0917 ${random.digits(3)} ${random.digits(4)}`,
      email: def.email ? `${words[0]}.${words[words.length - 1]}@example.com` : null,
      notes: def.special
        ? `${def.special.type === "SENIOR" ? "Senior citizen" : "PWD"} ID ${def.special.idNumber}`
        : null,
    });
    customers.push({ id: created.id, name: def.name, special: def.special ?? null });
  }

  return {
    owner,
    cashier: staff.cashier!,
    lead: staff.lead!,
    stock: staff.stock!,
    books: staff.books!,
    former: staff.former!,
    kiosk: null,
    locations: { main: main.id, commissary: commissary.id, kiosk: null },
    customers,
  };
}

/** The Katipunan kiosk opens: a second store, its cashier, and the lead, clerk and bookkeeper working there too. */
export async function openKiosk(people: People) {
  const admin = { id: people.owner.id, isAdmin: true, canViewInventory: true, canViewCost: true };
  const kiosk = await LocationService.create(admin, {
    name: "Katipunan kiosk",
    code: "KTP",
    type: "STORE",
    address: "Stall 3, 301 Katipunan Ave., Quezon City",
  });
  people.locations.kiosk = kiosk.id;
  people.kiosk = await createStaff("kiosk");
  await assign(people.kiosk.id, [kiosk.id]);
  for (const person of [people.lead, people.stock, people.books]) await assign(person.id, [kiosk.id]);
}

/** A cashier who left: disabled, so they can't sign in, while their sales keep their name. */
export async function disableFormer(people: People) {
  const membership = await MembershipRepo.find(people.former.id, TenantContext.businessId());
  if (membership) await MembershipRepo.update(membership.id, { status: "DISABLED" });
}

/** A new hire, invited but not signed in yet. No email is sent: the invite link is made in the app. */
export async function inviteEmployee() {
  return createStaff("invited");
}

/** Customers who stopped coming. */
export async function archiveCustomers(people: People) {
  const viewer = { id: people.owner.id, isAdmin: true, canManage: true };
  for (const customer of people.customers.filter((c) => ARCHIVED_CUSTOMERS.includes(c.name))) {
    await CustomerService.setStatus(viewer, customer.id, "ARCHIVED");
  }
  people.customers = people.customers.filter((c) => !ARCHIVED_CUSTOMERS.includes(c.name));
}
