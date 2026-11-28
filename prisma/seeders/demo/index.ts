import prisma from "../../../src/utils/prisma";
import TenantContext from "../../../src/utils/tenant-context";
import BusinessService from "../../../src/services/business.service";
import { seedAdmin } from "../admin.seeder";
import { Random, at, hhmm, minutesNow, realNow, runAt, setNow, startClock, stopClock } from "./clock";
import { assertSafeToSeed, wipeDatabase } from "./guard";
import {
  archiveCustomers,
  demoOwner,
  disableFormer,
  inviteEmployee,
  openKiosk,
  seedPeople,
  type Person,
} from "./people.seeder";
import { archiveSeasonal, seedCatalog } from "./catalog.seeder";
import { Purchasing } from "./purchasing";
import { Sales } from "./sales";
import { StockMirror, type Event, type World } from "./world";

export { DemoSeedRefused } from "./guard";
export { STAFF, demoPassword } from "./people.seeder";

/** The same seed, the same store. */
const SEED = 20261117;
/**
 * Sales rung up at once, each on its own clock. Every checkout is a dozen round
 * trips to the database, so this is most of the speed; stock they share is
 * held for each (see StockMirror) and the database locks the rest.
 */
const CONCURRENT_SALES = 6;

/** The demo café (pos-web's landing page example). */
export const DEMO_BUSINESS = "Kapé Kanto";

export type DemoOptions = {
  /** Which business to seed (default Kapé Kanto). Seed twice with different names for two demo businesses. */
  business?: string;
  /** Days of history, ending today (default 90). */
  days?: number;
  /** Wipe the database first (base seed included). */
  reset?: boolean;
  /** Go ahead on a database that has a store's own records (see `assertSafeToSeed`). */
  force?: boolean;
  /** Progress lines; silent when left out. */
  log?: (line: string) => void;
};

/**
 * Fills the database with the demo café, Kapé Kanto: the base seed, then its
 * people, menu and `days` days of history, written through the app's services
 * as if they happened then (#45). Refuses in production, and on a database
 * that already has demo data (without `reset`) or a store's own records
 * (without `force`).
 */
export async function seedDemo({
  business = DEMO_BUSINESS,
  days = 90,
  reset = false,
  force = false,
  log = () => {},
}: DemoOptions = {}) {
  if (!Number.isInteger(days) || days < 1) throw new Error("days must be a whole number, at least 1.");
  await assertSafeToSeed({ reset, force, business });
  if (reset) {
    await wipeDatabase();
    log("Wiped the database.");
  }

  const started = Date.now();
  startClock();
  try {
    setNow(at(days - 1, hhmm("05:30")));
    // The café is its own business, made the way the app makes one; everything
    // below belongs to it.
    const owners = await demoOwner(business);
    const { id } = await BusinessService.createBusiness(owners.owner.id, { name: business });
    return await TenantContext.run(id, () => playDemo(days, log, owners, started));
  } finally {
    stopClock();
  }
}

async function playDemo(
  days: number,
  log: (line: string) => void,
  owners: { owner: Person; alsoCashier: Person | null },
  started: number,
) {
  // Your own admin account joins as an ADMIN: the demo owner is the business's OWNER.
  if (process.env.ADMIN_EMAIL) await seedAdmin({ owner: false });

  const random = new Random(SEED);
  const people = await seedPeople(random, owners);
  const suppliers = await Purchasing.seedSuppliers();
  const catalog = await seedCatalog(people);
  log(`Seeded the store, ${people.customers.length} customers, 5 suppliers and ${Object.keys(catalog.items).length} products.`);

  const world: World = {
    days,
    random,
    people,
    catalog,
    stock: new StockMirror(),
    suppliers,
    usage: new Map(),
    later: new Map(),
    invoiceNo: { kusina: 10231, bakery: 501, roaster: 2207, metro: 88410, dairy: 301 },
    milestones: {
      kioskOpens: Math.floor((days - 1) / 2),
      seasonalEnds: Math.round((days - 1) * 0.4),
      formerLeaves: Math.round((days - 1) * 0.6),
    },
    counts: { sales: 0, skipped: 0, voids: 0, refunds: 0 },
  };
  await playHistory(world, log);
  await finish(world);
  log(
    `${world.counts.sales} sales (${world.counts.voids} voided, ${world.counts.refunds} with refunds) over ${days} days, in ${Math.round((realNow().getTime() - started) / 1000)} s.`,
  );
  return world.counts;
}

