-- Volba doručení poukazu z webu (osobně v salonu / e-mailem) a záznam, kdy
-- byl poukaz skutečně odeslán e-mailem. Čistě aditivní, bezpečné spustit
-- opakovaně ("if not exists" všude).

alter table poukazy_zadosti add column if not exists zpusob_doruceni text not null default 'osobne';
alter table poukazy_zadosti drop constraint if exists poukazy_zadosti_zpusob_doruceni_check;
alter table poukazy_zadosti add constraint poukazy_zadosti_zpusob_doruceni_check
  check (zpusob_doruceni in ('osobne','email'));

alter table poukazy add column if not exists zpusob_doruceni text not null default 'osobne';
alter table poukazy drop constraint if exists poukazy_zpusob_doruceni_check;
alter table poukazy add constraint poukazy_zpusob_doruceni_check
  check (zpusob_doruceni in ('osobne','email'));
alter table poukazy add column if not exists odeslano_emailem_kdy timestamptz;

\echo '--- PO: nové sloupce existují ---'
select table_name, column_name from information_schema.columns
  where table_schema = 'public'
    and table_name in ('poukazy_zadosti', 'poukazy')
    and column_name in ('zpusob_doruceni', 'odeslano_emailem_kdy')
  order by table_name, column_name;
