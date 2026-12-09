-- Aggregate-only platform intelligence for authorized super administrators.
insert into private.platform_admin_role_permissions(role_key, permission_key)
values ('super_admin', 'platform.analytics.read')
on conflict do nothing;

create or replace function public.list_admin_platform_analytics(p_days integer default 7)
returns jsonb
language sql
set search_path to ''
as $function$
with bounds as (
  select
    least(greatest(coalesce(p_days, 7), 1), 30) as days,
    now() - make_interval(days => least(greatest(coalesce(p_days, 7), 1), 30)) as window_start
),
daily as (
  select
    series.day,
    (select count(*) from public.profiles u
      where u.created_at >= series.day and u.created_at < series.day + interval '1 day')::bigint as new_users,
    (select count(*) from public.messages m
      where m.created_at >= series.day and m.created_at < series.day + interval '1 day'
        and m.deleted_at is null)::bigint as messages_sent,
    (select count(*) from public.call_sessions c
      where c.created_at >= series.day and c.created_at < series.day + interval '1 day')::bigint as calls_started,
    (select count(*) from public.live_streams s
      where s.started_at >= series.day and s.started_at < series.day + interval '1 day')::bigint as live_streams_started
  from bounds b
  cross join lateral generate_series(
    date_trunc('day', now() - make_interval(days => greatest(b.days - 1, 0))),
    date_trunc('day', now()),
    interval '1 day'
  ) as series(day)
)
select jsonb_build_object(
  'window_days', b.days,
  'window_start', b.window_start,
  'generated_at', now(),
  'users', jsonb_build_object(
    'registered_total', (select count(*) from public.profiles),
    'new_in_window', (select count(*) from public.profiles u where u.created_at >= b.window_start),
    'active_in_window', (select count(distinct p.user_id) from public.user_presence_sessions p where p.last_active_at >= b.window_start),
    'online_now', (select count(distinct p.user_id) from public.user_presence_sessions p where p.is_active = true and p.last_active_at >= now() - interval '5 minutes')
  ),
  'messaging', jsonb_build_object(
    'conversations_created', (select count(*) from public.conversations c where c.created_at >= b.window_start),
    'messages_sent', (select count(*) from public.messages m where m.created_at >= b.window_start and m.deleted_at is null)
  ),
  'calls', jsonb_build_object(
    'started', (select count(*) from public.call_sessions c where c.created_at >= b.window_start),
    'accepted', (select count(*) from public.call_sessions c where c.accepted_at >= b.window_start),
    'ended', (select count(*) from public.call_sessions c where c.ended_at >= b.window_start),
    'failed', (select count(*) from public.call_sessions c where c.status = 'failed' and c.created_at >= b.window_start),
    'duration_minutes', coalesce((select round(sum(extract(epoch from (c.ended_at - c.accepted_at)) / 60.0), 1)
      from public.call_sessions c where c.ended_at >= b.window_start and c.accepted_at is not null and c.ended_at >= c.accepted_at), 0)
  ),
  'live', jsonb_build_object(
    'streams_started', (select count(*) from public.live_streams s where s.started_at >= b.window_start),
    'streams_ended', (select count(*) from public.live_streams s where s.ended_at >= b.window_start),
    'viewer_sessions', (select count(*) from public.live_stream_participants p where p.role = 'viewer' and p.joined_at >= b.window_start),
    'unique_viewers', (select count(distinct p.user_id) from public.live_stream_participants p where p.role = 'viewer' and p.joined_at >= b.window_start),
    'gifts_sent', (select count(*) from public.live_gift_transactions g where g.created_at >= b.window_start),
    'sparks_spent', coalesce((select sum(g.total_sparks) from public.live_gift_transactions g where g.created_at >= b.window_start), 0)
  ),
  'community', jsonb_build_object(
    'channels_created', (select count(*) from public.channels c where c.created_at >= b.window_start),
    'posts_created', (select count(*) from public.channel_posts p where p.created_at >= b.window_start),
    'subscriptions_added', (select count(*) from public.channel_subscriptions s where s.created_at >= b.window_start)
  ),
  'finance', jsonb_build_object(
    'spark_purchases_verified', (select count(*) from public.live_spark_purchases p where p.status = 'paid' and p.verified_at >= b.window_start and p.refunded_at is null),
    'spark_purchase_gross_ngn_minor', coalesce((select sum(p.amount_minor) from public.live_spark_purchases p where p.status = 'paid' and p.verified_at >= b.window_start and p.refunded_at is null and p.currency = 'NGN'), 0),
    'spark_purchase_gross_by_currency_minor', coalesce((select jsonb_object_agg(x.currency, x.amount_minor) from (
      select p.currency, sum(p.amount_minor) as amount_minor
      from public.live_spark_purchases p
      where p.status = 'paid' and p.verified_at >= b.window_start and p.refunded_at is null
      group by p.currency
    ) x), '{}'::jsonb),
    'verified_provider_fees_ngn_minor', coalesce((select sum(p.provider_fee_minor) from public.live_spark_purchases p where p.status = 'paid' and p.verified_at >= b.window_start and p.refunded_at is null and p.currency = 'NGN' and p.provider_fee_status = 'verified'), 0),
    'spark_purchases_refunded', (select count(*) from public.live_spark_purchases p where p.status = 'refunded' and p.refunded_at >= b.window_start),
    'creator_payouts_requested', (select count(*) from public.live_creator_payouts p where p.requested_at >= b.window_start),
    'creator_payouts_paid', (select count(*) from public.live_creator_payouts p where p.status = 'paid' and p.completed_at >= b.window_start),
    'creator_payouts_paid_ngn_minor', coalesce((select sum(p.amount_minor) from public.live_creator_payouts p where p.status = 'paid' and p.completed_at >= b.window_start and p.currency = 'NGN'), 0),
    'creator_earnings_pending_ngn_minor', coalesce((select sum(e.net_minor) from public.live_creator_earnings_ledger e where e.status = 'pending' and e.created_at >= b.window_start and e.currency = 'NGN'), 0),
    'creator_earnings_available_ngn_minor', coalesce((select sum(e.net_minor) from public.live_creator_earnings_ledger e where e.status = 'available' and e.created_at >= b.window_start and e.currency = 'NGN'), 0),
    'creator_earnings_held_ngn_minor', coalesce((select sum(e.net_minor) from public.live_creator_earnings_ledger e where e.status = 'held' and e.created_at >= b.window_start and e.currency = 'NGN'), 0),
    'creator_earnings_reversed_ngn_minor', coalesce((select sum(e.net_minor) from public.live_creator_earnings_ledger e where e.status = 'reversed' and e.created_at >= b.window_start and e.currency = 'NGN'), 0)
  ),
  'support', jsonb_build_object(
    'cases_opened', (select count(*) from private.platform_support_cases c where c.created_at >= b.window_start),
    'cases_resolved', (select count(*) from private.platform_support_cases c where c.resolved_at >= b.window_start),
    'cases_closed', (select count(*) from private.platform_support_cases c where c.closed_at >= b.window_start),
    'median_first_response_minutes', (select percentile_cont(0.5) within group(order by extract(epoch from (c.first_staff_response_at - c.created_at)) / 60.0)
      from private.platform_support_cases c where c.created_at >= b.window_start and c.first_staff_response_at is not null)
  ),
  'trust_safety', jsonb_build_object(
    'user_reports_received', (select count(*) from public.reports r where r.created_at >= b.window_start),
    'channel_reports_received', (select count(*) from public.channel_post_reports r where r.created_at >= b.window_start),
    'cases_opened', (select count(*) from private.admin_safety_cases c where c.created_at >= b.window_start),
    'cases_resolved', (select count(*) from private.admin_safety_cases c where c.status in ('resolved', 'dismissed') and c.resolved_at >= b.window_start)
  ),
  'operations', jsonb_build_object(
    'admin_actions', (select count(*) from private.admin_audit_events a where a.created_at >= b.window_start and a.outcome = 'success'),
    'call_quality_samples', (select count(*) from private.call_quality_samples s where s.sampled_at >= b.window_start)
  ),
  'daily_activity', coalesce((select jsonb_agg(jsonb_build_object(
      'day', to_char(d.day, 'YYYY-MM-DD'),
      'new_users', d.new_users,
      'messages_sent', d.messages_sent,
      'calls_started', d.calls_started,
      'live_streams_started', d.live_streams_started
    ) order by d.day) from daily d), '[]'::jsonb)
)
from bounds b;
$function$;

revoke all on function public.list_admin_platform_analytics(integer) from public, anon, authenticated;
grant execute on function public.list_admin_platform_analytics(integer) to service_role;
