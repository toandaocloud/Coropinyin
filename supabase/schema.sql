-- ============================================================================
-- CoroPinyin SaaS — Supabase PostgreSQL Schema & Row Level Security (Idempotent)
-- Chạy toàn bộ script này trong Supabase Dashboard -> SQL Editor -> Run
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. PROFILES: Tài khoản người dùng, gói Premium & Quota 3 video/ngày (UTC+7)
-- ----------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  full_name text,
  avatar_url text,
  plan text not null default 'free' check (plan in ('free', 'premium')),
  premium_expires_at timestamptz,
  daily_video_count integer not null default 0,
  daily_reset_date date not null default (timezone('Asia/Ho_Chi_Minh', now()))::date,
  daily_video_ids text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own"
  on public.profiles
  for select
  to authenticated
  using (auth.uid() = id);

-- Trigger tự động tạo profile ngay khi user đăng ký qua Google OAuth hoặc Email
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  meta jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
  resolved_name text := coalesce(
    nullif(meta ->> 'full_name', ''),
    nullif(meta ->> 'name', ''),
    split_part(coalesce(new.email, ''), '@', 1)
  );
  resolved_avatar text := coalesce(
    nullif(meta ->> 'avatar_url', ''),
    nullif(meta ->> 'picture', ''),
    ''
  );
begin
  insert into public.profiles (id, email, full_name, avatar_url)
  values (new.id, new.email, resolved_name, resolved_avatar)
  on conflict (id) do update
    set email = coalesce(excluded.email, public.profiles.email),
        full_name = coalesce(nullif(excluded.full_name, ''), public.profiles.full_name),
        avatar_url = coalesce(nullif(excluded.avatar_url, ''), public.profiles.avatar_url),
        updated_at = now();
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ----------------------------------------------------------------------------
-- 2. VIDEO_TRANSCRIPTS: Shared Cache toàn hệ thống (1000+ user dùng chung)
-- ----------------------------------------------------------------------------
create table if not exists public.video_transcripts (
  video_id text primary key,
  title text not null default '',
  lang text not null default 'zh-Hans',
  segments_json jsonb not null,
  source text not null default '',
  created_at timestamptz not null default now()
);

alter table public.video_transcripts enable row level security;

drop policy if exists "video_transcripts_public_read" on public.video_transcripts;
create policy "video_transcripts_public_read"
  on public.video_transcripts
  for select
  using (true);

-- ----------------------------------------------------------------------------
-- 3. USER_VIDEOS: Danh sách video & tiến độ học đồng bộ đa thiết bị
-- ----------------------------------------------------------------------------
create table if not exists public.user_videos (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  video_id text not null,
  title text not null default '',
  channel text not null default 'YouTube',
  thumbnail text not null default '',
  progress_percent integer not null default 0,
  last_sentence_index integer not null default 0,
  sentence_progress jsonb not null default '{}'::jsonb,
  sync_offset numeric(5,2) not null default 0,
  sentences_json jsonb,
  updated_at timestamptz not null default now(),
  unique (user_id, video_id)
);

create index if not exists idx_user_videos_user_updated
  on public.user_videos (user_id, updated_at desc);

alter table public.user_videos enable row level security;

drop policy if exists "user_videos_manage_own" on public.user_videos;
create policy "user_videos_manage_own"
  on public.user_videos
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 4. USER_VOCAB: Sổ từ vựng & Flashcard riêng của từng tài khoản
-- ----------------------------------------------------------------------------
create table if not exists public.user_vocab (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  hz text not null,
  py text not null default '',
  boi text not null default '',
  vi text not null default '',
  status text not null default 'unlearned' check (status in ('unlearned', 'almost', 'mastered')),
  saved_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, hz)
);

create index if not exists idx_user_vocab_user_saved
  on public.user_vocab (user_id, saved_at desc);

alter table public.user_vocab enable row level security;

drop policy if exists "user_vocab_manage_own" on public.user_vocab;
create policy "user_vocab_manage_own"
  on public.user_vocab
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 5. ORDERS: Đơn hàng VietQR & đối soát Webhook SePay/Casso
-- ----------------------------------------------------------------------------
create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  order_code text unique not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  plan_code text not null check (plan_code in ('M30', 'Y365', 'LIFE')),
  amount integer not null,
  duration_days integer not null,
  status text not null default 'pending' check (status in ('pending', 'paid', 'expired', 'cancelled')),
  gateway_tx_id text,
  paid_amount integer,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_orders_user_created
  on public.orders (user_id, created_at desc);

create index if not exists idx_orders_code
  on public.orders (order_code);

alter table public.orders enable row level security;

drop policy if exists "orders_select_own" on public.orders;
create policy "orders_select_own"
  on public.orders
  for select
  to authenticated
  using (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 6. GUEST_DAILY_USAGE: Kiểm soát quota 3 video/ngày cho khách chưa đăng nhập
-- (Chỉ backend service_role được phép đọc/ghi, không có policy public)
-- ----------------------------------------------------------------------------
create table if not exists public.guest_daily_usage (
  guest_key text not null,
  reset_date date not null,
  video_ids text[] not null default '{}',
  video_count integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (guest_key, reset_date)
);

alter table public.guest_daily_usage enable row level security;

-- ----------------------------------------------------------------------------
-- 7. POSTGRESQL TABLE GRANTS (Tránh lỗi permission denied với sb_secret_/RLS)
-- ----------------------------------------------------------------------------
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to service_role;
grant select on public.profiles, public.orders, public.video_transcripts to authenticated;
grant select on public.video_transcripts to anon;
grant select, insert, update, delete on public.user_videos, public.user_vocab to authenticated;
