-- ══════════════════════════════════════════════════════════
-- Masáže Alesa — databázové schéma pro vlastní PostgreSQL
-- Spusť celé přes psql nebo jiného klienta připojeného k databázi
-- (např. psql -U uzivatel -d masaze_alesa -f schema.sql)
--
-- Pokud jsi předtím spustila starší verzi tohoto souboru, spusť
-- nejdřív (smaže staré tabulky a data v nich):
--   drop table if exists rezervace_sloty cascade;
--   drop table if exists rezervace cascade;
--   drop table if exists cenik cascade;
-- a pak teprve tenhle celý soubor.
-- ══════════════════════════════════════════════════════════

-- Pracovní doba — nastavuje si Alena sama v adminu (den v týdnu: 0=neděle...6=sobota)
create table if not exists pracovni_doba (
  den_v_tydnu integer primary key,
  otevreno_od time not null,
  otevreno_do time not null,
  pauza_od time, -- nepovinné: polední pauza, kdy nelze rezervovat
  pauza_do time,
  aktivni boolean not null default true
);
insert into pracovni_doba (den_v_tydnu, otevreno_od, otevreno_do, aktivni) values
  (0, '09:00', '17:00', false), -- neděle
  (1, '09:00', '17:00', true),  -- pondělí
  (2, '09:00', '17:00', true),
  (3, '09:00', '17:00', true),
  (4, '09:00', '17:00', true),
  (5, '09:00', '17:00', true),
  (6, '09:00', '13:00', false)  -- sobota
on conflict (den_v_tydnu) do nothing;

-- Obecná nastavení klíč→hodnota (např. mezera mezi masážemi na úklid/vyvětrání)
create table if not exists nastaveni (
  klic text primary key,
  hodnota text not null
);
insert into nastaveni (klic, hodnota) values ('buffer_minut', '30') on conflict (klic) do nothing;
-- Fáze 5B, nepovinné klíče (chybí-li řádek, chová se to jako výchozí hodnota
-- níže — proto se pro ně záměrně NEVKLÁDÁ žádný řádek při nasazení):
--   pripominky_zapnuto           'false' vypne odesílání připomínek; cokoliv jiné (i chybějící) = zapnuto
--   pripominka_predstih_hodin    kolik hodin předem se má připomínka poslat (výchozí 24, platný rozsah 1–168)

-- Jednorázové výjimky provozu (dovolená, svátek) — blokují celý den(y) mimo týdenní rozvrh
-- otevreno_od/otevreno_do nepovinné: když jsou vyplněné, výjimka pro dané dny
-- nastaví vlastní otevírací dobu (např. jeden den v měsíci delší otevřeno)
-- místo běžného týdenního rozvrhu. Bez nich = celý den zavřeno (dovolená/svátek).
create table if not exists provozni_vyjimky (
  id serial primary key,
  datum_od date not null,
  datum_do date not null,
  popis text,
  otevreno_od time,
  otevreno_do time,
  vytvoreno timestamptz not null default now()
);

-- Ceník — každá masáž (skupina) může mít víc variant (různá délka/rozsah/cena)
-- Zobrazuje se na webu i v adminu; cokoliv tu upravíš, propíše se rovnou na web.
create table if not exists cenik (
  id serial primary key,
  skupina text not null,        -- název masáže, např. "Rekondiční masáž"
  emoji text not null default '💆',
  varianta text not null,       -- např. "Záda + šíje"
  delka_min integer not null,
  cena integer not null,
  rezervovatelna boolean not null default true, -- false = jen se zobrazí v ceníku, nejde na ni rezervovat (např. kineziotaping)
  aktivni boolean not null default true, -- false = skryto z veřejného webu i z nabídky pro nové rezervace/rychlý prodej, ale zůstává v adminu pro historické (dřív založené) rezervace se starou cenou
  poradi_skupiny integer not null default 0,
  poradi_varianty integer not null default 0,
  unique (skupina, varianta, delka_min)
);

-- Jednotlivé rezervace klientek — termín se počítá dynamicky (datum + čas + délka masáže z ceníku)
create table if not exists rezervace (
  id serial primary key,
  cenik_id integer references cenik(id) on delete set null,
  datum date not null,
  cas_od time not null,
  cas_do time not null, -- dopočteno: cas_od + délka masáže z ceníku
  jmeno text not null,
  telefon text not null,
  email text,
  masaz text not null, -- snímek názvu v době rezervace (skupina + varianta), pro případ že se ceník později změní
  cena numeric, -- snímek ceny v okamžiku rezervace (pro účetnictví)
  poznamka text,
  poukaz_kod text, -- nepovinné: kód dárkového poukazu, který chce zákaznice uplatnit na místě
  stav text not null default 'cekajici', -- cekajici | potvrzena | dokoncena | nedostavila_se | zrusena
  pripomenuto boolean not null default false, -- už úspěšně odeslána připomínka (ať se neposílá vícekrát)
  pripomenuto_pokus_kdy timestamptz, -- Fáze 5B: kdy naposledy začal pokus o odeslání připomínky (atomické
    -- "claimnutí" proti duplicitě při souběžném volání cron endpointu — viz komentář
    -- u /api/cron/denni). Claim starší než 10 minut se bere jako zaseklý a smí se převzít.
    -- NULL = žádný rozdělaný pokus.
  pozadano_recenze boolean not null default false, -- už odeslána žádost o recenzi
  -- Platba je záměrně oddělená od stavu rezervace (stav) — dokončená masáž může
  -- být nezaplacená a naopak. uhrazeno je průběžný součet (podporuje částečnou
  -- platbu, např. poukaz + doplatek hotově), stav_platby se z něj dopočítává.
  stav_platby text not null default 'nezaplaceno', -- nezaplaceno | castecne_zaplaceno | zaplaceno
  zpusob_platby text, -- hotove | kartou | online | poukaz — vždy způsob POSLEDNÍ transakce v "platby"
  uhrazeno numeric not null default 0, -- vždy = SUM(platby.castka) pro tuhle rezervaci, viz níž
  uhrazeno_kdy timestamptz, -- nastaveno, jen když je stav_platby právě teď "zaplaceno" (jinak null)
  vytvoreno timestamptz not null default now(),
  klientka_id integer, -- Fáze 6D: vazba na klientky(id), FK přidaná až níž (tabulka klientky
    -- v souboru vzniká později) — nullable, jmeno/telefon/email tu ZŮSTÁVAJÍ jako
    -- snímek z okamžiku rezervace, klientka_id je jen navíc pro CRM
  google_event_id text -- jednosměrná synchronizace do osobního Google kalendáře (jen
    -- stav cekajici/potvrzena) — ID události v Google kalendáři, NULL = žádná
    -- (buď sync vypnutý, nebo rezervace v jiném stavu)
);

-- Deník jednotlivých plateb a vratek k rezervaci (Fáze 3B). rezervace.uhrazeno/
-- stav_platby/zpusob_platby/uhrazeno_kdy zůstávají jako rychlý dopočtený souhrn
-- (vždy přepočtený z tohohle deníku ve stejné transakci, nikdy se nerozejdou) —
-- ale historie jednotlivých plateb (kdy, kolik, jak) žije jen tady.
create table if not exists platby (
  id serial primary key,
  -- ON DELETE RESTRICT (ne CASCADE) — ochrana proti ztrátě evidence přijatých
  -- peněz jako vedlejšímu efektu smazání rezervace. Smazat rezervaci s
  -- JAKOUKOLI historií platby (i nulovou po vrácení) teď nejde ani přímým
  -- SQL příkazem, ne jen přes administraci (viz DELETE /api/admin/rezervace/:id
  -- a trigger rezervace_bez_mazani_dokoncene níž).
  rezervace_id integer not null references rezervace(id) on delete restrict,
  castka numeric not null, -- kladná = platba, záporná = vratka (viz typ níž)
  typ text not null, -- platba | vratka
  zpusob_platby text not null, -- hotove | kartou | online | poukaz
  poukaz_id integer, -- vyplněno jen když zpusob_platby = 'poukaz'; FK na poukazy(id) přidána
    -- až níž přes ALTER TABLE (tabulka "poukazy" v souboru vzniká až POZDĚJI —
    -- stejný důvod a stejný princip jako u klientka_id, viz komentář u FK bloku níž)
  idempotency_klic text, -- nepovinný klíč proti duplicitnímu zápisu při opakování
    -- stejného požadavku (ztracené potvrzení/dvojklik) — unikátní index níž
  vytvoreno timestamptz not null default now(),
  -- EET Etapa 3 — vazba vratky na KONKRÉTNÍ původní platbu, kterou opravuje
  -- (viz migrace_eet_vratky.sql). NULL = stará souhrnná vratka bez vazby,
  -- nebo "vratka jako poukaz" bez výslovně zvoleného zdroje. Self-referencing
  -- FK, RESTRICT: nejde smazat původní platbu, dokud na ni ukazuje vratka.
  opravuje_platbu_id integer references platby(id) on delete restrict,
  check ((typ = 'platba' and castka > 0) or (typ = 'vratka' and castka < 0))
);

-- Prodeje na místě v salónu (klientka bez rezervace, platí hned)
create table if not exists prodeje (
  id serial primary key,
  masaz text not null,
  cena numeric not null,
  zpusob_platby text not null default 'hotove', -- hotove | qr | poukaz
  poznamka text,
  poukaz_id integer, -- vyplněno jen při platbě poukazem; FK na poukazy(id) přidána
    -- až níž (tabulka "poukazy" vzniká až POZDĚJI — stejný princip jako u
    -- platby.poukaz_id, viz komentář u FK bloku níž)
  poukaz_castka numeric, -- kolik z "cena" bylo kryto poukazem (může být míň než
    -- cena — poukaz nemusí pokrýt celou částku, zbytek platí zpusob_platby)
  vytvoreno timestamptz not null default now()
);

-- Varianty poukazů, které lze vydat (částka + doba platnosti) — upravuje si Alena v adminu
create table if not exists poukazy_typy (
  id serial primary key,
  hodnota numeric not null,
  platnost_mesicu integer not null default 12,
  poradi integer not null default 0,
  unique (hodnota, platnost_mesicu)
);
insert into poukazy_typy (hodnota, platnost_mesicu, poradi) values
  (500, 12, 1),
  (1000, 12, 2),
  (1500, 12, 3)
on conflict (hodnota, platnost_mesicu) do nothing;

