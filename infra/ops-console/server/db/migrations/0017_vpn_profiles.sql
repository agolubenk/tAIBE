CREATE TABLE `vpn_profiles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`agent_id` text NOT NULL,
	`label` text NOT NULL,
	`kind` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`tunnel_ip` text,
	`config_enc` text,
	`error` text DEFAULT '' NOT NULL,
	`requested_by` text DEFAULT '' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_vpn_profiles_agent` ON `vpn_profiles` (`agent_id`,`status`);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_vpn_profiles_live` ON `vpn_profiles` (`agent_id`,`label`) WHERE "vpn_profiles"."status" in ('pending', 'active', 'revoking');
