-- Mobile push devices.
--
-- A push token is a per-INSTALL capability, not a per-user preference: one user can hold
-- several (phone + tablet + a reinstall), and a token can migrate between users if a device
-- is handed over. So devices live in their own table rather than inside users.settings —
-- the per-user notification preferences (channels, lead times, chat id) stay in that JSON
-- column, but a list of credentials with independent health state needs rows.
--
-- `token` is globally unique: re-registering the same install must update the existing row
-- (including re-pointing it at whoever is logged in now), never accumulate duplicates that
-- would each get their own copy of every notification.
--
-- last_ok_at / last_error / disabled make a dead token visible instead of silent. A token
-- that the platform reports as permanently gone (FCM UNREGISTERED, Expo DeviceNotRegistered)
-- is disabled so it is not retried on every contest reminder forever; a transient failure
-- only records the reason.
create table if not exists push_devices (
  id          serial primary key,
  user_id     int not null,
  token       varchar(512) not null,
  provider    varchar(16) not null default 'fcm',   -- 'fcm' | 'expo'
  platform    varchar(16) not null default 'android', -- 'android' | 'ios' | 'web'
  label       varchar(191),
  created_at  timestamptz not null default now(),
  last_ok_at  timestamptz,
  last_error  text,
  disabled    boolean not null default false
);

create unique index if not exists uq_push_devices_token on push_devices (token);
create index if not exists idx_push_devices_user on push_devices (user_id, disabled);
