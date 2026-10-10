// src/app.ts
import "./utils/node-buffer-polyfill.util";
import express from "express";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import prisma from "./utils/prisma";
import router from "./routes";
import { isDev, CORS_ORIGIN } from "./config";
import setup from "./setup";
import cors from "cors";
import { createServer } from "http";
import { Server } from "socket.io";
import events from "./events";
import startJobs from "./jobs";
import { authLimiter, generalLimiter } from "./middleware/rate-limit.middleware";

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

// Connect to the database
prisma
  .$connect()
  .then(async () => {
    // Run setup
    await setup();
    // Schedule nightly maintenance jobs (expired session cleanup)
    startJobs();
  })
  .catch((err: unknown) => {
    console.log(err);
  });

export default server;
