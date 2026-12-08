-- =============================================================
-- 果推订单系统 · 本地开发数据库初始化脚本
--
-- 用途：在你自己的 Supabase 项目（https://supabase.com）里一键建好全部表结构
-- 操作：Supabase 控制台 → SQL Editor → 粘贴本文件全部内容 → Run
--
-- 说明：
--   1. 本脚本只建表 + 预置一个管理员账号（admin / admin@123）
--   2. 方果 API KEY 属于密钥，不写进仓库，需登录后在「后台管理 → 平台对接」填写
--   3. 业务数据（订单）不落库，真实订单实时从方果接口拉取，本地空库也能跑
-- =============================================================

create extension if not exists pgcrypto;

-- ------------------------------------------------------------
-- 1. 认证：账号表（自建账号密码，不依赖 Supabase Auth）
-- ------------------------------------------------------------
create table if not exists auth_accounts (
  user_id       uuid        primary key,
  account       varchar(64) not null,
  password_hash text        not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create unique index if not exists auth_accounts_account_key on auth_accounts (account);

-- ------------------------------------------------------------
-- 2. 认证：会话表（登录 token，7 天有效）
-- ------------------------------------------------------------
create table if not exists auth_sessions (
  token        varchar(64) primary key,
  user_id      uuid        not null,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  expires_at   timestamptz not null
);
create index if not exists auth_sessions_user_id_idx on auth_sessions (user_id);

-- ------------------------------------------------------------
-- 3. 用户余额（含管理员标记）
-- ------------------------------------------------------------
create table if not exists user_balances (
  id             varchar(36)  primary key default gen_random_uuid()::text,
  user_id        uuid         not null,
  balance        numeric      not null default 0.00,
  frozen_balance numeric      not null default 0.00,
  total_recharge numeric      not null default 0.00,
  total_consume  numeric      not null default 0.00,
  created_at     timestamptz  not null default now(),
  updated_at     timestamptz  not null default now(),
  is_admin       boolean      not null default false
);
create unique index if not exists user_balances_user_id_unique on user_balances (user_id);

-- ------------------------------------------------------------
-- 4. 钱包流水
-- ------------------------------------------------------------
create table if not exists wallet_transactions (
  id            varchar(36)  primary key default gen_random_uuid()::text,
  user_id       uuid         not null,
  type          varchar(20)  not null,          -- recharge / consume / refund
  amount        numeric      not null,
  balance_after numeric      not null,
  order_id      varchar(64),
  description   varchar(255),
  created_at    timestamptz  not null default now()
);
create index if not exists wallet_transactions_user_time_idx
  on wallet_transactions (user_id, created_at desc);

-- ------------------------------------------------------------
-- 5. 推单记录（日结计费依据，UNIQUE 幂等防重复计费）
-- ------------------------------------------------------------
create table if not exists push_records (
  id          uuid        primary key default gen_random_uuid(),
  user_id     text        not null,
  order_no    text        not null,
  push_date   date        not null,
  fee_applied boolean     not null default false,
  settled_at  timestamptz,
  created_at  timestamptz not null default now()
);
create unique index if not exists push_records_user_id_order_no_key
  on push_records (user_id, order_no);
create index if not exists push_records_user_date_idx on push_records (user_id, push_date);

-- ------------------------------------------------------------
-- 6. 方果资金流水镜像（日结材运费依据，id = 方果流水 id，upsert 幂等）
-- ------------------------------------------------------------
create table if not exists fangguo_transactions (
  id               varchar(32)  primary key,
  user_id          text,
  tid              varchar(64),
  fee_type         varchar(32)  not null,
  fee_name_type    varchar(32)  not null,
  business_node    varchar(64)  not null,
  kind             varchar(16)  not null,        -- charge / refund / prehold / exclude / unknown
  unit_price       numeric,
  quantity         integer,
  processed_amount numeric      not null,
  store_name       varchar(128),
  push_time        timestamptz,
  transaction_time timestamptz  not null,
  settle_date      date         not null,
  settled          boolean      not null default false,
  created_at       timestamptz  not null default now(),
  updated_at       timestamptz  not null default now()
);
create index if not exists fangguo_transactions_settle_date_idx
  on fangguo_transactions (settle_date, settled);
create index if not exists fangguo_transactions_user_idx on fangguo_transactions (user_id);
create index if not exists fangguo_transactions_tid_idx on fangguo_transactions (tid);

-- ------------------------------------------------------------
-- 7. 用户店铺（方果店铺分配，订单按 shop_name 过滤）
-- ------------------------------------------------------------
create table if not exists shops (
  id             varchar(36) primary key default gen_random_uuid()::text,
  user_id        uuid        not null,
  platform       varchar(32) not null,
  shop_name      varchar(128) not null,
  shop_id        varchar(64),
  status         varchar(20) not null default 'active',
  auth_data      jsonb,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  fangguo_shop_id varchar(64),
  platform_code  integer,
  brand_name     varchar(64)
);
create index if not exists shops_user_id_idx on shops (user_id);
create index if not exists shops_shop_name_idx on shops (shop_name);

-- ------------------------------------------------------------
-- 8. 系统配置（方果 API KEY、结算起始日等）
-- ------------------------------------------------------------
create table if not exists system_configs (
  key        varchar(64) primary key,
  value      text,
  remark     varchar(255),
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------
-- 9. 图片名称映射（图片本体在 NAS，不缓存图片）
-- ------------------------------------------------------------
create table if not exists user_images (
  id          uuid         primary key default gen_random_uuid(),
  user_id     uuid         not null,
  account     varchar(64),
  file_name   varchar(255) not null,
  category    varchar(64)  not null default '',
  remote_dir  varchar(512) not null,
  remote_path varchar(768) not null,
  size        bigint       not null default 0,
  mime        varchar(128),
  created_at  timestamptz  not null default now(),
  updated_at  timestamptz  not null default now()
);
create unique index if not exists user_images_remote_path_key on user_images (remote_path);
create index if not exists user_images_user_idx on user_images (user_id, category);

-- ------------------------------------------------------------
-- 10. 健康检查表（部署探活用）
-- ------------------------------------------------------------
create table if not exists health_check (
  id         serial primary key,
  updated_at timestamptz default now()
);

-- =============================================================
-- 预置管理员账号：admin / admin@123
-- （密码哈希为 scrypt 格式，登录后请立即在后台改掉）
-- =============================================================
insert into auth_accounts (user_id, account, password_hash)
values (
  '54c2be3d-64ad-41fe-af87-eacde476e55e',
  'admin',
  'scrypt$2bf907369c3fb3370d6f7282bcd7966e$01b4d091554c25cda73614dbedf92560992a732ada98b8f7820ff63951a7bf90af411639a5ee24a56b55db9b812b9fa6df8dd18da5786bb6e64f51819a2820cc'
) on conflict (account) do nothing;

insert into user_balances (user_id, balance, is_admin)
values ('54c2be3d-64ad-41fe-af87-eacde476e55e', 0, true)
on conflict (user_id) do nothing;

-- 方果 API KEY 不在此处写入（密钥不入仓库）。
-- 登录 admin 后到「后台管理 → 平台对接」填写即可；也可手动执行：
--   insert into system_configs (key, value, remark)
--   values ('fangguo_api_key', '<你的方果开放平台 API KEY>', '方果开放平台')
--   on conflict (key) do update set value = excluded.value, updated_at = now();
