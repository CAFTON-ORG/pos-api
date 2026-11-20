// src/app.ts
import "./utils/node-buffer-polyfill.util";
import express from "express";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import router from "./routes";
import healthRoute from "./routes/health.route";
import { isDev, CORS_ORIGIN } from "./config";
import cors from "cors";
import { createServer } from "http";
import { Server } from "socket.io";
import events from "./events";
import { authLimiter, generalLimiter } from "./middleware/rate-limit.middleware";

// Builds the app only. Connecting to Postgres and Redis, the nightly jobs and
// listening happen in server.ts, so the specs can import this without any of them.
const app = express();

app.set("trust proxy", 1);

// Credentialed requests (the refresh-token cookie) need explicit origins —
// browsers reject them against a "*" origin.
app.use(
  cors({
    origin: isDev ? true : CORS_ORIGIN,
    credentials: true,
  }),
);

app.use(express.json());
app.use(cookieParser());

// Before the rate limits: the host's health check polls it.
app.use("/api/health", healthRoute);

if (!isDev) {
  app.use(generalLimiter);
  app.use(["/api/auth/login", "/api/auth/forgot-password"], authLimiter);
}

// Set up security headers
app.use(helmet());
app.disable("x-powered-by");

// Use router for routing
app.use("/api", router);

const server = createServer(app);

export const io = new Server(server, {
  cors: {
    origin: isDev ? true : CORS_ORIGIN,
    credentials: true,
  },
});

events(io);

export default server;
