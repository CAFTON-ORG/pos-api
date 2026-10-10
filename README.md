# Restful API Template

This is a Node.js TypeScript project that implements a RESTful API using Express.js, Prisma (PostgreSQL), and Redis, and follows a layered (routes → controllers → services → repositories) architecture. It also utilizes `express-rate-limit` and `helmet` for enhanced security, and Socket.IO for realtime events.

## Project Structure

The project is structured into several components that work together to handle HTTP requests and interact with the database:

### Prisma

- `prisma/schema.prisma` is the single source of truth for the data model (currently just `Todo`/`TodoStatus`, used to validate the setup end-to-end). Running `npx prisma generate` produces a typed client at `src/generated/prisma` (gitignored, regenerated on install).

### Utils

- `utils/prisma.ts` builds the shared `PrismaClient` instance, wired to Postgres via the `@prisma/adapter-pg` driver adapter.
- `utils/redis.util.ts` manages the Redis connection.
- `utils/logger.ts` configures Winston (console + file transports).

### Config

- `config.ts` loads environment variables via `dotenv` and exports them as typed constants (`DATABASE_URL`, `REDIS_HOST`/`REDIS_PORT`/`REDIS_PASSWORD`, JWT/mailer secrets, etc.).

### Repositories

- The `repositories` directory contains functions that talk to the database through the Prisma client. These handle operations such as creating, updating, and deleting records.

### Services

- The `services` directory contains modules that encapsulate business logic. They rely on the repositories to perform database operations.

### Controllers

- The `controllers` directory handles HTTP requests and responses. They validate input, call services, and shape the response back to the client.

### Routes

- The `routes` directory organizes route files per resource. `index.ts` is the main router that combines all resource-specific routes under `/api`.

## Local infrastructure (Postgres + Redis)

This project expects a local Postgres and Redis instance. A `docker-compose.yml` is provided for both — it only runs the infra, not the API itself:

```plaintext
docker compose up -d
```

This starts Postgres on `localhost:5432` (db `zoltalk`) and Redis on `localhost:6379` (no auth, local dev only), matching the defaults in `.env`.

## Configuration

The application's configuration values are managed using the `dotenv` package. Create a `.env` file (see `.env` for the current template) with at least:

```plaintext
PORT=3000
DATABASE_URL=
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_PASSWORD=
```

Other variables used by `config.ts` (mailer, JWT secrets, etc.) can be added as those features are wired up.

## Running the Project

1. Make sure you have Node.js, Yarn, and Docker installed.

2. Start the local infra:

```plaintext
docker compose up -d
```

3. Install project dependencies:

```plaintext
yarn install
```

4. Generate the Prisma client and apply migrations:

```plaintext
npx prisma generate
npx prisma migrate dev
```

5. Start the server in development:

```plaintext
yarn dev
```

6. Or build and start it:

```plaintext
yarn build
yarn start
```

## Authentication

JWT auth for two roles, `ADMIN` and `EMPLOYEE`. There is no sign-up: an admin adds each employee, who gets an emailed link to set a password (or signs in with Google using that email).

- **Access token**: 15-minute JWT, sent as `Authorization: Bearer <token>`. Keep it in memory on the client, not localStorage.
- **Refresh token**: 7-day JWT in an httpOnly cookie scoped to `/api/auth`. Only its SHA-256 hash is stored (`UserSession`). Rotated on every refresh.
- **Google**: the web app gets an ID token from Google Identity Services and posts it to `/api/auth/google`. It only signs in users an admin already added.

First admin: set `ADMIN_EMAIL` (and optionally `ADMIN_PASSWORD`) in `.env`, then:

```plaintext
yarn db:seed
```

| Method | Path | Who |
| --- | --- | --- |
| POST | `/api/auth/login` | public |
| POST | `/api/auth/google` | public |
| POST | `/api/auth/refresh` | refresh cookie |
| POST | `/api/auth/logout` | refresh cookie |
| POST | `/api/auth/invite/accept` | public (invite token) |
| POST | `/api/auth/forgot-password/send-otp` · `verify-otp` · `reset` | public |
| GET | `/api/auth/me` | signed in |
| PATCH | `/api/auth/me/password` | signed in |
| POST | `/api/auth/logout-all` | signed in |
| GET, POST | `/api/admin/employees` | admin |
| PATCH | `/api/admin/employees/:id` | admin |
| POST | `/api/admin/employees/:id/resend-invite` · `disable` · `enable` | admin |
| DELETE | `/api/admin/employees/:id/sessions` | admin |

Sign-in, refresh, invite and reset responses are `{ message: { accessToken, user } }` and set the refresh cookie. A refresh can answer `409` when two requests from the same browser race; retry once.

## Testing

We use Mocha, Chai, and Supertest for testing. Run the tests with:

```plaintext
yarn test
```
