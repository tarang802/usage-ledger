-- The ledger, corrections, invoices and prices are append-only. Corrections are new rows in
-- adjustments, never edits. These triggers make that a property of the database, not of
-- the application code: any client, any bug, any psql session gets the same answer.

create function reject_mutation() returns trigger language plpgsql as $$
begin
  raise exception '% on % is not allowed: the table is append-only', tg_op, tg_table_name
    using errcode = 'restrict_violation';
end
$$;

do $$
declare t text;
begin
  foreach t in array array['usage_events', 'adjustments', 'invoices', 'invoice_lines', 'rejected_events', 'plan_prices', 'plans']
  loop
    execute format('create trigger %I_no_update_delete before update or delete on %I for each row execute function reject_mutation()', t, t);
    execute format('create trigger %I_no_truncate before truncate on %I for each statement execute function reject_mutation()', t, t);
  end loop;
end
$$;

-- A billing period may change exactly once: open -> closed. Nothing else, and never back.
create function guard_billing_period() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'billing periods cannot be deleted' using errcode = 'restrict_violation';
  end if;
  if old.status = 'closed' then
    raise exception 'billing period % is closed and cannot change', old.id using errcode = 'restrict_violation';
  end if;
  if (new.id, new.tenant_id, new.plan_id, new.start_at, new.end_at) is distinct from (old.id, old.tenant_id, old.plan_id, old.start_at, old.end_at) then
    raise exception 'only the status of billing period % may change', old.id using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;

create trigger billing_periods_guard before update or delete on billing_periods
  for each row execute function guard_billing_period();
create trigger billing_periods_no_truncate before truncate on billing_periods
  for each statement execute function reject_mutation();
