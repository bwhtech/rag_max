import { SQL } from "bun"
import { config } from "./config"

export const sql = new SQL(config.databaseUrl, { max: config.dbPool })

/** pgvector literal for a query parameter. */
export function vec(values: number[]) {
  return `[${values.join(",")}]`
}

export async function migrate() {
  await sql.unsafe(SCHEMA)
}

export const DIMENSIONS = 1024

const SCHEMA = /* sql */ `
create extension if not exists vector;

create table if not exists knowledge_bases (
  id text primary key,
  created_at timestamptz not null default now()
);

create table if not exists api_keys (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  key_hash text not null unique,
  -- null: every knowledge base.
  knowledge_bases text[],
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table if not exists sources (
  id uuid primary key default gen_random_uuid(),
  knowledge_base text not null references knowledge_bases(id) on delete cascade,
  name text not null,
  sha256 text not null,
  pages int not null default 0,
  bytes bigint not null default 0,
  status text not null default 'queued',
  progress real not null default 0,
  stage text,
  error text,
  -- Which reader and chunker built the passages; a source built by older code is indexed again.
  index_version int not null default 0,
  created_at timestamptz not null default now(),
  ready_at timestamptz,
  unique (knowledge_base, sha256)
);
create index if not exists sources_status on sources (status);

create table if not exists pages (
  source_id uuid not null references sources(id) on delete cascade,
  page int not null,
  text_layer text not null default '',
  text_markdown text not null default '',
  vision_markdown text,
  card jsonb,
  disagreement boolean not null default false,
  width real not null default 0,
  height real not null default 0,
  image_share real,
  vision_reason text,
  primary key (source_id, page)
);

create table if not exists passages (
  id bigserial primary key,
  source_id uuid not null references sources(id) on delete cascade,
  page int not null,
  ordinal int not null,
  -- Where the text came from: 'text' (the PDF text layer) or 'vision' (a vision model's reading).
  reading text not null,
  section text not null default '',
  parent_key text not null,
  text text not null,
  search_text text not null,
  tokens int not null,
  embedding vector(${DIMENSIONS}),
  tsv tsvector generated always as (to_tsvector('english', search_text)) stored
);
create index if not exists passages_source on passages (source_id);
create index if not exists passages_parent on passages (source_id, parent_key);
create index if not exists passages_tsv on passages using gin (tsv);
create index if not exists passages_embedding on passages using hnsw (embedding vector_cosine_ops);

create table if not exists runs (
  id uuid primary key default gen_random_uuid(),
  knowledge_base text not null references knowledge_bases(id) on delete cascade,
  key text not null,
  input_hash text not null,
  question text not null,
  input jsonb not null,
  status text not null default 'queued',
  result jsonb,
  error jsonb,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (knowledge_base, key)
);
create index if not exists runs_status on runs (status);

-- One journal for runs and sources. stream is 'run:<id>' or 'source:<id>'.
create table if not exists events (
  stream text not null,
  seq int not null,
  type text not null,
  data jsonb not null,
  at timestamptz not null default now(),
  primary key (stream, seq)
);

-- Every model call, for usage and for the daily spend cap. op is the operation that made the call:
-- 'run:<id>', 'source:<id>' or 'search:<id>'. status: sent (in progress, or lost in a crash), done, failed.
create table if not exists model_calls (
  id bigserial primary key,
  op text not null,
  kind text not null,
  model text not null,
  status text not null default 'sent',
  prompt_tokens int not null default 0,
  completion_tokens int not null default 0,
  usd double precision not null default 0,
  ms real not null default 0,
  at timestamptz not null default now()
);
create index if not exists model_calls_op on model_calls (op);
create index if not exists model_calls_at on model_calls (at);
`
