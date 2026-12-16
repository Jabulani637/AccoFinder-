-- Widen the account role CHECK to admit the `agency` identity created by
-- ops /agency-invite (AgencyService.acceptOwnerInvite creates role 'agency').
BEGIN;
SET search_path TO account;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('seeker','landlord','provider','staff','admin','manager','housekeeper','agency'));

COMMIT;
