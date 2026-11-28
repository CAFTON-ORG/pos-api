import prisma from "../src/utils/prisma";
import { DemoSeedRefused, STAFF, demoPassword, seedDemo } from "./seeders/demo";

/**
 * yarn db:seed:demo [--reset] [--force] [--days N] [--business "Name"]
 *
 * Fills a development or demo database with the demo café (see
 * prisma/seeders/demo). Never runs with NODE_ENV=production.
 */
function parseArgs(argv: string[]) {
  const flag = (name: string) => argv.includes(`--${name}`);
  const value = (name: string) => {
    const arg = argv.find((a) => a.startsWith(`--${name}`));
    return arg?.includes("=") ? arg.split("=").slice(1).join("=") : arg ? argv[argv.indexOf(arg) + 1] : undefined;
  };
  const days = value("days");
  return {
    reset: flag("reset"),
    force: flag("force"),
    days: days === undefined ? undefined : Number(days),
    business: value("business"),
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  process.stdout.write("Seeding demo data...\n");
  try {
    await seedDemo({ ...options, log: (line) => process.stdout.write(`${line}\n`) });
    const accounts = Object.values(STAFF)
      .map((s) => `  ${s.email.padEnd(28)} ${s.job}`)
      .join("\n");
    process.stdout.write(`\nDemo sign-ins (password: ${demoPassword()}):\n${accounts}\n`);
  } catch (error) {
    if (error instanceof DemoSeedRefused) {
      process.stderr.write(`Not seeding: ${error.message}\n`);
    } else {
      process.stderr.write(`Demo seeding failed: ${error instanceof Error ? error.stack : error}\n`);
    }
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main();
