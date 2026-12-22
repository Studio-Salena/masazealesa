-- EET Etapa 4 — dohled, opravené statistiky a bezpečné ruční opakování
-- odeslání. Čistě aditivní, bez ztráty dat. Bezpečné spustit opakovaně
-- (IF NOT EXISTS/ON CONFLICT všude).
--
-- ZÁVISLOST: musí běžet AŽ PO migrace_eet_vratky.sql (Etapa 3).

-- Stav posledního upozornění dohledu (certifikát/fronta) — viz eet/dohled.js
-- a schema.sql komentář u stejné tabulky.
create table if not exists eet_dohled_stav (
  klic text primary key,
  zavaznost text not null check (zavaznost in ('kriticke','varovani')),
  text text not null,
  aktualizovano_kdy timestamptz not null default now(),
  odeslano_kdy timestamptz,
  vyreseno_kdy timestamptz
);

insert into nastaveni (klic, hodnota) values ('eet_dohled_cert_dni', '30') on conflict (klic) do nothing;
insert into nastaveni (klic, hodnota) values ('eet_dohled_fronta_hodin', '24') on conflict (klic) do nothing;
insert into nastaveni (klic, hodnota) values ('eet_dohled_opakovat_hodin', '24') on conflict (klic) do nothing;
