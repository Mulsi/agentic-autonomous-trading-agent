CREATE TABLE "fills" (
	"fill_id" text PRIMARY KEY NOT NULL,
	"client_order_id" text NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"quantity" numeric NOT NULL,
	"price" numeric NOT NULL,
	"fee" numeric NOT NULL,
	"at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kill_switch" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"engaged" boolean NOT NULL,
	"reason" text NOT NULL,
	"changed_at_ms" bigint NOT NULL,
	CONSTRAINT "kill_switch_singleton" CHECK ("kill_switch"."singleton")
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"client_order_id" text PRIMARY KEY NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"type" text NOT NULL,
	"quantity" numeric NOT NULL,
	"trigger_price" numeric,
	"filled_quantity" numeric NOT NULL,
	"state" text NOT NULL,
	"position_id" text,
	"reason" text,
	"created_at_ms" bigint NOT NULL,
	"updated_at_ms" bigint NOT NULL,
	CONSTRAINT "orders_side" CHECK ("orders"."side" in ('BUY', 'SELL')),
	CONSTRAINT "orders_type" CHECK ("orders"."type" in ('MARKET', 'STOP', 'TARGET')),
	CONSTRAINT "orders_state" CHECK ("orders"."state" in ('PROPOSED', 'RISK_CHECK', 'APPROVED', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'FILLED', 'POSITION_ACTIVE', 'REJECTED', 'CANCEL_REQUESTED', 'CANCELLED', 'EXPIRED', 'FAILED', 'UNKNOWN'))
);
--> statement-breakpoint
CREATE TABLE "paper_account" (
	"at_ms" bigint PRIMARY KEY NOT NULL,
	"starting_cash" numeric NOT NULL,
	"cash" numeric NOT NULL,
	"equity" numeric NOT NULL,
	"realized_pnl" numeric NOT NULL,
	"fees_paid" numeric NOT NULL,
	"day_start_ms" bigint NOT NULL,
	"day_start_equity" numeric NOT NULL
);
--> statement-breakpoint
CREATE TABLE "positions" (
	"id" text PRIMARY KEY NOT NULL,
	"symbol" text NOT NULL,
	"status" text NOT NULL,
	"quantity" numeric NOT NULL,
	"initial_quantity" numeric NOT NULL,
	"cost_per_unit" numeric NOT NULL,
	"step_size" numeric NOT NULL,
	"mark" numeric,
	"entry_price" numeric NOT NULL,
	"entry_time_ms" bigint NOT NULL,
	"initial_stop" numeric NOT NULL,
	"stop" numeric NOT NULL,
	"tp1" numeric NOT NULL,
	"tp2" numeric NOT NULL,
	"trail_distance" numeric NOT NULL,
	"time_stop_at_ms" bigint NOT NULL,
	"remaining" numeric NOT NULL,
	"tp1_filled" boolean NOT NULL,
	"high_water" numeric,
	"resident_generation" integer NOT NULL,
	"opened_at_ms" bigint NOT NULL,
	"closed_at_ms" bigint,
	"close_reason" text,
	CONSTRAINT "positions_status" CHECK ("positions"."status" in ('OPEN', 'CLOSED'))
);
--> statement-breakpoint
CREATE TABLE "risk_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"symbol" text NOT NULL,
	"kind" text NOT NULL,
	"evaluated_at_ms" bigint NOT NULL,
	"approved" boolean NOT NULL,
	"check_names" text[] NOT NULL,
	"check_values" text[] NOT NULL,
	"check_limits" text[] NOT NULL,
	"check_passes" boolean[] NOT NULL,
	"quantity" numeric,
	"recorded_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "risk_events_kind" CHECK ("risk_events"."kind" in ('entry', 'exit'))
);
--> statement-breakpoint
CREATE TABLE "trade_entry_counter" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"symbol" text NOT NULL,
	"entered_at_ms" bigint NOT NULL,
	"risk_event_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fills" ADD CONSTRAINT "fills_client_order_id_orders_client_order_id_fk" FOREIGN KEY ("client_order_id") REFERENCES "public"."orders"("client_order_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trade_entry_counter" ADD CONSTRAINT "trade_entry_counter_risk_event_id_risk_events_id_fk" FOREIGN KEY ("risk_event_id") REFERENCES "public"."risk_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "positions_one_open_per_symbol" ON "positions" USING btree ("symbol") WHERE "positions"."status" = 'OPEN';--> statement-breakpoint
CREATE INDEX "trade_entry_counter_symbol_time" ON "trade_entry_counter" USING btree ("symbol","entered_at_ms");