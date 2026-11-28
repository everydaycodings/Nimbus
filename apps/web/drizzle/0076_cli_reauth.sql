-- The command line can now delete for good, make public links and send transfers. Sign-ins approved before that
-- were told "never delete for good", so every one is signed out: people run `nimbus login` again and see the new text.
UPDATE "secret_cli_tokens" SET "revoked_at" = now() WHERE "revoked_at" IS NULL;
