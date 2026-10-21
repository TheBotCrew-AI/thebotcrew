-- ============================================================
-- 0075 — a forced re-pin ALWAYS resets reactivation_round.
--
-- 0072 reset the round only when the thread already carried a pin ("a first touch keeps
-- the round"). That guard misfired on the first recovery campaign (Heriberto, 2026-10-19):
-- the 30-day TTL expired the old pin (`variant_expired`) half a second BEFORE the repin
-- landed in the same turn, so the recovery pin arrived on a NULL pin, the round stayed at
-- 2, and the next morning the lead got the farewell nudge instead of a cycle. The same
-- hole covers a lead who never had a pin and exhausted their rounds: a recovery campaign
-- is a new nudge cycle for them too.
--
-- Same signature, same return contract (true when THIS call changed the pin). A forced
-- call landing on the variant already pinned is still a no-op.
-- ============================================================

CREATE OR REPLACE FUNCTION public.app_set_prompt_variant(
  p_ghl_conversation_id text,
  p_variant             text,
  p_force               boolean DEFAULT false
) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  IF p_variant IS NULL THEN
    RETURN false;
  END IF;
  IF p_force THEN
    UPDATE public.conversations
    SET prompt_variant     = p_variant,
        reactivation_round = 0
    WHERE ghl_conversation_id = p_ghl_conversation_id
      AND prompt_variant IS DISTINCT FROM p_variant;
  ELSE
    UPDATE public.conversations
    SET prompt_variant = p_variant
    WHERE ghl_conversation_id = p_ghl_conversation_id
      AND prompt_variant IS NULL;
  END IF;
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.app_set_prompt_variant(text, text, boolean) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_set_prompt_variant(text, text, boolean) TO service_role;
