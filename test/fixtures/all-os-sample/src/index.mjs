// Seeded bug: the file is helper.mjs. Fine on case-insensitive file systems, "Cannot find module" on Linux.
import { greet } from "./Helper.mjs";

export function welcome(user) {
  return greet(user).toUpperCase();
}
