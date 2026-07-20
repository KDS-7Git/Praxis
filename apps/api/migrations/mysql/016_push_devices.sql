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
--
-- token is varchar(512): utf8mb4 makes that a 2048-byte unique key, inside InnoDB's 3072-byte
-- index limit, with room to spare over a ~163-char FCM registration token.
create table if not exists push_devices (
  id          int auto_increment primary key,
  user_id     int not null,
  token       varchar(512) not null,
  provider    varchar(16) not null default 'fcm',       -- 'fcm' | 'expo'
  platform    varchar(16) not null default 'android',   -- 'android' | 'ios' | 'web'
  label       varchar(191) null,
  created_at  datetime not null default current_timestamp,
  last_ok_at  datetime null,
  last_error  text null,
  disabled    tinyint(1) not null default 0,
  unique key uq_push_devices_token (token),
  key idx_push_devices_user (user_id, disabled)
) engine=InnoDB default charset=utf8mb4;
