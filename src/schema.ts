import { doublePrecision, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

const when = (name: string) => timestamp(name, { withTimezone: true });

export const clients = pgTable("clients", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  /** Always lower case. Also the tag the Modal service files this family's documents under. */
  email: text("email").notNull().unique(),
  /** First-time password, encrypted, so admin can pass it on. Cleared once the client has chosen their own. */
  firstPasswordEnc: text("first_password_enc"),
  firstPasswordHash: text("first_password_hash"),
  passwordHash: text("password_hash"),
  createdAt: when("created_at").notNull().defaultNow(),
});

export const interviews = pgTable(
  "interviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    elder: text("elder").notNull(),
    recordedOn: text("recorded_on").notNull(),
    html: text("html").notNull(),
    facts: text("facts").notNull().default(""),
    audioName: text("audio_name").notNull(),
    audioDuration: doublePrecision("audio_duration").notNull(),
    audioPeaks: jsonb("audio_peaks").$type<number[] | null>(),
    /** Set once the recording has really arrived in storage. Null means there is nothing to play. */
    audioKey: text("audio_key"),
    digest: text("digest").$type<"waiting" | "digesting" | "digested" | "failed">().notNull().default("waiting"),
    digestError: text("digest_error"),
    digestedAt: when("digested_at"),
    createdAt: when("created_at").notNull().defaultNow(),
  },
  (t) => [index("interviews_client").on(t.clientId)],
);

export const sessions = pgTable("sessions", {
  tokenHash: text("token_hash").primaryKey(),
  /** "signup" is the short step between the first-time password and choosing your own. */
  kind: text("kind").$type<"admin" | "client" | "signup">().notNull(),
  clientId: uuid("client_id").references(() => clients.id, { onDelete: "cascade" }),
  expiresAt: when("expires_at").notNull(),
});

export const attempts = pgTable("attempts", {
  key: text("key").primaryKey(),
  tries: integer("tries").notNull().default(0),
  locks: integer("locks").notNull().default(0),
  lockedUntil: when("locked_until"),
});

export type ClientRow = typeof clients.$inferSelect;
export type InterviewRow = typeof interviews.$inferSelect;
