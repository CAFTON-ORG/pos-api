import winston from "winston";
import { isDev } from "../config";

// In production the host collects stdout, and the container's disk doesn't
// outlive a deploy, so the log files are for local development only.
const transports: winston.transport[] = [
  new winston.transports.Console(),
  ...(isDev
    ? [
        new winston.transports.File({ filename: "error.log", level: "error" }),
        new winston.transports.File({ filename: "combined.log" }),
      ]
    : []),
];

const logger = winston.createLogger({
  level: "info",
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports,
});

export default logger;
