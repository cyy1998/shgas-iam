CREATE INDEX "access_token_user_session_id_idx" ON "access_token" ("user_session_id");--> statement-breakpoint
CREATE INDEX "authorization_code_user_session_id_idx" ON "authorization_code" ("user_session_id");--> statement-breakpoint
CREATE INDEX "authorization_code_client_session_id_idx" ON "authorization_code" ("client_session_id");--> statement-breakpoint
CREATE INDEX "authorization_code_issued_refresh_family_id_idx" ON "authorization_code" ("issued_refresh_family_id");--> statement-breakpoint
CREATE INDEX "client_session_user_session_id_idx" ON "client_session" ("user_session_id");--> statement-breakpoint
CREATE INDEX "client_session_expires_at_idx" ON "client_session" ("expires_at");--> statement-breakpoint
CREATE INDEX "refresh_token_family_user_session_id_idx" ON "refresh_token_family" ("user_session_id");