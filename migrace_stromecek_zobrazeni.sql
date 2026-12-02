-- Počítadlo, kolikrát se načetla stránka stromecek.html (QR kód na stromečku
-- na náměstí) — jen pro přehled zájmu, nijak nesouvisí s využitím slevy
-- (to řeší promo_poukaz_vyuziti). Čistě aditivní, bezpečné spustit opakovaně.

create table if not exists stromecek_zobrazeni (
  id serial primary key,
  vytvoreno timestamptz not null default now()
);

\echo '--- PO: tabulka existuje ---'
select table_name from information_schema.tables
  where table_schema = 'public' and table_name = 'stromecek_zobrazeni';
