-- Disposable aliases: a note saying what an alias was handed out for, and a
-- switch that turns it off without giving the address up. A disabled alias
-- still claims its address (the unique index is unchanged) and keeps its
-- Cloudflare routing rule, so mail for it reaches the Worker and is rejected
-- there instead of falling through to a catch-all. Existing aliases stay on.
ALTER TABLE `mailbox_aliases` ADD `label` text;--> statement-breakpoint
ALTER TABLE `mailbox_aliases` ADD `disabled` integer DEFAULT false NOT NULL;