-- Vydané dárkové poukazy
create table if not exists poukazy (
  id serial primary key,
  kod text not null unique,
  ean text unique, -- nevyužívané od zrušení skenování čárových kódů — sloupec zůstává jen pro starší poukazy, které ho mají vyplněný
  hodnota numeric not null,
  zustatek numeric not null,
  platnost_do date not null,
  zakoupeno_kde text not null default 'web', -- web | osobne | vratka (vznikl jako vratka platby za rezervaci)
  kupujici_jmeno text,
  kupujici_email text,
  kupujici_telefon text,
  pro_koho text,
  konkretni_masaz text, -- nepovinné: pokud poukaz platí jen na jednu konkrétní masáž, ne na libovolnou částku
  zpusob_platby text, -- qr | prevodem | pri_prevzeti | hotove (nepovinné, jen u poukazů z webu)
  sablona text not null default 'klasicky', -- klasicky | vanocni — vzhled poukazu k tisku, snímek z žádosti (viz poukazy_zadosti.sablona)
  vyzvednuti_termin date, -- nepovinné: kdy si zákaznice přeje poukaz vyzvednout (jen u poukazů z webu)
  zpusob_doruceni text not null default 'osobne' check (zpusob_doruceni in ('osobne','email')), -- osobne | email — snímek z žádosti (viz poukazy_zadosti.zpusob_doruceni)
  odeslano_emailem_kdy timestamptz, -- kdy admin skutečně odeslala PDF poukazu e-mailem (viz POST .../poslat-email); NULL = ještě neodesláno
  stav text not null default 'aktivni', -- aktivni | castecne_vyuzity | pouzity | zruseny
  -- "prošlý" se nikde neukládá jako stav — dopočítává se za běhu z platnost_do,
  -- ať je vždy aktuální bez nutnosti plánované úlohy, která by stav přepínala.
  ucel text not null default 'prodej', -- prodej (skutečně zaplacený, počítá se do tržeb) | dar (např. tombola, žádné peníze — do tržeb se nepočítá) | vratka (vznikl jako vratka platby za rezervaci — taky se do tržeb nepočítá)
  vytvoreno timestamptz not null default now(),
  klientka_id integer, -- Fáze 6D: vazba na klientky(id), nullable — poukaz bez kupujici_telefon
    -- zůstává klientka_id NULL (nelze bezpečně určit), kupujici_* pole ZŮSTÁVAJÍ jako snímek
  uzavreno_kdy timestamptz, -- Fáze 7G.3: kdy poukaz naposledy přešel do 'pouzity'/'zruseny'
    -- (nastaveno ve stejném UPDATE jako změna stavu) — NULL, dokud poukaz nebyl nikdy
    -- uzavřen, nebo po návratu zpět do 'aktivni'/'castecne_vyuzity'. Retenční engine
    -- (viz retence_udalosti) počítá stáří uzavřeného poukazu VÝHRADNĚ z tohoto sloupce,
    -- nikdy z "vytvoreno" (to je okamžik vydání, ne uzavření — viz audit Fáze 7G.2A).
    -- Poukaz s uzavreno_kdy IS NULL a stav IN ('pouzity','zruseny') je historický
    -- řádek bez známého okamžiku uzavření — retenční engine ho vždy přeskočí.
  -- Etapa 2 (audit financnich toku, 2026-11) — stav_uhrady odděluje "byl poukaz
  -- aktivován" (stav='aktivni', hned použitelný) od "byly za něj skutečně
  -- přijaté peníze". NULL = historický poukaz z doby před touto opravou,
  -- stav úhrady neznámý — NIKDY se nedosazuje automaticky, jen výslovnou
  -- jednotlivou akcí admina (PATCH .../potvrdit-platbu nebo
  -- .../doplnit-historickou-platbu).
  -- EET Etapa 3 — 'vraceno' = poukaz byl zrušen SKUTEČNOU vratkou (peníze už
  -- byly vyplacené zpět klientce, viz poukazy_zruseni) — stejně natrvalo
  -- uzavřený stav jako 'zruseno_chybna_platba', žádná reaktivace ani další
  -- potvrzení platby (viz server.js).
  stav_uhrady text check (stav_uhrady in ('zaplaceno','nezaplaceno','zruseno_chybna_platba','vraceno')),
  zaplaceno_kdy timestamptz, -- skutečné datum přijetí peněz (NE datum vyřízení žádosti/vytvoreno)
  zaplaceno_zpetne boolean not null default false,
    -- true = zaplaceno_kdy byl doplněn dodatečně pro starý historický poukaz
    -- (admin osobně potvrdila, že šlo o dávno proběhlou platbu), ne zaznamenán
    -- v okamžiku skutečné platby. Takový řádek se v GET /api/admin/ucetnictvi
    -- NIKDY nepočítá do kategorie B/F (mohl by jít o peníze už započítané v
    -- dávno uzavřené uzávěrce) a v kategorii C se počítá podle "vytvoreno",
    -- ne podle zaplaceno_kdy, aby se neposunul do jiného účetního období.
  -- Oprava omylem potvrzené platby (viz POST .../opravit-chybnou-platbu,
  -- migrace_oprava_chybne_platby.sql) — stav_uhrady='zruseno_chybna_platba'
  -- natrvalo vyřadí poukaz ze statistik i z provozu (stav='zruseny'), ale
  -- zachová auditní stopu: kdy k opravě došlo, proč, a jaký byl stav_uhrady
  -- předtím (vždy 'zaplaceno'). cislo_paragonu/zaplaceno_kdy/zpusob_platby
  -- se NIKDY nemění.
  puvodni_stav_uhrady text,
  oprava_chybne_platby_kdy timestamptz,
  oprava_chybne_platby_duvod text
);

-- EET Etapa 3 — zrušení poukazu, rozlišující ZNEPLATNĚNÍ (žádné peníze se
-- nevrací) od SKUTEČNÉ VRATKY (vrací se nevyčerpaný zůstatek, s vlastní EET
-- evidencí storna) — viz PATCH /api/admin/poukazy/:id/stav a audit storen a
-- vratek. Poukaz LZE zrušit víckrát za život (zrušený → ručně vrácen do
-- aktivni/castecne_vyuzity → zrušený znovu) — poukaz_id proto záměrně NENÍ
-- unique, každé zrušení má vlastní auditní řádek. Ochrana proti duplicitě/
-- souběhu JEDNÉ konkrétní žádosti je přes FOR UPDATE zámek na poukazy a
-- kontrolu "poukaz.stav === 'zruseny'" PO jeho získání (server.js).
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

-- Fáze 6D: skutečná klientská entita s vlastním id — nahrazuje telefon jako
-- identitu (viz audit/návrh Fáze 6C). Starší tabulka "zakaznici" (klíčovaná
-- přímo telefonem, s odvozeným sloučením podle rezervací/poukazů) byla po
-- ověřeném přechodu odstraněna ve Fázi 7B.2 — "klientky" je jediný zdroj
-- pravdy pro CRM (jméno/kontakt/alergie/preference/poznámka) a napojuje se
-- na rezervace a poukazy přes klientka_id (viz FK níž).
create table if not exists klientky (
  id serial primary key,
  jmeno text,
  telefon text, -- RAW hodnota přesně tak, jak ji klientka/admin zadali — jen pro zobrazení
  telefon_normalizovany text, -- jen číslice, tuzemská předvolba (420/00420) oříznutá — skutečný identifikační klíč
  email text,
  email_normalizovany text, -- lowercase + trim, pro case-insensitive hledání/shodu — NENÍ unique (víc klientek smí sdílet e-mail)
  poznamka text,
  alergie text,
  preference text,
  aktivni boolean not null default true, -- příprava na budoucí "deaktivaci" bez mazání (GDPR, řeší až pozdější fáze)
  anonymizovano_kdy timestamptz, -- NULL dokud neproběhla anonymizace (GDPR, řeší až pozdější fáze)
  marketing_odhlasen boolean not null default false, -- true = klientka se odhlásila z hromadných e-mailů (odkaz v každé zprávě)
  marketing_odhlasovaci_token text, -- generuje se lazy při prvním hromadném e-mailu (crypto.randomBytes), ne hned při vzniku klientky
  vytvoreno timestamptz not null default now(),
  upraveno timestamptz not null default now()
);
create unique index if not exists klientky_telefon_normalizovany_key
  on klientky (telefon_normalizovany) where telefon_normalizovany is not null;

-- FK přidané až tady přes ALTER TABLE — buď proto, že cílová tabulka v souboru
-- vzniká POZDĚJI než tabulka, která na ni odkazuje (platby → poukazy, viz
-- komentář u sloupce poukaz_id výš), nebo je to stejný princip použitý
-- konzistentně i tam, kde by inline FK teoreticky šlo (rezervace/poukazy →
-- klientky) — ať jsou všechny "dodatečné" FK vazby pohromadě na jednom místě.
-- ON DELETE SET NULL: i budoucí smazání klientky/poukazu nesmí smazat/poškodit
-- historickou rezervaci ani účetní záznam, jen ztratí vazbu na (už neexistující)
-- klientku/poukaz.
-- Poznámka: "ADD CONSTRAINT IF NOT EXISTS" v PostgreSQL neexistuje (na rozdíl
-- od "ADD COLUMN IF NOT EXISTS" výš) — tenhle soubor se ale spouští jen jednou
-- na čerstvou databázi (viz hlavička souboru), takže prosté ADD CONSTRAINT stačí.
alter table rezervace add constraint rezervace_klientka_id_fkey
  foreign key (klientka_id) references klientky(id) on delete set null;
alter table poukazy add constraint poukazy_klientka_id_fkey
  foreign key (klientka_id) references klientky(id) on delete set null;
alter table platby add constraint platby_poukaz_id_fkey
  foreign key (poukaz_id) references poukazy(id) on delete set null;
alter table prodeje add constraint prodeje_poukaz_id_fkey
  foreign key (poukaz_id) references poukazy(id) on delete set null;

-- Audit stopa čerpání dárkových poukazů (append-only) — zaznamenává KAŽDÉ
-- snížení zůstatku, ať je navázané na rezervaci, prodej na místě, nebo žádné
-- z obou (dřív se tenhle poslední případ nikam nezapisoval — poukaz šel
-- uplatnit bez návázání na cokoliv a jediná stopa byl nižší zůstatek, bez
-- data/částky/důvodu). "poukazy" i "rezervace"/"prodeje" už existují výš,
-- takže FK jde rovnou inline, bez odkladu přes ALTER TABLE.
create table if not exists poukazy_historie (
  id serial primary key,
  poukaz_id integer not null references poukazy(id) on delete cascade,
  castka numeric not null, -- vždy kladná = čerpaná částka
  rezervace_id integer references rezervace(id) on delete set null,
  prodej_id integer references prodeje(id) on delete set null,
  vytvoreno timestamptz not null default now(),
  -- EET Etapa 2 — ochrana proti dvojímu čerpání (dvojklik/retry u POST
  -- .../uplatnit); NULL u řádků bez klíče (starší administrace, prodejna).
  idempotency_klic text
);
create unique index if not exists poukazy_historie_idempotency_klic_uq on poukazy_historie (idempotency_klic) where idempotency_klic is not null;

