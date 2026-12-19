-- A log of every time an invoice is emailed to the customer (first send and every send after it),
-- shown on the invoice's review page. Run in the Supabase SQL editor BEFORE deploying the matching code.
-- Safe to run more than once.

create table if not exists invoice_sends (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references invoices(id) on delete cascade,
  sent_at timestamptz not null default now(),
  to_email text not null default '',
  updated boolean not null default false, -- true when it went out as an "Updated invoice" (already paid, sent to sign again)
  created_at timestamptz not null default now()
);

create index if not exists invoice_sends_invoice_idx on invoice_sends (invoice_id, sent_at);

alter table invoice_sends enable row level security;
drop policy if exists "owner full access" on invoice_sends;
create policy "owner full access" on invoice_sends for all to authenticated using (true) with check (true);
