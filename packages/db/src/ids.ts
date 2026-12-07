import { v7 } from "uuid";

/** New UUIDv7 primary key (ADR 0013). */
export function newId(): string {
  return v7();
}
