-- Oprava omylem potvrzené platby u dárkového poukazu (peníze ve skutečnosti
-- nepřišly, i když byl poukaz omylem označen jako zaplacený). Přidává nový
-- stav úhrady, který poukaz natrvalo vyřadí z provozu i ze statistik, ale
-- zachová auditní historii, číslo účtenky a všechny původní údaje. Čistě
-- aditivní, bezpečné spustit opakovaně.

alter table poukazy drop constraint if exists poukazy_stav_uhrady_check;
alter table poukazy add constraint poukazy_stav_uhrady_check
  check (stav_uhrady in ('zaplaceno', 'nezaplaceno', 'zruseno_chybna_platba'));

alter table poukazy add column if not exists puvodni_stav_uhrady text;
alter table poukazy add column if not exists oprava_chybne_platby_kdy timestamptz;
alter table poukazy add column if not exists oprava_chybne_platby_duvod text;

\echo '--- PO: nové sloupce a rozšířený constraint existují ---'
select column_name from information_schema.columns
  where table_schema = 'public' and table_name = 'poukazy'
    and column_name in ('puvodni_stav_uhrady', 'oprava_chybne_platby_kdy', 'oprava_chybne_platby_duvod')
  order by column_name;
