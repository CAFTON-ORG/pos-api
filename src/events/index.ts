import { Server } from "socket.io";
import realtimeEvents from "./realtime.events";

export default function events(io: Server) {
  realtimeEvents(io);
}
