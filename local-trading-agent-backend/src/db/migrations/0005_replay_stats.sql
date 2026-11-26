CREATE TABLE "replay_test_runs" (
	"strategy_version" text PRIMARY KEY NOT NULL,
	"ran_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "strategy_stats" (
	"strategy_version" text NOT NULL,
	"split" text NOT NULL,
	"window_filter" text NOT NULL,
	"market_regime" text NOT NULL,
	"asset_regime" text NOT NULL,
	"n" integer NOT NULL,
	"wins" integer NOT NULL,
	"win_rate" numeric NOT NULL,
	"avg_win_r" numeric,
	"avg_loss_r" numeric,
	"expectancy_r" numeric NOT NULL,
	"expectancy_gross_r" numeric NOT NULL,
	"total_r" numeric NOT NULL,
	"cost_model_version" text NOT NULL,
	"slippage_bps" numeric NOT NULL,
	"taker_fee_bps" numeric NOT NULL,
	"half_spread_bps" numeric NOT NULL,
	"data_from_ms" bigint NOT NULL,
	"data_to_ms" bigint NOT NULL,
	"provisional" boolean DEFAULT true NOT NULL,
	"computed_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "strategy_stats_pkey" PRIMARY KEY("strategy_version","split","window_filter","market_regime","asset_regime"),
	CONSTRAINT "strategy_stats_split" CHECK ("strategy_stats"."split" in ('train', 'validation', 'test')),
	CONSTRAINT "strategy_stats_window_filter" CHECK ("strategy_stats"."window_filter" in ('all', 'd14')),
	CONSTRAINT "strategy_stats_provisional" CHECK ("strategy_stats"."provisional"),
	CONSTRAINT "strategy_stats_n" CHECK ("strategy_stats"."n" >= 0 and "strategy_stats"."wins" >= 0)
);
