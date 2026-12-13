alter table private.platform_support_messages
  alter column author_id drop not null;
alter table private.platform_support_messages
  drop constraint if exists platform_support_messages_author_id_fkey;
alter table private.platform_support_messages
  add constraint platform_support_messages_author_id_fkey
  foreign key (author_id) references auth.users(id) on delete set null;