-- Jednorázové slevové kupóny na konkrétní marketingovou akci (např. "100 Kč
-- sleva na první masáž") — záměrně ODDĚLENO od dárkových poukazů (jiný účel:
-- žádná hodnota/zůstatek k čerpání po částech, jen jednorázové "použito/ne").
-- Uplatňuje se jen osobně v salonu přes "Rychlý prodej", ne online.
create table if not exists slevove_kupony (
  id serial primary key,
  kod text not null unique,
  nazev_akce text not null,
  sleva_castka numeric not null,
  pouzito_kdy timestamptz, -- NULL = ještě nepoužitý
  vydano_kdy timestamptz, -- NULL = ještě fyzicky nevydaný (ruční evidence majitelky)
  vytvoreno timestamptz not null default now()
);

-- Žádosti o poukaz z veřejného webového formuláře
create table if not exists poukazy_zadosti (
  id serial primary key,
  hodnota numeric not null,
  kupujici_jmeno text not null,
  kupujici_email text not null,
  kupujici_telefon text,
  pro_koho text,
  vzkaz text,
  konkretni_masaz text, -- nepovinné: pokud si nezvolili částku, ale konkrétní masáž
  zpusob_platby text, -- qr | prevodem | pri_prevzeti
  platnost_mesicu integer, -- snímek z poukazy_typy.platnost_mesicu v době žádosti; NULL = konkrétní masáž (při schválení se použije 12)
  sablona text not null default 'klasicky', -- klasicky | vanocni — vzhled poukazu zvolený na webu, přenáší se do poukazy.sablona při schválení
  vyzvednuti_termin date, -- nepovinné: kdy si zákaznice přeje poukaz vyzvednout
  zpusob_doruceni text not null default 'osobne' check (zpusob_doruceni in ('osobne','email')), -- osobne | email — zvoleno na webu, přenáší se do poukazy.zpusob_doruceni při schválení
  stav text not null default 'nova', -- nova | vyrizena | zamitnuta
  vytvoreno timestamptz not null default now()
);

-- Odběratelky newsletteru z formuláře na webu ("Tipy a novinky přímo do e-mailu")
create table if not exists newsletter_odberatele (
  id serial primary key,
  email text not null unique,
  jmeno text,
  odhlasovaci_token text not null unique,
  aktivni boolean not null default true,
  odhlaseno_kdy timestamptz, -- Fáze 7D.2B: kdy došlo k poslednímu odhlášení (NULL, pokud se
    -- odběratelka nikdy neodhlásila, nebo se od odhlášení znovu přihlásila — viz server.js)
  vytvoreno timestamptz not null default now()
);

-- Historie newsletterů odeslaných z administrace (jen pro přehled, ne fronta)
create table if not exists newsletter_zpravy (
  id serial primary key,
  predmet text not null,
  obsah text not null,
  pocet_prijemcu integer not null default 0,
  odeslano timestamptz not null default now()
);

-- Fáze 7D.2B: auditní stopa pro anonymizaci klientek (GDPR) — append-only,
-- zaznamenává jen METADATA události (kdy, jaký typ), nikdy osobní údaje.
-- Záměrně BEZ FOREIGN KEY na klientky(id) — záznam musí přežít i případné
-- budoucí fyzické smazání klientky, ne se s ním ztratit (viz audit Fáze 7D.1).
-- Sloupec "kdo" akci provedl záměrně chybí — aplikace má jediné sdílené
-- ADMIN_HESLO (ne účty jednotlivých osob), takže by šlo jen o pevný řetězec
-- bez informační hodnoty navíc.
create table if not exists klientky_udalosti (
  id serial primary key,
  klientka_id integer not null,
  udalost text not null, -- 'anonymizovano', nebo 'upraveno_kontakt' (ruční oprava kontaktu z karty klientky)
  pole text, -- jen u 'upraveno_kontakt': názvy změněných polí oddělené čárkou (např. 'jmeno,telefon') — NIKDY původní/nové hodnoty, ať tahle tabulka přežije i budoucí anonymizaci klientky beze stopy osobního obsahu
  kdy timestamptz not null default now()
);

-- Fáze 9E: Produkty a sklad (doplňkový prodej v salonu — oleje, čaje,
-- kosmetika...). "skupina"/"varianta" je stejný vzor jako u ceníku (jeden
-- konkrétní produkt/velikost/vůně = jeden řádek s vlastním skladem, žádná
-- samostatná hierarchie kategorií).
create table if not exists produkty (
  id serial primary key,
  skupina text not null,         -- např. "Masážní olej"
  varianta text not null,        -- např. "Levandule 100ml"
  cena numeric not null,         -- prodejní cena za kus
  nakupni_cena numeric,          -- pořizovací cena za kus (nepovinné, jen pro orientační marži)
  dodavatel text,                -- nepovinné
  sklad integer not null default 0,       -- aktuální počet kusů skladem (mění se JEN přes prodej/naskladnění, nikdy ručně)
  minimalni_sklad integer,       -- nepovinné; sklad <= tahle hodnota => denní e-mailové upozornění
  aktivni boolean not null default true,  -- false = skrytý v nabídce k prodeji, historie zůstává
  vytvoreno timestamptz not null default now()
);

-- Prodej produktu klientce — snižuje produkty.sklad, zaznamenává tržbu
-- (odděleně od "prodeje", což jsou masáže na místě bez rezervace — produkt
-- není služba, viz Účetnictví kategorie "Prodej produktů").
create table if not exists prodeje_produktu (
  id serial primary key,
  produkt_id integer not null references produkty(id) on delete restrict,
  nazev text not null,           -- snímek "skupina – varianta" v době prodeje
  mnozstvi integer not null,
  cena_za_kus numeric not null,  -- snímek prodejní ceny v době prodeje
  cena_celkem numeric not null,
  zpusob_platby text not null default 'hotove', -- hotove | kartou | online
  vytvoreno timestamptz not null default now(),
  check (mnozstvi > 0)
);

-- Naskladnění (nákup od dodavatele) — zvyšuje produkty.sklad. Samostatný
-- log, ne ruční přepsání čísla, ať zůstane dohledatelná historie pohybů.
create table if not exists naskladneni_produktu (
  id serial primary key,
  produkt_id integer not null references produkty(id) on delete restrict,
  mnozstvi integer not null,
  nakupni_cena_celkem numeric,
  dodavatel text,
  poznamka text,
  vytvoreno timestamptz not null default now(),
  check (mnozstvi > 0)
);

-- Fáze 9C: editovatelné e-mailové šablony. "klic" odpovídá pevné sadě ve
-- server.js (VYCHOZI_SABLONY) — řádek tu existuje, jen když ho admin někdy
-- upravil; dokud neexistuje, používá se vestavěný výchozí text (žádný seed
-- řádek tu záměrně není, ať je na první pohled vidět, co admin skutečně
-- změnil oproti výchozímu stavu).
create table if not exists email_sablony (
  klic text primary key,
  predmet text not null,
  telo text not null,
  upraveno timestamptz not null default now()
);

-- Fáze 7D.2B/7G.3: klíče v "nastaveni" pro retenční engine (viz
-- ziskatRetenciNastaveni v server.js a tabulka retence_udalosti níž) —
-- záměrně se sem NEVKLÁDÁ žádný řádek/výchozí hodnota, dokud nejsou lhůty
-- právně/účetně ověřené (viz audit Fáze 7D.1/7D.2A/7E/7G.1/7G.2). Chybějící
-- (nebo neplatný/<=0) klíč se NESMÍ nikde v aplikaci vykládat jako "0 dní"
-- nebo jako implicitní souhlas s automatickou anonymizací — dokud klíč
-- neexistuje jako platné kladné celé číslo, daná kategorie se retenčním
-- enginem vůbec nezpracovává (fail-closed, viz server.js):
--   retence_rezervace_dokoncena_dny    (hodnota musí být stanovena po právním/účetním ověření)
--   retence_rezervace_zrusena_dny      (hodnota musí být stanovena po právním/účetním ověření)
--   retence_rezervace_nedostavila_dny  (hodnota musí být stanovena po právním/účetním ověření)
--   retence_poukazy_uzavrene_dny       (hodnota musí být stanovena po právním/účetním ověření)
--   retence_poukazy_expirovane_dny     (hodnota musí být stanovena po právním/účetním ověření)
--   retence_zadosti_dny                (hodnota musí být stanovena po právním/účetním ověření)
--   retence_newsletter_dny             (hodnota musí být stanovena po právním/účetním ověření)

-- Fáze 7G.3: auditní stopa retenčního enginu — SAMOSTATNÁ od klientky_udalosti
-- (ta beze změny zůstává jen pro ruční anonymizaci klientky přes
-- POST /api/admin/klientky/:id/anonymizovat, viz audit 7G.2A/7G.2). Tahle
-- tabulka eviduje KAŽDOU skutečně provedenou retenční anonymizaci — klientky,
-- rezervace, poukazu, žádosti i newsletteru, nezávisle na sobě (Varianta A,
-- nezávislá retence historických objektů, schváleno 7G.2A). Append-only,
-- jen metadata, nikdy osobní údaje. Záměrně BEZ FOREIGN KEY na klientky(id)
-- ani na cílové tabulky — záznam musí přežít i budoucí fyzické smazání
-- objektu, ne se s ním ztratit (stejný princip jako klientky_udalosti).
create table if not exists retence_udalosti (
  id serial primary key,
  objekt_typ text not null check (objekt_typ in ('klientka','rezervace','poukaz','zadost','newsletter')),
  objekt_id integer not null,
  klientka_id integer, -- nullable — u 'zadost'/'newsletter' vazba na klientku neexistuje (viz schema poukazy_zadosti/newsletter_odberatele)
  udalost text not null, -- zatím jediná hodnota: 'anonymizovano'
  spousteno text not null check (spousteno in ('rucne','automaticky')),
  dry_run boolean not null default false, -- vždy false — skutečný (ne dry-run) zápis; sloupec existuje jen pro budoucí rozšiřitelnost, dry-run do této tabulky nikdy nezapisuje
  duvod text, -- např. 'retence_rezervace_dokoncena_dny'
  kdy timestamptz not null default now()
);

