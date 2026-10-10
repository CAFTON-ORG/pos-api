import UserSessionRepo from "../repositories/user-session.repository";

/** Removes refresh sessions past their expiry, including rotated ones kept for reuse detection. */
export async function deleteExpiredSessions() {
  return { deleted: await UserSessionRepo.deleteExpired() };
}
