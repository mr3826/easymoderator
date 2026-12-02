-- meta-reset-20261202.sql — Meta-domain clean-baseline reset (pilot launch)
--
-- SCOPE: remove stale Meta connectivity operational state so legitimate
-- merchants start from a clean baseline. NOTHING outside the Meta connectivity
-- domain is touched. All current meta_channels belong to INTERNAL test shops
-- (Dev Shop / Test Shop / Review Store / EasyShop) — no real-merchant data.
--
-- PRESERVED (never referenced here): users, user_shops, shops, products,
-- categories, orders, order_items, invoices, billing_lines, payments,
-- delivery_integrations, shop_pickup_locations, audit_logs, subscription/
-- pricing/commercial config, migration metadata (_migrations).
--
-- SAFETY:
--   * Wrapped in a single transaction; any guard failure rolls the whole thing back.
--   * Requires the operator to have set  SET meta_reset.confirm = 'RESET-META-20261202'.
--     Without it the DO block raises and nothing is deleted.
--   * Row counts are captured first and asserted against a ceiling so an
--     accidental scope blow-up (far more rows than the known 6-channel / 3-
--     conversation internal baseline) aborts.
--   * Explicit DELETEs (no blind CASCADE). Children removed before parents.
--   * Dry-run mode prints the deletion plan without deleting:
--       SET meta_reset.dry_run = 'yes';
--
-- DO NOT EXECUTE against production until the founder has approved this exact
-- scope. Rehearse first with scripts/meta-reset-rehearsal.sh against a restored
-- copy of the real backup.

BEGIN;

-- ---- operator gates ---------------------------------------------------------
DO $$
DECLARE v_confirm text; v_dry text;
BEGIN
  BEGIN
    v_confirm := current_setting('meta_reset.confirm', true);
  EXCEPTION WHEN OTHERS THEN v_confirm := NULL;
  END;
  IF v_confirm IS DISTINCT FROM 'RESET-META-20261202' THEN
    RAISE EXCEPTION 'meta_reset.confirm not set — refusing to run destructive reset';
  END IF;
  BEGIN
    v_dry := current_setting('meta_reset.dry_run', true);
  EXCEPTION WHEN OTHERS THEN v_dry := NULL;
  END;
END $$;

-- ---- scope snapshot / ceiling guard ----------------------------------------
-- The known internal baseline is tiny. Guard so an unexpected blast radius aborts.
DO $$
DECLARE ch bigint; conv bigint;
BEGIN
  SELECT count(*) INTO ch FROM meta_channels;
  SELECT count(*) INTO conv FROM conversations WHERE meta_channel_id IS NOT NULL;
  IF ch > 50 OR conv > 200 THEN
    RAISE EXCEPTION 'Scope guard tripped: meta_channels=% conversations=% exceeds internal-baseline ceiling (50/200). Aborting for manual review.', ch, conv;
  END IF;
  RAISE NOTICE 'Scope: meta_channels=% conversations(meta)=%', ch, conv;
END $$;

-- ---- deletion plan (children first) -----------------------------------------
-- policy_decisions tied to the meta conversations being removed.
DELETE FROM policy_decisions
 WHERE conversation_id IN (SELECT id FROM conversations WHERE meta_channel_id IS NOT NULL);

-- order_sessions bound to meta channels (channel is preserved; only the meta binding cleared).
UPDATE order_sessions SET meta_channel_id = NULL WHERE meta_channel_id IS NOT NULL;

-- messages -> conversations (CASCADE), so remove the meta conversations.
DELETE FROM conversations WHERE meta_channel_id IS NOT NULL;

-- customers: clear the meta-channel binding, KEEP the customer record (may be reused).
UPDATE customers SET meta_channel_id = NULL WHERE meta_channel_id IS NOT NULL;

-- comment->DM pipeline rows (channel-scoped, disposable).
DELETE FROM comment_to_dm_events WHERE channel_id IN (SELECT id FROM meta_channels);

-- webhook + consent + identity + settings for the removed channels.
DELETE FROM meta_webhook_receipts;
DELETE FROM meta_channel_consent_events;
DELETE FROM meta_user_identities;
DELETE FROM meta_channel_settings;
DELETE FROM meta_data_deletion_requests;

-- the channel rows themselves.
DELETE FROM meta_channels;

-- ---- post-inventory ---------------------------------------------------------
DO $$
DECLARE ch bigint; cs bigint; ui bigint; conv bigint; cust bigint;
BEGIN
  SELECT count(*) INTO ch   FROM meta_channels;
  SELECT count(*) INTO cs   FROM meta_channel_settings;
  SELECT count(*) INTO ui   FROM meta_user_identities;
  SELECT count(*) INTO conv FROM conversations WHERE meta_channel_id IS NOT NULL;
  SELECT count(*) INTO cust FROM customers WHERE meta_channel_id IS NOT NULL;
  IF ch <> 0 OR cs <> 0 OR ui <> 0 OR conv <> 0 OR cust <> 0 THEN
    RAISE EXCEPTION 'Post-reset integrity failed: channels=% settings=% identities=% conv(meta)=% cust(meta)=%', ch, cs, ui, conv, cust;
  END IF;
  RAISE NOTICE 'Post-reset OK: Meta connectivity tables empty; customers preserved=%', (SELECT count(*) FROM customers);
END $$;

-- ---- dry-run rolls back; real run commits -----------------------------------
DO $$
DECLARE v_dry text;
BEGIN
  BEGIN
    v_dry := current_setting('meta_reset.dry_run', true);
  EXCEPTION WHEN OTHERS THEN v_dry := NULL;
  END;
  IF v_dry = 'yes' THEN
    RAISE NOTICE 'DRY RUN: rolling back (nothing deleted).';
    RAISE EXCEPTION 'DRY_RUN_ROLLBACK';   -- caught by the outer rollback
  END IF;
END $$;

COMMIT;