-- Počáteční ceník podle skutečného obsahu webu
insert into cenik (skupina, emoji, varianta, delka_min, cena, rezervovatelna, poradi_skupiny, poradi_varianty) values
  ('Rekondiční masáž', '💪', 'Záda + šíje', 45, 630, true, 1, 1),
  ('Rekondiční masáž', '💪', 'Záda + šíje + rašelinový zábal', 60, 840, true, 1, 2),
  ('Rekondiční masáž', '💪', 'Částečná (nohy zezadu, záda, šíje)', 60, 800, true, 1, 3),
  ('Rekondiční masáž', '💪', 'Celková + rašelinový zábal', 90, 1190, true, 1, 4),

  ('Masáž lávovými kameny', '🔥', 'Záda + šíje', 45, 720, true, 2, 1),
  ('Masáž lávovými kameny', '🔥', 'Záda + dolní končetiny', 60, 960, true, 2, 2),
  ('Masáž lávovými kameny', '🔥', 'Celková', 100, 1600, true, 2, 3),

  ('Masáž pro těhotné', '🤰', 'Částečná (záda + šíje)', 30, 420, true, 3, 1),
  ('Masáž pro těhotné', '🤰', 'Celková', 60, 840, true, 3, 2),

  ('Konopná úleva', '🌿', 'Záda + šíje', 45, 765, true, 4, 1),
  ('Konopná úleva', '🌿', 'Částečná (nohy zezadu, záda, šíje)', 60, 960, true, 4, 2),

  ('Medové snění', '🍯', 'Celková procedura (2× nanesení medu)', 60, 960, true, 5, 1),

  ('Kineziotaping', '🩹', 'Při masáži – aplikace ZDARMA (materiál 5 Kč/cm)', 0, 0, false, 6, 1),
  ('Kineziotaping', '🩹', 'Samostatně (do 30 min, + 150 Kč/dalších 30 min + materiál)', 30, 150, false, 6, 2)
on conflict (skupina, varianta, delka_min) do nothing;

-- Poznámka k zabezpečení: databáze není přístupná z prohlížeče — s ní mluví jen
-- backend (server.js) přes DATABASE_URL, takže cizí čtení/zápis jde jen přes API
-- chráněné heslem (x-admin-heslo). Řádkové zabezpečení (RLS) tu záměrně není —
-- to dává smysl jen u Supabase, kde databáze byla přímo za veřejným REST API.

-- ══════════════════════════════════════════════════════════
-- Vánoční akce „Stromeček 2026“ — veřejný slevový kód STROMECEK2026
-- Spusť JEDNOU v Supabase: SQL Editor → New query → vložit celý soubor → Run.
-- Jde spustit i opakovaně (nic nesmaže, jen doplní chybějící).
-- Stejný blok je přidaný i na konec schema.sql (pro nové instalace).
--
-- Pravidla:
--  - kód je veřejný (na stránce stromečku), sleva se odečte jen při uložené
--    rezervaci nebo žádosti o poukaz z webu
--  - jedna sleva na rezervaci / poukaz, strop 50 použití (počítá se jen 'pouzito')
--  - akce začíná 30. 11. 2026 0:00 a končí 31. 12. 2026 23:59
--  - záznamy o využití se NIKDY nemažou — storno = status 'vraceno'
--  - tabulka využití nedrží žádné osobní údaje (jen odkaz na rezervaci/žádost),
--    takže se jí retence/anonymizace nemusí týkat
-- ══════════════════════════════════════════════════════════

-- Akce se slevovým kódem (jeden řádek = jeden veřejný kód)
create table if not exists promo_kody (
  kod text primary key,               -- velkými písmeny, bez diakritiky (STROMECEK2026)
  nazev text,
  sleva_kc numeric not null check (sleva_kc > 0),
  plati_od timestamptz,               -- NULL = hned
  plati_do timestamptz not null,      -- do kdy musí být rezervace / žádost o poukaz vytvořená
  strop integer check (strop is null or strop >= 0), -- max. počet použití (NULL = bez limitu)
  aktivni boolean not null default true, -- ruční pauza z administrace
  vytvoreno timestamptz not null default now()
);

insert into promo_kody (kod, nazev, sleva_kc, plati_od, plati_do, strop)
values ('STROMECEK2026', 'Vánoční stromeček na náměstí 2026', 100,
        '2026-11-30 00:00:00 Europe/Prague', '2026-12-31 23:59:59 Europe/Prague', 50)
on conflict (kod) do nothing;

do $$ begin
  create type promo_status as enum ('pouzito', 'vraceno');
exception when duplicate_object then null;
end $$;

-- Každé použití kódu. Bez FK na rezervace/poukazy_zadosti — záznam musí přežít
-- i smazání rezervace/žádosti (účetní historie), proto jen holé id.
create table if not exists promo_poukaz_vyuziti (
  id serial primary key,
  kod text not null references promo_kody(kod) on update cascade,
  typ text not null check (typ in ('rezervace', 'poukaz')), -- poukaz = žádost o poukaz z webu
  objednavka_id integer,              -- rezervace.id nebo poukazy_zadosti.id
  cena_puvodni numeric not null,
  sleva_kc numeric not null check (sleva_kc > 0),
  status promo_status not null default 'pouzito',
  vytvoreno timestamptz not null default now(),
  vraceno_kdy timestamptz,
  poznamka text
);
create index if not exists promo_vyuziti_objednavka on promo_poukaz_vyuziti (typ, objednavka_id);
create index if not exists promo_vyuziti_kod_status on promo_poukaz_vyuziti (kod, status);

-- Pojistka: záznamy o využití nejde smazat ani omylem
create or replace function promo_zakaz_mazani() returns trigger language plpgsql as $$
begin
  raise exception 'Záznamy o využití slevového kódu se nemažou – změň status na ''vraceno''.';
end $$;
drop trigger if exists promo_vyuziti_bez_mazani on promo_poukaz_vyuziti;
create trigger promo_vyuziti_bez_mazani before delete on promo_poukaz_vyuziti
  for each row execute function promo_zakaz_mazani();

-- Počítadlo, kolikrát se načetla stránka stromecek.html (QR kód na stromečku
-- na náměstí) — jen pro přehled zájmu, nijak nesouvisí s využitím slevy výš.
create table if not exists stromecek_zobrazeni (
  id serial primary key,
  vytvoreno timestamptz not null default now()
);

-- Sleva u rezervace / žádosti / poukazu (snímek, stejně jako cena)
alter table rezervace       add column if not exists sleva_kc numeric not null default 0;
alter table rezervace       add column if not exists promo_kod text;
alter table poukazy_zadosti add column if not exists sleva_kc numeric not null default 0;
alter table poukazy_zadosti add column if not exists promo_kod text;
-- poukaz má dál plnou hodnotu (zůstatek), sleva_kc říká, o kolik méně se za něj
-- zaplatilo — účetnictví počítá prodej poukazu jako hodnota - sleva_kc
alter table poukazy         add column if not exists sleva_kc numeric not null default 0;

alter table promo_kody           enable row level security;
alter table promo_poukaz_vyuziti enable row level security;

-- Idempotentní klíč plateb (ochrana proti duplicitnímu zápisu při opakování
-- stejného požadavku, např. ztracené potvrzení spojení nebo dvojklik v
-- dialogu "Dokončit masáž"/tlačítku "Zaznamenat platbu") — nepovinný,
-- historické řádky zůstávají NULL a mezi sebou nekolidují (partial unikátní
-- index platí jen pro vyplněné klíče). Bezpečné spustit i opakovaně.
alter table platby add column if not exists idempotency_klic text;
create unique index if not exists platby_idempotency_klic_idx on platby (idempotency_klic) where idempotency_klic is not null;

-- Ochrana proti ztrátě evidence plateb/dokončených masáží při mazání
-- rezervace (viz DELETE /api/admin/rezervace/:id a rezervace č. 466, která
-- dřív zmizela z evidence beze stopy) — tři části, bezpečné spustit opakovaně:
--  1) FK platby.rezervace_id: CASCADE → RESTRICT. Rezervaci s JAKOUKOLI
--     historií platby (i nulovou po úplném vrácení) teď nejde smazat ani
--     přímým SQL příkazem, ne jen přes administraci.
--  2) Trigger: dokončenou rezervaci (stav='dokoncena') nejde smazat vůbec,
--     ani bez jakékoli platby — ta ochrana jde vynutit jen na úrovni
--     databáze přes trigger (FK samo o sobě "stav" neřeší).
--  3) Auditní tabulka + DVA DALŠÍ triggery (AFTER DELETE/AFTER UPDATE,
--     definované pod samotnou tabulkou níž): KAŽDÉ povolené trvalé smazání
--     rezervace a KAŽDÝ přechod stavu PRYČ z "dokoncena" (to totiž umí
--     masáž z evidence "Provedené masáže" odstranit, aniž by se cokoli
--     smazalo) — append-only, jen metadata, NIKDY osobní údaje, BEZ FOREIGN
--     KEY (přežije smazání objektu, na který odkazuje — stejný princip jako
--     klientky_udalosti/retence_udalosti výš). Zápis auditu je VÝHRADNĚ na
--     úrovni databáze (appka už nezapisuje), ať se nedá obejít přímým SQL.
alter table platby drop constraint if exists platby_rezervace_id_fkey;
alter table platby add constraint platby_rezervace_id_fkey
  foreign key (rezervace_id) references rezervace(id) on delete restrict;

create or replace function zkontrolovat_mazani_dokoncene_rezervace() returns trigger language plpgsql as $$
begin
  if OLD.stav = 'dokoncena' then
    raise exception 'Dokončenou masáž nelze trvale smazat (ztratila by se evidence provedené služby) — nejdřív změňte stav, pak smažte.';
  end if;
  return OLD;
end $$;
drop trigger if exists rezervace_bez_mazani_dokoncene on rezervace;
create trigger rezervace_bez_mazani_dokoncene before delete on rezervace
  for each row execute function zkontrolovat_mazani_dokoncene_rezervace();

create table if not exists rezervace_ochrana_udalosti (
  id serial primary key,
  rezervace_id integer not null,
  udalost text not null check (udalost in ('smazana', 'stav_zmenen_z_dokoncena')),
  stav_pred text,
  stav_po text,
  uhrazeno_pred numeric,
  mela_historii_plateb boolean not null default false,
  kdy timestamptz not null default now()
);

