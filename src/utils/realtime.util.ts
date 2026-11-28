import type { Server } from "socket.io";

/** The rooms of the /realtime namespace (see events/realtime.events.ts). */
export const businessRoom = (businessId: string) => `business:${businessId}`;
export const membershipRoom = (membershipId: string) => `membership:${membershipId}`;

let io: Server | null = null;

/**
 * Live updates to the web app over Socket.IO (pos-api#60). Only ever sent to
 * one business's room, so a business never hears another's events. Events
 * say what changed, not what it is: each client refetches through the API,
 * which applies that person's permissions.
 */
export default class Realtime {
  static attach(server: Server) {
    io = server;
  }

  static toBusiness(businessId: string, event: string, payload: Record<string, unknown> = {}) {
    io?.of("/realtime").to(businessRoom(businessId)).emit(event, payload);
  }
}
