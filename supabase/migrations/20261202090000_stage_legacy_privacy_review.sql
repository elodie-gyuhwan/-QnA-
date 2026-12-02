-- Run separately before cutover. No existing question or permission is changed here.
begin;

create table public.hermes_legacy_review (
  question_key text primary key,
  source_digest bytea not null,
  public_title text not null check (char_length(btrim(public_title)) between 1 and 150),
  public_body text not null check (char_length(btrim(public_body)) between 1 and 5000),
  public_answer text check (public_answer is null or char_length(public_answer) <= 5000)
);

alter table public.hermes_legacy_review enable row level security;
revoke all on table public.hermes_legacy_review from public, anon, authenticated, service_role;
commit;