-- Audit zápis PŘESUNUT z appky (server.js) do databázových triggerů —
-- appka teď do rezervace_ochrana_udalosti nezapisuje VŮBEC, jen z ní čte
-- (GET /api/admin/rezervace-ochrana-udalosti). Důvod: appkový INSERT šlo
-- obejít přímým SQL DELETE/UPDATE mimo server.js (ověřeno živým testem —
-- 0 nových auditních záznamů po přímém SQL zásahu). Trigger se spustí
-- VŽDY, když řádek skutečně zmizí/změní stav, bez ohledu na to, jak k tomu
-- došlo. Zápis auditu je navíc součástí STEJNÉ transakce/příkazu jako
-- samotná změna (standardní vlastnost Postgres triggerů) — selže-li INSERT
-- do auditu, celý příkaz (včetně DELETE/UPDATE rezervace) se vrátí zpět,
-- nemůže tedy nastat změna bez auditního záznamu.
--
-- AFTER DELETE: v okamžiku, kdy trigger doběhne, řádek už byl skutečně
-- smazán (prošel i přes trigger rezervace_bez_mazani_dokoncene výš a přes
-- FK RESTRICT na platby) — "mela_historii_plateb" je u úspěšného smazání
-- proto vždy false (jinak by FK smazání zablokovalo dřív, než se sem vůbec
-- dostalo), dotaz na jistotu zůstává pro čitelnost/budoucí odolnost.
create or replace function rezervace_audit_smazani() returns trigger language plpgsql as $$
declare
  v_pocet_plateb integer;
begin
  select count(*) into v_pocet_plateb from platby where rezervace_id = OLD.id;
  insert into rezervace_ochrana_udalosti (rezervace_id, udalost, stav_pred, stav_po, uhrazeno_pred, mela_historii_plateb)
  values (OLD.id, 'smazana', OLD.stav, null, OLD.uhrazeno, v_pocet_plateb > 0);
  return OLD;
end $$;
drop trigger if exists rezervace_audit_smazani on rezervace;
create trigger rezervace_audit_smazani after delete on rezervace
  for each row execute function rezervace_audit_smazani();

-- AFTER UPDATE: zapíše se jen při skutečném přechodu PRYČ z "dokoncena" (ne
-- při každém UPDATE rezervace) — ten totiž umí masáž odstranit z evidence
-- "Provedené masáže", aniž by se cokoli smazalo (viz rezervace č. 466).
create or replace function rezervace_audit_zmena_stavu() returns trigger language plpgsql as $$
declare
  v_pocet_plateb integer;
begin
  if OLD.stav = 'dokoncena' and NEW.stav is distinct from OLD.stav then
    select count(*) into v_pocet_plateb from platby where rezervace_id = OLD.id;
    insert into rezervace_ochrana_udalosti (rezervace_id, udalost, stav_pred, stav_po, uhrazeno_pred, mela_historii_plateb)
    values (OLD.id, 'stav_zmenen_z_dokoncena', OLD.stav, NEW.stav, OLD.uhrazeno, v_pocet_plateb > 0);
  end if;
  return NEW;
end $$;
drop trigger if exists rezervace_audit_zmena_stavu on rezervace;
create trigger rezervace_audit_zmena_stavu after update on rezervace
  for each row execute function rezervace_audit_zmena_stavu();

-- Krok 1 přípravy na EET 2.0 (sjednocení způsobů plateb, viz
-- migrace_sjednoceni_zpusobu_platby.sql) — DB-úrovňová pojistka navíc k
-- validaci v server.js (jedno sdílené místo definice místo 4 nezávislých
-- literálů, viz ZPUSOBY_PLATBY_* konstanty). CHECK je úmyslně nejširší
-- UNIE všech historicky platných hodnot napříč tabulkami, NE zúžená
-- podmnožina konkrétního endpointu — přesné, užší business pravidlo
-- zůstává v appce, DB jen chrání proti nesmyslné hodnotě přes jakoukoli
-- cestu (i přímé SQL).
alter table platby drop constraint if exists platby_zpusob_platby_check;
alter table platby add constraint platby_zpusob_platby_check
  check (zpusob_platby in ('hotove','kartou','online','qr','poukaz'));

alter table poukazy drop constraint if exists poukazy_zpusob_platby_check;
alter table poukazy add constraint poukazy_zpusob_platby_check
  check (zpusob_platby is null or zpusob_platby in ('hotove','kartou','online','qr','poukaz'));

-- DEFAULT 'hotove' odstraněn — appka dnes už vždy explicitně vkládá
-- zpusob_platby (ověřeno), DEFAULT tu byl jen tichá možnost "platba bez
-- výslovného potvrzení", přesně to, co tento krok odstraňuje i v appce.
alter table prodeje alter column zpusob_platby drop default;
alter table prodeje drop constraint if exists prodeje_zpusob_platby_check;
alter table prodeje add constraint prodeje_zpusob_platby_check
  check (zpusob_platby in ('hotove','kartou','online','qr','poukaz'));

alter table prodeje_produktu alter column zpusob_platby drop default;
alter table prodeje_produktu drop constraint if exists prodeje_produktu_zpusob_platby_check;
alter table prodeje_produktu add constraint prodeje_produktu_zpusob_platby_check
  check (zpusob_platby in ('hotove','kartou','online','qr','poukaz'));

-- Krok 2 přípravy na EET 2.0 (rozlišení způsobu a charakteru platby, viz
-- migrace_krok2_rozliseni_platby.sql) — 'prevodem' (bankovní převod NA
-- DÁLKU) doplněn k rezervacím i poukazům; 'qr' tam byl v unii CHECK už od
-- Kroku 1, teď ho navíc smí použít i aplikační validace rezervací
-- (ZPUSOBY_PLATBY_REZERVACE v server.js). Prodejna a produkty se v Kroku 2
-- nemění (mimo schválený rozsah).
alter table platby drop constraint if exists platby_zpusob_platby_check;
alter table platby add constraint platby_zpusob_platby_check
  check (zpusob_platby in ('hotove','kartou','online','qr','poukaz','prevodem'));

alter table poukazy drop constraint if exists poukazy_zpusob_platby_check;
alter table poukazy add constraint poukazy_zpusob_platby_check
  check (zpusob_platby is null or zpusob_platby in ('hotove','kartou','online','qr','poukaz','prevodem'));

-- "kontaktní platba" (§6 ZEET) — NEZÁVISLÉ na zpusob_platby (viz
-- jeKontaktniPlatbaPlatna v server.js). Nový sloupec, nullable: historické
-- řádky (vzniklé před touto migrací) zůstávají NULL NAVŽDY — žádný
-- automatický dopočet podle metody, na výslovné přání Aleny. U nových
-- skutečně přijatých plateb je hodnota vynucená v server.js (ne tady v DB
-- CHECKem) — na úrovni DB zůstává sloupec záměrně bez NOT NULL, protože
-- historická NULL je legitimní, trvalý stav, ne dočasná mezera k doplnění.
alter table platby  add column if not exists kontaktni_platba boolean;
alter table poukazy add column if not exists kontaktni_platba boolean;

-- ══════════════════════════════════════════════════════════
-- Krok 3a EET 2.0 — databázový základ (evidované tržby)
--
-- Čistě aditivní: žádná existující tabulka se nemění (kromě dvou nových
-- klíčů v "nastaveni" na konci), žádná historická data se nepřepisují a
-- NIC z tohohle zatím není napojené na žádný existující platební endpoint
-- (rezervace/poukazy/prodejna/produkty) — to je úmyslně vyhrazené pro
-- samostatně schvalovaný Krok 3b. Zatím žádný SOAP klient, žádné skutečné
-- odesílání. Viz tests/eet-krok3a.test.js pro živé ověření všech záruk níž.
--
-- Architektura (shrnutí z návrhu Kroku 3):
--   platby/poukazy_historie/prodeje/prodeje_produktu  ← obchodní případ (beze změny)
--           ↓ M:N (evidovana_trzba_zdroje, UNIQUE(zdroj_typ,zdroj_id))
--   evidovana_trzba                                   ← 1 evidovaná tržba (příjem/storno)
--           ↓ 1:N
--   eet_odeslani                                      ← KAŽDÝ pokus o odeslání
--
-- "pokladni_udalost_id" (UUID) je JEDNOZNAČNÝ identifikátor pokladní
-- operace, generovaný klientem (admin.html) stejným principem jako už
-- existující idempotency_klic — u samostatné akce je to prostě nové UUID
-- jen pro ni, sloučení více zdrojů do jedné evidované tržby nastává JEN
-- když klient výslovně pošle STEJNÉ UUID víc zápisům (budoucí kombinovaná
-- platební akce v adminu, Krok 3b+). ŽÁDNÉ odvozování podle data nebo ID
-- rezervace — to bylo výslovně zamítnuto jako nespolehlivá heuristika.

create sequence if not exists eet_porad_cis_seq start 1;

create table if not exists evidovana_trzba (
  id serial primary key,
  pokladni_udalost_id uuid not null unique,
  smer text not null check (smer in ('prijem','storno')),
  celk_trzba numeric not null default 0
    check ((smer = 'prijem' and celk_trzba >= 0) or (smer = 'storno' and celk_trzba <= 0)),
  urceno_cerp_zuct numeric,
  cerp_zuct numeric,
  id_jednotky text not null,
  id_pokl text not null,
  porad_cis text not null default ('ET-' || nextval('eet_porad_cis_seq')::text),
  dat_trzby timestamptz not null,
  -- 'nova' = zatím nic odesláno; 'odeslano'/'nejiste' = čeká na výsledek;
  -- 'potvrzeno' = finanční správa potvrdila (POK); 'chyba' = trvale odmítnuto,
  -- vyžaduje zásah; 'rucne_vyreseno' = admin to vyřešil mimo frontu.
  stav_evidence text not null default 'nova'
    check (stav_evidence in ('nova','odeslano','potvrzeno','chyba','nejiste','rucne_vyreseno')),
  -- Bezpečné převzetí úlohy ve frontě (viz eet_zamknout_dalsi_davku níž) —
  -- aktualni_pokus_id funguje jako "lístek": výsledek smí zapsat jen worker,
  -- co pořád drží tenhle přesný pokus (ochrana proti dokončení starým,
  -- zpožděným pokusem PO tom, co úlohu mezitím převzal/dokončil někdo jiný).
  zpracovava_se_od timestamptz,
  zpracovava_worker_id text,
  aktualni_pokus_id uuid,
  poznamka_rucniho_vyreseni text,
  -- EET Etapa 3 — vazba storna na PŮVODNÍ evidovanou tržbu, kterou opravuje
  -- ("zachování evidenční jednotky", viz audit storen a vratek a migrace_
  -- eet_vratky.sql). Vyplňuje se jen když byla původní platba/poukaz
  -- skutečně zaevidovaná — jinak zůstává NULL.
  opravuje_trzbu_id integer references evidovana_trzba(id),
  vytvoreno timestamptz not null default now(),
  -- Odráží oficiální deduplikační klíč finanční správy (EET 2.0 rozhraní
  -- v1.2, §3.3.3.10): (eic_popl, id_jednotky, id_pokl, porad_cis, dat_trzby).
  -- eic_popl je u nás vždycky stejné (jeden poplatník), proto tu není.
  unique (id_jednotky, id_pokl, porad_cis, dat_trzby)
);
create index if not exists evidovana_trzba_fronta_idx on evidovana_trzba (stav_evidence, zpracovava_se_od);

