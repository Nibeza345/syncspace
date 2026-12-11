CREATE TYPE "public"."conversation_kind" AS ENUM('channel', 'dm', 'group_dm');--> statement-breakpoint
CREATE TYPE "public"."conversation_visibility" AS ENUM('public', 'private');--> statement-breakpoint
CREATE TABLE "conversation_members" (
	"conversation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"last_read_sequence" bigint DEFAULT 0 NOT NULL,
	"last_read_at" timestamp with time zone,
	"added_by" uuid,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_members_pkey" PRIMARY KEY("conversation_id","user_id"),
	CONSTRAINT "conversation_members_last_read" CHECK ("conversation_members"."last_read_sequence" >= 0)
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" "conversation_kind" NOT NULL,
	"visibility" "conversation_visibility" NOT NULL,
	"name" text,
	"topic" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"dm_key" text,
	"last_sequence" bigint DEFAULT 0 NOT NULL,
	"last_message_sequence" bigint DEFAULT 0 NOT NULL,
	"last_message_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "conversations_workspace_id_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "conversations_visibility" CHECK ("conversations"."kind" = 'channel' OR "conversations"."visibility" = 'private'),
	CONSTRAINT "conversations_name_kind" CHECK (("conversations"."kind" = 'channel') = ("conversations"."name" IS NOT NULL)),
	CONSTRAINT "conversations_name_format" CHECK ("conversations"."name" IS NULL OR (char_length("conversations"."name") BETWEEN 1 AND 80 AND "conversations"."name" ~ '^[a-z0-9][a-z0-9-]*$')),
	CONSTRAINT "conversations_topic_length" CHECK ("conversations"."topic" IS NULL OR char_length("conversations"."topic") <= 250),
	CONSTRAINT "conversations_dm_key_kind" CHECK (("conversations"."kind" = 'channel') = ("conversations"."dm_key" IS NULL)),
	CONSTRAINT "conversations_dm_key_format" CHECK ("conversations"."dm_key" IS NULL OR "conversations"."dm_key" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "conversations_default_public_channel" CHECK (NOT "conversations"."is_default" OR ("conversations"."kind" = 'channel' AND "conversations"."visibility" = 'public')),
	CONSTRAINT "conversations_sequences" CHECK ("conversations"."last_message_sequence" >= 0 AND "conversations"."last_message_sequence" <= "conversations"."last_sequence")
);
--> statement-breakpoint
CREATE TABLE "message_mentions" (
	"message_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_mentions_pkey" PRIMARY KEY("message_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"sequence" bigint NOT NULL,
	"updated_sequence" bigint NOT NULL,
	"author_id" uuid NOT NULL,
	"client_message_id" uuid NOT NULL,
	"body" text NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"deleted_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_workspace_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "messages_sequence_positive" CHECK ("messages"."sequence" > 0),
	CONSTRAINT "messages_updated_sequence" CHECK ("messages"."updated_sequence" >= "messages"."sequence"),
	CONSTRAINT "messages_body_length" CHECK (char_length("messages"."body") <= 4000),
	CONSTRAINT "messages_tombstone_body" CHECK ("messages"."deleted_at" IS NULL OR "messages"."body" = '')
);
--> statement-breakpoint
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_conversation_fk" FOREIGN KEY ("workspace_id","conversation_id") REFERENCES "public"."conversations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_members"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_mentions" ADD CONSTRAINT "message_mentions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_mentions" ADD CONSTRAINT "message_mentions_message_fk" FOREIGN KEY ("workspace_id","message_id") REFERENCES "public"."messages"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_deleted_by_users_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_fk" FOREIGN KEY ("workspace_id","conversation_id") REFERENCES "public"."conversations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_members_user_idx" ON "conversation_members" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_channel_name_key" ON "conversations" USING btree ("workspace_id",lower("name")) WHERE "conversations"."kind" = 'channel' AND "conversations"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_dm_key" ON "conversations" USING btree ("workspace_id","dm_key") WHERE "conversations"."dm_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_default_key" ON "conversations" USING btree ("workspace_id") WHERE "conversations"."is_default";--> statement-breakpoint
CREATE INDEX "conversations_public_idx" ON "conversations" USING btree ("workspace_id","name") WHERE "conversations"."kind" = 'channel' AND "conversations"."visibility" = 'public' AND "conversations"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "conversations_deleted_at_idx" ON "conversations" USING btree ("deleted_at") WHERE "conversations"."deleted_at" IS NOT NULL;--> statement-breakpoint
-- Hand-edited (SCHEMA §4.13, §7): INCLUDE makes unread counts index-only scans.
CREATE UNIQUE INDEX "messages_conversation_sequence_key" ON "messages" USING btree ("conversation_id","sequence") INCLUDE ("author_id","deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_idempotency_key" ON "messages" USING btree ("conversation_id","author_id","client_message_id");--> statement-breakpoint
CREATE INDEX "messages_conversation_updated_idx" ON "messages" USING btree ("conversation_id","updated_sequence");--> statement-breakpoint
ALTER TABLE "invitation_channels" ADD CONSTRAINT "invitation_channels_conversation_fk" FOREIGN KEY ("workspace_id","conversation_id") REFERENCES "public"."conversations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Hand-written backfill (M3a): every live workspace gets its default channel,
-- "general", created by the workspace's creator, and every current member
-- except guests joins it with last_read_sequence at the head (0: no messages).
INSERT INTO "conversations" ("id", "workspace_id", "kind", "visibility", "name", "is_default", "created_by")
SELECT uuidv7(), "w"."id", 'channel', 'public', 'general', true, "w"."created_by"
FROM "workspaces" "w"
WHERE "w"."deleted_at" IS NULL;--> statement-breakpoint
INSERT INTO "conversation_members" ("conversation_id", "user_id", "workspace_id", "last_read_sequence", "last_read_at")
SELECT "c"."id", "wm"."user_id", "wm"."workspace_id", "c"."last_message_sequence", now()
FROM "conversations" "c"
JOIN "workspace_members" "wm" ON "wm"."workspace_id" = "c"."workspace_id"
WHERE "c"."is_default" AND "wm"."role" <> 'guest';
