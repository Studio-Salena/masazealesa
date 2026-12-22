-- EET Etapa 3 — vratky a zrušení poukazů: vazba vratky na konkrétní původní
-- platbu a případnou EET evidenci ("zachování evidenční jednotky"), bezpečné
-- vrácení nevyčerpaného zůstatku zrušeného poukazu (rozlišené od pouhého
-- zneplatnění bez peněz) a ochrana proti vrácení vyšší částky, než na danou
-- platbu/poukaz skutečně zbývá. Čistě aditivní, bez ztráty dat. Bezpečné
-- spustit opakovaně (IF NOT EXISTS/IF EXISTS všude).
--
-- ZÁVISLOST NA ETAPÁCH 1 A 2: musí běžet AŽ PO migrace_eet_kontaktni_platby.sql
-- A migrace_eet_cerpani_poukazu.sql (ty teprve vytvářejí/rozšiřují tabulky
-- eet_nevyresena_kontaktnost a evidovana_trzba_zdroje, na které tahle
-- migrace navazuje) — spuštění v opačném pořadí skončí chybou
-- "relation ... does not exist" nebo "column ... does not exist", ne tichým
-- selháním, takže nesprávné pořadí nejde přehlédnout.

-- Vazba vratky (platby.typ='vratka') na KONKRÉTNÍ původní platbu, kterou
-- opravuje — volitelné (NULL = stará souhrnná vratka bez vazby, beze změny
-- chování pro volající, co ji nepošlou). Self-referencing FK, RESTRICT (ne
-- CASCADE): nejde smazat původní platbu, dokud na ni ukazuje jakákoli vratka.
alter table platby add column if not exists opravuje_platbu_id integer references platby(id) on delete restrict;

-- Vazba evidované tržby (storna) na PŮVODNÍ evidovanou tržbu, kterou
-- opravuje — "zachování evidenční jednotky" (viz audit storen a vratek):
-- dokud nevznikne formální EET storno (budoucí krok), aspoň zůstane
-- dohledatelné, KTEROU konkrétní tržbu daný storno opravuje. Vyplňuje se jen
-- když byla původní platba/poukaz skutečně zaevidovaná (viz server.js) —
-- jinak zůstává NULL.
alter table evidovana_trzba add column if not exists opravuje_trzbu_id integer references evidovana_trzba(id);

-- Nový zdroj EET evidence — storno při zrušení poukazu s vrácením zůstatku
-- (zdroj_id odkazuje na poukazy_zruseni.id, NE na poukazy.id — stejný
-- princip jako 'poukaz_historie' u čerpání, ať nekoliduje s UNIQUE
-- (zdroj_typ, zdroj_id) zaevidováním PRODEJE téhož poukazu).
alter table evidovana_trzba_zdroje drop constraint if exists evidovana_trzba_zdroje_zdroj_typ_check;
alter table evidovana_trzba_zdroje add constraint evidovana_trzba_zdroje_zdroj_typ_check
  check (zdroj_typ in ('platba','poukaz','poukaz_historie','prodej','prodej_produktu','poukaz_zruseni'));

alter table eet_nevyresena_kontaktnost drop constraint if exists eet_nevyresena_kontaktnost_zdroj_typ_check;
alter table eet_nevyresena_kontaktnost add constraint eet_nevyresena_kontaktnost_zdroj_typ_check
  check (zdroj_typ in ('platba','poukaz','poukaz_historie','prodej','prodej_produktu','poukaz_zruseni'));

-- Zrušení poukazu — rozlišuje ZNEPLATNĚNÍ (žádné peníze se nevrací — buď
-- žádné nepřišly, nebo zůstatek je už nulový) od SKUTEČNÉ VRATKY (vrací se
-- skutečně uhrazená část nevyčerpaného zůstatku, s vlastní EET evidencí
-- storna a vlastním číslem paragonu). Poukaz LZE zrušit víckrát za život
-- (zrušený → ručně vrácen do aktivni/castecne_vyuzity → zrušený znovu, viz
-- PATCH .../stav) — poukaz_id proto záměrně NENÍ unique, každé zrušení má
-- vlastní auditní řádek. Ochrana proti duplicitě/souběhu JEDNÉ konkrétní
-- žádosti o zrušení je přes FOR UPDATE zámek na poukazy a kontrolu
-- "poukaz.stav === 'zruseny'" PO jeho získání (server.js), stejný princip
-- jako jinde v kódu — ne přes UNIQUE tady.
create table if not exists poukazy_zruseni (
  id serial primary key,
  poukaz_id integer not null references poukazy(id) on delete restrict,
  zpusob text not null check (zpusob in ('zneplatneni','vratka')),
  castka numeric not null default 0, -- 0 u zneplatneni, vrácená částka (> 0) u vratky
  zpusob_platby text, -- jen u vratky: hotove | kartou | qr | prevodem
  cislo_paragonu text, -- jen u vratky — jednotná řada, viz pridelitCisloParagonu v server.js
  duvod text not null,
  vytvoreno timestamptz not null default now(),
  check (
    (zpusob = 'zneplatneni' and castka = 0 and zpusob_platby is null) or
    (zpusob = 'vratka' and castka > 0 and zpusob_platby in ('hotove','kartou','qr','prevodem'))
  )
);
-- Pro jistotu odstranit starší verzi UNIQUE(poukaz_id), kdyby tahle migrace
-- už jednou běžela s dřívější (přísnější) variantou tabulky.
alter table poukazy_zruseni drop constraint if exists poukazy_zruseni_poukaz_id_key;
alter table poukazy_zruseni add column if not exists cislo_paragonu text;

-- Trvalý zámek poukazu PO skutečné vratce (peníze už byly vyplacené) —
-- stejný princip jako 'zruseno_chybna_platba' (viz migrace_oprava_chybne_
-- platby.sql): žádná další změna stavu (reaktivace), žádné další potvrzení
-- platby, žádné další odeslání e-mailem. Bez týhle hodnoty by PATCH
-- .../stav mohl poukaz po vratce vrátit zpět do 'aktivni' a dovolit ho
-- znovu uplatnit, i když peníze za něj už byly vyplacené zpátky klientce.
alter table poukazy drop constraint if exists poukazy_stav_uhrady_check;
alter table poukazy add constraint poukazy_stav_uhrady_check
  check (stav_uhrady in ('zaplaceno','nezaplaceno','zruseno_chybna_platba','vraceno'));