-- Jeden obchodní zápis (platba/čerpání poukazu/prodej/prodej produktu)
-- nikdy nemůže být napočítán do dvou evidovaných tržeb, ani dvakrát do
-- jedné — vynucuje to UNIQUE(zdroj_typ, zdroj_id) níž, ne aplikační
-- kontrola. "castka" je snímek částky v okamžiku zaevidování (audit).
create table if not exists evidovana_trzba_zdroje (
  id serial primary key,
  evidovana_trzba_id integer not null references evidovana_trzba(id),
  -- 'poukaz' = Krok 3b, prodej poukazu samotného; 'poukaz_zruseni' = Etapa 3,
  -- storno při zrušení poukazu s vrácením zůstatku (zdroj_id odkazuje na
  -- poukazy_zruseni.id, NE na poukazy.id — ať nekoliduje s UNIQUE níž proti
  -- zaevidováním PRODEJE téhož poukazu).
  zdroj_typ text not null check (zdroj_typ in ('platba','poukaz','poukaz_historie','prodej','prodej_produktu','poukaz_zruseni')),
  zdroj_id integer not null,
  castka numeric not null,
  vytvoreno timestamptz not null default now(),
  unique (zdroj_typ, zdroj_id)
);

-- EET Etapa 1 (kontaktní platby) — platba se skutečně NEurčenou kontaktností
-- (chybějící/neplatná kontaktni_platba; hotovost sem nikdy nepatří, ta je
-- vždy kontaktní) čeká tady na ruční dořešení adminem, místo aby se tiše
-- zaevidovala jako kontaktní. UNIQUE(zdroj_typ, zdroj_id) — stejná ochrana
-- proti duplicitě jako evidovana_trzba_zdroje výš, nezávislá na ní (jde
-- o navzájem vylučující se stavy: buď je zdroj rovnou zaevidovaný, nebo
-- čeká tady na dořešení, nikdy obojí).
create table if not exists eet_nevyresena_kontaktnost (
  id serial primary key,
  zdroj_typ text not null check (zdroj_typ in ('platba','poukaz','poukaz_historie','prodej','prodej_produktu','poukaz_zruseni')),
  zdroj_id integer not null,
  castka numeric not null,
  smer text not null check (smer in ('prijem','storno')),
  dat_trzby timestamptz not null,
  zjisteno_kdy timestamptz not null default now(),
  vyreseno_kdy timestamptz,
  vyreseno_kontaktni boolean,
  vyreseno_poznamka text,
  -- EET Etapa 2 — stejná fronta se teď plní ze dvou RŮZNÝCH důvodů: buď je
  -- nejasná kontaktnost (Etapa 1), nebo je nejasný PŮVOD hodnoty poukazu
  -- (darovaný/nedoložený/zaplacený před metodickou hranicí, viz
  -- puvodPoukazuProEet v server.js) — "duvod" rozlišuje, co admin vlastně
  -- dořešuje; urceno_cerp_zuct/cerp_zuct zachovávají hodnoty z doby založení
  -- položky, ať se při dodatečné evidenci nezapomenou (viz zaevidovatEetZdroj).
  duvod text not null default 'kontaktnost' check (duvod in ('kontaktnost','puvod')),
  puvod text,
  urceno_cerp_zuct numeric,
  cerp_zuct numeric,
  unique (zdroj_typ, zdroj_id)
);

-- Každý JEDNOTLIVÝ pokus o odeslání (ne jen poslední) — nové uuid_zpravy
-- při každém pokusu (vyžaduje to spec), ale identita tržby (porad_cis atd.
-- na evidovana_trzba) zůstává stejná, takže opakování po nejistém doručení
-- je vždy bezpečné (dedup na straně finanční správy je podle téhle
-- identity, ne podle uuid_zpravy). Záznamy se nikdy nemažou (viz trigger níž).
create table if not exists eet_odeslani (
  id serial primary key,
  evidovana_trzba_id integer not null references evidovana_trzba(id),
  pokus_id uuid not null,
  uuid_zpravy uuid not null,
  prvni_zaslani boolean not null,
  odeslano_kdy timestamptz not null default now(),
  stav text not null check (stav in ('odeslano','potvrzeno','chyba','nejiste')),
  pok text,
  chyba_kod text,
  chyba_text text,
  http_status integer
);
create index if not exists eet_odeslani_trzba_idx on eet_odeslani (evidovana_trzba_id);

-- EET Etapa 4 — dohled nad EET mimo administraci (viz eet/dohled.js):
-- blížící se expirace certifikátu a dlouhodobě nevyřízená/chybující fronta
-- odesílání. "klic" rozlišuje JEN pár pevně daných problémů ('certifikat',
-- 'fronta_chyba', 'fronta_stare'), ne libovolný text — udržuje stav
-- posledního upozornění, ať se e-mail neposílá znovu při každé kontrole
-- (viz eet_dohled_opakovat_hodin), jen při změně/opakovaném výskytu po
-- uplynutí odstupu, a jednou při vyřešení.
create table if not exists eet_dohled_stav (
  klic text primary key,
  zavaznost text not null check (zavaznost in ('kriticke','varovani')),
  text text not null,
  aktualizovano_kdy timestamptz not null default now(),
  odeslano_kdy timestamptz,
  vyreseno_kdy timestamptz
);

-- Diagnostické/ověřovací zprávy (overeni=true) — ÚPLNĚ odděleno od reálných
-- obchodních dat, žádná vazba na evidovana_trzba. "prostredi" chrání proti
-- záměně Playground/produkce i jen v logu.
create table if not exists eet_pripojeni_test (
  id serial primary key,
  kdy timestamptz not null default now(),
  prostredi text not null check (prostredi in ('playground','produkce')),
  vysledek text not null,
  detail text
);

-- Auditní historie oprav evidované tržby, dokud je ještě 'nova' (před prvním
-- odesláním) — po prvním odeslání opravy blokuje trigger níž.
create table if not exists evidovana_trzba_audit (
  id serial primary key,
  evidovana_trzba_id integer not null references evidovana_trzba(id),
  pole text not null,
  puvodni_hodnota text,
  nova_hodnota text,
  kdy timestamptz not null default now()
);

-- Neměnnost identifikačních údajů PO PRVNÍM ODESLÁNÍ (existuje-li jakýkoli
-- řádek v eet_odeslani pro danou evidovanou tržbu) — id_jednotky, id_pokl,
-- porad_cis, dat_trzby, celk_trzba, smer, urceno_cerp_zuct, cerp_zuct se pak
-- už nesmí měnit. Stav fronty (zpracovava_se_od/worker/pokus/stav_evidence)
-- a poznámka ručního vyřešení se měnit smí (to je běžný provoz fronty).
create or replace function evidovana_trzba_chranit_po_odeslani() returns trigger language plpgsql as $$
declare
  existuje_odeslani boolean;
begin
  select exists(select 1 from eet_odeslani where evidovana_trzba_id = old.id) into existuje_odeslani;
  if existuje_odeslani and (
    new.id_jednotky is distinct from old.id_jednotky or
    new.id_pokl is distinct from old.id_pokl or
    new.porad_cis is distinct from old.porad_cis or
    new.dat_trzby is distinct from old.dat_trzby or
    new.celk_trzba is distinct from old.celk_trzba or
    new.smer is distinct from old.smer or
    new.urceno_cerp_zuct is distinct from old.urceno_cerp_zuct or
    new.cerp_zuct is distinct from old.cerp_zuct
  ) then
    raise exception 'Identifikační údaje evidované tržby (id %) nelze měnit po prvním odeslání.', old.id;
  end if;
  return new;
end $$;
drop trigger if exists evidovana_trzba_chranit_po_odeslani_trg on evidovana_trzba;
create trigger evidovana_trzba_chranit_po_odeslani_trg before update on evidovana_trzba
  for each row execute function evidovana_trzba_chranit_po_odeslani();

-- Záznamy o odeslání se nikdy nemažou (stejný princip jako u
-- promo_poukaz_vyuziti/rezervace_audit jinde v tomhle schématu).
create or replace function eet_odeslani_zakaz_mazani() returns trigger language plpgsql as $$
begin
  raise exception 'Záznamy o odeslání EET se nemažou.';
end $$;
drop trigger if exists eet_odeslani_bez_mazani on eet_odeslani;
create trigger eet_odeslani_bez_mazani before delete on eet_odeslani
  for each row execute function eet_odeslani_zakaz_mazani();

-- Bezpečné zaevidování jednoho zdrojového zápisu (volá se uvnitř TÉŽE
-- transakce jako budoucí INSERT do platby/poukazy_historie/prodeje/
-- prodeje_produktu — to až Krok 3b). Idempotentní a bezpečné i při
-- souběžném volání: UNIQUE(zdroj_typ, zdroj_id) zaručuje, že se částka
-- připočte NEJVÝŠ JEDNOU na zdroj, bez ohledu na to, kolikrát se o totéž
-- zaevidování pokusí (opakovaný požadavek i skutečný souběh) — "castka" se
-- NIKDY nepřičítá naslepo, jen když INSERT do zdrojů skutečně vložil nový
-- řádek (ověřeno přes GET DIAGNOSTICS, ne předpokladem).
create or replace function eet_zaevidovat_zdroj(
  p_pokladni_udalost_id uuid,
  p_smer text,
  p_zdroj_typ text,
  p_zdroj_id integer,
  p_castka numeric,
  p_id_jednotky text,
  p_id_pokl text,
  p_dat_trzby timestamptz,
  p_urceno_cerp_zuct numeric default null,
  p_cerp_zuct numeric default null,
  out trzba_id integer,
  out nove_zapocitano boolean
) language plpgsql as $$
declare
  v_pocet integer;
begin
  insert into evidovana_trzba (pokladni_udalost_id, smer, celk_trzba, id_jednotky, id_pokl, dat_trzby)
  values (p_pokladni_udalost_id, p_smer, 0, p_id_jednotky, p_id_pokl, p_dat_trzby)
  on conflict (pokladni_udalost_id) do update set pokladni_udalost_id = evidovana_trzba.pokladni_udalost_id
  returning id into trzba_id;

  insert into evidovana_trzba_zdroje (evidovana_trzba_id, zdroj_typ, zdroj_id, castka)
  values (trzba_id, p_zdroj_typ, p_zdroj_id, p_castka)
  on conflict (zdroj_typ, zdroj_id) do nothing;

  get diagnostics v_pocet = row_count;
  nove_zapocitano := v_pocet > 0;

  if nove_zapocitano then
    update evidovana_trzba
    set celk_trzba = celk_trzba + p_castka,
        urceno_cerp_zuct = case when p_urceno_cerp_zuct is not null then coalesce(urceno_cerp_zuct, 0) + p_urceno_cerp_zuct else urceno_cerp_zuct end,
        cerp_zuct = case when p_cerp_zuct is not null then coalesce(cerp_zuct, 0) + p_cerp_zuct else cerp_zuct end
    where id = trzba_id;
  end if;
