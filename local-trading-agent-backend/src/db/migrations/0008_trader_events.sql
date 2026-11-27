CREATE TABLE "trader_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at_ms" bigint NOT NULL,
	"kind" text NOT NULL,
	"symbol" text,
	"reason" text NOT NULL,
	"recorded_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trader_events_kind" CHECK ("trader_events"."kind" in ('startup', 'paused', 'tick', 'data_health', 'candidate', 'error', 'kill', 'flatten_requested', 'flatten_done', 'preflight', 'report', 'stopped'))
);
--> statement-breakpoint
CREATE INDEX "trader_events_kind_time" ON "trader_events" USING btree ("kind","at_ms");