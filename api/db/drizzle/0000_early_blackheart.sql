CREATE TABLE "active_battles" (
	"battle_id" uuid PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"map_id" text NOT NULL,
	"player_1_id" uuid NOT NULL,
	"player_2_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"start_attempt_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"process_id" text NOT NULL,
	CONSTRAINT "active_battles_mode_check" CHECK ("active_battles"."mode" = 'friend'),
	CONSTRAINT "active_battles_distinct_players" CHECK ("active_battles"."player_1_id" <> "active_battles"."player_2_id")
);
--> statement-breakpoint
CREATE TABLE "battle_history" (
	"battle_id" uuid PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"map_id" text NOT NULL,
	"player_1_id" uuid NOT NULL,
	"player_2_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"winner_id" uuid,
	"finish_reason" text NOT NULL,
	"battle_result" jsonb NOT NULL,
	"finished_at" timestamp with time zone DEFAULT clock_timestamp(),
	CONSTRAINT "battle_history_mode_check" CHECK ("battle_history"."mode" = 'friend'),
	CONSTRAINT "battle_history_distinct_players" CHECK ("battle_history"."player_1_id" <> "battle_history"."player_2_id"),
	CONSTRAINT "battle_history_winner_check" CHECK ("battle_history"."winner_id" IN ("battle_history"."player_1_id", "battle_history"."player_2_id")),
	CONSTRAINT "battle_history_reason_check" CHECK ("battle_history"."finish_reason" IN (
    'victory', 'draw', 'surrender', 'reconnect_timeout', 'both_reconnect_timeout', 'technical_interruption', 'legacy_unknown'
  ))
);
--> statement-breakpoint
CREATE TABLE "duel_invites" (
	"battle_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"map_id" text NOT NULL,
	"creator_id" uuid NOT NULL,
	"opponent_id" uuid,
	"code" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "duel_invites_code_key" UNIQUE("code"),
	CONSTRAINT "duel_invites_opponent_id_check" CHECK ("duel_invites"."opponent_id" <> "duel_invites"."creator_id"),
	CONSTRAINT "duel_invites_code_check" CHECK ("duel_invites"."code" ~ '^duel_[0-9a-f]{32}$')
);
--> statement-breakpoint
CREATE TABLE "fighter_skins" (
	"fighter_key" text NOT NULL,
	"number" integer NOT NULL,
	"name" text NOT NULL,
	"price_coins" integer NOT NULL,
	"min_rank_id" integer NOT NULL,
	CONSTRAINT "fighter_skins_pkey" PRIMARY KEY("fighter_key","number"),
	CONSTRAINT "fighter_skins_number_check" CHECK ("fighter_skins"."number" > 0),
	CONSTRAINT "fighter_skins_price_coins_check" CHECK ("fighter_skins"."price_coins" >= 0),
	CONSTRAINT "fighter_skins_check" CHECK ("fighter_skins"."number" <> 1 OR ("fighter_skins"."price_coins" = 0 AND "fighter_skins"."min_rank_id" = 1))
);
--> statement-breakpoint
CREATE TABLE "fighters" (
	"fighter_key" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"price_coins" integer NOT NULL,
	"min_rank_id" integer NOT NULL,
	CONSTRAINT "fighters_price_coins_check" CHECK ("fighters"."price_coins" >= 0)
);
--> statement-breakpoint
CREATE TABLE "player_fighter_skins" (
	"player_id" uuid NOT NULL,
	"fighter_key" text NOT NULL,
	"number" integer NOT NULL,
	"is_selected" boolean DEFAULT false NOT NULL,
	CONSTRAINT "player_fighter_skins_pkey" PRIMARY KEY("player_id","fighter_key","number"),
	CONSTRAINT "player_fighter_skins_number_check" CHECK ("player_fighter_skins"."number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "player_fighters" (
	"player_id" uuid NOT NULL,
	"fighter_key" text NOT NULL,
	"is_selected" boolean DEFAULT false NOT NULL,
	CONSTRAINT "player_fighters_pkey" PRIMARY KEY("player_id","fighter_key")
);
--> statement-breakpoint
CREATE TABLE "player_weapons" (
	"player_id" uuid NOT NULL,
	"weapon_key" text NOT NULL,
	"level" integer NOT NULL,
	"extra_uses" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "player_weapons_pkey" PRIMARY KEY("player_id","weapon_key"),
	CONSTRAINT "player_weapons_extra_uses_check" CHECK ("player_weapons"."extra_uses" >= 0)
);
--> statement-breakpoint
CREATE TABLE "players" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"provider_user_id" text NOT NULL,
	"nickname" text NOT NULL,
	"avatar_url" text,
	"xp" integer DEFAULT 0 NOT NULL,
	"coins" integer DEFAULT 0 NOT NULL,
	"banned" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "players_provider_provider_user_id_key" UNIQUE("provider","provider_user_id"),
	CONSTRAINT "players_xp_check" CHECK ("players"."xp" >= 0),
	CONSTRAINT "players_coins_check" CHECK ("players"."coins" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ranks" (
	"id" integer PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name_en" text NOT NULL,
	"name_ru" text NOT NULL,
	"min_xp" integer NOT NULL,
	"max_hp" integer NOT NULL,
	"icon" varchar,
	CONSTRAINT "ranks_code_key" UNIQUE("code"),
	CONSTRAINT "ranks_min_xp_key" UNIQUE("min_xp"),
	CONSTRAINT "ranks_min_xp_check" CHECK ("ranks"."min_xp" >= 0),
	CONSTRAINT "ranks_max_hp_check" CHECK ("ranks"."max_hp" > 0)
);
--> statement-breakpoint
CREATE TABLE "weapon_levels" (
	"weapon_key" text NOT NULL,
	"level" integer NOT NULL,
	"price_coins" integer NOT NULL,
	"min_rank_id" integer NOT NULL,
	CONSTRAINT "weapon_levels_pkey" PRIMARY KEY("weapon_key","level"),
	CONSTRAINT "weapon_levels_level_check" CHECK ("weapon_levels"."level" >= 1),
	CONSTRAINT "weapon_levels_price_coins_check" CHECK ("weapon_levels"."price_coins" >= 0)
);
--> statement-breakpoint
CREATE TABLE "weapons" (
	"weapon_key" text PRIMARY KEY NOT NULL,
	"base_uses" integer,
	"max_uses" integer,
	"extra_use_price_coins" integer,
	CONSTRAINT "weapons_base_uses_check" CHECK ("weapons"."base_uses" = 1),
	CONSTRAINT "weapons_check" CHECK (
    ("weapons"."base_uses" IS NULL AND "weapons"."max_uses" IS NULL AND "weapons"."extra_use_price_coins" IS NULL) OR
    ("weapons"."base_uses" IS NOT NULL AND "weapons"."max_uses" IS NOT NULL AND "weapons"."max_uses" > "weapons"."base_uses"
      AND "weapons"."extra_use_price_coins" IS NOT NULL AND "weapons"."extra_use_price_coins" > 0)
  )
);
--> statement-breakpoint
ALTER TABLE "active_battles" ADD CONSTRAINT "active_battles_battle_id_duel_invites_battle_id_fk" FOREIGN KEY ("battle_id") REFERENCES "public"."duel_invites"("battle_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "active_battles" ADD CONSTRAINT "active_battles_player_1_id_players_id_fk" FOREIGN KEY ("player_1_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "active_battles" ADD CONSTRAINT "active_battles_player_2_id_players_id_fk" FOREIGN KEY ("player_2_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "battle_history" ADD CONSTRAINT "battle_history_battle_id_duel_invites_battle_id_fk" FOREIGN KEY ("battle_id") REFERENCES "public"."duel_invites"("battle_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "battle_history" ADD CONSTRAINT "battle_history_player_1_id_players_id_fk" FOREIGN KEY ("player_1_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "battle_history" ADD CONSTRAINT "battle_history_player_2_id_players_id_fk" FOREIGN KEY ("player_2_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "duel_invites" ADD CONSTRAINT "duel_invites_creator_id_players_id_fk" FOREIGN KEY ("creator_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "duel_invites" ADD CONSTRAINT "duel_invites_opponent_id_players_id_fk" FOREIGN KEY ("opponent_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fighter_skins" ADD CONSTRAINT "fighter_skins_fighter_key_fighters_fighter_key_fk" FOREIGN KEY ("fighter_key") REFERENCES "public"."fighters"("fighter_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fighter_skins" ADD CONSTRAINT "fighter_skins_min_rank_id_ranks_id_fk" FOREIGN KEY ("min_rank_id") REFERENCES "public"."ranks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fighters" ADD CONSTRAINT "fighters_min_rank_id_ranks_id_fk" FOREIGN KEY ("min_rank_id") REFERENCES "public"."ranks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player_fighter_skins" ADD CONSTRAINT "player_fighter_skins_player_id_fighter_key_fkey" FOREIGN KEY ("player_id","fighter_key") REFERENCES "public"."player_fighters"("player_id","fighter_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player_fighter_skins" ADD CONSTRAINT "player_fighter_skins_fighter_key_number_fkey" FOREIGN KEY ("fighter_key","number") REFERENCES "public"."fighter_skins"("fighter_key","number") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player_fighters" ADD CONSTRAINT "player_fighters_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player_fighters" ADD CONSTRAINT "player_fighters_fighter_key_fighters_fighter_key_fk" FOREIGN KEY ("fighter_key") REFERENCES "public"."fighters"("fighter_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player_weapons" ADD CONSTRAINT "player_weapons_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player_weapons" ADD CONSTRAINT "player_weapons_weapon_key_level_fkey" FOREIGN KEY ("weapon_key","level") REFERENCES "public"."weapon_levels"("weapon_key","level") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weapon_levels" ADD CONSTRAINT "weapon_levels_weapon_key_weapons_weapon_key_fk" FOREIGN KEY ("weapon_key") REFERENCES "public"."weapons"("weapon_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weapon_levels" ADD CONSTRAINT "weapon_levels_min_rank_id_ranks_id_fk" FOREIGN KEY ("min_rank_id") REFERENCES "public"."ranks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "active_battles_process_id_idx" ON "active_battles" USING btree ("process_id");--> statement-breakpoint
CREATE INDEX "duel_invites_creator_expiry" ON "duel_invites" USING btree ("creator_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "player_fighter_skins_selected_uidx" ON "player_fighter_skins" USING btree ("player_id","fighter_key") WHERE "player_fighter_skins"."is_selected" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "player_fighters_selected_uidx" ON "player_fighters" USING btree ("player_id") WHERE "player_fighters"."is_selected" = true;