end $$;

-- Bezpečné převzetí dávky úloh z fronty — SELECT...FOR UPDATE SKIP LOCKED
-- v jedné atomické SQL větě (žádný plpgsql cyklus, co by mohl zámek držet
-- déle, než je nutné): souběžní workeři si nikdy nevezmou stejný řádek,
-- jen se navzájem přeskočí. "Stale" claim (starší než 5 minut, typicky
-- spadlý worker) se smí převzít znovu — dostane nové aktualni_pokus_id.
create or replace function eet_zamknout_dalsi_davku(p_worker_id text, p_pocet integer default 10)
returns setof evidovana_trzba language sql as $$
  with kandidati as (
    select id from evidovana_trzba
    where stav_evidence in ('nova', 'nejiste')
      and (zpracovava_se_od is null or zpracovava_se_od < now() - interval '5 minutes')
    order by id
    for update skip locked
    limit p_pocet
  )
  update evidovana_trzba e
  set zpracovava_se_od = now(), zpracovava_worker_id = p_worker_id, aktualni_pokus_id = gen_random_uuid()
  from kandidati
  where e.id = kandidati.id
  returning e.*;
$$;

-- Zápis výsledku odeslání — CHRÁNĚNO proti dokončení starým/zpožděným
-- pokusem: zapíše se JEN pokud evidovana_trzba.aktualni_pokus_id pořád
-- odpovídá pokusu, který výsledek nese (compare-and-swap). Pokud mezitím
-- úlohu převzal někdo jiný (stale claim), p_pokus_id už nesedí a zápis se
-- tiše neprovede (zapsano=false) — volající to musí zalogovat, ne ignorovat.
-- Rozšířeno v Kroku 3d o nepovinné p_fs_podpis_duveryhodny/p_fs_podpis_poznamka
-- (konec parametrů, se default null) — volání z Kroku 3a/3b beze změny dál
-- fungují stejně, jen nový volající (eet/odesilaci-sluzba.js) navíc zapisuje
-- výsledek kryptografického ověření podpisu ODPOVĚDI (eet_odeslani sloupce
-- přidané níž v sekci Krok 3d).
--
-- DŮLEŽITÉ: "create or replace function" se změněným seznamem parametrů v
-- PostgreSQL NENAHRADÍ starou verzi, ale vytvoří DRUHOU, přetíženou funkci
-- se stejným jménem (přetížení podle typů parametrů) — obě by pak při
-- volání s počtem argumentů, který sedí na výchozí hodnoty obou verzí,
-- způsobily chybu "is not unique". Proto se stará (Krok 3a) desetiparametrová
-- podoba musí nejdřív výslovně zrušit.
drop function if exists eet_zapsat_vysledek(integer, uuid, text, uuid, boolean, text, text, text, text, integer);
create or replace function eet_zapsat_vysledek(
  p_trzba_id integer,
  p_pokus_id uuid,
  p_novy_stav text,
  p_uuid_zpravy uuid,
  p_prvni_zaslani boolean,
  p_odeslani_stav text,
  p_pok text default null,
  p_chyba_kod text default null,
  p_chyba_text text default null,
  p_http_status integer default null,
  p_fs_podpis_duveryhodny boolean default null,
  p_fs_podpis_poznamka text default null,
  out zapsano boolean
) language plpgsql as $$
declare
  v_pocet integer;
begin
  insert into eet_odeslani (evidovana_trzba_id, pokus_id, uuid_zpravy, prvni_zaslani, stav, pok, chyba_kod, chyba_text, http_status, fs_podpis_duveryhodny, fs_podpis_poznamka)
  select p_trzba_id, p_pokus_id, p_uuid_zpravy, p_prvni_zaslani, p_odeslani_stav, p_pok, p_chyba_kod, p_chyba_text, p_http_status, p_fs_podpis_duveryhodny, p_fs_podpis_poznamka
  where exists (select 1 from evidovana_trzba where id = p_trzba_id and aktualni_pokus_id = p_pokus_id);
  get diagnostics v_pocet = row_count;
  zapsano := v_pocet > 0;

  if zapsano then
    update evidovana_trzba
    set stav_evidence = p_novy_stav, zpracovava_se_od = null, zpracovava_worker_id = null
    where id = p_trzba_id and aktualni_pokus_id = p_pokus_id;
  end if;
end $$;

-- Dvě NEZÁVISLÉ páčky (viz návrh Kroku 3, bod 6): "aktivovano_od" řídí jen
-- zakládání nových evidovaných tržeb pro BUDOUCÍ obchodní události (zatím
-- prázdné — nic se zatím nezakládá, protože na tohle Krok 3a ještě nic
-- nenapojuje). "odesilani_pozastaveno" řídí jen frontu na odesílání —
-- pozastavení NIKDY neztratí už založenou evidenční povinnost, jen
-- pozastaví její odeslání. Obě jsou v Kroku 3a čistě připravené, nic je
-- zatím nečte ani nezapisuje (to až Krok 3b/3d).
insert into nastaveni (klic, hodnota) values ('eet_aktivovano_od', '') on conflict (klic) do nothing;
insert into nastaveni (klic, hodnota) values ('eet_odesilani_pozastaveno', 'true') on conflict (klic) do nothing;

-- ══════════════════════════════════════════════════════════
-- Krok 3b EET 2.0 — napojení skutečných plateb na databázovou evidenci.
-- Idempotenční klíče (ochrana proti dvojkliku/opakování/souběhu) na
-- prodejně/produktech/poukazech — stejný ověřený vzor jako platby.
alter table prodeje           add column if not exists idempotency_klic text;
alter table prodeje_produktu  add column if not exists idempotency_klic text;
alter table poukazy           add column if not exists idempotency_klic text;
create unique index if not exists prodeje_idempotency_klic_idx on prodeje (idempotency_klic) where idempotency_klic is not null;
create unique index if not exists prodeje_produktu_idempotency_klic_idx on prodeje_produktu (idempotency_klic) where idempotency_klic is not null;
create unique index if not exists poukazy_idempotency_klic_idx on poukazy (idempotency_klic) where idempotency_klic is not null;

-- Explicitní kontaktní platba u prodejny a produktů (viz Krok 2 výš, stejný
-- princip) — v appce jde VŽDY o osobní prodej v salonu, server.js ji proto
-- vždy ukládá jako true, ale jako explicitní sloupec, ne jen předpoklad v kódu.
alter table prodeje           add column if not exists kontaktni_platba boolean;
alter table prodeje_produktu  add column if not exists kontaktni_platba boolean;

-- Vytváření evidence (server.js) je NEZÁVISLÉ na odesílání výš — dokud je
-- 'false' (výchozí), nevzniká žádný nový řádek v evidovana_trzba. Zapnutí
-- je samostatné, výslovné rozhodnutí (přímý UPDATE), ne součást nasazení.
insert into nastaveni (klic, hodnota) values ('eet_evidence_zapnuta', 'false') on conflict (klic) do nothing;
-- Identifikátory pokladny z EET registrace — prázdné jsou jen pro TEST,
-- v produkci nutné doplnit PŘED zapnutím evidence.
insert into nastaveni (klic, hodnota) values ('eet_id_jednotky', '') on conflict (klic) do nothing;
insert into nastaveni (klic, hodnota) values ('eet_id_pokl', '') on conflict (klic) do nothing;

-- ══════════════════════════════════════════════════════════
-- Krok 3d EET 2.0 — koordinované odesílání (okamžitě po platbě + záložní
-- worker), POUZE lokální příprava/TEST. Čistě aditivní k Kroku 3a/3b — žádná
-- existující tabulka/funkce se neduplikuje, jen se doplňuje to, co chybělo:
-- EIČ poplatníka (eic_popl byl dřív jen v xml-zprava.js jako parametr, teď
-- má i konfigurační místo v "nastaveni", stejně jako id_jednotky/id_pokl),
-- strop počtu pokusů (aby trvale nedostupná FS nevedla k nekonečné frontě)
-- a kryptografické ověření podpisu ODPOVĚDI (ne jen naší odchozí zprávy —
-- to už řešil Krok 3c). Odesílání samo (eet/odesilaci-sluzba.js) zůstává
-- pod stejnou páčkou "eet_odesilani_pozastaveno" z Kroku 3a (výchozí
-- 'true' = zůstává zapauzované) — tahle migrace tu páčku nemění.
insert into nastaveni (klic, hodnota) values ('eet_eic_popl', '') on conflict (klic) do nothing;
-- Po tomto počtu PO SOBĚ JDOUCÍCH neúspěšných/nejistých pokusů o jednu
-- evidovanou tržbu přejde do stav_evidence='chyba' (vyžaduje ruční zásah) i
-- v případě, že šlo o přechodnou chybu — bez stropu by trvalý výpadek FS
-- vedl k neomezenému opakování navždy (viz eet/odesilaci-sluzba.js).
insert into nastaveni (klic, hodnota) values ('eet_max_pokusu', '10') on conflict (klic) do nothing;

-- EET Etapa 4 — prahy pro dohled (eet/dohled.js): kolik dní před koncem
-- platnosti certifikátu upozornit, od jakého stáří (hodin) je nevyřízená
-- položka ve frontě problém, a po kolika hodinách se smí stejné (trvající)
-- upozornění zopakovat e-mailem.
insert into nastaveni (klic, hodnota) values ('eet_dohled_cert_dni', '30') on conflict (klic) do nothing;
insert into nastaveni (klic, hodnota) values ('eet_dohled_fronta_hodin', '24') on conflict (klic) do nothing;
insert into nastaveni (klic, hodnota) values ('eet_dohled_opakovat_hodin', '24') on conflict (klic) do nothing;

-- Výsledek kryptografického ověření podpisu PŘIJATÉ odpovědi (ne naší
-- odchozí zprávy) proti důvěryhodné certifikační kotvě — viz
-- eet/overeni-odpovedi-fs.js. "fs_podpis_duveryhodny" je NULL, pokud
-- odpověď žádný podpis neobsahovala (např. lokální mock bez podepisování
-- odpovědí) nebo ověření ještě neproběhlo; false znamená, že odpověď NELZE
-- považovat za důvěryhodnou (podpis neplatný NEBO nevede k důvěryhodné
-- kotvě) — takový výsledek se NIKDY nezapisuje jako stav_evidence='potvrzeno',
-- i kdyby XML samo říkalo "potvrzeni"/POK (viz zpracovatOdpovedFs).
alter table eet_odeslani add column if not exists fs_podpis_duveryhodny boolean;
alter table eet_odeslani add column if not exists fs_podpis_poznamka text;

