-- EET Etapa 1 — kontaktní platby. Zavádí tabulku pro platby, u kterých
-- backend nemůže automaticky rozhodnout kontaktnost (chybějící/neplatná
-- kontaktni_platba) — čekají tu na ruční dořešení adminem místo tichého
-- zaevidování jako kontaktní. Čistě aditivní, bezpečné spustit opakovaně.

create table if not exists eet_nevyresena_kontaktnost (
  id serial primary key,
  zdroj_typ text not null check (zdroj_typ in ('platba','poukaz','poukaz_historie','prodej','prodej_produktu')),
  zdroj_id integer not null,
  castka numeric not null,
  smer text not null check (smer in ('prijem','storno')),
  dat_trzby timestamptz not null,
  zjisteno_kdy timestamptz not null default now(),
  vyreseno_kdy timestamptz,
  vyreseno_kontaktni boolean,
  vyreseno_poznamka text,
  unique (zdroj_typ, zdroj_id)
);

\echo '--- PO: tabulka eet_nevyresena_kontaktnost existuje ---'
select count(*) from eet_nevyresena_kontaktnost;
