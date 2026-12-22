-- EET Etapa 2 — čerpání poukazů: oddělení urceno_cerp_zuct (prodej) od
-- cerp_zuct (čerpání), rozlišení původu hodnoty (darovaný/nedoložený/
-- před metodickou hranicí) a idempotence čerpání. Čistě aditivní, bez
-- ztráty dat. Bezpečné spustit opakovaně (IF NOT EXISTS všude).
--
-- ZÁVISLOST NA ETAPĚ 1: musí běžet AŽ PO migrace_eet_kontaktni_platby.sql
-- (ta teprve VYTVÁŘÍ tabulku eet_nevyresena_kontaktnost, kterou ALTER TABLE
-- níž jen rozšiřuje o nové sloupce) — spuštění v opačném pořadí skončí
-- chybou "relation eet_nevyresena_kontaktnost does not exist", ne tichým
-- selháním, takže nesprávné pořadí nejde přehlédnout.

alter table poukazy_historie add column if not exists idempotency_klic text;
create unique index if not exists poukazy_historie_idempotency_klic_uq
  on poukazy_historie (idempotency_klic) where idempotency_klic is not null;

alter table eet_nevyresena_kontaktnost add column if not exists duvod text not null default 'kontaktnost';
alter table eet_nevyresena_kontaktnost add column if not exists puvod text;
alter table eet_nevyresena_kontaktnost add column if not exists urceno_cerp_zuct numeric;
alter table eet_nevyresena_kontaktnost add column if not exists cerp_zuct numeric;

do $$ begin
  if not exists (
    select 1 from pg_constraint where conname = 'eet_nevyresena_kontaktnost_duvod_check'
  ) then
    alter table eet_nevyresena_kontaktnost
      add constraint eet_nevyresena_kontaktnost_duvod_check check (duvod in ('kontaktnost','puvod'));
  end if;
end $$;
