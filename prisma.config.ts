import "dotenv/config";
import { defineConfig } from "prisma/config";

// Reads the environment directly rather than importing ./src/config: the Docker
// runtime image ships dist/ only, and `prisma migrate deploy` runs inside it.
// `prisma generate` runs at build time without a database URL, which is fine.
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: process.env.DATABASE_URL as string,
  },
});