/**
 * Plays the history one day at a time, oldest first. Each day's events
 * (deliveries, sales, payments, counts...) run in time order with the clock
 * set to their moment; today's stop at the current time.
 */
async function playHistory(world: World, log: (line: string) => void) {
  const purchasing = new Purchasing(world);
  const sales = new Sales(world);
  const { days, people, catalog, milestones } = world;
  const now = minutesNow();

  for (let daysAgo = days - 1; daysAgo >= 0; daysAgo--) {
    setNow(at(daysAgo, hhmm("05:45")));
    if (daysAgo === milestones.kioskOpens) await openKiosk(people);
    if (daysAgo === milestones.seasonalEnds) await archiveSeasonal(people, catalog);

    const events: Event[] = [
      ...purchasing.events(daysAgo),
      ...(world.later.get(daysAgo) ?? []),
      ...sales.events(daysAgo),
    ];
    world.later.delete(daysAgo);
    if (daysAgo === milestones.formerLeaves) events.push({ time: hhmm("21:30"), run: () => disableFormer(people) });
    if (daysAgo === Math.min(2, days - 1)) events.push({ time: hhmm("15:00"), run: () => inviteEmployee().then(() => {}) });
    if (daysAgo === 10) events.push({ time: hhmm("18:00"), run: () => archiveCustomers(people) });

    // Stable: at the same minute, purchasing (listed first) goes before sales.
    events.sort((a, b) => a.time - b.time);
    let batch: Event[] = [];
    const flush = async () => {
      await Promise.all(batch.map((event) => runAt(at(daysAgo, event.time), event.run)));
      batch = [];
    };
    for (const event of events) {
      if (daysAgo === 0 && event.time > now) continue;
      if (event.concurrent) {
        batch.push(event);
        if (batch.length >= CONCURRENT_SALES) await flush();
        continue;
      }
      await flush();
      setNow(at(daysAgo, event.time));
      await event.run();
    }
    await flush();
    if (daysAgo % 10 === 0 || daysAgo === days - 1) {
      log(`  ${days - daysAgo}/${days} days played, ${world.counts.sales} sales so far.`);
    }
  }
}

/** The state of things this morning: old notifications read, everyone's last sign-in. */
async function finish(world: World) {
  const { people, milestones } = world;
  const now = minutesNow();
  setNow(at(0, now));

  // Staff who keep up with the bell have read anything older than two days.
  const old = await prisma.notification.findMany({ where: { createdAt: { lt: at(2, 0) } }, select: { id: true, createdAt: true } });
  const readers = [people.owner, people.lead, people.stock, people.books];
  await prisma.notificationRead.createMany({
    data: old.flatMap((n) =>
      readers.map((reader) => ({ notificationId: n.id, userId: reader.id, readAt: new Date(n.createdAt.getTime() + 3_600_000) })),
    ),
    skipDuplicates: true,
  });

  const signedIn = (person: { id: string } | null, when: Date) =>
    person ? prisma.user.update({ where: { id: person.id }, data: { lastLoginAt: when } }) : null;
  const morning = Math.min(now, hhmm("06:50"));
  await signedIn(people.owner, at(0, morning));
  await signedIn(people.cashier, at(0, morning));
  await signedIn(people.kiosk, at(0, morning));
  await signedIn(people.lead, at(1, hhmm("13:55")));
  await signedIn(people.stock, at(1, hhmm("08:40")));
  await signedIn(people.books, at(Math.min(3, world.days - 1), hhmm("15:50")));
  await signedIn(people.former, at(milestones.formerLeaves, hhmm("13:55")));
}