-- Zamknutí JEDNÉ KONKRÉTNÍ evidované tržby (ne další dávky) — stejná
-- koordinovaná cesta (stejná WHERE podmínka, stejné "stale" okno, stejný
-- CAS ticket aktualni_pokus_id) jako eet_zamknout_dalsi_davku výš, jen
-- omezená na jedno id. Používá ji OKAMŽITÉ odeslání (hned po platbě) i
-- záložní worker (eet_zamknout_dalsi_davku) — obě cesty tak procházejí
-- přesně stejným zamykacím mechanismem, žádný druhý nezávislý na něm.
create or replace function eet_zamknout_konkretni(p_trzba_id integer, p_worker_id text)
returns setof evidovana_trzba language sql as $$
  with kandidat as (
    select id from evidovana_trzba
    where id = p_trzba_id
      and stav_evidence in ('nova', 'nejiste')
      and (zpracovava_se_od is null or zpracovava_se_od < now() - interval '5 minutes')
    for update skip locked
  )
  update evidovana_trzba e
  set zpracovava_se_od = now(), zpracovava_worker_id = p_worker_id, aktualni_pokus_id = gen_random_uuid()
  from kandidat
  where e.id = kandidat.id
  returning e.*;
$$;

-- Ruční "reset" báze pokusů po manuálním vyřešení trvalé chyby — viz
-- eet_znovu_zaradit_do_fronty níž.
alter table evidovana_trzba add column if not exists rucni_reset_kdy timestamptz;
alter table evidovana_trzba add column if not exists rucni_reset_poznamka text;

-- Bezpečné znovu-zařazení evidované tržby, která skončila ve stavu 'chyba',
-- zpět do fronty. VÝSLOVNĚ ruční akce (administrátor ji spustí teprve po
-- opravě skutečné příčiny — např. opravě chybných dat nebo konfigurace
-- certifikátu) — nikdy se nevolá automaticky z žádného kódu. Posune "bázi"
-- počítání pokusů (eet_max_pokusu) na tento okamžik, aby znovu zařazená
-- tržba dostala plný nový rozpočet pokusů, ale STARÉ pokusy (eet_odeslani)
-- se nemažou ani nemění — zůstávají jako trvalý audit toho, co se dělo
-- předtím (stejný princip jako jinde v projektu).
create or replace function eet_znovu_zaradit_do_fronty(p_trzba_id integer, p_poznamka text)
returns boolean language plpgsql as $$
declare
  v_pocet integer;
begin
  update evidovana_trzba
  set stav_evidence = 'nova',
      zpracovava_se_od = null, zpracovava_worker_id = null, aktualni_pokus_id = null,
      rucni_reset_kdy = now(), rucni_reset_poznamka = p_poznamka
  where id = p_trzba_id and stav_evidence = 'chyba';
  get diagnostics v_pocet = row_count;
  return v_pocet > 0;
end $$;

-- Uvolnění zámku BEZ zápisu výsledku a BEZE ZMĚNY stav_evidence — pro
-- případ, kdy pokus o odeslání ztroskotal na INFRASTRUKTURNÍ příčině (chybí
-- nebo neplatný certifikát/klíč), ne na datech samotné tržby. Takový pokus
-- se NESMÍ počítat do eet_max_pokusu ani tržbu trvale uzavřít jako 'chyba' —
-- jen se vrátí zpět do fronty, ať to zkusí další pokus (jiný worker, nebo
-- tentýž po opravě konfigurace), bez čekání na 5minutové "stale" okno.
create or replace function eet_uvolnit_zamek_bez_vysledku(p_trzba_id integer, p_pokus_id uuid)
returns boolean language plpgsql as $$
declare
  v_pocet integer;
begin
  update evidovana_trzba
  set zpracovava_se_od = null, zpracovava_worker_id = null
  where id = p_trzba_id and aktualni_pokus_id = p_pokus_id;
  get diagnostics v_pocet = row_count;
  return v_pocet > 0;
end $$;

-- ══════════════════════════════════════════════════════════
-- Recenze na web — spravované v adminu, zobrazené na veřejném webu.
-- "jmeno" je jen křestní jméno (Alena ho zadává sama, typicky z e-mailu,
-- kde klientka podepíše celým jménem) — na webu se vždy zobrazuje jako
-- "Paní {jmeno}", nikdy celé příjmení (ochrana soukromí). "stav" řídí
-- dvoukrokové zveřejnění: 'koncept' (vidí jen admin) → 'zverejneno'
-- (vidí i veřejný web, přes GET /api/recenze).
create table if not exists recenze (
  id serial primary key,
  jmeno text not null,
  text text not null,
  hvezdicky integer not null default 5 check (hvezdicky between 1 and 5),
  stav text not null default 'koncept' check (stav in ('koncept','zverejneno')),
  poradi integer not null default 0,
  vytvoreno timestamptz not null default now(),
  zverejneno_kdy timestamptz
);
create index if not exists recenze_verejne_idx on recenze (stav, poradi, vytvoreno desc);

-- Existující 4 recenze, co dnes visí napevno v index.html — převedené do
-- správy v adminu, rovnou zveřejněné (ať se na webu nic opticky nezmění,
-- kromě přidání "Paní" před jméno). Bezpečné spustit opakovaně (WHERE NOT
-- EXISTS podle textu recenze — "insert ... on conflict" tu nejde, žádný
-- unikátní sloupec na to není, a nemá ani být).
insert into recenze (jmeno, text, hvezdicky, stav, poradi, zverejneno_kdy)
select 'Monika', 'U paní Hasalové jsem začínala jako těhotná. Chodila jsem k ní na těhotenské cvičení a masáže pro těhotné — a díky tomu byla rekonvalescence těla po císaři okamžitá a bez problémů. Nyní jsem stále věrnou zákaznicí, protože má zlaté ručičky. Málokdy píši recenze, ale opravdu vřele doporučuji všem.', 5, 'zverejneno', 1, now()
where not exists (select 1 from recenze where jmeno = 'Monika' and text like 'U paní Hasalové jsem začínala jako těhotná%');
insert into recenze (jmeno, text, hvezdicky, stav, poradi, zverejneno_kdy)
select 'Pavlína', 'Na masáž se vždy moc těším. Velmi mne udržuje v kondici. I dnes tomu nebylo jinak. Už se těším na příští návštěvu.', 5, 'zverejneno', 2, now()
where not exists (select 1 from recenze where jmeno = 'Pavlína' and text like 'Na masáž se vždy moc těším%');
insert into recenze (jmeno, text, hvezdicky, stav, poradi, zverejneno_kdy)
select 'Helena', 'Výborné, příjemné prostředí. Doporučuji!', 5, 'zverejneno', 3, now()
where not exists (select 1 from recenze where jmeno = 'Helena' and text = 'Výborné, příjemné prostředí. Doporučuji!');
insert into recenze (jmeno, text, hvezdicky, stav, poradi, zverejneno_kdy)
select 'Adéla', 'Skvělý přístup, milá paní masérka. Absolvovala jsem těhotenskou masáž, která byla velice příjemná — odcházela jsem moc spokojená. Doporučuji!', 5, 'zverejneno', 4, now()
where not exists (select 1 from recenze where jmeno = 'Adéla' and text like 'Skvělý přístup, milá paní masérka%');

-- ══════════════════════════════════════════════════════════
-- Doklad o úhradě masáže (pro proplacení zaměstnavatelem/pojišťovnou) —
-- nová tabulka pro evidenci vystavených dokladů a jejich číselné řady
-- (viz "Jednotné číslování paragonů a faktur" níž). Spravováno přes
-- POST /api/admin/platby/:platbaId/doklad, posíláno e-mailem jako PDF
-- příloha. "on delete set null" (ne "cascade") — doklad je VYSTAVENÝ
-- dokument s vlastním přiděleným číslem, nesmí zmizet smazáním
-- testovací/chybné rezervace/platby.
create table if not exists doklady_uhrady (
  id serial primary key,
  cislo text not null,
  rok integer not null,
  poradi integer not null,
  platba_id integer references platby(id) on delete set null,
  rezervace_id integer references rezervace(id) on delete set null,
  klientka_id integer references klientky(id) on delete set null,
  jmeno_zakaznice text not null,
  nazev_sluzby text not null,
  delka_min integer,
  castka numeric not null,
  zpusob_platby text not null,
  datum_poskytnuti date,
  datum_uhrady date not null,
  email_adresat text not null,
  vytvoreno timestamptz not null default now(),
  aktualizovano timestamptz not null default now(),
  unique (rok, poradi),
  unique (cislo),
  unique (platba_id)
);
create index if not exists doklady_uhrady_rezervace_idx on doklady_uhrady (rezervace_id);

-- ══════════════════════════════════════════════════════════
-- Jednotné číslování paragonů a faktur — jedna sdílená řada RRRRNNN napříč
-- platbami za rezervace, poukazy, prodejnou a prodejem produktů (včetně
-- vratek). Doklad o úhradě (výš) k dané platbě přebírá STEJNÉ číslo jako
-- paragon vystavený k téže platbě, místo vlastní nezávislé řady. Živé
-- přidělování viz pridelitCisloParagonu v server.js — zpětné přečíslování
-- historických záznamů (migrace_cislovani_paragonu.sql) se na čerstvou,
-- prázdnou databázi nevztahuje.
alter table platby add column if not exists cislo_paragonu text;
alter table poukazy add column if not exists cislo_paragonu text;
alter table prodeje add column if not exists cislo_paragonu text;
alter table prodeje_produktu add column if not exists cislo_paragonu text;

create table if not exists cislovani_paragonu (
  rok integer primary key,
  posledni_poradi integer not null default 0
);

-- ══════════════════════════════════════════════════════════
-- Online formulář pro odstoupení od smlouvy uzavřené na dálku (povinnost od
-- 1. 1. 2027 u smluv, kde má spotřebitel právo odstoupit — viz
-- obchodni-podminky.html, čl. 4).
create table if not exists odstoupeni_zadosti (
  id serial primary key,
  popis_sluzby text not null,
  datum_uzavreni_smlouvy date,
  jmeno text not null,
  email text,
  telefon text,
  adresa text,
  poznamka text,
  rezervace_id integer references rezervace(id) on delete set null,
  stav text not null default 'nova', -- nova | vyrizena
  vytvoreno timestamptz not null default now()
);
