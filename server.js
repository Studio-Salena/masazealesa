// ══════════════════════════════════════════════════════════
// Masáže Alesa — backend API
// Veřejné endpointy: ceník, volné termíny, vytvoření rezervace, žádost o poukaz, newsletter
// Admin endpointy (chráněné heslem): správa rezervací, termínů, poukazů, ceníku, newsletteru
// Databáze: PostgreSQL (Supabase) — připojení přes DATABASE_URL
// ══════════════════════════════════════════════════════════
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const { Pool, types } = require('pg');
const { synchronizovatKalendar, odstranitUdalost, diagnostika: diagnostikaKalendare } = require('./google-kalendar');

const API_URL = process.env.API_URL || 'https://masazealesa.onrender.com';

// numeric sloupce (cena, hodnota, zůstatek...) ať chodí jako číslo, ne jako řetězec
types.setTypeParser(1700, val => (val === null ? null : parseFloat(val)));
// date sloupce (datum, platnost_do) necháme jako čisté 'YYYY-MM-DD' — žádné posuny časovým pásmem
types.setTypeParser(1082, val => val);

const app = express();
app.use(cors());
// Výchozí limit (100kb) by nestačil na nahrání obrázku kupónu jako base64
// přes /api/admin/nastaveni (viz admin.html, nahrávání grafiky kupónu) —
// obrázek se před odesláním zmenšuje/komprimuje v prohlížeči, 3mb je bezpečná
// rezerva nad tím, ne provozní limit, který by se měl běžně vyčerpávat.
app.use(express.json({ limit: '3mb' }));

// Databáze běží na jiném serveru než backend (Supabase), proto vždy přes SSL.
// Pozor: DATABASE_URL nesmí obsahovat "sslmode=..." — knihovna pg by si ho sama
// naparsovala a přepsala by tím rejectUnauthorized na true (ověřování certifikátu
// pak selže na "self-signed certificate in certificate chain").
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});
db.on('error', (err) => console.error('Neočekávaná chyba databázového spojení:', err.message));

const ADMIN_HESLO = process.env.ADMIN_HESLO;
const CRON_KLIC = process.env.CRON_KLIC; // sdílené heslo pro denní úlohu (připomínky, žádosti o recenzi) i pro retenční cron (Fáze 7G.3)

// Přijme CRON_KLIC buď v hlavičce (X-Cron-Klic — nekončí v URL/access logu), nebo
// (zpětná kompatibilita se stávajícími cron-job.org záznamy) v query parametru
// "klic". Hlavička má přednost, pokud je poslaná obojí.
function overenCronKlic(req) {
  return !!CRON_KLIC && (req.get('x-cron-klic') || req.query.klic) === CRON_KLIC;
}

// Krok 1 přípravy na EET 2.0 (sjednocení způsobů plateb) — každý peněžní
// endpoint měl dřív svůj vlastní nezávislý seznam povolených hodnot
// zpusob_platby (4 různé literály). Tady je to teď na jednom místě, ALE
// POZOR: tyhle 4 konstanty NEJSOU vzájemně zaměnitelné — každá odráží
// historicky danou, byznysově odlišnou podmnožinu pro svůj konkrétní
// endpoint (např. prodejna/produkty nikdy neumožňovaly platbu kartou).
// Krok 2 přípravy na EET 2.0 — doplněno 'qr' (platba QR kódem OSOBNĚ v
// salonu) k rezervacím a 'prevodem' (bankovní převod NA DÁLKU) k rezervacím
// i poukazům — dřív byly tyhle dvě věci u poukazů spojené pod jednou
// hodnotou 'qr' s popiskem "QR kód / bankovní převod", což je pro EET
// nepřesné (viz §6 ZEET — kontaktní vs. nekontaktní platba). Prodejna a
// produkty se v Kroku 2 nemění (mimo schválený rozsah).
const ZPUSOBY_PLATBY_REZERVACE = ['hotove', 'kartou', 'qr', 'prevodem', 'online', 'poukaz'];
const ZPUSOBY_PLATBY_POUKAZ = ['hotove', 'kartou', 'qr', 'prevodem'];
const ZPUSOBY_PLATBY_PRODEJNA = ['hotove', 'qr'];
const ZPUSOBY_PLATBY_PRODUKT = ['hotove', 'kartou', 'online'];
// Krok 2 — "kontaktní platba": NEZÁVISLÉ na zpusob_platby, protože metoda
// sama o sobě spolehlivě neurčuje, jestli šlo o kontaktní platbu ve smyslu
// §6 ZEET (osobně v salonu) nebo platbu na dálku. V admin.html je u nové
// skutečně přijaté platby vždy jednoznačně určená (viz
// prednastavitKontaktniPlatbu) — ALE endpointy ji NEVYŽADUJÍ tvrdě (žádné
// 400 při chybějící hodnotě). Důvod: postupné nasazení (nejdřív backend, pak
// až po samostatném schválení admin.html) by jinak dočasně úplně rozbilo
// zaznamenávání plateb ve starší nasazené administraci, která tohle pole
// ještě neposílá — stejný princip zpětné kompatibility jako u
// idempotency_klic. Chybějící/neplatná hodnota se prostě uloží jako NULL,
// stejně jako u historických řádků (před touto migrací), které zůstávají
// NULL navždy a nikdy se nedopočítávají.
function jeKontaktniPlatbaPlatna(hodnota) {
  return hodnota === true || hodnota === false;
}
// EET Etapa 1 — skutečné evidenční rozhodnutí (na rozdíl od prednastavitKontaktniPlatbu
// v adminu, což je jen předvyplnění formuláře, ne důkaz). Hotovost řešena
// SAMOSTATNĚ — v salonu jde platba vždy z ruky do ruky, bez ohledu na to, co
// je (ne)uložené v kontaktni_platba. Jinak se použije jen skutečně uložená
// hodnota pole; chybějící/neplatná (NULL) NIKDY není automaticky kontaktní —
// vrací se zvláštní stav 'nevyreseno' k ručnímu dořešení (viz
// eet_nevyresena_kontaktnost), ne tiché defaultování na "ano".
function urcitKontaktniProEet(zpusobPlatby, kontaktniPlatba) {
  if (zpusobPlatby === 'hotove') return true;
  if (kontaktniPlatba === true || kontaktniPlatba === false) return kontaktniPlatba;
  return 'nevyreseno';
}
// EET Etapa 2 — poukazy sloužily jako platidlo i předtím, než EET u Alesy
// vůbec existovalo; hranice odděluje poukazy zaplacené PŘED zprovozněním
// téhle evidence (k nim chybí odpovídající "urceno_cerp_zuct" ze dne prodeje,
// protože se tehdy vůbec nezapisoval) od těch zaplacených PO ní. Není to
// datum aktivace EET v produkci (ta zůstává vypnutá) — je to jen metodická
// hranice, od které má smysl čerpání bez obav automaticky evidovat.
const EET_HRANICE_METODIKY = '2027-01-01';
// Původ hodnoty na poukazu pro účely EET čerpání — ROZLIŠUJE SE SAMOSTATNĚ
// od kontaktnosti (ta se posuzuje zvlášť, viz volání níž): 'darovany' (nikdy
// nebyl zaplacen, viz ucelPoukazu==='dar' u prodeje), 'nedolozeny' (historický
// poukaz bez záznamu o platbě, stav_uhrady IS NULL) a 'predaktivaci' (prokazatelně
// zaplacený, ale PŘED EET_HRANICE_METODIKY — chybí mu párový "urceno_cerp_zuct")
// nejsou nikdy automaticky evidovány jako tržba; jen 'zaplaceny' je.
function puvodPoukazuProEet(poukaz) {
  if (poukaz.ucel === 'dar') return 'darovany';
  if (poukaz.stav_uhrady !== 'zaplaceno') return 'nedolozeny';
  if (poukaz.zaplaceno_kdy && new Date(poukaz.zaplaceno_kdy) < new Date(EET_HRANICE_METODIKY)) return 'predaktivaci';
  return 'zaplaceny';
}
const EMAIL_MAJITELKY = 'info@masazealesa.cz'; // kam chodí upozornění na novou rezervaci / žádost o poukaz z webu

// Fáze 7G.3 — bezpečnostní limit na jedno spuštění POST /api/admin/retence/apply,
// počítáno jako SOUČET všech skutečně anonymizovaných objektů (klientky +
// rezervace + poukazy + žádosti + newsletter dohromady v jednom volání), ne
// zvlášť na kategorii — nejjednodušší konzervativní pravidlo, které nejde
// obejít tím, že by jedna kategorie "vyčerpala" limit na úkor ostatních jen
// zdánlivě (limit je stejně společný). Hodnota je úmyslně nízká a pevná
// konstanta (ne konfigurovatelná přes "nastaveni") — bezpečnostní limit proti
// chybě v logice nebo omylem spuštěnému hromadnému apply, ne provozní
// nastavení, které by admin měl měnit (viz audit 7G.2/7G.2A, otevřený bod #7).
const RETENCE_MAX_APPLY = 25;

async function ziskatBufferMinut() {
  try {
    const { rows: [n] } = await db.query("SELECT hodnota FROM nastaveni WHERE klic = 'buffer_minut'");
    const cislo = n ? parseInt(n.hodnota, 10) : NaN;
    return Number.isFinite(cislo) ? cislo : 30;
  } catch { return 30; }
}

// Nejdřívější datum, od kterého jsou online rezervace vůbec možné (nepovinné —
// nastavuje se v adminu, ať jde spustit rezervace k danému datu bez nutnosti
// zakládat "výjimku provozu" s důvodem). Vrací null, když omezení není nastavené.
async function ziskatRezervaceOd() {
  try {
    const { rows: [n] } = await db.query("SELECT hodnota FROM nastaveni WHERE klic = 'rezervace_od'");
    return n && n.hodnota ? n.hodnota : null;
  } catch { return null; }
}

// Nastavení automatických připomínek (denní cron úloha) — čte se ze stejné
// obecné tabulky "nastaveni" jako buffer/rezervace_od, žádná nová tabulka.
// Chybějící klíč = výchozí chování (ZAPNUTO, 24 hodin předem), aby čerstvě
// nasazená DB měla přesně současné chování beze změny.
// - pripominky_zapnuto: 'false' vypíná posílání připomínek (cokoliv jiného
//   včetně chybějícího záznamu = zapnuto). Žádosti o recenzi tímto nejsou
//   ovlivněné — jsou úplně nezávislý mechanismus (viz cron endpoint).
// - pripominka_predstih_hodin: kolik hodin před termínem se má připomínka
//   nejpozději poslat. Mimo rozsah 1–168 (týden) nebo nečíselná hodnota se
//   ignoruje a použije se výchozích 24, ať špatně zapsaná hodnota v DB nikdy
//   nezpůsobí, že se přestanou posílat úplně všechny připomínky.
async function ziskatNastaveniPripominek() {
  try {
    const { rows } = await db.query(
      "SELECT klic, hodnota FROM nastaveni WHERE klic IN ('pripominky_zapnuto','pripominka_predstih_hodin')"
    );
    const mapa = {};
    rows.forEach(r => { mapa[r.klic] = r.hodnota; });
    const zapnuto = mapa.pripominky_zapnuto !== 'false';
    const predstihRaw = parseInt(mapa.pripominka_predstih_hodin, 10);
    const predstihHodin = Number.isFinite(predstihRaw) && predstihRaw >= 1 && predstihRaw <= 168 ? predstihRaw : 24;
    return { zapnuto, predstihHodin };
  } catch { return { zapnuto: true, predstihHodin: 24 }; }
}

// Fáze 7G.3 — retenční engine (GDPR lifecycle, audit 7E/7F/7G.1/7G.2/7G.2A).
// NA ROZDÍL od ziskatBufferMinut()/ziskatNastaveniPripominek() výš ZÁMĚRNĚ
// NEMÁ žádný fallback na pevné číslo — chybějící, nečíselný, nebo <=0 klíč
// znamená "tahle kategorie se vůbec nezpracovává" (hodnota null v návratové
// mapě), nikdy "použij výchozí lhůtu". Žádná kategorie navíc nesmí zablokovat
// ostatní — každý klíč se vyhodnocuje nezávisle.
const RETENCE_KLICE = [
  'retence_rezervace_dokoncena_dny',
  'retence_rezervace_zrusena_dny',
  'retence_rezervace_nedostavila_dny',
  'retence_poukazy_uzavrene_dny',
  'retence_poukazy_expirovane_dny',
  'retence_zadosti_dny',
  'retence_newsletter_dny'
];
async function ziskatRetenciNastaveni(client = db) {
  const { rows } = await client.query(
    'SELECT klic, hodnota FROM nastaveni WHERE klic = ANY($1)', [RETENCE_KLICE]
  );
  const mapa = {};
  rows.forEach(r => { mapa[r.klic] = r.hodnota; });
  const vysledek = {};
  for (const klic of RETENCE_KLICE) {
    const cislo = mapa[klic] === undefined ? NaN : parseInt(mapa[klic], 10);
    vysledek[klic] = Number.isFinite(cislo) && cislo > 0 ? cislo : null;
  }
  return vysledek;
}

// ── Klientky (Fáze 6D) ──────────────────────────────────────────────────────
// Telefon jako identita klientky se dřív porovnával jako holý text (viz stará
// tabulka "zakaznici", klíčovaná přímo telefonem) — "606123456", "606 123 456"
// a "+420606123456" byly tři různé profily. Normalizace (jen číslice, tuzemská
// předvolba oříznutá) z nich udělá jednu shodnou hodnotu, ale RAW telefon se
// nikdy nepřepisuje ani neztrácí — ukládá se vedle normalizované verze čistě
// pro zobrazení (viz audit/návrh Fáze 6C).
function normalizovatTelefon(raw) {
  if (!raw) return null;
  let cislice = String(raw).replace(/\D/g, '');
  if (!cislice) return null;
  if (cislice.startsWith('00420') && cislice.length === 14) cislice = cislice.slice(5);
  else if (cislice.startsWith('420') && cislice.length === 12) cislice = cislice.slice(3);
  // Jiný (zahraniční) tvar se nechává beze změny (jen bez mezer/pomlček) —
  // nikdy neuhadovat/neořezávat cizí předvolbu naslepo (viz Fáze 6C, sekce 6).
  return cislice;
}
function normalizovatEmail(raw) {
  if (!raw) return null;
  const t = String(raw).trim().toLowerCase();
  return t || null;
}

// Najde klientku podle normalizovaného telefonu, nebo ji založí, pokud
// neexistuje. Nikdy neslučuje podle jména/e-mailu (jen podle telefonu) a nikdy
// nepřepisuje už vyplněné údaje existující klientky — jen COALESCE doplní to,
// co ještě chybí (stejný princip jako dřívější upsert do "zakaznici").
// Bez telefonu (poukaz bez kupujici_telefon) vrací null — nelze bezpečně určit
// klientku jen podle jména/e-mailu, viz Fáze 6C/6D.
// MUSÍ běžet uvnitř transakce (client), aby INSERT rezervace/poukazu a
// napojení na klientku buď proběhly obě, nebo ani jedna. Advisory zámek na
// (namespace + normalizovaný telefon) chrání proti tomu, aby dvě souběžné
// rezervace úplně nové klientky obě zkusily založit stejný telefon_normalizovany
// (což by jinak spadlo na UNIQUE indexu) — stejný princip jako zámek na datum
// u rezervací, jen jiný "klíč".
async function najitNeboVytvoritKlientku(client, { jmeno, telefon, email, alergie, preference, poznamka }) {
  const tn = normalizovatTelefon(telefon);
  if (!tn) return null;
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['klientka:' + tn]);

  const { rows: [existujici] } = await client.query('SELECT id FROM klientky WHERE telefon_normalizovany = $1', [tn]);
  if (existujici) {
    await client.query(
      `UPDATE klientky SET
         jmeno = COALESCE(jmeno, $2),
         email = COALESCE(email, $3),
         email_normalizovany = COALESCE(email_normalizovany, $4),
         alergie = COALESCE($5, alergie),
         preference = COALESCE($6, preference),
         poznamka = COALESCE(poznamka, $7),
         upraveno = now()
       WHERE id = $1`,
      [existujici.id, jmeno || null, email || null, normalizovatEmail(email), alergie || null, preference || null, poznamka || null]
    );
    return existujici.id;
  }
  const { rows: [nova] } = await client.query(
    `INSERT INTO klientky (jmeno, telefon, telefon_normalizovany, email, email_normalizovany, alergie, preference, poznamka)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [jmeno || null, telefon || null, tn, email || null, normalizovatEmail(email), alergie || null, preference || null, poznamka || null]
  );
  return nova.id;
}

// Fáze 7D.2B — GDPR anonymizace jedné klientky (návrh viz audit Fáze 7D.1/7D.2A).
// Trvale odstraní osobní údaje z profilu klientky I z jejích UZAVŘENÝCH
// historických rezervací/poukazů (dokoncena/zrusena/nedostavila_se, resp.
// pouzity/zruseny — od Fáze 7F.4 i aktivni/castecne_vyuzity, jejichž platnost
// už prošla, viz kontroly níž). Aktivní budoucí rezervace nebo SKUTEČNĚ ještě
// použitelný poukaz (platnost_do >= dnes) operaci CELOU odmítnou — nikdy se
// neanonymizuje kontakt, který provoz ještě potřebuje (např. kvůli připomínce
// nebo uplatnění poukazu).
// BEZE ZMĚNY zůstává: id/datum/cas/cena/uhrazeno/stav/stav_platby/klientka_id
// u rezervací (a obdobně u poukazů) — anonymizuje se jen OSOBNÍ OBSAH snímku,
// nikdy účetní data.
// Řídí celou transakci (BEGIN/COMMIT/ROLLBACK) sama — volající (endpoint) jen
// otevře/uzavře DB spojení a mapuje návratovou hodnotu na HTTP odpověď.
// Vrací { ok:true, klientka } nebo { ok:false, kod, chyba }.
async function anonymizovatKlientku(client, klientkaId) {
  await client.query('BEGIN');
  try {
    const { rows: [klientka] } = await client.query('SELECT * FROM klientky WHERE id = $1 FOR UPDATE', [klientkaId]);
    if (!klientka) {
      await client.query('ROLLBACK');
      return { ok: false, kod: 404, chyba: 'Klientka nebyla nalezena.' };
    }
    if (klientka.anonymizovano_kdy) {
      await client.query('ROLLBACK');
      return { ok: false, kod: 400, chyba: 'Klientka je už anonymizovaná.' };
    }

    // Aktivní budoucí rezervace blokuje celou anonymizaci — stejná definice
    // "termín je v budoucnu", jakou už server používá jinde (viz dalsiRezervace
    // v nacistKlientkyReal a okno připomínek v /api/cron/denni výš): datum+cas_od
    // jsou uložené jako "místní" hodnoty bez časové zóny, porovnává se přímo
    // s new Date() bez dalšího přepočtu časové zóny.
    const ted = new Date();
    const { rows: mozneBudouci } = await client.query(
      `SELECT datum, cas_od FROM rezervace WHERE klientka_id = $1 AND stav IN ('cekajici','potvrzena')`,
      [klientkaId]
    );
    const maBudouciRezervaci = mozneBudouci.some(r => {
      const terminCas = new Date(r.datum + 'T' + String(r.cas_od).slice(0, 5) + ':00');
      return terminCas > ted;
    });
    if (maBudouciRezervaci) {
      await client.query('ROLLBACK');
      return { ok: false, kod: 400, chyba: 'Klientka má aktivní budoucí rezervaci — nejdřív ji vyřešte.' };
    }

    // Fáze 7F.4 — lidské rozhodnutí (Varianta B, návrh viz audit 7F.3): expirovaný
    // poukaz (platnost_do < dnes) je z hlediska anonymizace operačně uzavřený a
    // NEBLOKUJE ji, i když DB sloupec "stav" zůstává "aktivni"/"castecne_vyuzity"
    // — žádný nový DB stav, žádná migrace, žádný cron, "stav"/"platnost_do" se
    // tímto dotazem ani touto fází nikde nemění (jen se čtou). Stejná hranice
    // ">= CURRENT_DATE" jako u jePoukazSkutecneAktivni()/POST .../uplatnit výš —
    // "dnes" se pořád počítá jako ještě platné.
    const { rows: [pocty] } = await client.query(
      `SELECT count(*) AS pocet FROM poukazy
       WHERE klientka_id = $1 AND stav IN ('aktivni','castecne_vyuzity') AND platnost_do >= CURRENT_DATE`,
      [klientkaId]
    );
    if (Number(pocty.pocet) > 0) {
      await client.query('ROLLBACK');
      return { ok: false, kod: 400, chyba: 'Klientka má aktivní nebo částečně využitý poukaz, jehož platnost ještě neprošla — nejdřív ho vyřešte.' };
    }

    const { rows: [anonymizovana] } = await client.query(
      `UPDATE klientky SET
         jmeno = NULL, telefon = NULL, telefon_normalizovany = NULL,
         email = NULL, email_normalizovany = NULL,
         poznamka = NULL, alergie = NULL, preference = NULL,
         aktivni = false, anonymizovano_kdy = now(), upraveno = now()
       WHERE id = $1 RETURNING id, aktivni, anonymizovano_kdy`,
      [klientkaId]
    );

    await client.query(
      `UPDATE rezervace SET jmeno = '(anonymizováno)', telefon = '', email = NULL, poznamka = NULL
       WHERE klientka_id = $1 AND stav IN ('dokoncena','zrusena','nedostavila_se')`,
      [klientkaId]
    );

    // Fáze 7F.4B — "uzavřený poukaz" pro účely anonymizace je teď stejná
    // množina, kterou (v negaci) používá blokující kontrola výš: pouzity/
    // zruseny (beze změny od 7D.2B) NEBO aktivni/castecne_vyuzity, jejichž
    // platnost už prošla (Varianta B, 7F.3/7F.4) — pokud blokace klientku
    // pustila dál právě díky expiraci, musí se PII téhož poukazu tady i
    // reálně odstranit, jinak by zůstal nekonzistentní stav (klientka
    // anonymizovaná, ale její expirovaný poukaz s PII pořád visí).
    await client.query(
      `UPDATE poukazy SET kupujici_jmeno = NULL, kupujici_email = NULL, kupujici_telefon = NULL, pro_koho = NULL
       WHERE klientka_id = $1
         AND (stav IN ('pouzity','zruseny') OR (stav IN ('aktivni','castecne_vyuzity') AND platnost_do < CURRENT_DATE))`,
      [klientkaId]
    );

    await client.query(`INSERT INTO klientky_udalosti (klientka_id, udalost) VALUES ($1, 'anonymizovano')`, [klientkaId]);

    await client.query('COMMIT');
    return { ok: true, klientka: anonymizovana };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    throw e;
  }
}

// ── Retenční engine (Fáze 7G.3, návrh 7G.1/7G.2/7G.2A) ──────────────────────
// NEZÁVISLÁ retence (Varianta A, schváleno 7G.2A): historické rezervace,
// poukazy, žádosti o poukaz a newsletter odběratelé se mohou anonymizovat
// SAMOSTATNĚ, bez ohledu na to, jestli samotná klientka je ještě blokovaná
// něčím úplně jiným. Audit jde do SAMOSTATNÉ tabulky "retence_udalosti"
// (Varianta B) — "klientky_udalosti" zůstává beze změny, dál jen pro ruční
// POST /api/admin/klientky/:id/anonymizovat (ten tímhle blokem není nijak
// dotčen, viz beze změny ponechaná anonymizovatKlientku výš).
//
// Společný princip pro DRY-RUN i APPLY: stejné "najitKandidaty*" funkce
// používá jak sestavitRetenciReport() (dry-run/cron), tak smyčka v
// provestRetenciApply() — nikdy dvě nezávislé kopie té samé podmínky.
// APPLY navíc u KAŽDÉHO kandidáta znovu ověří úplně všechno uvnitř vlastní
// krátké transakce (SELECT...FOR UPDATE) těsně před zápisem — ID z dry-run
// reportu jsou jen "co zkusit", nikdy slepý seznam k přepsání.

const REZERVACE_KATEGORIE = [
  { stav: 'dokoncena', klic: 'retence_rezervace_dokoncena_dny' },
  { stav: 'zrusena', klic: 'retence_rezervace_zrusena_dny' },
  { stav: 'nedostavila_se', klic: 'retence_rezervace_nedostavila_dny' }
];

function dnyZpetDnesIso(pocetDni) {
  const d = new Date();
  d.setDate(d.getDate() - pocetDni);
  return d.toISOString().slice(0, 10);
}

// -- Rezervace --
async function najitKandidatyRezervace(client, stav, pocetDni) {
  const { rows } = await client.query(
    `SELECT id, klientka_id, datum FROM rezervace
     WHERE stav = $1 AND datum < $2 AND jmeno IS DISTINCT FROM '(anonymizováno)'`,
    [stav, dnyZpetDnesIso(pocetDni)]
  );
  return rows;
}
// Znovu ověří VŠE uvnitř vlastní transakce (viz princip výš) — ID ze seznamu
// kandidátů je jen "co zkusit", nikdy jistota, že se to má skutečně stát.
async function anonymizovatRezervaciRetenci(client, rezervaceId, ocekavanyStav, pocetDni, duvod, spousteno) {
  await client.query('BEGIN');
  try {
    const { rows: [r] } = await client.query('SELECT * FROM rezervace WHERE id = $1 FOR UPDATE', [rezervaceId]);
    if (!r) { await client.query('ROLLBACK'); return { ok: false, duvod: 'nenalezeno' }; }
    if (r.jmeno === '(anonymizováno)') { await client.query('ROLLBACK'); return { ok: false, duvod: 'jiz_anonymizovano' }; }
    if (r.stav !== ocekavanyStav) { await client.query('ROLLBACK'); return { ok: false, duvod: 'stav_se_zmenil' }; }
    if (!(r.datum < dnyZpetDnesIso(pocetDni))) { await client.query('ROLLBACK'); return { ok: false, duvod: 'jiz_nesplnuje_lhutu' }; }
    await client.query(
      `UPDATE rezervace SET jmeno = '(anonymizováno)', telefon = '', email = NULL, poznamka = NULL WHERE id = $1`,
      [rezervaceId]
    );
    await client.query(
      `INSERT INTO retence_udalosti (objekt_typ, objekt_id, klientka_id, udalost, spousteno, dry_run, duvod)
       VALUES ('rezervace', $1, $2, 'anonymizovano', $3, false, $4)`,
      [rezervaceId, r.klientka_id, spousteno, duvod]
    );
    await client.query('COMMIT');
    return { ok: true };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    return { ok: false, duvod: 'chyba: ' + e.message };
  }
}

// -- Poukazy --
async function najitKandidatyPoukazyUzavrene(client, pocetDni) {
  const { rows } = await client.query(
    `SELECT id, klientka_id FROM poukazy
     WHERE stav IN ('pouzity','zruseny') AND uzavreno_kdy IS NOT NULL AND uzavreno_kdy < $1
       AND kupujici_jmeno IS NOT NULL`,
    [dnyZpetDnesIso(pocetDni)]
  );
  return rows;
}
// Jen pro DRY-RUN report (bod 11 zadání) — poukazy, které jsou uzavřené, ale
// nemají známý okamžik uzavření (historické řádky bez uzavreno_kdy). Nezávisí
// na retenčním nastavení, je to vlastní samostatný "důvod přeskočení".
async function najitPoukazyBezUzavreniKdy(client) {
  const { rows } = await client.query(
    `SELECT id, klientka_id FROM poukazy
     WHERE stav IN ('pouzity','zruseny') AND uzavreno_kdy IS NULL AND kupujici_jmeno IS NOT NULL`
  );
  return rows;
}
async function najitKandidatyPoukazyExpirovane(client, pocetDni) {
  const { rows } = await client.query(
    `SELECT id, klientka_id FROM poukazy
     WHERE stav IN ('aktivni','castecne_vyuzity') AND platnost_do < CURRENT_DATE AND platnost_do <= $1
       AND kupujici_jmeno IS NOT NULL`,
    [dnyZpetDnesIso(pocetDni)]
  );
  return rows;
}
// Poukaz mohl být kandidátem přes "uzavřené" NEBO "expirované" pravidlo —
// znovu se určí, které (pokud vůbec některé) platí PRÁVĚ TEĎ.
async function anonymizovatPoukazRetenci(client, poukazId, dnyUzavrene, dnyExpirovane, spousteno) {
  await client.query('BEGIN');
  try {
    const { rows: [p] } = await client.query('SELECT * FROM poukazy WHERE id = $1 FOR UPDATE', [poukazId]);
    if (!p) { await client.query('ROLLBACK'); return { ok: false, duvod: 'nenalezeno' }; }
    if (p.kupujici_jmeno === null && p.kupujici_email === null && p.kupujici_telefon === null && p.pro_koho === null) {
      await client.query('ROLLBACK'); return { ok: false, duvod: 'jiz_anonymizovano' };
    }
    let duvod = null;
    if ((p.stav === 'pouzity' || p.stav === 'zruseny') && dnyUzavrene !== null && p.uzavreno_kdy
        && new Date(p.uzavreno_kdy) < new Date(dnyZpetDnesIso(dnyUzavrene))) {
      duvod = 'retence_poukazy_uzavrene_dny';
    } else if ((p.stav === 'aktivni' || p.stav === 'castecne_vyuzity') && dnyExpirovane !== null
        && p.platnost_do < new Date().toISOString().slice(0, 10) && p.platnost_do <= dnyZpetDnesIso(dnyExpirovane)) {
      duvod = 'retence_poukazy_expirovane_dny';
    }
    if (!duvod) { await client.query('ROLLBACK'); return { ok: false, duvod: 'nesplnuje_podminku' }; }
    await client.query(
      `UPDATE poukazy SET kupujici_jmeno = NULL, kupujici_email = NULL, kupujici_telefon = NULL, pro_koho = NULL WHERE id = $1`,
      [poukazId]
    );
    await client.query(
      `INSERT INTO retence_udalosti (objekt_typ, objekt_id, klientka_id, udalost, spousteno, dry_run, duvod)
       VALUES ('poukaz', $1, $2, 'anonymizovano', $3, false, $4)`,
      [poukazId, p.klientka_id, spousteno, duvod]
    );
    await client.query('COMMIT');
    return { ok: true };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    return { ok: false, duvod: 'chyba: ' + e.message };
  }
}

// -- Žádosti o poukaz (bez klientka_id, vždy samostatná kategorie) --
async function najitKandidatyZadosti(client, pocetDni) {
  const { rows } = await client.query(
    `SELECT id FROM poukazy_zadosti
     WHERE stav IN ('vyrizena','zamitnuta') AND vytvoreno < $1 AND kupujici_jmeno IS DISTINCT FROM '(anonymizováno)'`,
    [dnyZpetDnesIso(pocetDni)]
  );
  return rows;
}
async function anonymizovatZadostRetenci(client, zadostId, pocetDni, spousteno) {
  await client.query('BEGIN');
  try {
    const { rows: [z] } = await client.query('SELECT * FROM poukazy_zadosti WHERE id = $1 FOR UPDATE', [zadostId]);
    if (!z) { await client.query('ROLLBACK'); return { ok: false, duvod: 'nenalezeno' }; }
    if (z.kupujici_jmeno === '(anonymizováno)') { await client.query('ROLLBACK'); return { ok: false, duvod: 'jiz_anonymizovano' }; }
    if (!['vyrizena', 'zamitnuta'].includes(z.stav)) { await client.query('ROLLBACK'); return { ok: false, duvod: 'stav_se_zmenil' }; }
    if (!(new Date(z.vytvoreno).toISOString().slice(0, 10) < dnyZpetDnesIso(pocetDni))) {
      await client.query('ROLLBACK'); return { ok: false, duvod: 'jiz_nesplnuje_lhutu' };
    }
    await client.query(
      `UPDATE poukazy_zadosti SET kupujici_jmeno = '(anonymizováno)', kupujici_email = 'anonymizovano@invalid.local',
         kupujici_telefon = NULL, pro_koho = NULL, vzkaz = NULL WHERE id = $1`,
      [zadostId]
    );
    await client.query(
      `INSERT INTO retence_udalosti (objekt_typ, objekt_id, klientka_id, udalost, spousteno, dry_run, duvod)
       VALUES ('zadost', $1, NULL, 'anonymizovano', $2, false, 'retence_zadosti_dny')`,
      [zadostId, spousteno]
    );
    await client.query('COMMIT');
    return { ok: true };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    return { ok: false, duvod: 'chyba: ' + e.message };
  }
}

// -- Newsletter (bez vazby na klientky, aktivní odběr se nikdy nezpracovává) --
async function najitKandidatyNewsletter(client, pocetDni) {
  const { rows } = await client.query(
    `SELECT id FROM newsletter_odberatele
     WHERE aktivni = false AND odhlaseno_kdy IS NOT NULL AND odhlaseno_kdy < $1
       AND email NOT LIKE 'anonym+%@invalid.local'`,
    [dnyZpetDnesIso(pocetDni)]
  );
  return rows;
}
async function anonymizovatNewsletterRetenci(client, odberatelId, pocetDni, spousteno) {
  await client.query('BEGIN');
  try {
    const { rows: [n] } = await client.query('SELECT * FROM newsletter_odberatele WHERE id = $1 FOR UPDATE', [odberatelId]);
    if (!n) { await client.query('ROLLBACK'); return { ok: false, duvod: 'nenalezeno' }; }
    if (/^anonym\+\d+@invalid\.local$/.test(n.email)) { await client.query('ROLLBACK'); return { ok: false, duvod: 'jiz_anonymizovano' }; }
    if (n.aktivni) { await client.query('ROLLBACK'); return { ok: false, duvod: 'stav_se_zmenil' }; }
    if (!n.odhlaseno_kdy || !(new Date(n.odhlaseno_kdy) < new Date(dnyZpetDnesIso(pocetDni)))) {
      await client.query('ROLLBACK'); return { ok: false, duvod: 'jiz_nesplnuje_lhutu' };
    }
    await client.query(
      `UPDATE newsletter_odberatele SET email = 'anonym+' || id || '@invalid.local', jmeno = NULL WHERE id = $1`,
      [odberatelId]
    );
    await client.query(
      `INSERT INTO retence_udalosti (objekt_typ, objekt_id, klientka_id, udalost, spousteno, dry_run, duvod)
       VALUES ('newsletter', $1, NULL, 'anonymizovano', $2, false, 'retence_newsletter_dny')`,
      [odberatelId, spousteno]
    );
    await client.query('COMMIT');
    return { ok: true };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    return { ok: false, duvod: 'chyba: ' + e.message };
  }
}

// -- Klientka (vlastní, nezávislý proces — NEDOTÝKÁ se jejích rezervací/
// poukazů, ty mají od Varianty A vlastní nezávislé cesty výš) --
async function vyhodnotitKlientky(client) {
  const { rows: klienti } = await client.query('SELECT id FROM klientky WHERE anonymizovano_kdy IS NULL');
  const kandidati = [];
  const blokovano = [];
  const ted = new Date();
  for (const k of klienti) {
    const { rows: rez } = await client.query(
      `SELECT datum, cas_od FROM rezervace WHERE klientka_id = $1 AND stav IN ('cekajici','potvrzena')`,
      [k.id]
    );
    const maBudouciRezervaci = rez.some(r => new Date(r.datum + 'T' + String(r.cas_od).slice(0, 5) + ':00') > ted);
    if (maBudouciRezervaci) { blokovano.push({ id: k.id, duvod: 'budouci_rezervace' }); continue; }
    const { rows: [pocty] } = await client.query(
      `SELECT count(*) AS pocet FROM poukazy WHERE klientka_id = $1 AND stav IN ('aktivni','castecne_vyuzity') AND platnost_do >= CURRENT_DATE`,
      [k.id]
    );
    if (Number(pocty.pocet) > 0) { blokovano.push({ id: k.id, duvod: 'platny_poukaz' }); continue; }
    kandidati.push({ id: k.id });
  }
  return { kandidati, blokovano };
}
async function anonymizovatKlientkuRetenci(client, klientkaId, spousteno) {
  await client.query('BEGIN');
  try {
    const { rows: [k] } = await client.query('SELECT * FROM klientky WHERE id = $1 FOR UPDATE', [klientkaId]);
    if (!k) { await client.query('ROLLBACK'); return { ok: false, duvod: 'nenalezeno' }; }
    if (k.anonymizovano_kdy) { await client.query('ROLLBACK'); return { ok: false, duvod: 'jiz_anonymizovano' }; }
    const ted = new Date();
    const { rows: rez } = await client.query(
      `SELECT datum, cas_od FROM rezervace WHERE klientka_id = $1 AND stav IN ('cekajici','potvrzena')`,
      [klientkaId]
    );
    if (rez.some(r => new Date(r.datum + 'T' + String(r.cas_od).slice(0, 5) + ':00') > ted)) {
      await client.query('ROLLBACK'); return { ok: false, duvod: 'budouci_rezervace' };
    }
    const { rows: [pocty] } = await client.query(
      `SELECT count(*) AS pocet FROM poukazy WHERE klientka_id = $1 AND stav IN ('aktivni','castecne_vyuzity') AND platnost_do >= CURRENT_DATE`,
      [klientkaId]
    );
    if (Number(pocty.pocet) > 0) { await client.query('ROLLBACK'); return { ok: false, duvod: 'platny_poukaz' }; }
    await client.query(
      `UPDATE klientky SET jmeno=NULL, telefon=NULL, telefon_normalizovany=NULL, email=NULL, email_normalizovany=NULL,
         poznamka=NULL, alergie=NULL, preference=NULL, aktivni=false, anonymizovano_kdy=now(), upraveno=now() WHERE id = $1`,
      [klientkaId]
    );
    await client.query(
      `INSERT INTO retence_udalosti (objekt_typ, objekt_id, klientka_id, udalost, spousteno, dry_run, duvod)
       VALUES ('klientka', $1, $1, 'anonymizovano', $2, false, 'bez_blokatoru')`,
      [klientkaId, spousteno]
    );
    await client.query('COMMIT');
    return { ok: true };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    return { ok: false, duvod: 'chyba: ' + e.message };
  }
}

// -- Společný DRY-RUN report (používá ho GET dry-run endpoint i cron) --
async function sestavitRetenciReport(client) {
  const nastaveni = await ziskatRetenciNastaveni(client);
  const kategorie = {};

  for (const { stav, klic } of REZERVACE_KATEGORIE) {
    const dny = nastaveni[klic];
    if (dny === null) { kategorie['rezervace_' + stav] = { stav_nastaveni: 'NENASTAVENO', pocet_kandidatu: 0, kandidati: [] }; continue; }
    const k = await najitKandidatyRezervace(client, stav, dny);
    kategorie['rezervace_' + stav] = { stav_nastaveni: 'OK', pocet_kandidatu: k.length, kandidati: k.map(r => r.id) };
  }

  const dnyUzavrene = nastaveni.retence_poukazy_uzavrene_dny;
  if (dnyUzavrene === null) kategorie.poukazy_uzavrene = { stav_nastaveni: 'NENASTAVENO', pocet_kandidatu: 0, kandidati: [] };
  else { const k = await najitKandidatyPoukazyUzavrene(client, dnyUzavrene); kategorie.poukazy_uzavrene = { stav_nastaveni: 'OK', pocet_kandidatu: k.length, kandidati: k.map(p => p.id) }; }
  const bezUzavreniKdy = await najitPoukazyBezUzavreniKdy(client);
  kategorie.poukazy_bez_uzavreni_kdy = { duvod: 'chybí datum uzavření (historický řádek)', pocet: bezUzavreniKdy.length, id: bezUzavreniKdy.map(p => p.id) };

  const dnyExpirovane = nastaveni.retence_poukazy_expirovane_dny;
  if (dnyExpirovane === null) kategorie.poukazy_expirovane = { stav_nastaveni: 'NENASTAVENO', pocet_kandidatu: 0, kandidati: [] };
  else { const k = await najitKandidatyPoukazyExpirovane(client, dnyExpirovane); kategorie.poukazy_expirovane = { stav_nastaveni: 'OK', pocet_kandidatu: k.length, kandidati: k.map(p => p.id) }; }

  const dnyZadosti = nastaveni.retence_zadosti_dny;
  if (dnyZadosti === null) kategorie.zadosti = { stav_nastaveni: 'NENASTAVENO', pocet_kandidatu: 0, kandidati: [] };
  else { const k = await najitKandidatyZadosti(client, dnyZadosti); kategorie.zadosti = { stav_nastaveni: 'OK', pocet_kandidatu: k.length, kandidati: k.map(z => z.id) }; }

  const dnyNewsletter = nastaveni.retence_newsletter_dny;
  if (dnyNewsletter === null) kategorie.newsletter = { stav_nastaveni: 'NENASTAVENO', pocet_kandidatu: 0, kandidati: [] };
  else { const k = await najitKandidatyNewsletter(client, dnyNewsletter); kategorie.newsletter = { stav_nastaveni: 'OK', pocet_kandidatu: k.length, kandidati: k.map(n => n.id) }; }

  const { kandidati: klientkyKandidati, blokovano: klientkyBlokovano } = await vyhodnotitKlientky(client);
  kategorie.klientky = { stav_nastaveni: 'OK', pocet_kandidatu: klientkyKandidati.length, kandidati: klientkyKandidati.map(k => k.id) };

  const pocetKandidatuCelkem = Object.values(kategorie).reduce((s, k) => s + (k.pocet_kandidatu || 0), 0);
  return {
    cas_reportu: new Date().toISOString(),
    nastaveni,
    kategorie,
    blokovano_klientky: klientkyBlokovano,
    pocet_kandidatu_celkem: pocetKandidatuCelkem,
    limit: RETENCE_MAX_APPLY,
    apply_by_bylo_mozne: pocetKandidatuCelkem > 0
  };
}

// -- APPLY — zpracuje kandidáty do limitu RETENCE_MAX_APPLY, v pořadí
// rezervace → poukazy → žádosti → newsletter → klientky (viz 7G.2 sekce 5).
// Každá entita vlastní krátká transakce (Varianta B, 7G.2 sekce 7) — chyba
// jedné entity neruší zbytek běhu.
async function provestRetenciApply(spousteno) {
  const client = await db.connect();
  try {
    const nastaveni = await ziskatRetenciNastaveni(client);
    let zbyva = RETENCE_MAX_APPLY;
    let limitDosazen = false;
    const vysledky = { zpracovano: 0, uspesnych: 0, preskoceno: [] };

    const zpracujKategorii = async (kandidati, anonymizujFn) => {
      for (const kandidat of kandidati) {
        if (zbyva <= 0) { limitDosazen = true; return; }
        const vysledek = await anonymizujFn(kandidat);
        vysledky.zpracovano++; zbyva--;
        if (vysledek.ok) vysledky.uspesnych++;
        else vysledky.preskoceno.push({ id: kandidat.id, duvod: vysledek.duvod });
      }
    };

    for (const { stav, klic } of REZERVACE_KATEGORIE) {
      if (limitDosazen) break;
      const dny = nastaveni[klic];
      if (dny === null) continue;
      const kandidati = await najitKandidatyRezervace(client, stav, dny);
      await zpracujKategorii(kandidati, k => anonymizovatRezervaciRetenci(client, k.id, stav, dny, klic, spousteno));
    }

    if (!limitDosazen) {
      const dnyUzavrene = nastaveni.retence_poukazy_uzavrene_dny;
      const dnyExpirovane = nastaveni.retence_poukazy_expirovane_dny;
      const kandidatiPoukazu = [
        ...(dnyUzavrene !== null ? await najitKandidatyPoukazyUzavrene(client, dnyUzavrene) : []),
        ...(dnyExpirovane !== null ? await najitKandidatyPoukazyExpirovane(client, dnyExpirovane) : [])
      ];
      await zpracujKategorii(kandidatiPoukazu, k => anonymizovatPoukazRetenci(client, k.id, dnyUzavrene, dnyExpirovane, spousteno));
    }

    if (!limitDosazen && nastaveni.retence_zadosti_dny !== null) {
      const dny = nastaveni.retence_zadosti_dny;
      const kandidati = await najitKandidatyZadosti(client, dny);
      await zpracujKategorii(kandidati, k => anonymizovatZadostRetenci(client, k.id, dny, spousteno));
    }

    if (!limitDosazen && nastaveni.retence_newsletter_dny !== null) {
      const dny = nastaveni.retence_newsletter_dny;
      const kandidati = await najitKandidatyNewsletter(client, dny);
      await zpracujKategorii(kandidati, k => anonymizovatNewsletterRetenci(client, k.id, dny, spousteno));
    }

    if (!limitDosazen) {
      const { kandidati } = await vyhodnotitKlientky(client);
      await zpracujKategorii(kandidati, k => anonymizovatKlientkuRetenci(client, k.id, spousteno));
    }

    vysledky.limit_dosazen = limitDosazen;
    vysledky.limit = RETENCE_MAX_APPLY;
    return vysledky;
  } finally {
    client.release();
  }
}

// Přepočte rezervace.uhrazeno/stav_platby/zpusob_platby/uhrazeno_kdy jako souhrn
// deníku "platby" pro danou rezervaci — VŽDY nově spočtený součet, ne postupné
// přičítání, takže se nikdy nemůže rozejít s deníkem (jediný zdroj pravdy).
// Musí běžet uvnitř transakce, která před tím zamkla řádek rezervace (FOR UPDATE),
// a hned po zápisu nového řádku do "platby" ve stejné transakci.
async function prepocitatSouhrnRezervace(client, rezervaceId) {
  const { rows: [r] } = await client.query('SELECT * FROM rezervace WHERE id = $1', [rezervaceId]);
  const { rows: [{ soucet }] } = await client.query(
    'SELECT COALESCE(SUM(castka), 0) AS soucet FROM platby WHERE rezervace_id = $1', [rezervaceId]
  );
  const { rows: [posledni] } = await client.query(
    'SELECT zpusob_platby FROM platby WHERE rezervace_id = $1 ORDER BY vytvoreno DESC, id DESC LIMIT 1', [rezervaceId]
  );
  const uhrazeno = Number(soucet);
  const cena = Number(r.cena) || 0;
  const novyStav = uhrazeno <= 0 ? 'nezaplaceno' : (uhrazeno >= cena ? 'zaplaceno' : 'castecne_zaplaceno');
  const noveUhrazenoKdy = novyStav === 'zaplaceno'
    ? (r.stav_platby === 'zaplaceno' ? r.uhrazeno_kdy : new Date())
    : null;
  const { rows: [aktualizovana] } = await client.query(
    `UPDATE rezervace SET uhrazeno = $1, stav_platby = $2, zpusob_platby = $3, uhrazeno_kdy = $4 WHERE id = $5 RETURNING *`,
    [uhrazeno, novyStav, posledni ? posledni.zpusob_platby : null, noveUhrazenoKdy, rezervaceId]
  );
  return aktualizovana;
}

// ── Rate limit na admin heslo (Fáze 8A.3) ──────────────────────────────────
// Jeden sdílený in-memory čítač pro celý proces — společný pro POST /api/login
// i pro vyzadovatAdmina (/api/admin/*), protože obojí ověřuje stejné tajemství
// (ADMIN_HESLO) a /api/login lze vynechat a zkoušet heslo přímo na libovolném
// admin endpointu. Žádná IP, žádný req.ip/X-Forwarded-For/trust proxy (Render
// proxy chain nebyl ověřen) — viz 8A.2. Správné heslo limiter VŽDY obchází
// a resetuje (self-lockout legitimního admina je tak prakticky vyloučen).
const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_OKNO_MS = 15 * 60 * 1000; // 15 minut
let rateLimitPocet = 0;
let rateLimitOknoOd = null; // Date.now() začátku okna, nebo null = žádné okno neběží

// Malá čistá funkce (testovatelná čtením kódu/logiky) — pokud od začátku
// okna uplynulo víc než RATE_LIMIT_OKNO_MS, okno vypršelo a čítač se vynuluje.
function rateLimitAktualizovatOkno(ted = Date.now()) {
  if (rateLimitOknoOd !== null && ted - rateLimitOknoOd >= RATE_LIMIT_OKNO_MS) {
    rateLimitPocet = 0;
    rateLimitOknoOd = null;
  }
}
function rateLimitJeBlokovano() {
  rateLimitAktualizovatOkno();
  return rateLimitPocet >= RATE_LIMIT_MAX;
}
function rateLimitZaznamenatNeuspech() {
  rateLimitAktualizovatOkno();
  if (rateLimitOknoOd === null) rateLimitOknoOd = Date.now();
  rateLimitPocet++;
  if (rateLimitPocet === RATE_LIMIT_MAX) {
    console.warn(`Rate limit: dosaženo ${RATE_LIMIT_MAX} neúspěšných pokusů o admin heslo, další pokusy budou odmítnuty (429) po dobu ${RATE_LIMIT_OKNO_MS / 60000} min.`);
  }
}
function rateLimitResetPoUspechu() {
  rateLimitPocet = 0;
  rateLimitOknoOd = null;
}

function vyzadovatAdmina(req, res, next) {
  const heslo = req.headers['x-admin-heslo'] || '';
  if (ADMIN_HESLO && heslo === ADMIN_HESLO) {
    rateLimitResetPoUspechu();
    return next();
  }
  if (rateLimitJeBlokovano()) {
    return res.status(429).json({ chyba: 'Příliš mnoho neúspěšných pokusů, zkuste to prosím za chvíli znovu.' });
  }
  rateLimitZaznamenatNeuspech();
  return res.status(401).json({ chyba: 'Neplatné heslo' });
}

// "prodej" (poukaz skutečně koupený, web nebo osobně) má v kódu navíc rok
// (ALESA-2026-XXXXXX), "dar" (např. do tomboly, bez přijatých peněz) zůstává
// ve starém formátu ALESA-XXXXXX — ať je účel vidět na první pohled přímo
// z kódu, nezávisle na políčku ucel v databázi.
function vygenerovatKod(ucel) {
  const znaky = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let nahodnaCast = '';
  for (let i = 0; i < 6; i++) nahodnaCast += znaky[Math.floor(Math.random() * znaky.length)];
  return ucel === 'prodej' ? `ALESA-${new Date().getFullYear()}-${nahodnaCast}` : `ALESA-${nahodnaCast}`;
}

// Jediné místo, kde vzniká nový řádek v "poukazy" — ruční vydání v adminu,
// schválení žádosti z webu i vratka platby za rezervaci (ucel='vratka') jím
// všechny tři procházejí. Dřív každé z míst samo počítalo platnost_do a
// skládalo INSERT, což je přesně to, co způsobilo bug, kdy webové žádosti
// měly platnost napevno na 12 měsíců bez ohledu na vybranou variantu (viz
// platnost_mesicu u poukazy_zadosti) — další podobná nesrovnalost by se teď
// musela objevit tady, na jednom místě, ne nezávisle v každé kopii zvlášť.
async function vytvoritPoukaz(client, {
  hodnota, platnostMesicu, zakoupenoKde, kupujiciJmeno, kupujiciEmail, kupujiciTelefon,
  proKoho = null, konkretniMasaz = null, zpusobPlatby = null, klientkaId = null, ucel,
  slevaKc = 0, // akce „Stromeček“: o kolik méně se za poukaz zaplatilo (hodnota/zůstatek zůstává plná)
  // Etapa 2 (audit financnich toku) — stav_uhrady rozlišuje, zda už za poukaz
  // skutečně přišly peníze, nezávisle na tom, že je rovnou "aktivni" a
  // použitelný. 'zaplaceno' se tu nastavuje JEN když je platba hotová hned při
  // vzniku (ruční vydání v adminu) — zaplaceno_zpetne vždy false, protože při
  // samotném VZNIKU poukazu nikdy nejde o dodatečné zpětné doplnění historie
  // (to řeší výhradně PATCH .../doplnit-historickou-platbu, ne tahle funkce).
  stavUhrady = null, zaplacenoKdy = null,
  // Krok 2 — viz jeKontaktniPlatbaPlatna výš. null jen když se poukaz
  // nevydává jako rovnou zaplacený (stavUhrady !== 'zaplaceno').
  kontaktniPlatba = null,
  // Krok 3b — nepovinný idempotenční klíč (ochrana proti dvojkliku/opakování
  // při vydání poukazu); vratka-jako-poukaz ho nepoužívá (chráněná klíčem na
  // "platby", viz PATCH /rezervace/:id/platba výš).
  idempotencyKlic = null,
  // Vzhled poukazu k tisku (klasicky|vanocni) — u poukazů z webu snímek z
  // žádosti (viz POST /api/poukazy/zadost), u ručního vydání v adminu zůstává
  // výchozí 'klasicky' (admin si šablonu stejně vybírá znovu až při tisku).
  sablona = 'klasicky',
  vyzvednutiTermin = null,
  // Volba doručení (osobne|email) — u poukazů z webu snímek z žádosti (viz
  // POST /api/poukazy/zadost), u ručního vydání v adminu zůstává 'osobne'.
  zpusobDoruceni = 'osobne'
}) {
  const platnostDo = new Date();
  platnostDo.setMonth(platnostDo.getMonth() + platnostMesicu);
  // Číslo paragonu (jednotná řada, viz pridelitCisloParagonu) jen pro
  // skutečně PRÁVĚ TEĎ zaplacený prodej — ne pro nezaplacený/čekající
  // poukaz (žádné peníze zatím nepřišly) a NIKDY pro refundační poukaz
  // (ucel='vratka' — to číslo nese vratka platby samotné, viz
  // PATCH /rezervace/:id/platba, ať nevznikne jedné události dvojí číslo).
  const cisloParagonu = (stavUhrady === 'zaplaceno' && ucel !== 'vratka')
    ? await pridelitCisloParagonu(client, zaplacenoKdy || new Date())
    : null;
  const { rows: [poukaz] } = await client.query(
    `INSERT INTO poukazy (kod, hodnota, zustatek, platnost_do, zakoupeno_kde, kupujici_jmeno, kupujici_email, kupujici_telefon, pro_koho, konkretni_masaz, zpusob_platby, stav, klientka_id, ucel, sleva_kc, stav_uhrady, zaplaceno_kdy, zaplaceno_zpetne, kontaktni_platba, idempotency_klic, cislo_paragonu, sablona, vyzvednuti_termin, zpusob_doruceni)
     VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,'aktivni',$11,$12,$13,$14,$15,false,$16,$17,$18,$19,$20,$21) RETURNING *`,
    [vygenerovatKod(ucel), hodnota, platnostDo.toISOString().slice(0, 10), zakoupenoKde, kupujiciJmeno || null, kupujiciEmail || null, kupujiciTelefon || null, proKoho, konkretniMasaz, zpusobPlatby, klientkaId, ucel, Number(slevaKc) || 0, stavUhrady, zaplacenoKdy, kontaktniPlatba, idempotencyKlic, cisloParagonu, sablona, vyzvednutiTermin, zpusobDoruceni]
  );
  return poukaz;
}

// Kódy slevových kupónů (Fáze: "slevové kupóny") — záměrně jiný prefix než
// dárkové poukazy (ALESA-...), ať jde na první pohled poznat, o co jde.
function vygenerovatKuponKod() {
  const znaky = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let kod = 'AKCE-';
  for (let i = 0; i < 6; i++) kod += znaky[Math.floor(Math.random() * znaky.length)];
  return kod;
}

// ── Vánoční akce „Stromeček 2026“ — veřejný slevový kód (stromecek_2026.sql) ──
// Kód je veřejný (visí na stromečku na náměstí), sleva se odečte jen při
// skutečně uložené rezervaci / žádosti o poukaz z webu. Jedna sleva na nákup,
// strop počtu použití, platnost od–do. Záznam o využití (promo_poukaz_vyuziti)
// vzniká VE STEJNÉ transakci jako rezervace/žádost — buď se uloží obojí, nebo
// nic. Řádek kódu se zamyká (FOR UPDATE), takže strop nejde přetáhnout ani při
// souběžných požadavcích (stejný princip jako advisory zámek u rezervací).
// Záznamy se nikdy nemažou — storno = status 'vraceno' (do limitů se nepočítá).
const PROMO_VYCHOZI_KOD = 'STROMECEK2026';
const PROMO_CHYBY = {
  NEPLATNY: 'Tento slevový kód neznáme. Zkontrolujte prosím, jestli je napsaný správně.',
  NEAKTIVNI: 'Tento slevový kód teď nejde použít.',
  JESTE_NEPLATI: 'Akce ještě nezačala.',
  VYPRSEL: 'Platnost slevového kódu už skončila.',
  VYCERPANO: 'Je nám líto, slevy už vyčerpali první zákazníci.',
  S_POUKAZEM: 'Slevový kód nejde kombinovat s dárkovým poukazem.'
};
// „stromeček 2026“ → „STROMECEK2026“ (bez mezer, bez diakritiky, velkými)
function normalizovatPromoKod(kod) {
  return String(kod || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, '');
}
// Ověří kód a (pokud jenOverit=false) zapíše využití 'pouzito' — VŽDY volat
// s klientem uvnitř transakce, když se zapisuje. Vrací { ok, chyba?, sleva, vyuzitiId?, zbyva }.
async function uplatnitPromoKod(client, { kod, typ, cena, jenOverit = false }) {
  const kodNorm = normalizovatPromoKod(kod);
  const { rows: [akce] } = await client.query(
    `SELECT *, (plati_od IS NOT NULL AND now() < plati_od) AS jeste_neplati, now() > plati_do AS vyprsel
     FROM promo_kody WHERE kod = $1${jenOverit ? '' : ' FOR UPDATE'}`, [kodNorm]
  );
  if (!akce) return { ok: false, chyba: 'NEPLATNY' };
  if (!akce.aktivni) return { ok: false, chyba: 'NEAKTIVNI' };
  if (akce.jeste_neplati) return { ok: false, chyba: 'JESTE_NEPLATI' };
  if (akce.vyprsel) return { ok: false, chyba: 'VYPRSEL' };
  const { rows: [{ pocet }] } = await client.query(
    "SELECT count(*)::int AS pocet FROM promo_poukaz_vyuziti WHERE kod = $1 AND status = 'pouzito'", [akce.kod]
  );
  if (akce.strop !== null && pocet >= akce.strop) return { ok: false, chyba: 'VYCERPANO' };
  const sleva = Math.min(Number(akce.sleva_kc), Math.max(0, Number(cena) || 0)); // sleva nikdy nepřesáhne cenu
  const zbyva = akce.strop === null ? null : akce.strop - pocet;
  if (jenOverit || sleva <= 0) return { ok: true, sleva, kod: akce.kod, zbyva };
  const { rows: [vyuziti] } = await client.query(
    'INSERT INTO promo_poukaz_vyuziti (kod, typ, cena_puvodni, sleva_kc) VALUES ($1,$2,$3,$4) RETURNING id',
    [akce.kod, typ, Number(cena), sleva]
  );
  return { ok: true, sleva, kod: akce.kod, vyuzitiId: vyuziti.id, zbyva: zbyva === null ? null : zbyva - 1 };
}
// Storno/vrácení: 'pouzito' → 'vraceno' (UPDATE, nikdy DELETE). Uvolní místo ve stropu.
async function vratitPromoVyuziti(client, typ, objednavkaId, poznamka) {
  const { rowCount } = await client.query(
    `UPDATE promo_poukaz_vyuziti SET status = 'vraceno', vraceno_kdy = now(), poznamka = $3
     WHERE typ = $1 AND objednavka_id = $2 AND status = 'pouzito'`,
    [typ, objednavkaId, poznamka || null]
  );
  return rowCount;
}

function casNaMinuty(cas) { const [h, m] = cas.split(':').map(Number); return h * 60 + m; }
function minutyNaCas(min) { const h = Math.floor(min / 60), m = min % 60; return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0'); }

// Pošle e-mail přes Resend (RESEND_API_KEY v env). Nikdy nevyhazuje výjimku, jen vrátí true/false.
// "prilohy" (nepovinné) — pole { filename, content: Buffer } pro PDF apod.
// (viz vygenerovatAOdeslatDokladUhrady) — Resend čeká base64 string v poli
// "content", převod je tu, ne u volajícího.
async function odeslatEmail(to, subject, html, prilohy = null) {
  if (!process.env.RESEND_API_KEY || !to) return false;
  const from = process.env.RESEND_FROM || 'Masáže Alesa <onboarding@resend.dev>';
  try {
    const telo = { from, to, subject, html };
    if (prilohy && prilohy.length) {
      telo.attachments = prilohy.map(p => ({ filename: p.filename, content: p.content.toString('base64') }));
    }
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(telo)
    });
    return resp.ok;
  } catch {
    return false;
  }
}
// Statický PDF soubor (obchodní podmínky + vzorový formulář pro odstoupení
// od smlouvy, viz assets/obchodni-podminky.pdf) — přikládá se k potvrzovacímu
// e-mailu o rezervaci (viz POST /api/rezervace). Čte se ze souboru jen
// jednou a dál se drží v paměti, ne znovu při každém e-mailu.
let obchodniPodminkyPdfCache = null;
function nacistObchodniPodminkyPdf() {
  if (obchodniPodminkyPdfCache === null) {
    try {
      obchodniPodminkyPdfCache = fs.readFileSync(path.join(__dirname, 'assets', 'obchodni-podminky.pdf'));
    } catch (e) {
      console.error('Nepodařilo se načíst assets/obchodni-podminky.pdf:', e.message);
      obchodniPodminkyPdfCache = false;
    }
  }
  return obchodniPodminkyPdfCache || null;
}
// Informační letáček, který se jinak vkládá do obálky k fyzickému poukazu
// (viz assets/poukaz-info.pdf) — přikládá se k e-mailu při zaslání poukazu
// na dálku (POST /api/admin/poukazy/:id/poslat-email). Nepovinný: pokud
// soubor chybí, e-mail se pošle i bez něj, jen se zaloguje varování.
let poukazInfoPdfCache = null;
function nacistPoukazInfoPdf() {
  if (poukazInfoPdfCache === null) {
    try {
      poukazInfoPdfCache = fs.readFileSync(path.join(__dirname, 'assets', 'poukaz-info.pdf'));
    } catch (e) {
      console.error('Nepodařilo se načíst assets/poukaz-info.pdf (e-mail s poukazem půjde bez letáčku):', e.message);
      poukazInfoPdfCache = false;
    }
  }
  return poukazInfoPdfCache || null;
}

// ── Prodej dárkových poukazů — režim ──────────────────────────────────────
// Tři ruční režimy veřejné nabídky poukazů: 'bezny' (výchozí; osobní i
// e-mailové doručení, libovolná platba), 'elektronicky' (jen doručení
// e-mailem, jen platba na dálku — žádné osobní vyzvednutí) a 'pozastaveno'
// (nové žádosti se vůbec nepřijímají). Čistě ruční přepínání admina přes
// nastaveni.poukazy_rezim, žádné automatické/časované přepínání.
const POUKAZY_REZIM_POVOLENE = ['bezny', 'elektronicky', 'pozastaveno'];
async function ziskatEfektivniPoukazyRezim() {
  const { rows } = await db.query("SELECT hodnota FROM nastaveni WHERE klic = 'poukazy_rezim'");
  const hodnota = rows[0] ? rows[0].hodnota : 'bezny';
  return POUKAZY_REZIM_POVOLENE.includes(hodnota) ? hodnota : 'bezny';
}

function formatDatumCz(datumIso) {
  const [rok, mesic, den] = datumIso.split('-');
  return `${Number(den)}. ${Number(mesic)}. ${rok}`;
}

// Fáze 7F.1 — jediné místo, které rozhoduje "je tenhle poukaz SKUTEČNĚ aktivní?"
// (na rozdíl od holého DB sloupce poukazy.stav, který "aktivni" zůstává i po
// vypršení platnosti — viz audit Fáze 7F). NEZAVÁDÍ nový DB stav, jen odvozuje
// stejně jako admin.html:poukazZobrazenyStav() a stejnou hranicí, jakou už
// POST /api/admin/poukazy/:id/uplatnit používá k odmítnutí prošlého poukazu
// (tam "platnost_do < dnesIso" blokuje, tady je to zrcadlově ">= dnesIso" =
// pořád platný) — "dnes" se tedy ještě počítá jako platné, stejně jako tam.
// Poukaz potřebuje mít načtené aspoň { stav, platnost_do }.
function jePoukazSkutecneAktivni(poukaz) {
  const dnesIso = new Date().toISOString().slice(0, 10);
  return poukaz.stav === 'aktivni' && poukaz.platnost_do >= dnesIso;
}

// Sdílená vizuální šablona pro úplně všechny e-maily ze salónu (přijetí rezervace,
// potvrzení, připomínka, žádost o recenzi, newsletter) — ať mají jednotný vzhled.
// `telo` je jen obsah uvnitř bílé karty (nadpis + text), hlavičku s logem a patičku
// přidává tahle funkce automaticky.
function emailSablona(telo) {
  return `<!DOCTYPE html>
<html lang="cs">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Masáže Alesa</title>
<style>
  body { margin:0; padding:0; background-color:#fcfbfa; font-family:'Helvetica Neue', Helvetica, Arial, sans-serif; color:#4a4541; line-height:1.6; }
  .email-wrapper { width:100%; table-layout:fixed; background-color:#fcfbfa; padding:40px 0; }
  .email-content { max-width:600px; margin:0 auto; background-color:#ffffff; border-radius:8px; overflow:hidden; border:1px solid #f0ece6; box-shadow:0 4px 15px rgba(0,0,0,0.03); }
  .email-header { background:linear-gradient(135deg, #fffcf7 0%, #f7f1e5 100%); padding:35px 20px; text-align:center; border-bottom:1px solid #f0ece6; }
  .email-header img { max-width:120px; height:auto; margin-bottom:15px; }
  .email-header h1 { color:#bfa14f; font-size:24px; margin:0; font-weight:400; letter-spacing:1px; }
  .email-body { padding:40px 30px; }
  .email-body h2 { color:#332e2a; font-size:20px; margin-top:0; font-weight:500; }
  .email-body p { margin-bottom:20px; font-size:15px; }
  .rez-detail { background-color:#f7f5f0; border-radius:6px; padding:18px 22px; font-size:15px; margin-bottom:20px; }
  .btn-container { text-align:center; margin:35px 0; }
  .btn { background-color:#d4af37; color:#ffffff; padding:12px 30px; text-decoration:none; border-radius:4px; font-weight:500; letter-spacing:0.5px; display:inline-block; box-shadow:0 2px 5px rgba(212,175,55,0.3); }
  .email-footer { background-color:#f7f5f0; padding:25px 20px; text-align:center; font-size:13px; color:#8c837b; border-top:1px solid #f0ece6; }
  .email-footer a { color:#bfa14f; text-decoration:none; }
</style>
</head>
<body>
  <table class="email-wrapper" width="100%" cellpadding="0" cellspacing="0">
    <tr>
      <td align="center">
        <table class="email-content" width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td class="email-header">
              <img src="https://www.masazealesa.cz/assets/logo.png" alt="Masáže Alesa">
              <h1>Masáže Alesa</h1>
            </td>
          </tr>
          <tr>
            <td class="email-body">
              ${telo}
            </td>
          </tr>
          <tr>
            <td class="email-footer">
              <p>Masáže Alesa | Hulín<br>
              Navštivte můj web: <a href="https://www.masazealesa.cz" target="_blank">www.masazealesa.cz</a></p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// ── Editovatelné e-mailové šablony (Fáze 9C) ────────────────────────────────
// Text (předmět + tělo) jde upravit v adminu a žije v tabulce email_sablony;
// VYCHOZI_SABLONY níž je jen fallback (použije se, dokud admin nic needitoval,
// nebo kdyby DB dotaz selhal) — obsahuje PŮVODNÍ pevný text jedna ku jedné,
// jen s proměnnými nahrazenými za {{zástupné symboly}}. Substituce je prostá
// náhrada textu (žádné escapování) — stejná důvěra jako u newsletteru, kde
// admin (jediná osoba s přístupem) píše HTML přímo (viz POST
// /api/admin/newsletter/odeslat).
const VYCHOZI_SABLONY = {
  prijata: {
    predmet: 'Rezervace přijata – Masáže Alesa',
    telo: `<h2>Dobrý den,</h2>
    <p>děkuji za rezervaci. Přijala jsem ji a brzy vám ji telefonicky nebo e-mailem potvrdím.</p>
    <table class="rez-detail" width="100%" cellpadding="0" cellspacing="0">
      <tr><td>
        <strong>Masáž:</strong> {{masaz}}<br>
        <strong>Datum:</strong> {{datum}}<br>
        <strong>Čas:</strong> {{cas}}
      </td></tr>
    </table>
    <p>V případě potřeby mě prosím kontaktujte na tel. 736 734 951.</p>
    <p>S pozdravem,<br><strong>Alena Hasalová</strong><br>Masáže Alesa</p>`
  },
  potvrzovaci: {
    predmet: 'Rezervace potvrzena – Masáže Alesa',
    telo: `<h2>Dobrý den,</h2>
    <p>vaše rezervace je potvrzená — těším se na vaši návštěvu.</p>
    <table class="rez-detail" width="100%" cellpadding="0" cellspacing="0">
      <tr><td>
        <strong>Masáž:</strong> {{masaz}}<br>
        <strong>Datum:</strong> {{datum}}<br>
        <strong>Čas:</strong> {{cas}}
      </td></tr>
    </table>
    <p>Pokud potřebujete termín změnit nebo zrušit, ozvěte se mi prosím co nejdřív.</p>
    <div class="btn-container">
      <a href="tel:736734951" class="btn">Zavolat kvůli změně termínu</a>
    </div>
    <p>S pozdravem,<br><strong>Alena Hasalová</strong><br>Masáže Alesa</p>`
  },
  // Text záměrně neříká "zítra", protože skutečný předstih je konfigurovatelný
  // (viz ziskatNastaveniPripominek) a u pozdě vytvořených rezervací může jít
  // i o pár hodin dopředu, ne celý den.
  pripomenka: {
    predmet: 'Připomínka rezervace – Masáže Alesa',
    telo: `<h2>Dobrý den,</h2>
    <p>připomínám vaši blížící se rezervaci:</p>
    <table class="rez-detail" width="100%" cellpadding="0" cellspacing="0">
      <tr><td>
        <strong>Masáž:</strong> {{masaz}}<br>
        <strong>Datum:</strong> {{datum}}<br>
        <strong>Čas:</strong> {{cas}}
      </td></tr>
    </table>
    <p>Pokud se nemůžete dostavit, dejte mi prosím vědět na tel. 736 734 951.</p>
    <p>S pozdravem,<br><strong>Alena Hasalová</strong><br>Masáže Alesa</p>`
  },
  recenze: {
    predmet: 'Jak jste byla spokojená? – Masáže Alesa',
    telo: `<h2>Dobrý den,</h2>
    <p>děkuji, že jste včera navštívila můj salón. Budu moc ráda, když mi napíšete pár slov zpětné vazby nebo necháte recenzi.</p>
    <div class="btn-container">
      <a href="https://www.facebook.com/masazehasalova" class="btn">Napsat recenzi na Facebooku</a>
    </div>
    <p>S pozdravem,<br><strong>Alena Hasalová</strong><br>Masáže Alesa</p>`
  },
  zmena: {
    predmet: 'Rezervace změněna – Masáže Alesa',
    telo: `<h2>Dobrý den,</h2>
    <p>vaše rezervace byla změněna. Nový termín:</p>
    <table class="rez-detail" width="100%" cellpadding="0" cellspacing="0">
      <tr><td>
        <strong>Masáž:</strong> {{masaz}}<br>
        <strong>Datum:</strong> {{datum}}<br>
        <strong>Čas:</strong> {{cas}}<br>
        <strong>Cena:</strong> {{cena}}
      </td></tr>
    </table>
    <p>Pokud vám nový termín nevyhovuje, ozvěte se mi prosím co nejdřív na tel. 736 734 951.</p>
    <p>S pozdravem,<br><strong>Alena Hasalová</strong><br>Masáže Alesa</p>`
  },
  zruseni: {
    predmet: 'Rezervace zrušena – Masáže Alesa',
    telo: `<h2>Dobrý den,</h2>
    <p>vaše rezervace byla zrušena:</p>
    <table class="rez-detail" width="100%" cellpadding="0" cellspacing="0">
      <tr><td>
        <strong>Masáž:</strong> {{masaz}}<br>
        <strong>Datum:</strong> {{datum}}<br>
        <strong>Čas:</strong> {{cas}}
      </td></tr>
    </table>
    <p>Pokud jde o omyl nebo si chcete rezervovat jiný termín, ozvěte se mi prosím na tel. 736 734 951.</p>
    <p>S pozdravem,<br><strong>Alena Hasalová</strong><br>Masáže Alesa</p>`
  }
};
// Lidský název + seznam dostupných proměnných pro každou šablonu — čte to jen
// admin.html (pro nápovědu v editoru), žádná validace se na tom nestaví.
const SABLONY_META = {
  prijata: { nazev: 'Rezervace přijata (ihned po odeslání z webu)', promenne: ['jmeno', 'masaz', 'datum', 'cas'] },
  potvrzovaci: { nazev: 'Rezervace potvrzena', promenne: ['jmeno', 'masaz', 'datum', 'cas'] },
  pripomenka: { nazev: 'Připomínka rezervace (automaticky)', promenne: ['jmeno', 'masaz', 'datum', 'cas'] },
  recenze: { nazev: 'Žádost o recenzi (den po masáži, automaticky)', promenne: ['jmeno'] },
  zmena: { nazev: 'Rezervace změněna', promenne: ['jmeno', 'masaz', 'datum', 'cas', 'cena'] },
  zruseni: { nazev: 'Rezervace zrušena', promenne: ['jmeno', 'masaz', 'datum', 'cas'] }
};

function vyplnitSablonu(text, promenne) {
  return text.replace(/\{\{(\w+)\}\}/g, (shoda, nazev) => (nazev in promenne) ? promenne[nazev] : shoda);
}

async function ziskatSablonu(klic) {
  try {
    const { rows: [s] } = await db.query('SELECT predmet, telo FROM email_sablony WHERE klic = $1', [klic]);
    if (s) return s;
  } catch { /* spadne na výchozí níž */ }
  return VYCHOZI_SABLONY[klic];
}

// "extraHtml" (nepovinné) se připojí ZA text šablony, ale PŘED obálku
// emailSablona() — na rozdíl od textu šablony ho admin v adminu nemůže
// přepsat/smazat (viz "Šablony e-mailů"). Používá se pro právně povinné
// informace, které musí být v e-mailu vždy (např. odkaz na odstoupení od
// smlouvy u potvrzení rezervace, viz POST /api/rezervace).
async function vykreslitEmail(klic, promenne, extraHtml = '') {
  const s = await ziskatSablonu(klic);
  return { predmet: vyplnitSablonu(s.predmet, promenne), html: emailSablona(vyplnitSablonu(s.telo, promenne) + extraHtml) };
}

// Automatická účtenka e-mailem (viz PATCH /rezervace/:id/platba,
// PATCH /poukazy/:id/potvrdit-platbu a POST /admin/poukazy) — posílá se jen
// u SKUTEČNĚ PRÁVĚ TEĎ přijaté platby, nikdy u "doplnit-historickou-platbu"
// (to je dodatečný zápis staré platby, ne nový příjem — e-mail o účtence za
// něco z minulosti by klientku jen zmátl). "Fire and forget" — volá se AŽ
// PO úspěšném uložení platby a nikdy nesmí ovlivnit odpověď endpointu ani
// zablokovat/zrušit už uloženou platbu, i kdyby odeslání e-mailu selhalo
// (stejný princip jako ostatní notifikační e-maily v appce).
// Jedna sdílená číselná řada RRRRNNN (např. "2026001") napříč VŠEMI typy
// příjmů (platby za rezervace, poukazy, prodejna, prodej produktů) i jejich
// vratkami — viz migrace_cislovani_paragonu.sql. MUSÍ se volat uvnitř stejné
// transakce (stejné "client") jako zápis samotné platby/prodeje: atomický
// UPSERT drží řádkový zámek na "cislovani_paragonu" po dobu transakce, takže
// souběžné přidělování se bezpečně sérializuje (bez potřeby retry) a
// případný rollback platby vrátí zpět i přidělené číslo (žádná trvalá
// mezera v řadě po neúspěšném pokusu).
async function pridelitCisloParagonu(client, datum) {
  const rok = new Date(datum || Date.now()).getFullYear();
  const { rows: [r] } = await client.query(
    `INSERT INTO cislovani_paragonu (rok, posledni_poradi) VALUES ($1, 1)
     ON CONFLICT (rok) DO UPDATE SET posledni_poradi = cislovani_paragonu.posledni_poradi + 1
     RETURNING posledni_poradi`,
    [rok]
  );
  return `${rok}${String(r.posledni_poradi).padStart(3, '0')}`;
}

function odeslatUctenkuEmailem({ email, jmeno, polozky, castka, zpusobPlatby, cislo }) {
  if (!email) return;
  const zpusobLabel = { hotove: 'Hotově', kartou: 'Kartou', online: 'Online', qr: 'QR kódem', prevodem: 'Převodem', poukaz: 'Poukazem' }[zpusobPlatby] || zpusobPlatby;
  const radky = polozky.map(p => `<tr><td style="padding:4px 0;color:#555">${p.label}</td><td style="padding:4px 0;text-align:right;white-space:nowrap">${p.hodnota}</td></tr>`).join('');
  const telo = `<h2>Dobrý den,</h2>
    ${cislo ? `<p style="font-size:0.85rem;color:#999;margin:-10px 0 14px">Paragon č. ${cislo}</p>` : ''}
    <p>děkuji za platbu. Tady je vaše účtenka:</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:12px 0">
      ${radky}
      <tr><td style="padding:8px 0 4px;border-top:1px solid #e8ded4;font-weight:700">Zaplaceno</td><td style="padding:8px 0 4px;border-top:1px solid #e8ded4;text-align:right;font-weight:700;white-space:nowrap">${Number(castka).toLocaleString('cs-CZ')} Kč (${zpusobLabel})</td></tr>
    </table>
    <p style="font-size:0.85rem;color:#777">Alena Hasalová · Masáže Alesa · Včelín 1211, 768 24 Hulín · IČO: 03237885</p>
    <p>S pozdravem,<br><strong>Alena Hasalová</strong><br>Masáže Alesa</p>`;
  // Nečeká se na výsledek (fire and forget) — odpověď endpointu na tom
  // nesmí záviset, viz komentář výš.
  odeslatEmail(email, 'Účtenka – Masáže Alesa', emailSablona(telo)).catch(() => {});
}

// Stejný bankovní účet a stejná pravidla očištění textu pro SPAYD (QR platba)
// jako u klientských pkOcistitProSpayd (index.html) / uctenkaOcistitProSpayd
// (admin.html) — diakritika ani znaky * a + v SPAYD poli MSG nejsou povolené.
const QR_UCET_IBAN = 'CZ7420100000002403640909';
const QR_UCET_ZOBRAZENI = '2403640909/2010';
function ocistitProSpayd(text) {
  return (text || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[*+]/g, ' ')
    .trim();
}
// PNG (data URL) s QR kódem k platbě na dálku — pro vložení do e-mailu jako
// <img src="...">. Nikdy nevyhazuje výjimku, jen vrátí null (e-mail se pak
// pošle bez obrázku, číslo účtu zůstává v textu vedle).
async function vytvoritSpaydQrDataUrl(castka, zprava) {
  const spayd = 'SPD*1.0*ACC:' + QR_UCET_IBAN + '*AM:' + Number(castka).toFixed(2) + '*CC:CZK*MSG:' + ocistitProSpayd(zprava).slice(0, 60);
  try {
    return await QRCode.toDataURL(spayd, { margin: 2, width: 240 });
  } catch (e) {
    console.error('Generování QR kódu pro platbu poukazu selhalo:', e.message);
    return null;
  }
}

// Potvrzení přijaté žádosti o poukaz (PATCH /admin/poukazy/zadosti/:id/stav,
// stav='vyrizena') — poukaz v tomhle okamžiku ještě NENÍ zaplacený
// (stav_uhrady='nezaplaceno', platí se buď osobně při vyzvednutí, nebo na
// dálku podle zpusobPlatby ze žádosti), proto jde o samostatný e-mail, ne o
// odeslatUctenkuEmailem výš (ta je jen pro skutečně právě přijatou platbu).
// Fire and forget — stejný princip jako výš (viz volání níž s .catch()).
async function odeslatPotvrzeniZadostiEmailem(poukaz, zpusobPlatby, zpusobDoruceni) {
  if (!poukaz.kupujici_email) return;
  const popisPredmetu = poukaz.konkretni_masaz
    ? `na masáž <strong>${poukaz.konkretni_masaz}</strong>`
    : `v hodnotě <strong>${Number(poukaz.hodnota).toLocaleString('cs-CZ')} Kč</strong>`;
  // U doručení e-mailem se nikam nevyzvedává — zmínka o termínu vyzvednutí by
  // tu byla zavádějící (viz zpusobDoruceni níž).
  const vyzvednutiRadek = (zpusobDoruceni !== 'email' && poukaz.vyzvednuti_termin)
    ? `<p>Napsala jste, že si ho přejete vyzvednout <strong>${new Date(poukaz.vyzvednuti_termin).toLocaleDateString('cs-CZ')}</strong> — pokud by se to změnilo, napište nebo zavolejte.</p>`
    : '';

  let platebniRadek = '<p>Platbu provedete osobně při vyzvednutí v salonu (hotově nebo QR kódem).</p>';
  if (zpusobPlatby === 'qr' || zpusobPlatby === 'prevodem') {
    const castka = Number(poukaz.hodnota) - Number(poukaz.sleva_kc || 0);
    const qrDataUrl = await vytvoritSpaydQrDataUrl(castka, 'Darkovy poukaz ' + (poukaz.kupujici_jmeno || ''));
    const zaveti = zpusobDoruceni === 'email'
      ? '<p>Jakmile platbu přijmeme, poukaz vám pošleme na tento e-mail.</p>'
      : '<p>Jakmile platbu přijmeme, dáme vědět a poukaz bude připraven k vyzvednutí.</p>';
    platebniRadek = `<p>Platbu můžete provést i na dálku — naskenujte QR kód v bankovní aplikaci, nebo zadejte platbu ručně na účet <strong>${QR_UCET_ZOBRAZENI}</strong>, částka <strong>${Number(castka).toLocaleString('cs-CZ')} Kč</strong>.</p>` +
      (qrDataUrl ? `<p><img src="${qrDataUrl}" alt="QR kód k platbě" width="200" height="200" style="display:block;margin:10px 0"></p>` : '') +
      zaveti;
  }

  const telo = `<h2>Dobrý den,</h2>
    <p>Vaši žádost o dárkový poukaz ${popisPredmetu}${poukaz.pro_koho ? ' pro ' + poukaz.pro_koho : ''} jsem přijala.</p>
    ${vyzvednutiRadek}
    ${platebniRadek}
    <p style="font-size:0.85rem;color:#777">Alena Hasalová · Masáže Alesa · Včelín 1211, 768 24 Hulín · IČO: 03237885</p>
    <p>S pozdravem,<br><strong>Alena Hasalová</strong><br>Masáže Alesa</p>`;
  odeslatEmail(poukaz.kupujici_email, 'Vaše žádost o dárkový poukaz byla přijata – Masáže Alesa', emailSablona(telo)).catch(() => {});
}

// ── LOGIN (admin) ──
app.post('/api/login', (req, res) => {
  const { heslo } = req.body || {};
  if (ADMIN_HESLO && heslo === ADMIN_HESLO) {
    rateLimitResetPoUspechu();
    return res.json({ ok: true });
  }
  if (rateLimitJeBlokovano()) {
    return res.status(429).json({ ok: false });
  }
  rateLimitZaznamenatNeuspech();
  res.status(401).json({ ok: false });
});

// ══════════════ VEŘEJNÉ ENDPOINTY ══════════════

// Ceník pro zobrazení na webu (seřazeno podle skupiny a varianty)
// Jen aktivni=true — skryté (starý ceník u už založených rezervací) se na web nepropisují.
app.get('/api/cenik', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM cenik WHERE aktivni = true ORDER BY poradi_skupiny, poradi_varianty');
    res.json(rows);
  } catch (e) { console.error('GET /api/cenik selhalo:', e); res.status(500).json({ chyba: 'Interní chyba serveru.' }); }
});

// Varianty poukazů (částka + platnost) — stejný zdroj dat jako v adminu, ať web nemá vlastní napevno psané hodnoty
app.get('/api/poukazy/typy', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT id, hodnota, platnost_mesicu FROM poukazy_typy ORDER BY poradi');
    res.json(rows);
  } catch (e) { console.error('GET /api/poukazy/typy selhalo:', e); res.status(500).json({ chyba: 'Interní chyba serveru.' }); }
});

// Obrázek pozadí poukazu pro ukázku na webu — stejný zdroj (nastaveni.poukaz_obrazek_<klic>),
// jaký si majitelka nahrává v adminu (viz nahratObrazekPoukazu v admin.html). Veřejné GET,
// ale jen pro dva pevné klíče, aby šlo číst jedině tuto jednu neutrální hodnotu z nastaveni.
app.get('/api/poukazy/obrazek/:klic', async (req, res) => {
  if (!['klasicky', 'vanocni'].includes(req.params.klic)) return res.status(404).json({ chyba: 'Neznámá šablona.' });
  try {
    const { rows: [n] } = await db.query("SELECT hodnota FROM nastaveni WHERE klic = $1", ['poukaz_obrazek_' + req.params.klic]);
    res.json({ obrazek: n ? n.hodnota : null });
  } catch (e) { console.error('GET /api/poukazy/obrazek selhalo:', e); res.status(500).json({ chyba: 'Interní chyba serveru.' }); }
});

// Pozice popisků (Pro/Hodnota/Platnost/okraje) pro ukázku na webu — stejný zdroj
// (nastaveni.poukaz_pozice_<klic>), jaký si majitelka upravuje v adminu (panel
// "Upravit pozice textu", viz ulozitPoziceTextu v admin.html), ať se web nikdy
// nerozejde s tím, co je vidět v adminu. Stejné veřejné/whitelistované pravidlo
// jako u /api/poukazy/obrazek/:klic výš.
app.get('/api/poukazy/pozice/:klic', async (req, res) => {
  if (!['klasicky', 'vanocni'].includes(req.params.klic)) return res.status(404).json({ chyba: 'Neznámá šablona.' });
  try {
    const { rows: [n] } = await db.query("SELECT hodnota FROM nastaveni WHERE klic = $1", ['poukaz_pozice_' + req.params.klic]);
    res.json({ pozice: n && n.hodnota ? JSON.parse(n.hodnota) : null });
  } catch (e) { console.error('GET /api/poukazy/pozice selhalo:', e); res.status(500).json({ chyba: 'Interní chyba serveru.' }); }
});

// Zjistí skutečnou otevírací dobu pro konkrétní datum: buď normální týdenní
// pracovní dobu, nebo — pokud na ten den existuje "výjimka provozu" s vlastní
// otevírací dobou — tu (ať jde nastavit třeba jeden den v měsíci s delší
// otevírací dobou). Výjimka bez vlastní otevírací doby = celý den zavřeno
// (dovolená/svátek, dosavadní chování). Vrací null, když je ten den zavřeno.
async function ziskatEfektivniOtevrenoDobu(datum) {
  const { rows: [vyjimka] } = await db.query(
    'SELECT * FROM provozni_vyjimky WHERE $1 BETWEEN datum_od AND datum_do LIMIT 1', [datum]
  );
  if (vyjimka) {
    if (!vyjimka.otevreno_od || !vyjimka.otevreno_do) return null;
    return { otevreno_od: vyjimka.otevreno_od, otevreno_do: vyjimka.otevreno_do, pauza_od: null, pauza_do: null };
  }
  const denVTydnu = new Date(datum + 'T12:00:00').getDay();
  const { rows: [pd] } = await db.query('SELECT * FROM pracovni_doba WHERE den_v_tydnu = $1', [denVTydnu]);
  if (!pd || !pd.aktivni) return null;
  return { otevreno_od: pd.otevreno_od, otevreno_do: pd.otevreno_do, pauza_od: pd.pauza_od, pauza_do: pd.pauza_do };
}

// Spočte pro daný den seznam kandidátních časů (po 15 min) s příznakem volno/obsazeno,
// bez jakýchkoliv osobních údajů — jen čas.
async function spocitatTerminyDne(datum, delka) {
  const rezervaceOd = await ziskatRezervaceOd();
  if (rezervaceOd && datum < rezervaceOd) return [];
  const dnesIso = new Date().toISOString().slice(0, 10);
  if (datum < dnesIso) return [];
  const oteviraciDoba = await ziskatEfektivniOtevrenoDobu(datum);
  if (!oteviraciDoba) return [];
  const bufferMin = await ziskatBufferMinut();
  const { rows: existujici } = await db.query(
    "SELECT cas_od, cas_do FROM rezervace WHERE datum = $1 AND stav <> 'zrusena'", [datum]
  );
  // Obsazené intervaly rozšířené o mezeru na obě strany
  const obsazeno = existujici.map(r => ({
    od: casNaMinuty(r.cas_od) - bufferMin,
    do: casNaMinuty(r.cas_do) + bufferMin
  }));
  const otevrenoOd = casNaMinuty(oteviraciDoba.otevreno_od);
  const otevrenoDo = casNaMinuty(oteviraciDoba.otevreno_do);
  const pauzaOd = oteviraciDoba.pauza_od ? casNaMinuty(oteviraciDoba.pauza_od) : null;
  const pauzaDo = oteviraciDoba.pauza_do ? casNaMinuty(oteviraciDoba.pauza_do) : null;
  const KROK = 15; // kandidátní časy po 15 minutách
  const terminy = [];
  // Kandidátní časy jedou až do skutečné zavírací doby (ne jen do posledního
  // startu, kam se vybraná masáž ještě celá vejde) — ať kalendář nevypadá
  // jako zavřený už dřív, jen protože se tam nevejde právě tahle délka.
  // Termín, kam by se masáž nevešla, je pořád volno:false (nejde vybrat),
  // jen se to na weby nezobrazí jako "mimo otevírací dobu", ale jako obsazeno.
  for (let start = otevrenoOd; start < otevrenoDo; start += KROK) {
    const konec = start + delka;
    const nevejdeSeDoZavirani = konec > otevrenoDo;
    const koliduje = obsazeno.some(o => start < o.do && konec > o.od);
    const vPauze = pauzaOd !== null && pauzaDo !== null && start < pauzaDo && konec > pauzaOd;
    terminy.push({ cas: minutyNaCas(start), volno: !nevejdeSeDoZavirani && !koliduje && !vPauze });
  }
  return terminy;
}

// Volné termíny pro konkrétní datum a položku ceníku (počítá se dynamicky)
app.get('/api/rezervace/volne-terminy', async (req, res) => {
  const { datum, cenik_id } = req.query;
  if (!datum || !cenik_id) return res.status(400).json({ chyba: 'Zadejte datum a masáž.' });
  const cenikIdCislo = Number(cenik_id);
  if (!Number.isInteger(cenikIdCislo) || cenikIdCislo <= 0) {
    return res.status(400).json({ chyba: 'Neplatné ID masáže.' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datum) || Number.isNaN(new Date(datum + 'T12:00:00').getTime())) {
    return res.status(400).json({ chyba: 'Neplatné datum.' });
  }
  try {
    const { rows: [polozkaCeniku] } = await db.query('SELECT * FROM cenik WHERE id = $1', [cenikIdCislo]);
    if (!polozkaCeniku) return res.status(404).json({ chyba: 'Tato masáž nebyla v ceníku nalezena.' });
    if (!polozkaCeniku.rezervovatelna || !polozkaCeniku.aktivni) return res.status(400).json({ chyba: 'Na tuto položku nelze rezervovat online.' });

    res.json(await spocitatTerminyDne(datum, polozkaCeniku.delka_min));
  } catch (e) { console.error('GET /api/rezervace/volne-terminy selhalo:', e); res.status(500).json({ chyba: 'Interní chyba serveru.' }); }
});

// Celý týden (7 dní od zadaného data) najednou, pro kalendářové zobrazení rezervace na webu
app.get('/api/rezervace/kalendar', async (req, res) => {
  const { zacatek, cenik_id } = req.query;
  if (!zacatek || !cenik_id) return res.status(400).json({ chyba: 'Zadejte datum a masáž.' });
  const cenikIdCislo = Number(cenik_id);
  if (!Number.isInteger(cenikIdCislo) || cenikIdCislo <= 0) {
    return res.status(400).json({ chyba: 'Neplatné ID masáže.' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(zacatek) || Number.isNaN(new Date(zacatek + 'T12:00:00').getTime())) {
    return res.status(400).json({ chyba: 'Neplatné datum.' });
  }
  try {
    const { rows: [polozkaCeniku] } = await db.query('SELECT * FROM cenik WHERE id = $1', [cenikIdCislo]);
    if (!polozkaCeniku) return res.status(404).json({ chyba: 'Tato masáž nebyla v ceníku nalezena.' });
    if (!polozkaCeniku.rezervovatelna || !polozkaCeniku.aktivni) return res.status(400).json({ chyba: 'Na tuto položku nelze rezervovat online.' });

    const dny = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(zacatek + 'T12:00:00');
      d.setDate(d.getDate() + i);
      const datum = d.toISOString().slice(0, 10);
      const terminy = await spocitatTerminyDne(datum, polozkaCeniku.delka_min);
      dny.push({ datum, terminy });
    }
    res.json(dny);
  } catch (e) { console.error('GET /api/rezervace/kalendar selhalo:', e); res.status(500).json({ chyba: 'Interní chyba serveru.' }); }
});

// Vytvoření rezervace klientkou
app.post('/api/rezervace', async (req, res) => {
  const { datum, cas_od, jmeno, telefon, email, cenik_id, poznamka, poukaz_kod, alergie, preference, souhlas_gdpr, souhlas_podminky, souhlas_newsletter, promo_kod } = req.body || {};
  if (!datum || !cas_od || !jmeno || !telefon || !email || !cenik_id) {
    return res.status(400).json({ chyba: 'Vyplňte prosím jméno, telefon, e-mail, masáž, datum a čas.' });
  }
  if (!email.includes('@')) {
    return res.status(400).json({ chyba: 'Zadejte prosím platný e-mail.' });
  }
  // Minimální délka po normalizaci (ne regex formátu) — 9 číslic odpovídá
  // nejkratšímu legitimnímu případu (české číslo bez předvolby); zahraniční
  // čísla se zadanou předvolkou mají po normalizaci vždy víc číslic, takže
  // hranice nijak neomezuje mezinárodní formáty (viz audit 8C.1/8C.2).
  const telefonNormalizovany = normalizovatTelefon(telefon);
  if (!telefonNormalizovany || telefonNormalizovany.length < 9) {
    return res.status(400).json({ chyba: 'Zadejte prosím platné telefonní číslo.' });
  }
  if (jmeno.length > 100 || email.length > 200 || telefon.length > 30
      || (poznamka && poznamka.length > 500) || (alergie && alergie.length > 500) || (preference && preference.length > 500)) {
    return res.status(400).json({ chyba: 'Některé z vyplněných polí je příliš dlouhé.' });
  }
  if (!souhlas_gdpr) {
    return res.status(400).json({ chyba: 'Pro odeslání rezervace je potřeba souhlasit se zpracováním osobních údajů.' });
  }
  if (!souhlas_podminky) {
    return res.status(400).json({ chyba: 'Pro odeslání rezervace je potřeba seznámit se s obchodními podmínkami a souhlasit s nimi.' });
  }
  const promoKod = normalizovatPromoKod(promo_kod);
  if (promoKod && poukaz_kod && poukaz_kod.trim()) {
    return res.status(400).json({ chyba: PROMO_CHYBY.S_POUKAZEM });
  }
  // Celý blok (kontrola kolize + zápis) běží v jedné transakci uzamčené na dané datum,
  // aby se dvě rezervace odeslané prakticky současně nemohly obě protlačit na stejný
  // (nebo těsně sousedící) termín — bez zámku by obě mohly projít kontrolou dřív, než
  // se stihne zapsat ta první (tzv. race condition).
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [datum]);

    const { rows: [polozkaCeniku] } = await client.query('SELECT * FROM cenik WHERE id = $1', [cenik_id]);
    if (!polozkaCeniku) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Tato masáž nebyla v ceníku nalezena.' }); }
    if (!polozkaCeniku.rezervovatelna || !polozkaCeniku.aktivni) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Na tuto položku nelze rezervovat online.' }); }

    const rezervaceOd = await ziskatRezervaceOd();
    if (rezervaceOd && datum < rezervaceOd) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: `Online rezervace spouštíme až od ${formatDatumCz(rezervaceOd)}, vyberte prosím pozdější datum.` });
    }

    const dnesIso = new Date().toISOString().slice(0, 10);
    if (datum < dnesIso) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Rezervovat lze pouze na dnešek nebo pozdější datum.' });
    }

    const oteviraciDoba = await ziskatEfektivniOtevrenoDobu(datum);
    if (!oteviraciDoba) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'V tento den bohužel nerezervujeme (dovolená/svátek/zavřeno), vyberte prosím jiné datum.' }); }

    const zacatek = casNaMinuty(cas_od);
    const konec = zacatek + polozkaCeniku.delka_min;
    const cas_do = minutyNaCas(konec);
    const nazevMasaze = polozkaCeniku.skupina + ' – ' + polozkaCeniku.varianta;

    const otevrenoOd = casNaMinuty(oteviraciDoba.otevreno_od);
    const otevrenoDo = casNaMinuty(oteviraciDoba.otevreno_do);
    if (zacatek < otevrenoOd || konec > otevrenoDo) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Tento čas je mimo otevírací dobu, vyberte prosím jiný.' });
    }
    if (oteviraciDoba.pauza_od && oteviraciDoba.pauza_do) {
      const pauzaOd = casNaMinuty(oteviraciDoba.pauza_od), pauzaDo = casNaMinuty(oteviraciDoba.pauza_do);
      if (zacatek < pauzaDo && konec > pauzaOd) {
        await client.query('ROLLBACK');
        return res.status(400).json({ chyba: 'Tento čas spadá do polední pauzy, vyberte prosím jiný.' });
      }
    }

    // Znovu ověřit kolizi (ochrana proti dvěma klientkám, co kliknou zároveň) — teď už pod zámkem výše
    const bufferMin = await ziskatBufferMinut();
    const { rows: existujici } = await client.query(
      "SELECT cas_od, cas_do FROM rezervace WHERE datum = $1 AND stav <> 'zrusena'", [datum]
    );
    const koliduje = existujici.some(r => {
      const oOd = casNaMinuty(r.cas_od) - bufferMin, oDo = casNaMinuty(r.cas_do) + bufferMin;
      return zacatek < oDo && konec > oOd;
    });
    if (koliduje) { await client.query('ROLLBACK'); return res.status(409).json({ chyba: 'Tento termín je již obsazený (nebo příliš blízko jiné rezervaci), vyberte prosím jiný.' }); }

    // Ověření poukazu je tu jen informativní (skutečné uplatnění/odečtení zůstatku
    // dělá Alena ručně při platbě v salonu přes POST /api/admin/poukazy/:id/uplatnit,
    // který to dělá bezpečně/atomicky) — ale ověřuje se pořádně, ať poznámka u
    // rezervace neříká "ověřen", když je poukaz ve skutečnosti nepoužitelný.
    let poukazPoznamka = '';
    if (poukaz_kod && poukaz_kod.trim()) {
      const { rows: [poukaz] } = await client.query(
        'SELECT * FROM poukazy WHERE kod = $1', [poukaz_kod.trim()]
      );
      if (!poukaz) {
        poukazPoznamka = ` Pozor: zadaný poukaz "${poukaz_kod.trim()}" nebyl nalezen — ověřit ručně.`;
      } else if (poukaz.stav === 'zruseny') {
        poukazPoznamka = ` Pozor: poukaz ${poukaz.kod} je zrušený.`;
      } else if (poukaz.stav === 'pouzity' || Number(poukaz.zustatek) <= 0) {
        poukazPoznamka = ` Pozor: poukaz ${poukaz.kod} je už plně vyčerpaný.`;
      } else if (poukaz.platnost_do < datum) {
        poukazPoznamka = ` Pozor: poukaz ${poukaz.kod} bude mít v den masáže (${formatDatumCz(datum)}) už prošlou platnost (platí do ${formatDatumCz(poukaz.platnost_do)}).`;
      } else if (poukaz.konkretni_masaz && poukaz.konkretni_masaz !== nazevMasaze) {
        poukazPoznamka = ` Pozor: poukaz ${poukaz.kod} platí jen na "${poukaz.konkretni_masaz}", ne na vybranou masáž — ověřit ručně.`;
      } else {
        poukazPoznamka = ` Poukaz ${poukaz.kod} ověřen (zůstatek ${poukaz.zustatek} Kč, platí do ${formatDatumCz(poukaz.platnost_do)}).`;
      }
    }

    // Klientka (Fáze 6D) — najde/založí se podle normalizovaného telefonu VE
    // STEJNÉ transakci jako rezervace, takže buď se zapíše obojí, nebo nic.
    // "zakaznici" (starší tabulka) se od téhle fáze už dál nezapisuje — nový
    // zdroj pravdy pro alergie/preference je "klientky" (viz Fáze 6C/6D).
    // Akce „Stromeček“ — slevový kód se ověří a zapíše VE STEJNÉ transakci
    // (neplatný kód = nic se neuloží, klientka dostane hlášku a může to opravit)
    let promo = null;
    if (promoKod) {
      promo = await uplatnitPromoKod(client, { kod: promoKod, typ: 'rezervace', cena: polozkaCeniku.cena });
      if (!promo.ok) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: PROMO_CHYBY[promo.chyba] || PROMO_CHYBY.NEPLATNY, promoChyba: promo.chyba }); }
    }
    const slevaKc = promo ? promo.sleva : 0;

    const klientkaId = await najitNeboVytvoritKlientku(client, { jmeno, telefon, email, alergie, preference });

    const celaPoznamka = ((poznamka || '') + poukazPoznamka).trim() || null;
    const { rows: [rezervace] } = await client.query(
      `INSERT INTO rezervace (cenik_id, datum, cas_od, cas_do, jmeno, telefon, email, masaz, poznamka, poukaz_kod, stav, cena, klientka_id, sleva_kc, promo_kod)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'cekajici',$11,$12,$13,$14) RETURNING *`,
      [cenik_id, datum, cas_od, cas_do, jmeno, telefon, email || null, nazevMasaze, celaPoznamka, poukaz_kod || null, polozkaCeniku.cena - slevaKc, klientkaId, slevaKc, slevaKc ? promo.kod : null]
    );
    if (promo && promo.vyuzitiId) {
      await client.query('UPDATE promo_poukaz_vyuziti SET objednavka_id = $1 WHERE id = $2', [rezervace.id, promo.vyuzitiId]);
    }

    await client.query('COMMIT');

    synchronizovatKalendar(db, rezervace).catch(() => {});

    if (souhlas_newsletter && email) {
      const token = crypto.randomBytes(20).toString('hex');
      db.query(
        `INSERT INTO newsletter_odberatele (email, jmeno, odhlasovaci_token)
         VALUES ($1, $2, $3)
         ON CONFLICT (email) DO UPDATE SET aktivni = true, odhlaseno_kdy = NULL, jmeno = COALESCE($2, newsletter_odberatele.jmeno)`,
        [email.trim().toLowerCase(), jmeno || null, token]
      ).catch(e => console.error('Newsletter upsert po rezervaci selhal:', e.message));
    }

    if (email) {
      const podminkyPdf = nacistObchodniPodminkyPdf();
      // Čl. 4 obchodních podmínek — odkaz na online odstoupení od smlouvy
      // musí být v e-mailu vždy, bez ohledu na to, jak si admin v adminu
      // přizpůsobila text šablony "prijata" (viz vykreslitEmail výš).
      const odstoupeniUrl = 'https://www.masazealesa.cz/odstoupeni-od-smlouvy.html'
        + '?rezervace_id=' + encodeURIComponent(rezervace.id)
        + '&popis=' + encodeURIComponent('Rezervace masáže (' + nazevMasaze + ') dne ' + formatDatumCz(datum) + ' ' + cas_od)
        + '&datum=' + encodeURIComponent(new Date().toISOString().slice(0, 10))
        + '&jmeno=' + encodeURIComponent(jmeno)
        + (telefon ? '&telefon=' + encodeURIComponent(telefon) : '')
        + '&email=' + encodeURIComponent(email);
      const odstoupeniHtml = `<p style="font-size:0.85rem;color:#8c837b">Máte podle zákona právo od této rezervace do 14 dnů odstoupit — více v <a href="https://www.masazealesa.cz/obchodni-podminky.html">obchodních podmínkách</a> (viz příloha), odstoupit můžete i přímo online: <a href="${odstoupeniUrl}">Odstoupit od smlouvy</a>.</p>`;
      vykreslitEmail('prijata', { jmeno, masaz: nazevMasaze, datum: formatDatumCz(datum), cas: cas_od + '–' + cas_do }, odstoupeniHtml)
        .then(({ predmet, html }) => odeslatEmail(email, predmet, html, podminkyPdf ? [{ filename: 'obchodni-podminky.pdf', content: podminkyPdf }] : null))
        .then(uspech => {
          if (!uspech) console.error('Potvrzovací e-mail k rezervaci ' + rezervace.id + ' se nepodařilo odeslat.');
        });
    }

    // Upozornění majitelce na novou rezervaci z webu — nezávislé na potvrzovacím
    // e-mailu zákaznici výš, posílá se vždy (i bez vyplněného e-mailu zákaznice).
    odeslatEmail(EMAIL_MAJITELKY, 'Nová rezervace – ' + jmeno, emailSablona(`
      <h2>Nová rezervace z webu</h2>
      <table class="rez-detail" width="100%" cellpadding="0" cellspacing="0">
        <tr><td>
          <strong>Jméno:</strong> ${jmeno}<br>
          <strong>Telefon:</strong> ${telefon}<br>
          <strong>E-mail:</strong> ${email || '—'}<br>
          <strong>Masáž:</strong> ${nazevMasaze}<br>
          <strong>Datum:</strong> ${formatDatumCz(datum)}<br>
          <strong>Čas:</strong> ${cas_od}–${cas_do}
          ${slevaKc ? '<br><strong>Sleva ' + promo.kod + ':</strong> −' + slevaKc + ' Kč (cena ' + (polozkaCeniku.cena - slevaKc) + ' Kč)' : ''}
          ${celaPoznamka ? '<br><strong>Poznámka:</strong> ' + celaPoznamka : ''}
        </td></tr>
      </table>
    `)).then(uspech => {
      if (!uspech) console.error('Upozornění majitelce na rezervaci ' + rezervace.id + ' se nepodařilo odeslat.');
    });

    res.json({ ok: true, rezervace });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('POST /api/rezervace selhalo:', e);
    res.status(500).json({ chyba: 'Interní chyba serveru.' });
  } finally {
    client.release();
  }
});

// Žádost o dárkový poukaz z webového formuláře
app.post('/api/poukazy/zadost', async (req, res) => {
  const { hodnota, poukaz_typ_id, kupujici_jmeno, kupujici_email, kupujici_telefon, pro_koho, vzkaz, konkretni_masaz, zpusob_platby, promo_kod, sablona, vyzvednuti_termin, zpusob_doruceni } = req.body || {};
  // Vánoční režim prodeje — 'pozastaveno' nové žádosti vůbec nepřijímá;
  // 'elektronicky' vynucuje e-mailové doručení bez osobního vyzvednutí (viz
  // ziskatEfektivniPoukazyRezim výš), bez ohledu na to, co pošle klient.
  const poukazyRezim = await ziskatEfektivniPoukazyRezim();
  if (poukazyRezim === 'pozastaveno') {
    return res.status(400).json({ chyba: 'Prodej dárkových poukazů je dočasně pozastaven.' });
  }
  // Vzhled poukazu — jen tyto dvě hodnoty existují (viz nastaveni.poukaz_obrazek_<klic>
  // v adminu); cokoli jiné/chybějící tiše spadne na bezpečný výchozí 'klasicky'.
  const sablonaKUlozeni = ['klasicky', 'vanocni'].includes(sablona) ? sablona : 'klasicky';
  // Doručení poukazu — osobní vyzvednutí (výchozí) nebo zaslání na e-mail jako
  // PDF. Cokoli jiné/chybějící tiše spadne na bezpečný výchozí 'osobne'. V
  // elektronickém režimu je e-mailové doručení jediná možnost.
  const doruceniKUlozeni = poukazyRezim === 'elektronicky' ? 'email' : (zpusob_doruceni === 'email' ? 'email' : 'osobne');
  // Termín vyzvednutí je čistě informativní přání zákaznice (nerezervuje žádný
  // reálný časový slot v rezervačním systému) — nepovinné, jen formální
  // kontrola platného data. Den v týdnu je libovolný, vyzvedávání probíhá
  // každý den od 17:00 do 19:00 (viz index.html) — to je jen hodinové okno
  // mimo tenhle systém, žádný den v týdnu se tu proto nekontroluje. V
  // elektronickém režimu se osobní vyzvednutí vůbec nenabízí, termín se
  // proto ignoruje, i kdyby ho klient (starý formulář v cache) přece jen poslal.
  let vyzvednutiKUlozeni = null;
  if (vyzvednuti_termin && poukazyRezim !== 'elektronicky') {
    const datumVyzvednuti = new Date(vyzvednuti_termin);
    if (Number.isNaN(datumVyzvednuti.getTime())) {
      return res.status(400).json({ chyba: 'Zadejte prosím platné datum vyzvednutí, nebo pole nechte prázdné.' });
    }
    vyzvednutiKUlozeni = vyzvednuti_termin;
  }
  if (hodnota === undefined || hodnota === null || hodnota === '' || !kupujici_jmeno || !kupujici_email || !kupujici_telefon || !kupujici_telefon.trim()) {
    return res.status(400).json({ chyba: 'Vyplňte prosím hodnotu poukazu, jméno, e-mail a telefon.' });
  }
  // hodnota zadosti se při schválení stává i skutečným zůstatkem reálného
  // poukazu (viz PATCH .../zadosti/:id/stav) — finite/kladné/omezené číslo
  // je tu přímá ochrana finanční integrity, ne jen vstupní hygiena (8E.1/8E.2).
  let hodnotaCislo = Number(hodnota);
  // Platnost poukazu se má řídit vybranou variantou (poukazy_typy), ne napevno
  // danými 12 měsíci — proto se tu podle poukaz_typ_id dohledá a uloží jako
  // snímek (platnost_mesicu), stejně jako "hodnota" je snímek, ne živý odkaz.
  // Pokud je typ_id zadané, hodnota z něj má přednost před tím, co poslal klient
  // (ochrana proti neshodě hodnota/varianta).
  let platnostMesicu = null;
  if (poukaz_typ_id !== undefined && poukaz_typ_id !== null && poukaz_typ_id !== '') {
    const { rows: [typ] } = await db.query('SELECT hodnota, platnost_mesicu FROM poukazy_typy WHERE id = $1', [poukaz_typ_id]);
    if (!typ) return res.status(404).json({ chyba: 'Tato varianta poukazu nebyla nalezena.' });
    hodnotaCislo = Number(typ.hodnota);
    platnostMesicu = typ.platnost_mesicu;
  }
  if (!Number.isFinite(hodnotaCislo) || hodnotaCislo <= 0 || hodnotaCislo > 10000) {
    return res.status(400).json({ chyba: 'Zadejte prosím platnou hodnotu poukazu.' });
  }
  if (!kupujici_email.includes('@')) {
    return res.status(400).json({ chyba: 'Zadejte prosím platný e-mail.' });
  }
  // Telefon je povinný (viz kontrola výš) — stejná normalizace/kontrola formátu
  // jako u POST /api/rezervace.
  {
    const telefonNormalizovany = normalizovatTelefon(kupujici_telefon);
    if (!telefonNormalizovany || telefonNormalizovany.length < 9) {
      return res.status(400).json({ chyba: 'Zadejte prosím platné telefonní číslo.' });
    }
  }
  if (
    kupujici_jmeno.length > 100 ||
    kupujici_email.length > 200 ||
    (kupujici_telefon && kupujici_telefon.length > 30) ||
    (pro_koho && pro_koho.length > 500) ||
    (vzkaz && vzkaz.length > 500) ||
    (konkretni_masaz && konkretni_masaz.length > 500)
  ) {
    return res.status(400).json({ chyba: 'Některé z vyplněných polí je příliš dlouhé.' });
  }
  if (!['qr', 'prevodem', 'pri_prevzeti'].includes(zpusob_platby)) {
    return res.status(400).json({ chyba: 'Vyberte prosím způsob platby.' });
  }
  // Doručení e-mailem nemá žádnou událost "vyzvednutí", u které by šlo
  // zaplatit osobně — platba musí být na dálku.
  if (doruceniKUlozeni === 'email' && zpusob_platby === 'pri_prevzeti') {
    return res.status(400).json({ chyba: 'Při zaslání poukazu na e-mail je potřeba zaplatit na dálku (QR kódem nebo převodem).' });
  }
  // Akce „Stromeček“ — žádost i záznam o využití slevy v jedné transakci
  const promoKod = normalizovatPromoKod(promo_kod);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    let promo = null;
    if (promoKod) {
      promo = await uplatnitPromoKod(client, { kod: promoKod, typ: 'poukaz', cena: hodnotaCislo });
      if (!promo.ok) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: PROMO_CHYBY[promo.chyba] || PROMO_CHYBY.NEPLATNY, promoChyba: promo.chyba }); }
    }
    const slevaKc = promo ? promo.sleva : 0;
    const { rows: [zadost] } = await client.query(
      `INSERT INTO poukazy_zadosti (hodnota, kupujici_jmeno, kupujici_email, kupujici_telefon, pro_koho, vzkaz, konkretni_masaz, zpusob_platby, platnost_mesicu, stav, sleva_kc, promo_kod, sablona, vyzvednuti_termin, zpusob_doruceni)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'nova',$10,$11,$12,$13,$14) RETURNING *`,
      [hodnotaCislo, kupujici_jmeno, kupujici_email, kupujici_telefon || null, pro_koho || null, vzkaz || null, konkretni_masaz || null, zpusob_platby, platnostMesicu, slevaKc, slevaKc ? promo.kod : null, sablonaKUlozeni, vyzvednutiKUlozeni, doruceniKUlozeni]
    );
    if (promo && promo.vyuzitiId) {
      await client.query('UPDATE promo_poukaz_vyuziti SET objednavka_id = $1 WHERE id = $2', [zadost.id, promo.vyuzitiId]);
    }
    await client.query('COMMIT');
    res.json({ ok: true, zadost });

    // Upozornění majitelce na novou žádost o poukaz z webu.
    odeslatEmail(EMAIL_MAJITELKY, 'Nová poptávka poukazu – ' + kupujici_jmeno, emailSablona(`
      <h2>Nová poptávka dárkového poukazu z webu (nezávazná)</h2>
      <table class="rez-detail" width="100%" cellpadding="0" cellspacing="0">
        <tr><td>
          <strong>Jméno:</strong> ${kupujici_jmeno}<br>
          <strong>E-mail:</strong> ${kupujici_email}<br>
          <strong>Telefon:</strong> ${kupujici_telefon || '—'}<br>
          ${konkretni_masaz ? '<strong>Konkrétní masáž:</strong> ' + konkretni_masaz + '<br>' : '<strong>Hodnota:</strong> ' + hodnotaCislo + ' Kč (platnost ' + (platnostMesicu || 12) + ' měsíců)<br>'}
          <strong>Pro koho:</strong> ${pro_koho || '—'}<br>
          <strong>Vzkaz:</strong> ${vzkaz || '—'}<br>
          <strong>Vzhled poukazu:</strong> ${sablonaKUlozeni === 'vanocni' ? 'Vánoční' : 'Klasický'}<br>
          <strong>Termín vyzvednutí:</strong> ${vyzvednutiKUlozeni ? new Date(vyzvednutiKUlozeni).toLocaleDateString('cs-CZ') : '—'}<br>
          <strong>Způsob platby:</strong> ${zpusob_platby}
          ${zadost.sleva_kc > 0 ? '<br><strong>Sleva ' + zadost.promo_kod + ':</strong> −' + zadost.sleva_kc + ' Kč — k úhradě ' + (hodnotaCislo - zadost.sleva_kc) + ' Kč' : ''}
        </td></tr>
      </table>
      <p>Vyřiď v administraci v záložce Dárkové poukazy → Žádosti o poukaz z webu.</p>
    `)).then(uspech => {
      if (!uspech) console.error('Upozornění majitelce na žádost o poukaz ' + zadost.id + ' se nepodařilo odeslat.');
    });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('POST /api/poukazy/zadost selhalo:', e);
    if (!res.headersSent) res.status(500).json({ chyba: 'Interní chyba serveru.' });
  } finally {
    client.release();
  }
});

// Online odstoupení od smlouvy uzavřené na dálku (čl. 4 obchodních podmínek,
// povinnost zpřístupnit i online kanál od 1. 1. 2027 u smluv, kde má
// spotřebitel právo odstoupit). Jen zaznamená oznámení a upozorní majitelku
// e-mailem — samotné zrušení rezervace / případné vrácení platby zůstává
// ruční krok v administraci (viz GET/PATCH/DELETE .../admin/odstoupeni
// níže), stejně jako u poukazy_zadosti. Spotřebiteli se navíc potvrdí
// přijetí oznámení e-mailem, pokud ho uvedl.
app.post('/api/odstoupeni', async (req, res) => {
  const { popis_sluzby, datum_uzavreni_smlouvy, jmeno, email, telefon, adresa, poznamka, rezervace_id } = req.body || {};
  if (!popis_sluzby || !popis_sluzby.trim() || !jmeno || !jmeno.trim()) {
    return res.status(400).json({ chyba: 'Vyplňte prosím, čeho se odstoupení týká, a jméno.' });
  }
  if ((!email || !email.trim()) && (!telefon || !telefon.trim())) {
    return res.status(400).json({ chyba: 'Uveďte prosím alespoň e-mail nebo telefon, ať se vám můžeme ozvat.' });
  }
  if (email && !email.includes('@')) return res.status(400).json({ chyba: 'Zadejte prosím platný e-mail.' });
  if (
    popis_sluzby.length > 500 || jmeno.length > 100 || (email && email.length > 200) ||
    (telefon && telefon.length > 30) || (adresa && adresa.length > 500) || (poznamka && poznamka.length > 1000)
  ) {
    return res.status(400).json({ chyba: 'Některé z vyplněných polí je příliš dlouhé.' });
  }
  let datumUzavreniKUlozeni = null;
  if (datum_uzavreni_smlouvy) {
    const d = new Date(datum_uzavreni_smlouvy);
    if (Number.isNaN(d.getTime())) return res.status(400).json({ chyba: 'Zadejte prosím platné datum uzavření smlouvy, nebo pole nechte prázdné.' });
    datumUzavreniKUlozeni = datum_uzavreni_smlouvy;
  }
  let rezervaceIdKUlozeni = null;
  if (rezervace_id !== undefined && rezervace_id !== null && rezervace_id !== '') {
    const rid = Number(rezervace_id);
    if (!Number.isInteger(rid)) return res.status(400).json({ chyba: 'Neplatné ID rezervace.' });
    rezervaceIdKUlozeni = rid;
  }

  try {
    const { rows: [zadost] } = await db.query(
      `INSERT INTO odstoupeni_zadosti (popis_sluzby, datum_uzavreni_smlouvy, jmeno, email, telefon, adresa, poznamka, rezervace_id, stav)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'nova') RETURNING *`,
      [popis_sluzby.trim(), datumUzavreniKUlozeni, jmeno.trim(), email || null, telefon || null, adresa || null, poznamka || null, rezervaceIdKUlozeni]
    );
    res.json({ ok: true, zadost });

    odeslatEmail(EMAIL_MAJITELKY, 'Odstoupení od smlouvy – ' + jmeno, emailSablona(`
      <h2>Online oznámení o odstoupení od smlouvy</h2>
      <table class="rez-detail" width="100%" cellpadding="0" cellspacing="0">
        <tr><td>
          <strong>Týká se:</strong> ${popis_sluzby}<br>
          <strong>Datum uzavření smlouvy:</strong> ${datumUzavreniKUlozeni ? formatDatumCz(datumUzavreniKUlozeni) : '—'}<br>
          <strong>Jméno:</strong> ${jmeno}<br>
          <strong>E-mail:</strong> ${email || '—'}<br>
          <strong>Telefon:</strong> ${telefon || '—'}<br>
          <strong>Adresa:</strong> ${adresa || '—'}<br>
          <strong>Poznámka:</strong> ${poznamka || '—'}
        </td></tr>
      </table>
      <p>Vyřiď v administraci v záložce Rezervace → Odstoupení od smlouvy.</p>
    `)).then(uspech => {
      if (!uspech) console.error('Upozornění majitelce na odstoupení od smlouvy ' + zadost.id + ' se nepodařilo odeslat.');
    });

    if (email) {
      odeslatEmail(email, 'Potvrzení přijetí oznámení o odstoupení od smlouvy – Masáže Alesa', emailSablona(`
        <h2>Dobrý den,</h2>
        <p>potvrzuji přijetí vašeho oznámení o odstoupení od smlouvy (${popis_sluzby}). Brzy se vám ozvu s dalším postupem, případně vrácením platby.</p>
        <p style="font-size:0.85rem;color:#777">Alena Hasalová · Masáže Alesa · Včelín 1211, 768 24 Hulín · IČO: 03237885</p>
        <p>S pozdravem,<br><strong>Alena Hasalová</strong><br>Masáže Alesa</p>
      `)).catch(() => {});
    }
  } catch (e) {
    console.error('POST /api/odstoupeni selhalo:', e);
    if (!res.headersSent) res.status(500).json({ chyba: 'Interní chyba serveru.' });
  }
});

// Přihlášení k newsletteru z webového formuláře ("Tipy a novinky přímo do e-mailu")
app.post('/api/newsletter', async (req, res) => {
  const { email, jmeno } = req.body || {};
  if (!email || !email.includes('@')) return res.status(400).json({ chyba: 'Zadejte prosím platný e-mail.' });
  try {
    const token = crypto.randomBytes(20).toString('hex');
    await db.query(
      `INSERT INTO newsletter_odberatele (email, jmeno, odhlasovaci_token)
       VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET aktivni = true, odhlaseno_kdy = NULL, jmeno = COALESCE($2, newsletter_odberatele.jmeno)`,
      [email.trim().toLowerCase(), jmeno || null, token]
    );
    res.json({ ok: true });
  } catch (e) { console.error('POST /api/newsletter selhalo:', e); res.status(500).json({ chyba: 'Interní chyba serveru.' }); }
});

// Odhlášení z newsletteru přes odkaz v e-mailu (otevírá se přímo v prohlížeči)
app.get('/api/newsletter/odhlasit', async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).send('Chybí odhlašovací odkaz.');
  try {
    const { rowCount } = await db.query(
      'UPDATE newsletter_odberatele SET aktivni = false, odhlaseno_kdy = now() WHERE odhlasovaci_token = $1', [token]
    );
    res.send(`<html><body style="font-family:sans-serif;text-align:center;padding:60px">
      <h2>${rowCount ? 'Byli jste odhlášeni z newsletteru.' : 'Odkaz nenalezen (možná už jste odhlášeni).'}</h2>
    </body></html>`);
  } catch (e) { res.status(500).send('Chyba serveru.'); }
});

// Odhlášení z hromadných e-mailů klientkám (odkaz v každém takovém e-mailu) —
// nezávislé na newsletteru, protože jde o jiný seznam příjemců (všechny
// klientky, ne jen odběratelky newsletteru).
app.get('/api/klientky/odhlasit-marketing', async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).send('Chybí odhlašovací odkaz.');
  try {
    const { rowCount } = await db.query(
      'UPDATE klientky SET marketing_odhlasen = true WHERE marketing_odhlasovaci_token = $1', [token]
    );
    res.send(`<html><body style="font-family:sans-serif;text-align:center;padding:60px">
      <h2>${rowCount ? 'Byli jste odhlášeni z hromadných e-mailů salónu.' : 'Odkaz nenalezen (možná už jste odhlášeni).'}</h2>
    </body></html>`);
  } catch (e) { res.status(500).send('Chyba serveru.'); }
});

// ── Vánoční akce „Stromeček“ — veřejné endpointy ──
// Stav akce pro stránku stromečku a pro rezervační formulář. Kód samotný se
// vrací JEN během akce — před jejím začátkem není nikde vidět (ani ve
// zdrojovém kódu stránky stromečku, ta si ho bere odsud).
app.get('/api/promo/stav', async (req, res) => {
  const kod = normalizovatPromoKod(req.query.kod) || PROMO_VYCHOZI_KOD;
  try {
    const { rows: [a] } = await db.query(
      `SELECT k.*, (k.plati_od IS NOT NULL AND now() < k.plati_od) AS jeste_neplati, now() > k.plati_do AS vyprsel,
              (SELECT count(*)::int FROM promo_poukaz_vyuziti v WHERE v.kod = k.kod AND v.status = 'pouzito') AS pouzito
       FROM promo_kody k WHERE k.kod = $1`, [kod]
    );
    if (!a) return res.json({ stav: 'neznamy' });
    const vycerpano = a.strop !== null && a.pouzito >= a.strop;
    const stav = a.vyprsel ? 'skoncila' : a.jeste_neplati ? 'brzy' : !a.aktivni ? 'pozastaveno' : vycerpano ? 'vycerpano' : 'aktivni';
    res.json({
      stav, zacina: a.plati_od, konci: a.plati_do, sleva_kc: Number(a.sleva_kc),
      zbyva: a.strop === null ? null : Math.max(0, a.strop - a.pouzito),
      ...(stav === 'aktivni' ? { kod: a.kod } : {})
    });
  } catch (e) { console.error('GET /api/promo/stav selhalo:', e); res.status(500).json({ chyba: 'Interní chyba serveru.' }); }
});

// Veřejný stav vánočního režimu prodeje poukazů — index.html podle něj
// skrývá/upravuje formulář (viz ziskatEfektivniPoukazyRezim výš).
app.get('/api/poukazy/rezim', async (req, res) => {
  try {
    res.json({ rezim: await ziskatEfektivniPoukazyRezim() });
  } catch (e) { res.status(500).json({ chyba: 'Interní chyba serveru.' }); }
});

// Počítadlo, kolikrát se načetla stránka stromecek.html (QR kód na stromečku
// na náměstí) — volá se jednou při načtení stránky (viz stromecek.html), bez
// přihlašování. Jen vanity metrika, žádné osobní údaje se neukládají.
app.post('/api/stromecek/zobrazeni', async (req, res) => {
  try {
    await db.query('INSERT INTO stromecek_zobrazeni DEFAULT VALUES');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: 'Interní chyba serveru.' }); }
});

// Ověření kódu ve formuláři (nic neukládá) — skutečné uplatnění dělá až
// POST /api/rezervace nebo /api/poukazy/zadost v transakci se zápisem
app.post('/api/promo/overit', async (req, res) => {
  const { kod, typ, cena } = req.body || {};
  if (!normalizovatPromoKod(kod)) return res.status(400).json({ ok: false, chyba: PROMO_CHYBY.NEPLATNY });
  try {
    const vysledek = await uplatnitPromoKod(db, {
      kod, typ: typ === 'poukaz' ? 'poukaz' : 'rezervace',
      cena: Number(cena) > 0 ? Number(cena) : 1000000, jenOverit: true
    });
    if (!vysledek.ok) return res.status(400).json({ ok: false, chyba: PROMO_CHYBY[vysledek.chyba] || PROMO_CHYBY.NEPLATNY, promoChyba: vysledek.chyba });
    res.json({ ok: true, kod: vysledek.kod, sleva_kc: vysledek.sleva });
  } catch (e) { console.error('POST /api/promo/overit selhalo:', e); res.status(500).json({ ok: false, chyba: 'Interní chyba serveru.' }); }
});

// ══════════════ ADMIN ENDPOINTY (heslo v hlavičce x-admin-heslo) ══════════════
app.use('/api/admin', vyzadovatAdmina);

// Diagnostika napojení na Google kalendář (GOOGLE_CALENDAR_SA_KEY/
// GOOGLE_CALENDAR_ID) — zkouší skutečný round-trip (vytvořit testovací
// událost a hned smazat), takže ověří i právo "Make changes to events", ne
// jen že se klíč dá naparsovat. Používá se jen při zakládání/kontrole
// nastavení, ne v běžném provozu (ten chyby jen loguje, nikdy je neukazuje
// klientce ani adminovi).
app.get('/api/admin/google-kalendar/stav', async (req, res) => {
  try {
    const vysledek = await diagnostikaKalendare();
    res.json(vysledek);
  } catch (e) { res.status(500).json({ ok: false, chyba: e.message }); }
});

// Ruční přesynchronizování všech čekajících/potvrzených rezervací do Google
// kalendáře — doplní ty, co vznikly PŘED zapojením synchronizace (ta normálně
// běží jen při založení/úpravě/změně stavu), a zároveň přepíše i už
// existující události (např. po změně vzhledu/barvy v udalostZRezervace).
// Bezpečně opakovatelné — events.update/insert v synchronizovatKalendar nikdy
// nic nezdvojí, jen použije/založí google_event_id.
app.post('/api/admin/google-kalendar/dohnat-historii', async (req, res) => {
  try {
    const { rows } = await db.query(
      "SELECT * FROM rezervace WHERE stav IN ('cekajici','potvrzena') ORDER BY datum, cas_od"
    );
    let ok = 0;
    const chyby = [];
    for (const r of rows) {
      await synchronizovatKalendar(db, r);
      const { rows: [zkontrolovana] } = await db.query('SELECT google_event_id FROM rezervace WHERE id = $1', [r.id]);
      if (zkontrolovana.google_event_id) ok++;
      else chyby.push(r.id);
    }
    res.json({ ok: true, celkem: rows.length, zpracovano: ok, selhalo: chyby });
  } catch (e) { res.status(500).json({ ok: false, chyba: e.message }); }
});

// -- Přehled --
// Kolik dní dopředu se poukaz počítá jako "brzy expiruje" na dashboardu —
// konstanta stejného druhu jako jiné prahy v projektu (viz BUFFER_MINUT apod.),
// zatím bez vlastního nastavení v "nastaveni" (lze přidat později, kdyby to
// majitelka chtěla měnit bez zásahu do kódu).
const POUKAZ_BRZY_EXPIRUJE_DNI = 30;

app.get('/api/admin/prehled', async (req, res) => {
  try {
    const dnes = new Date().toISOString().slice(0, 10);
    const zacatekMesice = dnes.slice(0, 8) + '01';
    const zaXDni = new Date(Date.now() + POUKAZ_BRZY_EXPIRUJE_DNI * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const [rez, pouk, zad, prod, odstoupeni] = await Promise.all([
      db.query('SELECT id, stav, datum, cas_od, cas_do, jmeno, masaz, cena, stav_platby FROM rezervace'),
      db.query('SELECT id, kod, stav, zustatek, platnost_do FROM poukazy'),
      db.query('SELECT id, stav FROM poukazy_zadosti'),
      db.query('SELECT cena, vytvoreno FROM prodeje'),
      db.query('SELECT id, stav FROM odstoupeni_zadosti')
    ]);

    // "Dnešní program" — dnešní rezervace (kromě zrušených), seřazené podle času.
    const dnesniProgram = rez.rows
      .filter(r => r.datum === dnes && r.stav !== 'zrusena')
      .sort((a, b) => a.cas_od.localeCompare(b.cas_od))
      .map(r => ({ id: r.id, cas_od: r.cas_od, cas_do: r.cas_do, jmeno: r.jmeno, masaz: r.masaz, stav: r.stav }));

    // Tržby za služby tento měsíc — na rozdíl od Účetnictví (kategorie A, která
    // počítá i "potvrzena" — budoucí, zatím neuskutečněné rezervace) tenhle
    // souhrn na dashboardu záměrně počítá JEN "dokoncena", ať neukazuje peníze
    // za masáže, které ještě vůbec neproběhly. Prodejna (walk-in, platí se na
    // místě hned) se počítá vždy — tam není co čekat.
    const trzbyTentoMesic = rez.rows
      .filter(r => r.stav === 'dokoncena' && r.datum >= zacatekMesice)
      .reduce((s, r) => s + Number(r.cena), 0)
      + prod.rows
        .filter(p => p.vytvoreno.toISOString().slice(0, 10) >= zacatekMesice)
        .reduce((s, p) => s + Number(p.cena), 0);

    // Brzy expirující poukazy — skutečně aktivní (viz jePoukazSkutecneAktivni)
    // A platnost_do spadá do příštích POUKAZ_BRZY_EXPIRUJE_DNI dní. Poukaz, co
    // dnes expiruje, se počítá (stejná hranice ">= dnesIso" jako ve
    // jePoukazSkutecneAktivni), ne poukaz už prošlý.
    const poukazyBrzyExpirujiSeznam = pouk.rows
      .filter(jePoukazSkutecneAktivni)
      .filter(p => p.platnost_do <= zaXDni)
      .sort((a, b) => a.platnost_do.localeCompare(b.platnost_do))
      .map(p => ({ id: p.id, kod: p.kod, zustatek: Number(p.zustatek), platnost_do: p.platnost_do }));

    // Dokončené masáže, u kterých platba není (ani částečně) uzavřená — upozornění
    // na to, že "dokončeno" u rezervace neznamená automaticky "zaplaceno" (stav
    // rezervace a stav platby jsou nezávislé, viz prepocitatSouhrnRezervace).
    const dokonceneBezPlatby = rez.rows.filter(r => r.stav === 'dokoncena' && r.stav_platby !== 'zaplaceno').length;

    res.json({
      rezervaceCelkem: rez.rows.length,
      rezervaceCekajici: rez.rows.filter(r => r.stav === 'cekajici').length,
      rezervaceBudouci: rez.rows.filter(r => r.datum >= dnes && r.stav !== 'zrusena').length,
      dokonceneBezPlatby,
      poukazyAktivni: pouk.rows.filter(jePoukazSkutecneAktivni).length,
      poukazyHodnota: pouk.rows.filter(jePoukazSkutecneAktivni).reduce((s, p) => s + Number(p.zustatek), 0),
      poukazyZadostiNove: zad.rows.filter(z => z.stav === 'nova').length,
      odstoupeniNova: odstoupeni.rows.filter(o => o.stav === 'nova').length,
      poukazyBrzyExpirujiPocet: poukazyBrzyExpirujiSeznam.length,
      poukazyBrzyExpiruji: poukazyBrzyExpirujiSeznam,
      dnesniProgram,
      trzbyTentoMesic
    });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Rezervace --
app.get('/api/admin/rezervace', async (req, res) => {
  try {
    // LEFT JOIN cenik jen kvůli obecny_nazev_masaze (Doklad o úhradě, viz
    // obecnyNazevSluzby výš) — admin.html tím může rovnou předvyplnit návrh
    // názvu služby na dokladu bez dalšího volání. Žádný stávající sloupec se
    // tím nemění, jen přibývá nový na konci; cenik_skupina/cenik_varianta se
    // po výpočtu zahazují, ať se odpověď zbytečně nenafukuje.
    const { rows } = await db.query(
      `SELECT rezervace.*, cenik.skupina AS cenik_skupina, cenik.varianta AS cenik_varianta
       FROM rezervace LEFT JOIN cenik ON cenik.id = rezervace.cenik_id
       ORDER BY rezervace.datum DESC, rezervace.cas_od DESC`
    );
    rows.forEach(r => {
      r.obecny_nazev_masaze = obecnyNazevSluzby(r.cenik_skupina, r.cenik_varianta) || r.masaz;
      delete r.cenik_skupina;
      delete r.cenik_varianta;
    });
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Ruční založení rezervace přímo Alenou (např. klientka mimo běžnou otevírací dobu) —
// na rozdíl od veřejného POST /api/rezervace se tu neřeší otevírací doba ani datum
// "rezervace možné od" (to platí jen pro online rezervace klientkami), ale kolize
// s ostatními rezervacemi (+ mezera) se pořád hlídá, ať se nepřepíšou dvě klientky
// na stejný čas. Rezervace se rovnou založí jako "potvrzena" a pošle se e-mail.
app.post('/api/admin/rezervace', async (req, res) => {
  const { datum, cas_od, jmeno, telefon, email, cenik_id, poznamka } = req.body || {};
  // telefon je v databázi "not null" — bez kontroly tady by INSERT spadl na chybě
  // databáze a vrátil nesrozumitelnou 500 míso jasné validační chyby. E-mail je
  // tu (na rozdíl od PATCH úpravy existující rezervace) povinný — bez něj by se
  // nemohlo odeslat potvrzení nově založené rezervace (viz odeslatEmail níž).
  if (!datum || !cas_od || !jmeno || !telefon || !email || !cenik_id) {
    return res.status(400).json({ chyba: 'Vyplňte prosím jméno, telefon, e-mail, masáž, datum a čas.' });
  }
  if (!email.includes('@')) {
    return res.status(400).json({ chyba: 'Zadejte prosím platný e-mail.' });
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [datum]);

    const { rows: [polozkaCeniku] } = await client.query('SELECT * FROM cenik WHERE id = $1', [cenik_id]);
    if (!polozkaCeniku) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Tato masáž nebyla v ceníku nalezena.' }); }

    const zacatek = casNaMinuty(cas_od);
    const konec = zacatek + polozkaCeniku.delka_min;
    const cas_do = minutyNaCas(konec);
    const nazevMasaze = polozkaCeniku.skupina + ' – ' + polozkaCeniku.varianta;

    const bufferMin = await ziskatBufferMinut();
    const { rows: existujici } = await client.query(
      "SELECT cas_od, cas_do FROM rezervace WHERE datum = $1 AND stav <> 'zrusena'", [datum]
    );
    const koliduje = existujici.some(r => {
      const oOd = casNaMinuty(r.cas_od) - bufferMin, oDo = casNaMinuty(r.cas_do) + bufferMin;
      return zacatek < oDo && konec > oOd;
    });
    if (koliduje) { await client.query('ROLLBACK'); return res.status(409).json({ chyba: 'Tento termín koliduje s jinou rezervací (nebo je jí příliš blízko).' }); }

    const klientkaId = await najitNeboVytvoritKlientku(client, { jmeno, telefon, email });

    const { rows: [rezervace] } = await client.query(
      `INSERT INTO rezervace (cenik_id, datum, cas_od, cas_do, jmeno, telefon, email, masaz, poznamka, stav, cena, klientka_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'potvrzena',$10,$11) RETURNING *`,
      [cenik_id, datum, cas_od, cas_do, jmeno, telefon || null, email || null, nazevMasaze, poznamka || null, polozkaCeniku.cena, klientkaId]
    );

    await client.query('COMMIT');

    synchronizovatKalendar(db, rezervace).catch(() => {});

    if (email) {
      vykreslitEmail('potvrzovaci', { jmeno: rezervace.jmeno, masaz: rezervace.masaz, datum: formatDatumCz(rezervace.datum), cas: String(rezervace.cas_od).slice(0,5) + '–' + String(rezervace.cas_do).slice(0,5) })
        .then(({ predmet, html }) => odeslatEmail(email, predmet, html));
    }

    res.json({ ok: true, rezervace });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Úprava existující rezervace (datum, čas, masáž, jméno, telefon, e-mail, poznámka).
// "Termín" (datum/čas/masáž — masáž proto, že mění délku a tím i konec) se znovu
// validuje úplně stejně přísně jako u VEŘEJNÉ rezervace (otevírací doba, výjimky,
// kolize) — ALE jen když se termín skutečně mění. Editace, která termín nemění
// (např. jen oprava poznámky), tuhle kontrolu neprovádí — jinak by se nedala
// upravit ani rezervace, kterou Alena záměrně založila mimo otevírací dobu
// (viz Fáze 2), aniž by editace okamžitě spadla na "mimo otevírací dobu".
// Platby (uhrazeno/stav_platby/historie v "platby") se tady NIKDY nezakládají
// ani nemažou — jen se přepočte stav_platby podle (možná nové) ceny a už
// existujícího uhrazeno, viz prepocitatSouhrnRezervace.
app.patch('/api/admin/rezervace/:id', async (req, res) => {
  const { datum, cas_od, cenik_id, jmeno, telefon, email, poznamka } = req.body || {};
  if (!datum || !cas_od || !jmeno || !telefon || !cenik_id) {
    return res.status(400).json({ chyba: 'Vyplňte prosím jméno, telefon, masáž, datum a čas.' });
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [puvodni] } = await client.query('SELECT * FROM rezervace WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!puvodni) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Rezervace nebyla nalezena.' }); }
    if (puvodni.stav === 'zrusena') {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Zrušenou rezervaci nelze upravovat — nejdřív jí prosím vraťte jiný stav.' });
    }

    const { rows: [polozkaCeniku] } = await client.query('SELECT * FROM cenik WHERE id = $1', [cenik_id]);
    if (!polozkaCeniku) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Tato masáž nebyla v ceníku nalezena.' }); }

    const zacatek = casNaMinuty(cas_od);
    const konec = zacatek + polozkaCeniku.delka_min;
    const cas_do = minutyNaCas(konec);
    const nazevMasaze = polozkaCeniku.skupina + ' – ' + polozkaCeniku.varianta;

    const terminSeMeni = datum !== puvodni.datum
      || cas_od !== String(puvodni.cas_od).slice(0, 5)
      || Number(cenik_id) !== Number(puvodni.cenik_id);

    if (terminSeMeni) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [datum]);

      const oteviraciDoba = await ziskatEfektivniOtevrenoDobu(datum);
      if (!oteviraciDoba) {
        await client.query('ROLLBACK');
        return res.status(400).json({ chyba: 'V tento den bohužel nerezervujeme (dovolená/svátek/zavřeno), vyberte prosím jiné datum.' });
      }
      const otevrenoOd = casNaMinuty(oteviraciDoba.otevreno_od);
      const otevrenoDo = casNaMinuty(oteviraciDoba.otevreno_do);
      if (zacatek < otevrenoOd || konec > otevrenoDo) {
        await client.query('ROLLBACK');
        return res.status(400).json({ chyba: 'Tento čas je mimo otevírací dobu, vyberte prosím jiný.' });
      }
      if (oteviraciDoba.pauza_od && oteviraciDoba.pauza_do) {
        const pauzaOd = casNaMinuty(oteviraciDoba.pauza_od), pauzaDo = casNaMinuty(oteviraciDoba.pauza_do);
        if (zacatek < pauzaDo && konec > pauzaOd) {
          await client.query('ROLLBACK');
          return res.status(400).json({ chyba: 'Tento čas spadá do polední pauzy, vyberte prosím jiný.' });
        }
      }

      const bufferMin = await ziskatBufferMinut();
      const { rows: existujici } = await client.query(
        "SELECT id, cas_od, cas_do FROM rezervace WHERE datum = $1 AND stav <> 'zrusena' AND id <> $2",
        [datum, req.params.id]
      );
      const koliduje = existujici.some(r => {
        const oOd = casNaMinuty(r.cas_od) - bufferMin, oDo = casNaMinuty(r.cas_do) + bufferMin;
        return zacatek < oDo && konec > oOd;
      });
      if (koliduje) {
        await client.query('ROLLBACK');
        return res.status(409).json({ chyba: 'Tento termín je již obsazený (nebo příliš blízko jiné rezervaci), vyberte prosím jiný.' });
      }
    }

    // Když se termín skutečně mění, je to nový termín, ke kterému ještě žádná
    // připomínka nešla — resetujeme pripomenuto (a rozdělaný "pokus" o odeslání,
    // viz cron endpoint), ať klientka dostane připomínku k SPRÁVNÉMU termínu.
    // Jen oprava jména/telefonu/e-mailu/poznámky termín nemění, takže se
    // pripomenuto nedotýká (Fáze 5B, bod 3). pozadano_recenze se nedotýká nikdy
    // — recenze je nezávislý mechanismus mimo rozsah téhle fáze.
    //
    // Klientka (Fáze 6D) se znovu určuje podle AKTUÁLNÍHO (možná změněného)
    // telefonu při každé editaci — nejde jen "přepsat" rezervace.telefon a
    // nechat klientka_id ukazovat na starý profil. Když se telefon nezměnil,
    // najitNeboVytvoritKlientku najde tu samou klientku (žádná změna). Když se
    // telefon změnil, napojí se na jinou (existující nebo nově založenou)
    // klientku — PŮVODNÍ klientce se přitom telefon nikdy nepřepisuje (viz
    // komentář u funkce), takže žádná jiná rezervace/poukaz navázaný na ni se
    // touhle editací nedotkne.
    const klientkaId = await najitNeboVytvoritKlientku(client, { jmeno, telefon, email });

    await client.query(
      `UPDATE rezervace SET cenik_id=$1, datum=$2, cas_od=$3, cas_do=$4, jmeno=$5, telefon=$6, email=$7, masaz=$8, poznamka=$9, cena=$10, klientka_id=$11${terminSeMeni ? ', pripomenuto=false, pripomenuto_pokus_kdy=NULL' : ''} WHERE id=$12`,
      // Sleva z akce „Stromeček“ (sleva_kc) zůstává i po změně masáže — cena = nová cena ceníku − sleva
      [cenik_id, datum, cas_od, cas_do, jmeno, telefon, email || null, nazevMasaze, poznamka || null, Math.max(0, polozkaCeniku.cena - (Number(puvodni.sleva_kc) || 0)), klientkaId, req.params.id]
    );
    // Cena se mohla změnit (jiná masáž) — uhrazeno se nedotýká, jen se z něj a
    // z (nové) ceny přepočte stav_platby (viz komentář u funkce výš).
    const aktualizovana = await prepocitatSouhrnRezervace(client, req.params.id);

    await client.query('COMMIT');

    synchronizovatKalendar(db, aktualizovana).catch(() => {});

    const skutecnaZmena = terminSeMeni
      || jmeno !== puvodni.jmeno
      || telefon !== puvodni.telefon
      || (email || null) !== puvodni.email
      || (poznamka || null) !== puvodni.poznamka;

    // E-mail o změně se posílá jen při změně termínu/masáže — ne když se opraví
    // třeba jen telefon nebo poznámka (o tu klientka nežádá vědět).
    if (terminSeMeni && aktualizovana.email) {
      vykreslitEmail('zmena', { jmeno: aktualizovana.jmeno, masaz: aktualizovana.masaz, datum: formatDatumCz(aktualizovana.datum), cas: String(aktualizovana.cas_od).slice(0,5) + '–' + String(aktualizovana.cas_do).slice(0,5), cena: Number(aktualizovana.cena).toLocaleString('cs-CZ') + ' Kč' })
        .then(({ predmet, html }) => odeslatEmail(aktualizovana.email, predmet, html));
    }

    res.json({ ok: true, rezervace: aktualizovana, zmeneno: skutecnaZmena, terminZmenen: terminSeMeni });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

app.patch('/api/admin/rezervace/:id/stav', async (req, res) => {
  const { stav } = req.body || {};
  if (!['cekajici', 'potvrzena', 'dokoncena', 'nedostavila_se', 'zrusena'].includes(stav)) {
    return res.status(400).json({ chyba: 'Neplatný stav.' });
  }
  // Změna stavu + případné vrácení/obnovení slevy z akce „Stromeček“ v jedné transakci
  const client = await db.connect();
  let predtim;
  let promoZprava = null;
  try {
    await client.query('BEGIN');
    ({ rows: [predtim] } = await client.query('SELECT * FROM rezervace WHERE id = $1 FOR UPDATE', [req.params.id]));
    if (!predtim) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Rezervace nebyla nalezena.' }); }
    // Přechod PRYČ z "dokoncena" rezervaci neničí, ale stejně jako smazání
    // ji odstraní z evidence "Provedené masáže" (ta filtruje jen stav =
    // 'dokoncena') — audit tohoto přechodu (viz rezervace č. 466) teď zapisuje
    // VÝHRADNĚ databázový trigger (rezervace_audit_zmena_stavu, schema.sql),
    // ne appka — ať se zachytí i přímý SQL UPDATE, ne jen tahle cesta, a ať
    // nevznikne duplicitní záznam.
    await client.query('UPDATE rezervace SET stav = $1 WHERE id = $2', [stav, req.params.id]);
    if (Number(predtim.sleva_kc) > 0 && predtim.promo_kod) {
      if (stav === 'zrusena' && predtim.stav !== 'zrusena') {
        // Zrušená rezervace → sleva se vrací do stropu (záznam zůstává jako 'vraceno')
        await vratitPromoVyuziti(client, 'rezervace', predtim.id, 'Rezervace zrušena');
      } else if (predtim.stav === 'zrusena' && stav !== 'zrusena') {
        // Obnovení zrušené rezervace → slevu zkusit uplatnit znovu; když už
        // nejde (vyčerpáno / akce skončila), rezervace se vrátí na plnou cenu
        const plnaCena = Number(predtim.cena) + Number(predtim.sleva_kc);
        const promo = await uplatnitPromoKod(client, { kod: predtim.promo_kod, typ: 'rezervace', cena: plnaCena });
        if (promo.ok && promo.vyuzitiId) {
          await client.query('UPDATE promo_poukaz_vyuziti SET objednavka_id = $1 WHERE id = $2', [predtim.id, promo.vyuzitiId]);
        } else {
          await client.query('UPDATE rezervace SET cena = $1, sleva_kc = 0, promo_kod = NULL WHERE id = $2', [plnaCena, predtim.id]);
          await prepocitatSouhrnRezervace(client, predtim.id);
          promoZprava = 'Sleva ' + predtim.promo_kod + ' už nešla znovu uplatnit (' + (PROMO_CHYBY[promo.chyba] || promo.chyba) + ') — rezervace je na plnou cenu ' + plnaCena + ' Kč.';
        }
      }
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    return res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
  synchronizovatKalendar(db, { ...predtim, stav }).catch(() => {});
  try {
    // E-maily o potvrzení/zrušení se posílají jen při SKUTEČNÉM přechodu do daného
    // stavu (ne při každém uložení / opakovaném zrušení už zrušené rezervace), ať
    // se neposílají opakovaně. emailOdeslan v odpovědi ať jde ověřit i bez
    // přístupu ke schránce (a ať to admin.html může případně ukázat).
    let emailOdeslan = false;
    if (stav === 'potvrzena' && predtim.stav !== 'potvrzena' && predtim.email) {
      vykreslitEmail('potvrzovaci', { jmeno: predtim.jmeno, masaz: predtim.masaz, datum: formatDatumCz(predtim.datum), cas: String(predtim.cas_od).slice(0,5) + '–' + String(predtim.cas_do).slice(0,5) })
        .then(({ predmet, html }) => odeslatEmail(predtim.email, predmet, html));
      emailOdeslan = true;
    }
    if (stav === 'zrusena' && predtim.stav !== 'zrusena' && predtim.email) {
      vykreslitEmail('zruseni', { jmeno: predtim.jmeno, masaz: predtim.masaz, datum: formatDatumCz(predtim.datum), cas: String(predtim.cas_od).slice(0,5) + '–' + String(predtim.cas_do).slice(0,5) })
        .then(({ predmet, html }) => odeslatEmail(predtim.email, predmet, html));
      emailOdeslan = true;
    }
    res.json({ ok: true, emailOdeslan, ...(promoZprava ? { promoZprava } : {}) });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Rychlá poznámka k rezervaci (např. zápisek po masáži) — jen jeden sloupec,
// žádná revalidace termínu/kolize/klientky jako u plné úpravy přes
// PATCH /api/admin/rezervace/:id (Fáze 9B) — stejný lehký vzor jako /stav výš.
app.patch('/api/admin/rezervace/:id/poznamka', async (req, res) => {
  const { poznamka } = req.body || {};
  if (poznamka && poznamka.length > 1000) {
    return res.status(400).json({ chyba: 'Poznámka je příliš dlouhá.' });
  }
  try {
    const { rows: [predtim] } = await db.query('SELECT id FROM rezervace WHERE id = $1', [req.params.id]);
    if (!predtim) return res.status(404).json({ chyba: 'Rezervace nebyla nalezena.' });
    const { rows: [aktualizovana] } = await db.query(
      'UPDATE rezervace SET poznamka = $1 WHERE id = $2 RETURNING *',
      [(poznamka || '').trim() || null, req.params.id]
    );
    res.json({ ok: true, rezervace: aktualizovana });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Idempotentní klíč plateb — ochrana proti duplicitnímu zápisu při opakování
// STEJNÉHO požadavku (ztracené potvrzení spojení, dvojklik). Na rozdíl od
// kontroly "částka nesmí přesáhnout zbývající dluh" tohle chrání i ČÁSTEČNÉ
// platby, kde dva zápisy stejné menší částky zbývající dluh vůbec nemusí
// přesáhnout (např. 2× 300 Kč při doplatku 1050 Kč by tou kontrolou prošlo).
// Vrací:
//  - objekt odpovědi {ok,rezervace,poukaz,idempotentni:true} — klíč už byl
//    použitý a VŠECHNO (rezervace/částka/typ/způsob) sedí → stejná platba se
//    nezapisuje podruhé, vrátí se výsledek, jako by to prošlo poprvé
//  - false — klíč už byl použitý, ale NĚCO nesedí (jiná rezervace, částka,
//    typ nebo způsob platby) → volající má požadavek odmítnout
//  - null — klíč je zatím volný → volající pokračuje normálním zápisem
async function zkontrolovatIdempotentniPlatbu(client, klic, rezervaceId, castkaNum, druh, zpusobPlatby) {
  const { rows: [existujici] } = await client.query('SELECT * FROM platby WHERE idempotency_klic = $1', [klic]);
  if (!existujici) return null;
  const ocekavanaCastka = druh === 'vratka' ? -castkaNum : castkaNum;
  const sedi = String(existujici.rezervace_id) === String(rezervaceId)
    && Number(existujici.castka) === ocekavanaCastka
    && existujici.typ === druh
    && existujici.zpusob_platby === zpusobPlatby;
  if (!sedi) return false;
  const { rows: [rezervace] } = await client.query('SELECT * FROM rezervace WHERE id = $1', [rezervaceId]);
  // Vratka "jako poukaz" při prvním (skutečném) zápisu vytvořila nový
  // poukaz a propsala jeho id na tenhle řádek (viz INSERT níž) — při
  // opakování stejného požadavku ho tu dohledáme, ať admin.html i při
  // idempotentní odpovědi správně ukáže "vystaven poukaz XY", ne že by
  // se to tvářilo, že žádný poukaz nevznikl.
  let poukaz = null;
  if (existujici.poukaz_id) {
    ({ rows: [poukaz] } = await client.query('SELECT * FROM poukazy WHERE id = $1', [existujici.poukaz_id]));
  }
  return { ok: true, rezervace, poukaz: poukaz || null, idempotentni: true };
}
const CHYBA_IDEMPOTENTNI_KONFLIKT = { chyba: 'Tento idempotenční klíč byl už použit pro jinou platbu (jinou rezervaci, částku, typ nebo způsob platby).' };

// ── Krok 3b: napojení skutečných plateb na databázovou EET evidenci (Krok 3a) ──
//
// Vytváření evidence (tahle sekce) je ZÁMĚRNĚ nezávislé na odesílání (to řeší
// "eet_odesilani_pozastaveno" z Kroku 3a a zatím žádný kód ho nemění) —
// dokud je "eet_evidence_zapnuta" v "nastaveni" na 'false' (výchozí stav po
// migraci), nevzniká ani jeden nový řádek v evidovana_trzba, byť by kód níž
// byl nasazený. Zapnutí je samostatné, výslovné rozhodnutí (přímý UPDATE v
// databázi), ne součást nasazení kódu.
async function ziskatEetKonfiguraci(client) {
  const { rows } = await client.query(
    `SELECT klic, hodnota FROM nastaveni WHERE klic IN ('eet_evidence_zapnuta','eet_id_jednotky','eet_id_pokl','eet_eic_popl')`
  );
  const m = {};
  rows.forEach(r => { m[r.klic] = r.hodnota; });
  return { zapnuta: m.eet_evidence_zapnuta === 'true', idJednotky: m.eet_id_jednotky || '', idPokl: m.eet_id_pokl || '', eicPopl: m.eet_eic_popl || '' };
}

// ── Krok 3e: skutečný produkční certifikát ──
// "EET_CERT_PEM"/"EET_KEY_PEM" obsahují PŘÍMO OBSAH PEM (ne cestu k souboru)
// — stejný vzor jako GOOGLE_CALENDAR_SA_KEY (google-kalendar.js): na Renderu
// se proměnné prostředí nastavují jako text, ne jako cesta k souboru na
// disku, který tam neexistuje. Certifikát/klíč se SEM nikdy nedostanou přes
// git (viz .gitignore) ani přes chat — majitelka je vkládá přímo do Render
// dashboardu. Důvěryhodná kotva pro ověření ODPOVĚDI od FS (ca_ica-public-ca)
// je naproti tomu VEŘEJNÝ certifikát, commitnutý v eet_specifikace/ (viz
// MANIFEST.md) — není potřeba žádná další proměnná prostředí pro ni.
let produkcniEetOptsCache;
function ziskatProdukcniEetOpts() {
  if (produkcniEetOptsCache !== undefined) return produkcniEetOptsCache;
  const certificatePem = process.env.EET_CERT_PEM;
  const privateKeyPem = process.env.EET_KEY_PEM;
  if (!certificatePem || !privateKeyPem) {
    produkcniEetOptsCache = null;
    return produkcniEetOptsCache;
  }
  const duveryhodnaKotva = fs.readFileSync(path.join(__dirname, 'eet_specifikace', 'ca_ica-public-ca-rsa-06-2022.pem'), 'utf8');
  produkcniEetOptsCache = { certificatePem, privateKeyPem, duveryhodneKotvyPem: [duveryhodnaKotva] };
  return produkcniEetOptsCache;
}

// Zaevidování JEDNOHO zdroje skutečné platby/vratky do evidovana_trzba —
// vždy voláno PO zápisu reálného peněžního řádku (platby/prodeje/poukazy/...)
// a PŘED COMMIT téže transakce, takže se obojí zapíše, nebo nic (atomicita).
// Žádná zvláštní ochrana proti duplicitě tady není potřeba navíc — tu už
// garantuje databázová funkce eet_zaevidovat_zdroj z Kroku 3a (unikátní
// (zdroj_typ, zdroj_id) na evidovana_trzba_zdroje).
//
// EET Etapa 1 — nepovinný parametr "kontaktni" (výchozí true = beze změny
// pro volající, co ho zatím nepředávají, např. čerpání poukazů/vratky —
// ty řeší samostatná etapa). true → eviduje se jako dřív; false → podle
// §6 ZEET se nekontaktní platba vůbec neeviduje (tiché "neeviduje", žádný
// zápis); 'nevyreseno' (chybějící/neplatná hodnota kontaktni_platba) se
// NIKDY automaticky nepovažuje za kontaktní — místo zápisu do evidovana_
// trzba se založí (idempotentně, UNIQUE(zdroj_typ,zdroj_id)) čekající
// záznam v eet_nevyresena_kontaktnost k ručnímu dořešení adminem.
//
// EET Etapa 2 — nepovinný parametr "puvod" (výchozí 'zaplaceny' = beze
// změny pro volající, co ho nepředávají): posuzuje se SAMOSTATNĚ a PŘED
// kontaktností (viz puvodPoukazuProEet) — "darovany"/"nedolozeny"/
// "predaktivaci" se nikdy automaticky nezaeviduje jako tržba, i kdyby
// byla kontaktnost nesporná — rovnou skončí ve frontě "nevyreseno"
// (duvod='puvod'), ne tiché "neeviduje" — rozhodnutí je na adminovi.
async function zaevidovatEetZdroj(client, cfg, { pokladniUdalostId, smer, zdrojTyp, zdrojId, castka, datTrzby, urcenoCerpZuct = null, cerpZuct = null, kontaktni = true, puvod = 'zaplaceny' }) {
  if (!cfg.zapnuta) return null;
  if (puvod !== 'zaplaceny') {
    await client.query(
      `INSERT INTO eet_nevyresena_kontaktnost (zdroj_typ, zdroj_id, castka, smer, dat_trzby, duvod, puvod, urceno_cerp_zuct, cerp_zuct)
       VALUES ($1,$2,$3,$4,$5,'puvod',$6,$7,$8) ON CONFLICT (zdroj_typ, zdroj_id) DO NOTHING`,
      [zdrojTyp, zdrojId, castka, smer, datTrzby, puvod, urcenoCerpZuct, cerpZuct]
    );
    return null;
  }
  if (kontaktni === false) return null;
  if (kontaktni === 'nevyreseno') {
    await client.query(
      `INSERT INTO eet_nevyresena_kontaktnost (zdroj_typ, zdroj_id, castka, smer, dat_trzby, duvod, urceno_cerp_zuct, cerp_zuct)
       VALUES ($1,$2,$3,$4,$5,'kontaktnost',$6,$7) ON CONFLICT (zdroj_typ, zdroj_id) DO NOTHING`,
      [zdrojTyp, zdrojId, castka, smer, datTrzby, urcenoCerpZuct, cerpZuct]
    );
    return null;
  }
  const { rows: [vysledek] } = await client.query(
    `SELECT trzba_id, nove_zapocitano FROM eet_zaevidovat_zdroj($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [pokladniUdalostId, smer, zdrojTyp, zdrojId, castka, cfg.idJednotky, cfg.idPokl, datTrzby, urcenoCerpZuct, cerpZuct]
  );
  return vysledek;
}

// Ruční dořešení "nevyreseno" položky — buď se zpětně zaeviduje (kontaktni
// skutečně byla ano), nebo se jen označí jako vyřešená bez evidence (ne).
// Pod FOR UPDATE zámkem + kontrolou vyreseno_kdy IS NULL: dvojí vyřešení
// stejné položky (souběh/dvojklik) je tím vyloučené, stejná ochrana proti
// duplicitě jako u zaevidovatEetZdroj/eet_zaevidovat_zdroj výš.
async function vyresitNevyresenouKontaktnost(client, id, kontaktniAno, poznamka) {
  const { rows: [polozka] } = await client.query('SELECT * FROM eet_nevyresena_kontaktnost WHERE id = $1 FOR UPDATE', [id]);
  if (!polozka) return { chyba: 'Položka nebyla nalezena.' };
  if (polozka.vyreseno_kdy) return { chyba: 'Tahle položka už byla vyřešená.' };
  let eetVysledek = null;
  if (kontaktniAno) {
    const cfg = await ziskatEetKonfiguraci(client);
    eetVysledek = await zaevidovatEetZdroj(client, cfg, {
      pokladniUdalostId: ziskatPokladniUdalostId(null),
      smer: polozka.smer, zdrojTyp: polozka.zdroj_typ, zdrojId: polozka.zdroj_id,
      castka: Number(polozka.castka), datTrzby: polozka.dat_trzby, kontaktni: true,
      // Etapa 2 — ať šlo o nevyřešenou kontaktnost, nebo o nevyřešený původ
      // (viz duvod), admin tímhle "ano" potvrzuje skutečnou tržbu — urceno_
      // cerp_zuct/cerp_zuct z doby založení položky se musí zachovat beze
      // změny, jinak by se při doplatku/čerpání poukazu ztratilo rozlišení.
      urcenoCerpZuct: polozka.urceno_cerp_zuct != null ? Number(polozka.urceno_cerp_zuct) : null,
      cerpZuct: polozka.cerp_zuct != null ? Number(polozka.cerp_zuct) : null
    });
  }
  await client.query(
    `UPDATE eet_nevyresena_kontaktnost SET vyreseno_kdy = now(), vyreseno_kontaktni = $1, vyreseno_poznamka = $2 WHERE id = $3`,
    [!!kontaktniAno, poznamka || null, id]
  );
  naplanovatOkamziteOdeslaniPoPlatbe(eetVysledek);
  return { ok: true };
}

// ── Krok 3e/Etapa 4: sestavení parametrů pro ODESLÁNÍ (ne evidenci) jedné
// tržby — sdílené mezi okamžitým odesláním po platbě (níž) a ručním
// opakováním z adminu (Etapa 4, POST .../trzby/:id/opakovat-odeslani), ať
// obě cesty čtou STEJNOU konfiguraci STEJNÝM způsobem, ne dvě na sobě
// nezávislé kopie, co by se časem mohly rozejít. Vrací null, pokud na
// serveru chybí jak produkční certifikát (EET_CERT_PEM/EET_KEY_PEM), tak
// kompletní lokální TEST/mock konfigurace (bezpečný no-op pro volajícího —
// ten se musí sám rozhodnout, co s tím, tahle funkce nikdy nevyhazuje).
async function ziskatEetOdesilaciOpty() {
  const eetCfg = await ziskatEetKonfiguraci(db);
  const { rows: maxRows } = await db.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_max_pokusu'`);
  const maxPokusu = Number(maxRows[0]?.hodnota) || 10;
  const { REZIM } = require('./eet/playground-klient');

  // Krok 3e — pokud je na serveru nastaven skutečný produkční certifikát,
  // odesílá se OPRAVDU na produkci FS. Jinak (typicky TEST prostředí) se
  // chová přesně jako dřív (Krok 3d) — jen lokální mock, no-op bez TEST
  // konfigurace.
  const produkcniOpts = ziskatProdukcniEetOpts();
  if (produkcniOpts) {
    return {
      rezim: REZIM.OFFICIAL_PRODUCTION, potvrzenoOdeslaniNaProdukci: true,
      certificatePem: produkcniOpts.certificatePem, privateKeyPem: produkcniOpts.privateKeyPem,
      eicPopl: eetCfg.eicPopl, duveryhodneKotvyPem: produkcniOpts.duveryhodneKotvyPem, maxPokusu
    };
  }
  const mockUrl = process.env.EET_TEST_MOCK_URL;
  const certificatePem = process.env.EET_PLAYGROUND_CERT_PEM && fs.readFileSync(process.env.EET_PLAYGROUND_CERT_PEM, 'utf8');
  const privateKeyPem = process.env.EET_PLAYGROUND_KEY_PEM && fs.readFileSync(process.env.EET_PLAYGROUND_KEY_PEM, 'utf8');
  if (!mockUrl || !certificatePem || !privateKeyPem) return null; // chybí TEST konfigurace → no-op
  const duveryhodnaKotvaPath = process.env.EET_TEST_DUVERYHODNA_KOTVA_PEM;
  const duveryhodneKotvyPem = duveryhodnaKotvaPath ? [fs.readFileSync(duveryhodnaKotvaPath, 'utf8')] : [];
  return { rezim: REZIM.LOCAL_MOCK, mockUrl, certificatePem, privateKeyPem, eicPopl: eetCfg.eicPopl, duveryhodneKotvyPem, maxPokusu };
}

// ── Krok 3d: okamžité odeslání PO PLATBĚ (jen lokální TEST/mock — zadání) ──
//
// Záměrně VÍCE VRSTEV, co musí všechny platit, než se vůbec zkusí síťové
// volání — každá je nezávislá a chybí jí výchozí hodnota, která by to
// tiše zapnula:
//   1) zaevidovatEetZdroj výš vrátil nove_zapocitano===true (reálně nová
//      evidenční povinnost, ne opakování stejného zdroje)
//   2) "eet_odesilani_pozastaveno" v nastaveni je výslovně 'false'
//      (výchozí po migraci je 'true' — Krok 3a)
//   3) ziskatEetOdesilaciOpty() výš vrátí nenulové opts — produkční
//      certifikát, NEBO kompletní lokální TEST/mock konfigurace
//      (EET_TEST_MOCK_URL + EET_PLAYGROUND_CERT_PEM/EET_PLAYGROUND_KEY_PEM,
//      NIKDY natvrdo v kódu ani v databázi)
// Bez i JEDNÉ z nich zůstává tahle funkce úplným no-op — to je výchozí stav
// v každém reálném nasazení (produkce i TEST), dokud to někdo výslovně
// nenastaví. Běží AŽ PO COMMITU platby (nikdy uvnitř stejné transakce) a
// NIKDY nevyhodí chybu do HTTP odpovědi na samotnou platbu — ta je už
// bezpečně zapsaná bez ohledu na výsledek EET odeslání.
async function naplanovatOkamziteOdeslaniPoPlatbe(vysledekZaevidovani) {
  if (!vysledekZaevidovani || !vysledekZaevidovani.nove_zapocitano) return;
  try {
    const { rows } = await db.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_odesilani_pozastaveno'`);
    if (!rows[0] || rows[0].hodnota !== 'false') return; // výchozí: zapauzováno

    const opts = await ziskatEetOdesilaciOpty();
    if (!opts) return; // chybí jak produkční cert, tak TEST/mock konfigurace

    const { odeslatIhned } = require('./eet/odesilaci-sluzba');
    const vysledek = await odeslatIhned(db, vysledekZaevidovani.trzba_id, opts);
    console.log(`EET okamžité odeslání (trzba_id=${vysledekZaevidovani.trzba_id}):`, JSON.stringify({ zamceno: vysledek.zamceno, stav: vysledek.stav }));
  } catch (e) {
    console.error(`EET okamžité odeslání selhalo (trzba_id=${vysledekZaevidovani.trzba_id}), platba samotná zůstává zapsaná:`, e.message);
  }
}

// ── Etapa 4: dohled (expirace certifikátu, dlouhodobě nevyřízená/chybující
// fronta) — bez opakovaného zahlcování (viz eet/dohled.js, eet_dohled_stav).
// Ruční tlačítko v adminu i budoucí externí cron (zatím NEZALOŽENÝ, viz
// GET /api/cron/eet-dohled níž) volají STEJNOU funkci, takže sdílí stejnou
// anti-flood ochranu — dvojí spuštění nablízko sebe nepošle e-mail dvakrát.
async function zkontrolovatEetDohled() {
  const { rows } = await db.query(
    `SELECT klic, hodnota FROM nastaveni WHERE klic IN ('eet_evidence_zapnuta','eet_odesilani_pozastaveno','eet_dohled_cert_dni','eet_dohled_fronta_hodin','eet_dohled_opakovat_hodin')`
  );
  const m = {};
  rows.forEach(r => { m[r.klic] = r.hodnota; });
  const cfg = { zapnuta: m.eet_evidence_zapnuta === 'true', pozastaveno: m.eet_odesilani_pozastaveno !== 'false' };

  const produkcniOpts = ziskatProdukcniEetOpts();
  let certifikat = null;
  if (produkcniOpts) {
    try {
      const x509 = new crypto.X509Certificate(produkcniOpts.certificatePem);
      certifikat = { platnyDo: x509.validTo };
    } catch (e) {
      certifikat = { chyba: e.message };
    }
  }

  const { zkontrolovatAOdeslat } = require('./eet/dohled');
  return zkontrolovatAOdeslat(db, {
    certifikat, cfg,
    prahDniCert: Number(m.eet_dohled_cert_dni) || 30,
    prahHodinFronty: Number(m.eet_dohled_fronta_hodin) || 24,
    opakovatHodin: Number(m.eet_dohled_opakovat_hodin) || 24,
    odeslat: async ({ poslat, vyresene }) => {
      const kriticke = poslat.some(x => x.zavaznost === 'kriticke');
      const predmet = poslat.length ? `${kriticke ? '⚠️ ' : ''}EET — ${poslat.length} upozornění` : 'EET — vyřešeno';
      const polozkyHtml = poslat.length
        ? `<ul>${poslat.map(x => `<li><strong>${x.zavaznost === 'kriticke' ? 'KRITICKÉ' : 'Upozornění'}:</strong> ${x.text}</li>`).join('')}</ul>`
        : '';
      const vyreseneHtml = vyresene.length
        ? `<p>Mezitím vyřešeno:</p><ul>${vyresene.map(d => `<li>${d.text}</li>`).join('')}</ul>`
        : '';
      const html = emailSablona(`<h2>${predmet}</h2>${polozkyHtml}${vyreseneHtml}<p style="color:#9a9a9a;font-size:0.82rem">Podrobnosti: administrace → EET.</p>`);
      const ok = await odeslatEmail(EMAIL_MAJITELKY, predmet, html);
      return { odeslano: ok };
    }
  });
}

// "pokladni_udalost_id" — jednoznačný identifikátor pokladní operace, podle
// návrhu Kroku 3a generovaný klientem stejným principem jako idempotency_klic
// (admin.html ho už vždy generuje jako crypto.randomUUID()). Když ho volající
// request nemá (starší administrace, nebo endpoint bez idempotence), nebo
// nemá tvar UUID, vygeneruje se nové UUID jen pro tenhle jeden zápis — u
// kombinované platby (poukaz + hotovost v JEDNOM requestu) handler vždy
// zavolá tuhle funkci jen JEDNOU a výsledek použije pro VŠECHNY zdroje toho
// requestu, aby se sloučily do jedné evidované tržby (jedna zpráva).
const UUID_TVAR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function ziskatPokladniUdalostId(klic) {
  return (klic && UUID_TVAR.test(klic)) ? klic : crypto.randomUUID();
}

// Idempotence prodejny/produktů/vydání poukazu — STEJNÝ ověřený vzor jako
// zkontrolovatIdempotentniPlatbu výš (SELECT jako rychlý early-exit, ale
// skutečná ochrana proti souběhu je unikátní index + catch 23505 na INSERTu
// u volajícího endpointu, ne tahle kontrola samotná).
async function zkontrolovatIdempotentniProdejProduktu(client, klic, produktId, mnozstvi, zpusobPlatby) {
  const { rows: [existujici] } = await client.query('SELECT * FROM prodeje_produktu WHERE idempotency_klic = $1', [klic]);
  if (!existujici) return null;
  const sedi = Number(existujici.produkt_id) === Number(produktId) && Number(existujici.mnozstvi) === Number(mnozstvi) && existujici.zpusob_platby === zpusobPlatby;
  if (!sedi) return false;
  const { rows: [produkt] } = await client.query('SELECT * FROM produkty WHERE id = $1', [produktId]);
  return { ok: true, prodej: existujici, produkt: produkt || null, idempotentni: true };
}
// EET Etapa 2 — čerpání poukazu (POST .../uplatnit) dřív nemělo ŽÁDNOU
// ochranu proti opakovanému požadavku (dvojklik/retry): každé volání
// založilo nový řádek v poukazy_historie s novým id, takže ani unikátní
// (zdroj_typ, zdroj_id) na evidovana_trzba_zdroje druhé odečtení nezachytilo
// — stejný princip jako zkontrolovatIdempotentniProdejProduktu výš.
async function zkontrolovatIdempotentniUplatneniPoukazu(client, klic, poukazId, castka, rezervaceId) {
  const { rows: [existujici] } = await client.query('SELECT * FROM poukazy_historie WHERE idempotency_klic = $1', [klic]);
  if (!existujici) return null;
  const sedi = Number(existujici.poukaz_id) === Number(poukazId) && Number(existujici.castka) === Number(castka)
    && (existujici.rezervace_id || null) === (rezervaceId || null);
  if (!sedi) return false;
  const { rows: [poukaz] } = await client.query('SELECT * FROM poukazy WHERE id = $1', [poukazId]);
  let rezervace = null;
  if (existujici.rezervace_id) {
    const { rows: [r] } = await client.query('SELECT * FROM rezervace WHERE id = $1', [existujici.rezervace_id]);
    rezervace = r || null;
  }
  return { ok: true, poukaz: poukaz || null, rezervace, idempotentni: true };
}
// Krok 3b, bod 5 (ZATÍM NEOVĚŘENO) — "vratka jako poukaz" nevyplácí žádnou
// hotovost (klientka dostane nový poukaz místo peněz zpět) a dosavadní
// účetnictví (GET /api/admin/ucetnictvi, kategorie D) ji proto nepočítá
// jako skutečnou vratku. Jestli tahle situace právně vyžaduje EET storno,
// se mi nepodařilo ověřit v dostupných úředních zdrojích (viz zpráva k
// Kroku 3b) — NEPŘEVÁDÍ se sem žádný automatický závěr. Tahle funkce je
// JEDINÉ místo, které by bylo nutné upravit, až bude pravidlo potvrzené
// (např. s daňovou poradkyní) — zatím vždy vrací null a žádný řádek v
// evidovana_trzba nevzniká. Testy (eet-krok3b-vratky.test.js) ověřují, že
// se při vratce-jako-poukaz skutečně NIC neeviduje.
async function eetVratkaJakoPoukazZatimNeevidovat() {
  return null;
}

// Zaznamenání platby NEBO vratky k rezervaci — zapíše řádek do deníku "platby"
// a ve STEJNÉ transakci přepočte souhrn na rezervaci (viz prepocitatSouhrnRezervace).
// Buď se zapíše obojí, nebo nic (žádný poloviční zápis). Stav platby je záměrně
// nezávislý na stavu rezervace (dokončená masáž může zůstat nezaplacená a naopak).
// Zámek řádku rezervace (FOR UPDATE) chrání proti dvěma souběžným platbám, co by
// si jinak navzájem přepsaly součet (tzv. lost update).
// typ: 'platba' (výchozí) nebo 'vratka' — vratka se ukládá jako záporná částka,
// ale zůstává v deníku navždy vedle původní platby (nemaže historii).
// idempotency_klic: nepovinné — admin.html ho posílá z dialogu "Dokončit
// masáž" a z tlačítka "Zaznamenat platbu" (viz zkontrolovatIdempotentniPlatbu
// výš); staré/jiné volání bez klíče se chová přesně jako dřív.
app.patch('/api/admin/rezervace/:id/platba', async (req, res) => {
  const { castka, zpusob_platby, typ, idempotency_klic, kontaktni_platba, puvodni_platba_id } = req.body || {};
  const druh = typ === 'vratka' ? 'vratka' : 'platba';
  const castkaNum = Number(castka);
  if (!Number.isFinite(castkaNum) || castkaNum <= 0) {
    return res.status(400).json({ chyba: 'Zadejte prosím kladnou částku.' });
  }
  if (!ZPUSOBY_PLATBY_REZERVACE.includes(zpusob_platby)) {
    return res.status(400).json({ chyba: 'Vyberte prosím způsob platby.' });
  }
  const klic = idempotency_klic ? String(idempotency_klic).trim() : null;
  if (klic && klic.length > 100) {
    return res.status(400).json({ chyba: 'Neplatný idempotenční klíč.' });
  }
  // Krok 2 — kontaktni_platba NENÍ tvrdě vyžadovaná na úrovni API (viz
  // stejný princip zpětné kompatibility u idempotency_klic výš) — admin.html
  // ji posílá vždy (jednoznačně určeno v UI, viz prednastavitKontaktniPlatbu),
  // ale starší nasazená administrace ji ještě neposílá vůbec. Kdyby ji
  // endpoint vyžadoval, postupné nasazení (nejdřív backend, admin.html až
  // po samostatném schválení) by mezitím úplně rozbilo zaznamenávání plateb
  // ve staré administraci (viz audit 2026-11-17). Neplatná (ne-booleovská)
  // hodnota, pokud je vůbec poslaná, se tiše ignoruje stejně jako chybějící.
  const kontaktniPlatbaKUlozeni = jeKontaktniPlatbaPlatna(kontaktni_platba) ? kontaktni_platba : null;
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    if (klic) {
      const vysledekIdempotence = await zkontrolovatIdempotentniPlatbu(client, klic, req.params.id, castkaNum, druh, zpusob_platby);
      if (vysledekIdempotence) { await client.query('COMMIT'); return res.json(vysledekIdempotence); }
      if (vysledekIdempotence === false) { await client.query('ROLLBACK'); return res.status(409).json(CHYBA_IDEMPOTENTNI_KONFLIKT); }
      // null => klíč zatím volný, pokračuje se normálním zápisem níž
    }

    const { rows: [r] } = await client.query('SELECT * FROM rezervace WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!r) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Rezervace nebyla nalezena.' }); }

    const cena = Number(r.cena) || 0;
    const aktualniUhrazeno = Number(r.uhrazeno) || 0;

    if (druh === 'platba' && aktualniUhrazeno + castkaNum > cena) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: `Částka převyšuje zbývající dluh (zbývá ${cena - aktualniUhrazeno} Kč).` });
    }
    if (druh === 'vratka' && castkaNum > aktualniUhrazeno) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: `Nelze vrátit víc, než je uhrazeno (uhrazeno ${aktualniUhrazeno} Kč).` });
    }

    // EET Etapa 3 — volitelná vazba vratky na KONKRÉTNÍ původní platbu (viz
    // audit storen a vratek a migrace_eet_vratky.sql). Bez ní zůstává jen
    // souhrnná kontrola výš (zbývá víc, než je uhrazeno celkem) — s ní se
    // navíc ověří, že se nevrací víc, než na TUHLE KONKRÉTNÍ platbu ještě
    // zbývá (dvě menší vratky k různým platbám se tak nemůžou navzájem
    // "půjčit" zbytek), a storno ví, KTEROU evidovanou tržbu má opravovat.
    let puvodniPlatba = null;
    if (druh === 'vratka' && puvodni_platba_id != null) {
      const { rows: [pp] } = await client.query(
        `SELECT * FROM platby WHERE id = $1 AND rezervace_id = $2 AND typ = 'platba' FOR UPDATE`,
        [puvodni_platba_id, req.params.id]
      );
      if (!pp) {
        await client.query('ROLLBACK');
        return res.status(400).json({ chyba: 'Vybraná původní platba nebyla nalezena.' });
      }
      const { rows: [souhrn] } = await client.query(
        `SELECT COALESCE(SUM(-castka), 0)::numeric AS vraceno FROM platby WHERE opravuje_platbu_id = $1`,
        [pp.id]
      );
      const zbyvaZTetoPlatby = Number(pp.castka) - Number(souhrn.vraceno);
      if (castkaNum > zbyvaZTetoPlatby) {
        await client.query('ROLLBACK');
        return res.status(400).json({ chyba: `Nelze vrátit víc, než zbývá z vybrané platby (zbývá ${zbyvaZTetoPlatby} Kč).` });
      }
      puvodniPlatba = pp;
    }

    // Vratka "jako poukaz" nevyplácí žádnou hotovost — místo toho vznikne nový
    // dárkový poukaz na vrácenou částku, který si klientka může kdykoliv
    // uplatnit. ucel='vratka' (ne 'prodej'/'dar'): nejde o novou tržbu ani dar,
    // takže se nepočítá ani do prodeje poukazů, ani do hotovostních vratek v
    // účetnictví (viz GET /api/admin/ucetnictvi).
    let novyPoukaz = null;
    if (druh === 'vratka' && zpusob_platby === 'poukaz') {
      novyPoukaz = await vytvoritPoukaz(client, {
        hodnota: castkaNum, platnostMesicu: 12, zakoupenoKde: 'vratka',
        kupujiciJmeno: r.jmeno, kupujiciEmail: r.email, kupujiciTelefon: r.telefon,
        klientkaId: r.klientka_id, ucel: 'vratka'
      });
    }

    // Číslo paragonu (jednotná řada, viz pridelitCisloParagonu výš) — stejná
    // podmínka jako u EET evidence o pár řádků níž: čerpání poukazu
    // (zpusob_platby==='poukaz') číslo nedostává, protože peníze už byly
    // přijaté (a očíslované) při PRODEJI poukazu, ne teď.
    const cisloParagonu = zpusob_platby !== 'poukaz' ? await pridelitCisloParagonu(client, new Date()) : null;

    let platbaRadek;
    try {
      // poukaz_id se vyplňuje jen u vratky-jako-poukazu (novyPoukaz výš) —
      // ať zkontrolovatIdempotentniPlatbu umí při opakování stejného
      // požadavku dohledat KTERÝ poukaz tahle vratka vytvořila.
      ({ rows: [platbaRadek] } = await client.query(
        `INSERT INTO platby (rezervace_id, castka, typ, zpusob_platby, idempotency_klic, poukaz_id, kontaktni_platba, cislo_paragonu, opravuje_platbu_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, vytvoreno`,
        [req.params.id, druh === 'vratka' ? -castkaNum : castkaNum, druh, zpusob_platby, klic, novyPoukaz ? novyPoukaz.id : null, kontaktniPlatbaKUlozeni, cisloParagonu, puvodniPlatba ? puvodniPlatba.id : null]
      ));
    } catch (e) {
      // Souběh dvou požadavků se STEJNÝM klíčem: mezi kontrolou výš a tímhle
      // INSERTEM mohl druhý požadavek (jiné spojení) stihnout vložit svůj
      // řádek jako první — unikátní index na idempotency_klic (ne jen tahle
      // kontrola) je tu skutečná pojistka. 23505 = unique_violation.
      if (klic && e.code === '23505') {
        await client.query('ROLLBACK');
        const clientOverit = await db.connect();
        try {
          await clientOverit.query('BEGIN');
          const vysledekIdempotence = await zkontrolovatIdempotentniPlatbu(clientOverit, klic, req.params.id, castkaNum, druh, zpusob_platby);
          await clientOverit.query('COMMIT');
          if (vysledekIdempotence) return res.json(vysledekIdempotence);
          return res.status(409).json(CHYBA_IDEMPOTENTNI_KONFLIKT);
        } finally {
          clientOverit.release();
        }
      }
      throw e;
    }

    // Krok 3b — EET evidence (jen když je "eet_evidence_zapnuta", viz výš).
    // zpusob_platby==='poukaz' se NEeviduje nikdy: u platby jde o čerpání
    // poukazu (ten se eviduje přes POST /poukazy/:id/uplatnit, ne tady,
    // stejně jako v účetnictví, kategorie B), u vratky jde o "vratku jako
    // poukaz" — bod 5 zprávy k Kroku 3b, neověřený právní závěr, zatím
    // výslovně NEimplementováno (viz eetVratkaJakoPoukazZatimNeevidovat).
    let eetVysledekZaevidovani = null;
    if (zpusob_platby !== 'poukaz') {
      const eetCfg = await ziskatEetKonfiguraci(client);
      eetVysledekZaevidovani = await zaevidovatEetZdroj(client, eetCfg, {
        pokladniUdalostId: ziskatPokladniUdalostId(klic),
        smer: druh === 'vratka' ? 'storno' : 'prijem',
        zdrojTyp: 'platba',
        zdrojId: platbaRadek.id,
        castka: druh === 'vratka' ? -castkaNum : castkaNum,
        datTrzby: platbaRadek.vytvoreno,
        // Etapa 1 — kontaktnost řešíme jen u skutečného příjmu; vratky
        // (storno) zůstávají mimo tuhle etapu (viz zadání), beze změny.
        ...(druh !== 'vratka' ? { kontaktni: urcitKontaktniProEet(zpusob_platby, kontaktniPlatbaKUlozeni) } : {})
      });
      // EET Etapa 3 — "zachování evidenční jednotky": pokud má storno vazbu
      // na konkrétní původní platbu (puvodniPlatba výš) a ta byla skutečně
      // zaevidovaná, propíše se na nový storno-záznam, KTEROU tržbu opravuje.
      if (druh === 'vratka' && puvodniPlatba && eetVysledekZaevidovani && eetVysledekZaevidovani.trzba_id) {
        const { rows: [puvodniZdroj] } = await client.query(
          `SELECT evidovana_trzba_id FROM evidovana_trzba_zdroje WHERE zdroj_typ = 'platba' AND zdroj_id = $1`,
          [puvodniPlatba.id]
        );
        if (puvodniZdroj) {
          await client.query(
            `UPDATE evidovana_trzba SET opravuje_trzbu_id = $1 WHERE id = $2 AND opravuje_trzbu_id IS NULL`,
            [puvodniZdroj.evidovana_trzba_id, eetVysledekZaevidovani.trzba_id]
          );
        }
      }
    } else if (druh === 'vratka') {
      await eetVratkaJakoPoukazZatimNeevidovat();
    }

    const aktualizovana = await prepocitatSouhrnRezervace(client, req.params.id);
    await client.query('COMMIT');
    naplanovatOkamziteOdeslaniPoPlatbe(eetVysledekZaevidovani);
    res.json({ ok: true, rezervace: aktualizovana, poukaz: novyPoukaz });
    // Účtenka e-mailem — jen u skutečně PRÁVĚ TEĎ přijaté platby (ne vratka,
    // ne čerpání poukazu — to už bylo jednou zaplaceno při prodeji poukazu).
    if (druh === 'platba' && zpusob_platby !== 'poukaz' && r.email) {
      odeslatUctenkuEmailem({
        email: r.email, jmeno: r.jmeno,
        polozky: [{ label: r.masaz, hodnota: '' }],
        castka: castkaNum, zpusobPlatby: zpusob_platby, cislo: cisloParagonu
      });
    }
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// ── Doklad o úhradě masáže (pro proplacení zaměstnavatelem/pojišťovnou) —
// vzniká k JEDNÉ konkrétní platbě (ne k celé rezervaci, stejný princip jako
// e-mailová účtenka — viz odeslatUctenkuEmailem), číslovaný řadou podle roku
// (2026001, 2026002...). Opakované vystavení KE STEJNÉ platbě (platba_id je
// unique, viz migrace_doklady_uhrady.sql) nepřiděluje nové číslo — jen
// přepíše email_adresat/nazev_sluzby a pošle znovu stejný doklad.
const FIRMA_UDAJE = {
  jmeno: 'Alena Hasalová - masáže Alesa',
  sidlo: 'Včelín 1211, Hulín 768 24',
  ico: '03237885',
  evidence: 'Živnostenský rejstřík, Městský úřad Kroměříž',
  web: 'www.masazealesa.cz'
};
const ZPUSOB_PLATBY_LABEL_DOKLAD = { hotove: 'hotově', kartou: 'kartou', online: 'online', qr: 'QR kódem', prevodem: 'převodem', poukaz: 'poukazem' };

// Marketingové názvy variant v ceníku (např. "Medové snění", "Chvilka pro
// mě") NESMÍ být na dokladu pro zaměstnavatele/pojišťovnu — potřebují obecný
// typ masáže (rozhodnuto s uživatelkou 2026-11-23). Admin může návrh před
// odesláním ručně přepsat (viz nazev_sluzby v těle požadavku níž), tahle
// funkce je jen výchozí odhad podle skupiny/varianty v ceníku.
function obecnyNazevSluzby(skupina, varianta) {
  if (!skupina) return null;
  if (skupina.startsWith('Hřejivé pohlazení')) return 'Masáž lávovými kameny';
  if (skupina.startsWith('Rekondiční')) return 'Rekondiční masáž';
  if (skupina.startsWith('Láskyplná péče')) return 'Masáž pro těhotné';
  if (skupina === 'Speciální rituály') {
    if (varianta && varianta.includes('Medov')) return 'Medová masáž';
    if (varianta && varianta.includes('Konopn')) return 'Konopná masáž';
    return varianta || skupina;
  }
  if (skupina === 'Doplňková péče') return varianta || 'Kineziotaping';
  return skupina;
}

// Vykreslí jeden řádek tabulky (službu, nebo "Celkem uhrazeno") na dvou
// sloupcích se společným spodním orámováním — ručně počítané souřadnice,
// aby sloupce nezávisely na automatickém "cursoru" pdfkitu (ten by druhý
// sloupec jinak posouval podle výšky prvního).
// Stejná barevná paleta jako v emailSablona výš (e-mailové potvrzení) — ať
// doklad vizuálně navazuje na e-maily, co klientka od salonu dostává.
const BARVY_DOKLAD = {
  hlavickaPozadi: '#f7f1e5',
  zlata: '#bfa14f',
  nadpis: '#332e2a',
  text: '#4a4541',
  pruhTabulky: '#f7f5f0',
  ohraniceni: '#e8e2d8',
  paticka: '#8c837b'
};

function radekTabulky(doc, y, leva, prava, { tucne = false, vyska = 22 } = {}) {
  doc.font(tucne ? 'TextTucne' : 'Text').fontSize(10).fillColor(BARVY_DOKLAD.text);
  doc.text(leva, 55, y + 6, { width: 345 });
  doc.text(prava, 410, y + 6, { width: 130, align: 'right' });
  doc.moveTo(50, y + vyska).lineTo(545, y + vyska).strokeColor(BARVY_DOKLAD.ohraniceni).lineWidth(1).stroke();
}

function vygenerovatDokladPdfBuffer(d) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const sirkaStranky = doc.page.width;
      const casti = [];
      doc.on('data', c => casti.push(c));
      doc.on('end', () => resolve(Buffer.concat(casti)));
      doc.on('error', reject);

      doc.registerFont('Text', path.join(__dirname, 'assets/fonts/DejaVuSans.ttf'));
      doc.registerFont('TextTucne', path.join(__dirname, 'assets/fonts/DejaVuSans-Bold.ttf'));

      // Hlavička — stejný krémový podklad a logo jako v e-mailové šabloně.
      doc.rect(0, 0, sirkaStranky, 110).fill(BARVY_DOKLAD.hlavickaPozadi);
      const cestaLogo = path.join(__dirname, 'assets/logo.png');
      if (fs.existsSync(cestaLogo)) {
        doc.image(cestaLogo, sirkaStranky / 2 - 28, 14, { width: 56, height: 56 });
      }
      doc.font('TextTucne').fontSize(18).fillColor(BARVY_DOKLAD.zlata)
        .text('Doklad o úhradě masáže', 0, 74, { align: 'center' });
      doc.font('Text').fontSize(9).fillColor(BARVY_DOKLAD.paticka)
        .text(`Číslo dokladu ${d.cislo}`, 0, 94, { align: 'center' });

      doc.y = 130;
      doc.font('TextTucne').fontSize(11).fillColor(BARVY_DOKLAD.nadpis).text('Dodavatel', 50);
      doc.font('Text').fontSize(10).fillColor(BARVY_DOKLAD.text)
        .text(FIRMA_UDAJE.jmeno, 50)
        .text(FIRMA_UDAJE.sidlo, 50)
        .text(`IČO ${FIRMA_UDAJE.ico}`, 50)
        .text(FIRMA_UDAJE.evidence, 50)
        .text(FIRMA_UDAJE.web, 50);
      doc.moveDown(0.8);

      doc.font('TextTucne').fontSize(11).fillColor(BARVY_DOKLAD.nadpis).text('Zákazník', 50);
      doc.font('Text').fontSize(10).fillColor(BARVY_DOKLAD.text).text(d.jmenoZakaznice, 50);
      doc.moveDown(0.8);

      doc.font('Text').fontSize(10).fillColor(BARVY_DOKLAD.text)
        .text(`Datum vystavení ${formatDatumCz(d.datumVystaveni)}`, 50)
        .text(`Datum poskytnutí masáže ${d.datumPoskytnuti ? formatDatumCz(d.datumPoskytnuti) : '—'}`, 50)
        .text(`Datum úhrady ${formatDatumCz(d.datumUhrady)}`, 50);
      doc.moveDown(1);

      const popisSluzby = d.nazevSluzby;
      const castkaText = d.castka.toLocaleString('cs-CZ') + ' Kč';
      let y = doc.y;
      doc.rect(50, y, 495, 22).fill(BARVY_DOKLAD.pruhTabulky);
      radekTabulky(doc, y, 'Poskytnutá služba', 'Částka', { tucne: true });
      y += 22;
      radekTabulky(doc, y, popisSluzby, castkaText);
      y += 22;
      doc.rect(50, y, 495, 22).fill(BARVY_DOKLAD.pruhTabulky);
      radekTabulky(doc, y, 'Celkem uhrazeno', castkaText, { tucne: true });
      y += 22;
      doc.y = y + 16;

      doc.font('Text').fontSize(10).fillColor(BARVY_DOKLAD.text)
        .text(`Způsob úhrady ${ZPUSOB_PLATBY_LABEL_DOKLAD[d.zpusobPlatby] || d.zpusobPlatby}`, 50);
      doc.moveDown(0.8);
      doc.text('Potvrzuji přijetí úhrady za výše uvedenou službu.', 50);
      doc.moveDown(1.5);

      const ySignatury = doc.y;
      doc.text(`Vystavila ${FIRMA_UDAJE.jmeno.split(' - ')[0]}`, 50, ySignatury);
      const cestaPodpis = path.join(__dirname, 'assets/podpis.png');
      doc.text('Podpis', 400, ySignatury);
      if (fs.existsSync(cestaPodpis)) {
        doc.image(cestaPodpis, 400, ySignatury + 14, { height: 36 });
      } else {
        doc.moveTo(400, ySignatury + 36).lineTo(545, ySignatury + 36).strokeColor('#999').stroke();
      }

      // Patička — stejný tón jako v e-mailové šabloně. "margins.bottom = 0"
      // těsně před psaním textu u úplného spodku stránky — jinak by pdfkit
      // vyhodnotil text jako přetékající pod spodní okraj a tiše přidal
      // další (prázdnou) stránku navíc.
      const vyskaStranky = doc.page.height;
      doc.moveTo(0, vyskaStranky - 60).lineTo(sirkaStranky, vyskaStranky - 60).strokeColor(BARVY_DOKLAD.ohraniceni).lineWidth(1).stroke();
      doc.rect(0, vyskaStranky - 60, sirkaStranky, 60).fill(BARVY_DOKLAD.pruhTabulky);
      doc.page.margins.bottom = 0;
      doc.font('Text').fontSize(9).fillColor(BARVY_DOKLAD.paticka)
        .text('Masáže Alesa | Hulín', 0, vyskaStranky - 44, { align: 'center' })
        .text('www.masazealesa.cz', 0, vyskaStranky - 30, { align: 'center' });

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

// Náhled dokladu PŘED odesláním — stejná data jako skutečné vystavení níž,
// ale NIC nezapisuje do databáze (žádné přidělení čísla, žádný doklady_uhrady
// řádek, žádný e-mail). Pokud platba ještě nemá cislo_paragonu (vzácná
// výjimka, viz pridelitCisloParagonu), v náhledu se ukáže zástupný text
// místo skutečného čísla — to se přidělí až při doopravdovém odeslání, ne
// tady (jinak by náhled zbytečně spotřebovával čísla z řady).
app.post('/api/admin/platby/:platbaId/doklad/nahled', async (req, res) => {
  const nazevSluzbyVstup = req.body && req.body.nazev_sluzby ? String(req.body.nazev_sluzby).trim() : '';
  try {
    const { rows: [platba] } = await db.query('SELECT * FROM platby WHERE id = $1', [req.params.platbaId]);
    if (!platba) return res.status(404).json({ chyba: 'Platba nebyla nalezena.' });
    if (platba.typ !== 'platba' || Number(platba.castka) <= 0) {
      return res.status(400).json({ chyba: 'Doklad o úhradě lze vystavit jen k přijaté platbě, ne k vratce.' });
    }
    const { rows: [r] } = await db.query(
      `SELECT rezervace.*, cenik.skupina AS cenik_skupina, cenik.varianta AS cenik_varianta, cenik.delka_min AS cenik_delka_min
       FROM rezervace LEFT JOIN cenik ON cenik.id = rezervace.cenik_id
       WHERE rezervace.id = $1`,
      [platba.rezervace_id]
    );
    if (!r) return res.status(404).json({ chyba: 'Rezervace k této platbě nebyla nalezena.' });

    const { rows: [existujici] } = await db.query('SELECT cislo FROM doklady_uhrady WHERE platba_id = $1', [platba.id]);
    const pdfBuffer = await vygenerovatDokladPdfBuffer({
      cislo: existujici ? existujici.cislo : (platba.cislo_paragonu || '(přidělí se při odeslání)'),
      jmenoZakaznice: r.jmeno,
      nazevSluzby: nazevSluzbyVstup || obecnyNazevSluzby(r.cenik_skupina, r.cenik_varianta) || r.masaz,
      delkaMin: r.cenik_delka_min,
      castka: Math.abs(Number(platba.castka)),
      zpusobPlatby: platba.zpusob_platby,
      datumVystaveni: new Date().toISOString().slice(0, 10),
      datumPoskytnuti: r.datum,
      datumUhrady: new Date(platba.vytvoreno).toISOString().slice(0, 10)
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.send(pdfBuffer);
  } catch (e) {
    res.status(500).json({ chyba: e.message });
  }
});

// Vystaví (nebo znovu odešle) doklad o úhradě k dané platbě a pošle ho
// e-mailem jako PDF přílohu. Číslo dokladu se SKUTEČNĚ přiděluje až tady
// (ne při náhledu) — viz unique(platba_id) v migraci, co zaručuje jedno
// číslo na platbu navždy.
app.post('/api/admin/platby/:platbaId/doklad', async (req, res) => {
  const emailCisty = String((req.body && req.body.email) || '').trim();
  if (!emailCisty || !emailCisty.includes('@')) {
    return res.status(400).json({ chyba: 'Zadejte prosím platný e-mail.' });
  }
  const nazevSluzbyVstup = req.body && req.body.nazev_sluzby ? String(req.body.nazev_sluzby).trim() : '';
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [platba] } = await client.query('SELECT * FROM platby WHERE id = $1 FOR UPDATE', [req.params.platbaId]);
    if (!platba) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Platba nebyla nalezena.' }); }
    if (platba.typ !== 'platba' || Number(platba.castka) <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Doklad o úhradě lze vystavit jen k přijaté platbě, ne k vratce.' });
    }
    const { rows: [r] } = await client.query(
      `SELECT rezervace.*, cenik.skupina AS cenik_skupina, cenik.varianta AS cenik_varianta, cenik.delka_min AS cenik_delka_min
       FROM rezervace LEFT JOIN cenik ON cenik.id = rezervace.cenik_id
       WHERE rezervace.id = $1`,
      [platba.rezervace_id]
    );
    if (!r) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Rezervace k této platbě nebyla nalezena.' }); }

    const nazevSluzbyFinal = nazevSluzbyVstup || obecnyNazevSluzby(r.cenik_skupina, r.cenik_varianta) || r.masaz;
    const castkaAbs = Math.abs(Number(platba.castka));
    const datumUhrady = new Date(platba.vytvoreno).toISOString().slice(0, 10);

    const { rows: [existujici] } = await client.query('SELECT * FROM doklady_uhrady WHERE platba_id = $1', [platba.id]);
    let cislo;
    if (existujici) {
      cislo = existujici.cislo;
      await client.query(
        `UPDATE doklady_uhrady SET email_adresat=$1, nazev_sluzby=$2, aktualizovano=now() WHERE id=$3`,
        [emailCisty, nazevSluzbyFinal, existujici.id]
      );
    } else {
      // Faktura přebírá STEJNÉ číslo jako paragon vystavený k téže platbě
      // (jednotná řada, viz pridelitCisloParagonu/migrace_cislovani_paragonu.sql)
      // — žádné nové přidělování. "platba.cislo_paragonu" chybí jen u plateb
      // čerpajících poukaz (ty paragon nedostávají, peníze byly očíslované
      // už při prodeji poukazu) — defenzivní pojistka níž pro tenhle a
      // jakýkoli jiný neočekávaný případ: přidělí nové číslo a zapíše ho
      // zpětně i na platbu, ať zůstanou napořád v souladu.
      cislo = platba.cislo_paragonu;
      if (!cislo) {
        cislo = await pridelitCisloParagonu(client, platba.vytvoreno);
        await client.query('UPDATE platby SET cislo_paragonu = $1 WHERE id = $2', [cislo, platba.id]);
      }
      const rok = Number(cislo.slice(0, 4));
      const poradi = Number(cislo.slice(4));
      await client.query(
        `INSERT INTO doklady_uhrady
          (cislo, rok, poradi, platba_id, rezervace_id, klientka_id, jmeno_zakaznice, nazev_sluzby, delka_min, castka, zpusob_platby, datum_poskytnuti, datum_uhrady, email_adresat)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [cislo, rok, poradi, platba.id, r.id, r.klientka_id, r.jmeno, nazevSluzbyFinal, r.cenik_delka_min || null, castkaAbs, platba.zpusob_platby, r.datum || null, datumUhrady, emailCisty]
      );
    }
    await client.query('COMMIT');

    const pdfBuffer = await vygenerovatDokladPdfBuffer({
      cislo,
      jmenoZakaznice: r.jmeno,
      nazevSluzby: nazevSluzbyFinal,
      delkaMin: r.cenik_delka_min,
      castka: castkaAbs,
      zpusobPlatby: platba.zpusob_platby,
      datumVystaveni: new Date().toISOString().slice(0, 10),
      datumPoskytnuti: r.datum,
      datumUhrady
    });

    const odeslano = await odeslatEmail(
      emailCisty,
      `Doklad o úhradě č. ${cislo} — Masáže Alesa`,
      `<p>Dobrý den,</p><p>v příloze zasílám doklad o úhradě za masáž, pro případné proplacení zaměstnavatelem nebo pojišťovnou.</p><p>Děkuji,<br>Alena Hasalová — Masáže Alesa</p>`,
      [{ filename: `Doklad-o-uhrade-${cislo}.pdf`, content: pdfBuffer }]
    );

    res.json({ ok: true, cislo, poslanoNa: emailCisty, emailOdeslan: odeslano });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Historie jednotlivých plateb/vratek k rezervaci (jen pro čtení) — pro zobrazení
// v detailu rezervace v adminu.
app.get('/api/admin/rezervace/:id/platby', async (req, res) => {
  try {
    const { rows } = await db.query(
      'SELECT * FROM platby WHERE rezervace_id = $1 ORDER BY vytvoreno ASC, id ASC', [req.params.id]
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Smazání rezervace v jedné transakci s navrácením zůstatku na poukazy, které na
// ni byly uplatněné (viz POST /api/admin/poukazy/:id/uplatnit) — "platby" řádky
// mají na rezervace FK "on delete cascade", takže by jinak smazáním rezervace
// zmizely beze stopy i řádky dokládající čerpání poukazu, a ty peníze by z
// poukazu propadly, i když se masáž fakticky neuskutečnila. Stejný princip jako
// u DELETE /api/admin/prodejna/:id. Zrušený poukaz (stav='zruseny') zůstává
// zrušený — navrácení zůstatku ho samo o sobě znovu neotevírá.
//
// "SELECT ... FOR UPDATE" na řádek rezervace MUSÍ být úplně první dotaz
// transakce, ze dvou důvodů (audit 2026-10-27, živě reprodukováno před opravou):
//  1) Souběžné smazání TÉŽE rezervace dvakrát najednou — bez zámku by oba
//     požadavky přečetly stejný součet "platby" a oba navrátily zůstatek na
//     poukaz, čímž by se peníze vrátily dvakrát. Zámek druhý požadavek zdrží,
//     až první dopíše (smaže řádek); druhý pak svým SELECTem nic nenajde a je
//     to bezpečný no-op (viz "if (!rezervace)" níž) — žádná další změna.
//  2) Souběh s POST /api/admin/poukazy/:id/uplatnit, když se poukaz zrovna
//     uplatňuje NA TUTO rezervaci — ten endpoint taky zamyká řádek rezervace
//     (FOR UPDATE), jen až PO zámku poukazu. Kdyby smazání rezervace čekalo na
//     tenhle zámek PO přečtení "platby" (jako dřív), mohlo by tu čerstvě
//     vloženou platbu vůbec nezachytit a nechat ji zmizet kaskádou beze
//     navrácení zůstatku. Díky zámku na začátku transakce smazání buď čeká,
//     až uplatnění doběhne (a pak vidí novou platbu), nebo uplatnění čeká na
//     smazání (a pak nad už neexistující rezervací selže se standardní 404).
//     Obrácené pořadí zámků (poukaz→rezervace u uplatnit, rezervace→poukaz
//     tady) může ve vzácném souběhu vyvolat uvíznutí (deadlock) — PostgreSQL
//     ho sám detekuje a jednu stranu bezpečně odmítne (chyba/500, žádná
//     poškozená data), nikdy ne tiché zdvojení/ztrátu částky.
app.delete('/api/admin/rezervace/:id', async (req, res) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [rezervace] } = await client.query('SELECT * FROM rezervace WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!rezervace) {
      // Už smazaná (druhým souběžným požadavkem) nebo nikdy neexistovala —
      // bezpečný no-op, žádná změna zůstatků. Zachovává dosavadní chování
      // (endpoint vždy vracel {ok:true}, i když nic nenašel).
      await client.query('COMMIT');
      return res.json({ ok: true });
    }

    // Ochrana proti ztrátě evidence (viz rezervace č. 466, která zmizela z
    // "Provedené masáže" beze stopy): dokončenou masáž nejde smazat NIKDY
    // (ani bez platby), rezervaci s JAKOUKOLI historií platby (i nulovou po
    // vrácení, i poukazovou) nejde smazat, dokud ta historie existuje.
    // Stejná pravidla navíc vynucuje i databáze samotná (FK RESTRICT +
    // trigger, viz schema.sql) — tahle kontrola je jen pro rychlou a
    // srozumitelnou hlášku, ne jediná linie obrany.
    const { rows: [{ pocet: pocetPlateb }] } = await client.query(
      'SELECT count(*) AS pocet FROM platby WHERE rezervace_id = $1', [req.params.id]
    );
    const melaHistoriiPlateb = Number(pocetPlateb) > 0;
    if (rezervace.stav === 'dokoncena') {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Dokončenou masáž nelze trvale smazat (ztratila by se evidence provedené služby). Použijte zrušení (stav "Zrušeno") nebo vraťte platbu, pokud je potřeba opravit účetnictví.' });
    }
    if (melaHistoriiPlateb) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Rezervaci s evidovanou platbou (i vrácenou) nelze trvale smazat (ztratila by se účetní historie). Nejdřív vraťte platbu, pokud je potřeba, a rezervaci zrušte (stav "Zrušeno") místo smazání.' });
    }

    // Smazání je povolené (nedokončená, bez jakékoli platby) — audit zápisu
    // (co a kdy zmizelo, bez osobních údajů) teď provádí VÝHRADNĚ databázový
    // trigger (rezervace_audit_smazani, schema.sql), ne appka — ať se
    // zachytí i přímý SQL DELETE, ne jen tahle cesta, a ať nevznikne
    // duplicitní záznam.

    // Od zavedení ochrany výš je tohle ve skutečnosti nedosažitelné — pokud
    // by tu nějaký řádek byl, "melaHistoriiPlateb" by už dřív zablokovalo
    // smazání. Zůstává to tu beze změny (čitelnost/historie kódu), ne jako
    // záměrně mrtvý kód k úklidu.
    const { rows: platbyPoukazem } = await client.query(
      `SELECT poukaz_id, SUM(castka) AS castka FROM platby
       WHERE rezervace_id = $1 AND zpusob_platby = 'poukaz' AND poukaz_id IS NOT NULL
       GROUP BY poukaz_id
       ORDER BY poukaz_id`,
      [req.params.id]
    );
    for (const radek of platbyPoukazem) {
      const { rows: [poukaz] } = await client.query('SELECT * FROM poukazy WHERE id = $1 FOR UPDATE', [radek.poukaz_id]);
      if (!poukaz) continue;
      const novyZustatek = Math.min(Number(poukaz.hodnota), Number(poukaz.zustatek) + Number(radek.castka));
      const novyStav = poukaz.stav === 'zruseny' ? 'zruseny' : (novyZustatek >= Number(poukaz.hodnota) ? 'aktivni' : 'castecne_vyuzity');
      await client.query(
        `UPDATE poukazy SET zustatek = $1, stav = $2, uzavreno_kdy = CASE WHEN $2 = 'zruseny' THEN uzavreno_kdy ELSE NULL END WHERE id = $3`,
        [novyZustatek, novyStav, poukaz.id]
      );
    }
    if (platbyPoukazem.length) {
      await client.query('DELETE FROM poukazy_historie WHERE rezervace_id = $1', [req.params.id]);
    }
    // Sleva z akce „Stromeček“ se vrací do stropu (záznam zůstává jako 'vraceno')
    await vratitPromoVyuziti(client, 'rezervace', rezervace.id, 'Rezervace smazána');
    await client.query('DELETE FROM rezervace WHERE id = $1', [req.params.id]);
    await client.query('COMMIT');
    odstranitUdalost(rezervace).catch(() => {});
    res.json({ ok: true });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Čtecí přehled auditu ochrany mazání/dokončených rezervací (viz
// rezervace_ochrana_udalosti ve schema.sql) — jen pro zpětné zjištění "co a
// kdy zmizelo z evidence provedených masáží", žádný zápis. Bez osobních
// údajů (tabulka samotná žádné neobsahuje).
app.get('/api/admin/rezervace-ochrana-udalosti', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM rezervace_ochrana_udalosti ORDER BY kdy DESC, id DESC LIMIT 200');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Pracovní doba --
app.get('/api/admin/pracovni-doba', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM pracovni_doba ORDER BY den_v_tydnu');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.put('/api/admin/pracovni-doba/:den', async (req, res) => {
  const { otevreno_od, otevreno_do, pauza_od, pauza_do, aktivni } = req.body || {};
  try {
    // otevreno_od/otevreno_do jsou v DB "not null" — u neaktivního dne (např. neděle)
    // se ale v adminu čas klidně nechává prázdný. Prázdnou hodnotu proto nezapisujeme
    // a necháme sloupci jeho dosavadní hodnotu, ať uložení nespadne na chybě databáze.
    await db.query(
      `UPDATE pracovni_doba SET
         otevreno_od = COALESCE(NULLIF($1,'')::time, otevreno_od),
         otevreno_do = COALESCE(NULLIF($2,'')::time, otevreno_do),
         pauza_od = $3, pauza_do = $4, aktivni = $5
       WHERE den_v_tydnu = $6`,
      [otevreno_od, otevreno_do, pauza_od || null, pauza_do || null, aktivni, req.params.den]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Prodej dárkových poukazů — aktuální režim pro admin.
app.get('/api/admin/poukazy/rezim', async (req, res) => {
  try {
    res.json({ rezim: await ziskatEfektivniPoukazyRezim() });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Nastavení (klíč/hodnota) --
app.get('/api/admin/nastaveni', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM nastaveni');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
// Krok 3b, bezpečnostní oprava — klíče "eet_*" (aktivace evidence/odesílání)
// se NESMÍ dát změnit přes tenhle obecný endpoint, i když ho admin.html dnes
// na EET nikdy nevolá — chráníme se proti přímému API požadavku, ne proti
// omylu v UI. Jediný povolený způsob změny EET přepínačů je přímý databázový
// zásah (migrace nebo ruční SQL), nikdy administrační API.
function jeEetKlic(klic) {
  return /^eet_/i.test(klic);
}
const CHYBA_EET_KLIC_ZAKAZAN = { chyba: 'Nastavení EET (klíče začínající "eet_") nelze měnit přes administraci.' };
app.put('/api/admin/nastaveni/:klic', async (req, res) => {
  if (jeEetKlic(req.params.klic)) return res.status(403).json(CHYBA_EET_KLIC_ZAKAZAN);
  const { hodnota } = req.body || {};
  if (!hodnota) return res.status(400).json({ chyba: 'Chybí hodnota.' });
  if (req.params.klic === 'poukazy_rezim' && !POUKAZY_REZIM_POVOLENE.includes(hodnota)) {
    return res.status(400).json({ chyba: 'Neplatný režim poukazů — povoleno je bezny/elektronicky/pozastaveno.' });
  }
  try {
    await db.query(
      'INSERT INTO nastaveni (klic, hodnota) VALUES ($1,$2) ON CONFLICT (klic) DO UPDATE SET hodnota = $2',
      [req.params.klic, hodnota]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
app.delete('/api/admin/nastaveni/:klic', async (req, res) => {
  // Stejná ochrana i u mazání — smazání např. "eet_odesilani_pozastaveno"
  // by jeho hodnotu udělalo neznámou/nedefinovanou, ne bezpečně "true".
  if (jeEetKlic(req.params.klic)) return res.status(403).json(CHYBA_EET_KLIC_ZAKAZAN);
  try {
    await db.query('DELETE FROM nastaveni WHERE klic = $1', [req.params.klic]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// ── Krok 3e: samostatné, úzké EET admin API ──
// Výslovná výjimka z pravidla výš ("eet_* klíče nelze měnit přes obecný
// administrační endpoint") — tohle NENÍ obecný endpoint, je to jediné,
// úzce zaměřené místo pro přepnutí EET, s vlastními kontrolami (nejde
// aktivovat bez EIČ/certifikátu), ne obecná cesta k libovolné hodnotě.
app.get('/api/admin/eet/stav', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT klic, hodnota FROM nastaveni WHERE klic IN ('eet_evidence_zapnuta','eet_odesilani_pozastaveno','eet_aktivovano_od','eet_eic_popl','eet_id_jednotky','eet_id_pokl','eet_max_pokusu')`
    );
    const m = {};
    rows.forEach(r => { m[r.klic] = r.hodnota; });

    const produkcniOpts = ziskatProdukcniEetOpts();
    let certifikat = null;
    if (produkcniOpts) {
      try {
        const x509 = new crypto.X509Certificate(produkcniOpts.certificatePem);
        certifikat = { subjekt: x509.subject, platnyOd: x509.validFrom, platnyDo: x509.validTo };
      } catch (e) {
        certifikat = { chyba: `Certifikát na serveru je neplatný: ${e.message}` };
      }
    }

    // Etapa 4 — opravené statistiky: 'odeslano' je ve skutečnosti mrtvý stav
    // (nikdy ho eet_zapsat_vysledek nezapisuje, synchronní tok jde rovnou na
    // potvrzeno/chyba/nejiste), proto se dál neukazuje. Nově vidět i kolik
    // SKUTEČNĚ potvrzených tržeb je (dřív ukazovalo vždycky 0) a kolik je
    // "nejiste" (timeout/síťová chyba — čeká na doražení frontou, ne trvalá
    // chyba) a "rucne_vyreseno" (admin to vyřešil mimo frontu).
    const { rows: [pocty] } = await db.query(
      `SELECT count(*) FILTER (WHERE stav_evidence = 'nova') AS ceka,
              count(*) FILTER (WHERE stav_evidence = 'nejiste') AS nejiste,
              count(*) FILTER (WHERE stav_evidence = 'chyba') AS chyba,
              count(*) FILTER (WHERE stav_evidence = 'potvrzeno') AS potvrzeno,
              count(*) FILTER (WHERE stav_evidence = 'rucne_vyreseno') AS rucne_vyreseno
       FROM evidovana_trzba`
    );

    res.json({
      eicPopl: m.eet_eic_popl || '',
      idJednotky: m.eet_id_jednotky || '',
      idPokl: m.eet_id_pokl || '',
      zapnuta: m.eet_evidence_zapnuta === 'true',
      pozastaveno: m.eet_odesilani_pozastaveno !== 'false',
      aktivovanoOd: m.eet_aktivovano_od || '',
      maxPokusu: Number(m.eet_max_pokusu) || 10,
      certifikatNaServeru: !!produkcniOpts,
      certifikat,
      trzby: {
        ceka: Number(pocty.ceka),
        nejiste: Number(pocty.nejiste),
        chyba: Number(pocty.chyba),
        potvrzeno: Number(pocty.potvrzeno),
        rucneVyreseno: Number(pocty.rucne_vyreseno)
      }
    });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// EET Etapa 4 — konkrétní tržby, které potřebují ruční pozornost (trvalá
// chyba NEBO nejistý výsledek čekající na doražení frontou) — doplňuje
// agregátní počty výš o to, KTERÉ konkrétní tržby za nimi stojí, s
// posledním chybovým hlášením FS (eet_odeslani) a obchodními zdroji, co
// za ně stojí, ať admin vidí, co se skutečně stalo, ne jen holé číslo.
app.get('/api/admin/eet/problemove-trzby', async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT t.id, t.stav_evidence, t.celk_trzba, t.dat_trzby, t.vytvoreno, t.porad_cis,
             t.rucni_reset_kdy, t.rucni_reset_poznamka,
             posledni.chyba_kod, posledni.chyba_text, posledni.http_status, posledni.odeslano_kdy AS posledni_pokus_kdy,
             zdroje.zdroje
      FROM evidovana_trzba t
      LEFT JOIN LATERAL (
        SELECT chyba_kod, chyba_text, http_status, odeslano_kdy
        FROM eet_odeslani WHERE evidovana_trzba_id = t.id ORDER BY odeslano_kdy DESC LIMIT 1
      ) posledni ON true
      LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object('zdroj_typ', z.zdroj_typ, 'zdroj_id', z.zdroj_id, 'castka', z.castka)) AS zdroje
        FROM evidovana_trzba_zdroje z WHERE z.evidovana_trzba_id = t.id
      ) zdroje ON true
      WHERE t.stav_evidence IN ('chyba','nejiste')
      ORDER BY t.vytvoreno
    `);
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// EET Etapa 4 — bezpečné ruční opakování odeslání JEDNÉ konkrétní tržby.
// 'chyba' se nejdřív musí vědomě (s poznámkou) vrátit do fronty
// (eet_znovu_zaradit_do_fronty — stejná funkce jako by použil budoucí
// skript/worker, auditní stopa), 'nova'/'nejiste' už ve frontě jsou a jde
// rovnou zkusit odeslat hned. Respektuje vypnuté/pozastavené EET — zjistí
// se napřed (zkontrolovatPrepinaceOdesilani) a odesílání se jasně odmítne,
// místo aby to zjistila až zpracovatZamcenouTrzbu obecnou výjimkou. Žádná
// nová ochrana proti duplicitám navíc — používá PŘESNĚ stejné DB zamykání
// (aktualni_pokus_id CAS) jako okamžité odeslání i záložní worker, takže
// dvojí odeslání stejné tržby je vyloučené stejně jako všude jinde.
app.post('/api/admin/eet/trzby/:id/opakovat-odeslani', async (req, res) => {
  const { poznamka } = req.body || {};
  try {
    const { rows: [trzba] } = await db.query('SELECT stav_evidence FROM evidovana_trzba WHERE id = $1', [req.params.id]);
    if (!trzba) return res.status(404).json({ chyba: 'Evidovaná tržba nebyla nalezena.' });

    const { znovuZaraditDoFronty, odeslatIhned, zkontrolovatPrepinaceOdesilani } = require('./eet/odesilaci-sluzba');
    const prepinace = await zkontrolovatPrepinaceOdesilani(db);
    if (!prepinace.povoleno) {
      return res.status(400).json({ chyba: `EET odesílání je teď vypnuté/pozastavené (${prepinace.duvod}) — ruční odeslání teď není možné.` });
    }

    if (trzba.stav_evidence === 'chyba') {
      if (!poznamka || !String(poznamka).trim()) {
        return res.status(400).json({ chyba: 'Zadejte prosím poznámku, co bylo opraveno (auditní záznam).' });
      }
      const ok = await znovuZaraditDoFronty(db, req.params.id, poznamka);
      if (!ok) return res.status(409).json({ chyba: 'Tržba mezitím změnila stav — obnov stránku a zkus to znovu.' });
    } else if (trzba.stav_evidence !== 'nova' && trzba.stav_evidence !== 'nejiste') {
      return res.status(400).json({ chyba: `Tržbu ve stavu „${trzba.stav_evidence}“ nelze ručně odeslat.` });
    }

    const opts = await ziskatEetOdesilaciOpty();
    if (!opts) {
      return res.json({ ok: true, odeslanoIhned: false, info: 'Tržba je zařazená ve frontě, ale na serveru chybí konfigurace pro okamžité odeslání (certifikát/mock) — odešle ji až worker.' });
    }
    const vysledek = await odeslatIhned(db, req.params.id, opts);
    if (!vysledek.zamceno) {
      return res.status(409).json({ chyba: 'Tržbu se právě nepodařilo zamknout (možná ji zpracovává jiný proces) — zkus to za chvíli znovu.' });
    }
    res.json({ ok: true, odeslanoIhned: true, stav: vysledek.stav });
  } catch (e) { res.status(400).json({ chyba: e.message }); }
});

// EET Etapa 4 — ruční spuštění dohledu z adminu (bez čekání na cron níž) —
// volá STEJNOU funkci jako budoucí cron, takže sdílí stejnou anti-flood
// ochranu (eet_dohled_stav) — dvojí spuštění nablízko sebe nepošle e-mail
// dvakrát.
app.post('/api/admin/eet/dohled/zkontrolovat', async (req, res) => {
  try {
    const vysledek = await zkontrolovatEetDohled();
    res.json({ ok: true, ...vysledek });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.post('/api/admin/eet/aktivovat', async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT klic, hodnota FROM nastaveni WHERE klic IN ('eet_eic_popl','eet_id_jednotky','eet_id_pokl')`);
    const m = {};
    rows.forEach(r => { m[r.klic] = r.hodnota; });
    const eicPopl = m.eet_eic_popl || '';
    const idJednotky = m.eet_id_jednotky || '';
    const idPokl = m.eet_id_pokl || '';
    const { MASKY } = require('./eet/xml-zprava');
    if (!eicPopl) {
      return res.status(400).json({ chyba: 'Chybí EIČ poplatníka (nastaveni.eet_eic_popl) — aktivace není možná.' });
    }
    if (!idJednotky || !MASKY.idJednotky.test(idJednotky)) {
      return res.status(400).json({ chyba: `Chybí nebo neplatné číslo provozovny (nastaveni.eet_id_jednotky) — musí to být jen číslice, nezačínající nulou. Aktuální hodnota: "${idJednotky}".` });
    }
    if (!idPokl || !MASKY.retezec20.test(idPokl)) {
      return res.status(400).json({ chyba: `Chybí nebo neplatné označení pokladny (nastaveni.eet_id_pokl) — max. 20 znaků (písmena/číslice/".,:;/#-_ "). Aktuální hodnota: "${idPokl}".` });
    }
    if (!ziskatProdukcniEetOpts()) {
      return res.status(400).json({ chyba: 'Na serveru chybí produkční certifikát (EET_CERT_PEM/EET_KEY_PEM) — aktivace není možná.' });
    }
    const dnes = new Date().toISOString().slice(0, 10);
    await db.query(`INSERT INTO nastaveni (klic, hodnota) VALUES ('eet_evidence_zapnuta','true') ON CONFLICT (klic) DO UPDATE SET hodnota = 'true'`);
    await db.query(`INSERT INTO nastaveni (klic, hodnota) VALUES ('eet_odesilani_pozastaveno','false') ON CONFLICT (klic) DO UPDATE SET hodnota = 'false'`);
    await db.query(`INSERT INTO nastaveni (klic, hodnota) VALUES ('eet_aktivovano_od',$1) ON CONFLICT (klic) DO UPDATE SET hodnota = $1`, [dnes]);
    console.log(`EET AKTIVOVÁNO přes admin panel (${dnes}) — od teď se evidují a odesílají skutečné tržby.`);
    res.json({ ok: true, aktivovanoOd: dnes });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Nastaví číslo provozovny (id_jednotky, přiděluje finanční správa při
// registraci provozovny) a označení pokladny (id_pokl, volí si poplatník
// sám, libovolný řetězec dle masky) — stejná sada, co EIČ, ale ty se
// nastavovaly jen přímým zásahem do DB. Validuje stejnými maskami, jaké
// pak skutečně kontroluje sestavitXmlTrzby (eet/xml-zprava.js), aby
// neplatná hodnota nemohla projít až do první skutečné zprávy.
app.post('/api/admin/eet/zakladni-udaje', async (req, res) => {
  try {
    const { idJednotky, idPokl } = req.body || {};
    const { MASKY } = require('./eet/xml-zprava');
    if (!idJednotky || !MASKY.idJednotky.test(String(idJednotky))) {
      return res.status(400).json({ chyba: 'Číslo provozovny musí být jen číslice, nezačínající nulou (např. "123").' });
    }
    if (!idPokl || !MASKY.retezec20.test(String(idPokl))) {
      return res.status(400).json({ chyba: 'Označení pokladny smí mít max. 20 znaků (písmena, číslice, ".,:;/#-_ ").' });
    }
    await db.query(`INSERT INTO nastaveni (klic, hodnota) VALUES ('eet_id_jednotky',$1) ON CONFLICT (klic) DO UPDATE SET hodnota = $1`, [String(idJednotky)]);
    await db.query(`INSERT INTO nastaveni (klic, hodnota) VALUES ('eet_id_pokl',$1) ON CONFLICT (klic) DO UPDATE SET hodnota = $1`, [String(idPokl)]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.post('/api/admin/eet/pozastavit', async (req, res) => {
  // Nouzová brzda — jen zastaví ODESÍLÁNÍ, evidence (eet_evidence_zapnuta)
  // zůstává, jak byla; žádné předpoklady, vždy dostupné.
  try {
    await db.query(`INSERT INTO nastaveni (klic, hodnota) VALUES ('eet_odesilani_pozastaveno','true') ON CONFLICT (klic) DO UPDATE SET hodnota = 'true'`);
    console.log('EET odesílání POZASTAVENO přes admin panel.');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// EET Etapa 1 — platby s nevyřešenou kontaktností (viz urcitKontaktniProEet/
// zaevidovatEetZdroj výš), čekající na ruční dořešení adminem.
app.get('/api/admin/eet/nevyresene-kontaktnosti', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT * FROM eet_nevyresena_kontaktnost WHERE vyreseno_kdy IS NULL ORDER BY zjisteno_kdy`
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
app.post('/api/admin/eet/nevyresene-kontaktnosti/:id/vyresit', async (req, res) => {
  const { kontaktni, poznamka } = req.body || {};
  if (kontaktni !== true && kontaktni !== false) {
    return res.status(400).json({ chyba: 'Zadejte prosím, jestli šlo o kontaktní platbu (ano/ne).' });
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const vysledek = await vyresitNevyresenouKontaktnost(client, req.params.id, kontaktni, poznamka);
    if (vysledek.chyba) { await client.query('ROLLBACK'); return res.status(400).json(vysledek); }
    await client.query('COMMIT');
    res.json(vysledek);
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// -- E-mailové šablony (Fáze 9C) --
// Vrátí všech 6 šablon — pro každou buď upravenou verzi z DB, nebo vestavěný
// výchozí text (merge, ne jen to, co admin někdy uložil), plus metadata
// (lidský název, dostupné proměnné) pro editor v adminu.
app.get('/api/admin/email-sablony', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT klic, predmet, telo, upraveno FROM email_sablony');
    const ulozene = Object.fromEntries(rows.map(r => [r.klic, r]));
    const vse = Object.keys(VYCHOZI_SABLONY).map(klic => ({
      klic,
      nazev: SABLONY_META[klic].nazev,
      promenne: SABLONY_META[klic].promenne,
      predmet: ulozene[klic] ? ulozene[klic].predmet : VYCHOZI_SABLONY[klic].predmet,
      telo: ulozene[klic] ? ulozene[klic].telo : VYCHOZI_SABLONY[klic].telo,
      upraveno: ulozene[klic] ? ulozene[klic].upraveno : null
    }));
    res.json(vse);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
app.put('/api/admin/email-sablony/:klic', async (req, res) => {
  const { predmet, telo } = req.body || {};
  if (!VYCHOZI_SABLONY[req.params.klic]) return res.status(404).json({ chyba: 'Neznámá šablona.' });
  if (!predmet || !predmet.trim() || !telo || !telo.trim()) {
    return res.status(400).json({ chyba: 'Vyplňte prosím předmět i tělo e-mailu.' });
  }
  if (predmet.length > 200 || telo.length > 10000) {
    return res.status(400).json({ chyba: 'Předmět nebo tělo e-mailu je příliš dlouhé.' });
  }
  try {
    await db.query(
      `INSERT INTO email_sablony (klic, predmet, telo, upraveno) VALUES ($1,$2,$3,now())
       ON CONFLICT (klic) DO UPDATE SET predmet = $2, telo = $3, upraveno = now()`,
      [req.params.klic, predmet.trim(), telo]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
// Vrátí šablonu zpět na vestavěný výchozí text (smaže uloženou úpravu).
app.delete('/api/admin/email-sablony/:klic', async (req, res) => {
  if (!VYCHOZI_SABLONY[req.params.klic]) return res.status(404).json({ chyba: 'Neznámá šablona.' });
  try {
    await db.query('DELETE FROM email_sablony WHERE klic = $1', [req.params.klic]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
// Pošle NA ADRESU, KTEROU ZADÁ ADMIN, náhled šablony se vzorovými (ne
// reálnými) daty — ať si Alena ověří, jak e-mail skutečně vypadá, než ho
// pustí na živé klientky. Používá přímo tělo/předmět z requestu (ne to, co
// už je v DB), takže jde otestovat i rozepsanou úpravu před uložením.
app.post('/api/admin/email-sablony/:klic/test', async (req, res) => {
  const { email, predmet, telo } = req.body || {};
  if (!email || !email.includes('@')) return res.status(400).json({ chyba: 'Zadejte prosím platný e-mail pro zaslání testu.' });
  if (!VYCHOZI_SABLONY[req.params.klic]) return res.status(404).json({ chyba: 'Neznámá šablona.' });
  const vzor = {
    jmeno: 'Jana Nováková', masaz: 'Rekondiční masáž – Záda + šíje',
    datum: formatDatumCz(new Date().toISOString().slice(0, 10)), cas: '10:00–10:45', cena: '890 Kč'
  };
  const predmetFinal = vyplnitSablonu(predmet || VYCHOZI_SABLONY[req.params.klic].predmet, vzor);
  const htmlFinal = emailSablona(vyplnitSablonu(telo || VYCHOZI_SABLONY[req.params.klic].telo, vzor));
  const odeslano = await odeslatEmail(email, '[TEST] ' + predmetFinal, htmlFinal);
  if (!odeslano) return res.status(500).json({ chyba: 'Odeslání testovacího e-mailu se nepodařilo.' });
  res.json({ ok: true });
});

// -- Provozní výjimky (dovolená, svátky) --
app.get('/api/admin/vyjimky', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM provozni_vyjimky ORDER BY datum_od DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
// otevreno_od/otevreno_do jsou nepovinné — když se vyplní, výjimka pro daný den
// (dny) nastaví vlastní otevírací dobu místo běžného týdenního rozvrhu (např.
// jeden den v měsíci delší otevřeno). Bez nich je to jako dřív — celý den zavřeno.
app.post('/api/admin/vyjimky', async (req, res) => {
  const { datum_od, datum_do, popis, otevreno_od, otevreno_do } = req.body || {};
  if (!datum_od || !datum_do) return res.status(400).json({ chyba: 'Zadejte datum od a do.' });
  try {
    const { rows: [vyjimka] } = await db.query(
      'INSERT INTO provozni_vyjimky (datum_od, datum_do, popis, otevreno_od, otevreno_do) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [datum_od, datum_do, popis || null, otevreno_od || null, otevreno_do || null]
    );
    res.json({ ok: true, vyjimka });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
app.put('/api/admin/vyjimky/:id', async (req, res) => {
  const { datum_od, datum_do, popis, otevreno_od, otevreno_do } = req.body || {};
  if (!datum_od || !datum_do) return res.status(400).json({ chyba: 'Zadejte datum od a do.' });
  try {
    const { rows: [vyjimka] } = await db.query(
      'UPDATE provozni_vyjimky SET datum_od = $1, datum_do = $2, popis = $3, otevreno_od = $4, otevreno_do = $5 WHERE id = $6 RETURNING *',
      [datum_od, datum_do, popis || null, otevreno_od || null, otevreno_do || null, req.params.id]
    );
    res.json({ ok: true, vyjimka });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
app.delete('/api/admin/vyjimky/:id', async (req, res) => {
  try {
    await db.query('DELETE FROM provozni_vyjimky WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Varianty poukazů (částka + platnost) --
app.get('/api/admin/poukazy/typy', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM poukazy_typy ORDER BY poradi');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.post('/api/admin/poukazy/typy', async (req, res) => {
  const { hodnota, platnost_mesicu, poradi } = req.body || {};
  if (!hodnota || !platnost_mesicu) return res.status(400).json({ chyba: 'Zadejte hodnotu a platnost v měsících.' });
  try {
    const { rows: [typ] } = await db.query(
      'INSERT INTO poukazy_typy (hodnota, platnost_mesicu, poradi) VALUES ($1,$2,$3) RETURNING *',
      [hodnota, platnost_mesicu, poradi || 0]
    );
    res.json({ ok: true, typ });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.put('/api/admin/poukazy/typy/:id', async (req, res) => {
  const { hodnota, platnost_mesicu } = req.body || {};
  try {
    await db.query('UPDATE poukazy_typy SET hodnota = $1, platnost_mesicu = $2 WHERE id = $3', [hodnota, platnost_mesicu, req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.delete('/api/admin/poukazy/typy/:id', async (req, res) => {
  try {
    await db.query('DELETE FROM poukazy_typy WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Poukazy --
app.get('/api/admin/poukazy', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM poukazy ORDER BY vytvoreno DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Poukaz jde vydat buď na částku (poukaz_typ_id, z "Varianty poukazů"), nebo rovnou
// na konkrétní masáž (cenik_id) — pak se hodnota poukazu vezme přímo z ceníku,
// místo aby se vždycky vynucovala první/vybraná peněžní varianta.
app.post('/api/admin/poukazy', async (req, res) => {
  const { poukaz_typ_id, cenik_id, kupujici_jmeno, kupujici_email, kupujici_telefon, pro_koho, zakoupeno_kde, ucel, zaplaceno, zpusob_platby, kontaktni_platba, idempotency_klic } = req.body || {};
  if (!poukaz_typ_id && !cenik_id) return res.status(400).json({ chyba: 'Vyberte variantu poukazu nebo konkrétní masáž.' });
  // Krok 3b — nepovinný idempotenční klíč, stejný princip zpětné kompatibility
  // jako u ostatních plateb (chybějící = starší administrace, chová se jako dřív).
  const klic = idempotency_klic ? String(idempotency_klic).trim() : null;
  if (klic && klic.length > 100) return res.status(400).json({ chyba: 'Neplatný idempotenční klíč.' });
  const ucelPoukazu = ucel === 'dar' ? 'dar' : 'prodej'; // výchozí "prodej", "dar" jen na výslovnou volbu v adminu
  // Etapa 2 — u daru se platba vůbec neřeší (nikdy nevzniká tržba). U prodeje
  // musí admin výslovně zvolit, zda je zaplaceno hned (a jakou metodou), nebo
  // zatím ne — žádná domněnka, žádné automatické "hotove".
  let stavUhrady = null, zaplacenoKdy = null, zpusobPlatbyFinal = null, kontaktniPlatbaFinal = null;
  if (ucelPoukazu === 'prodej') {
    if (zaplaceno) {
      if (!ZPUSOBY_PLATBY_POUKAZ.includes(zpusob_platby)) {
        return res.status(400).json({ chyba: 'Vyberte prosím skutečný způsob platby.' });
      }
      // Krok 2 — kontaktni_platba se neukládá natvrdo podle metody, ale
      // NENÍ ani tvrdě vyžadovaná (viz shodné zdůvodnění zpětné kompatibility
      // u PATCH /rezervace/:id/platba výš) — chybějící/neplatná hodnota se
      // uloží jako NULL, stejně jako u starších/historických řádků.
      stavUhrady = 'zaplaceno'; zaplacenoKdy = new Date(); zpusobPlatbyFinal = zpusob_platby;
      kontaktniPlatbaFinal = jeKontaktniPlatbaPlatna(kontaktni_platba) ? kontaktni_platba : null;
    } else {
      stavUhrady = 'nezaplaceno';
    }
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Dopočet hodnoty PŘED kontrolou idempotence — čisté SELECTy (cenik/typ),
    // žádný vedlejší účinek, takže je bezpečné je provést dřív, aby šlo
    // porovnat i hodnotu, ne jen kupujici_jmeno (Krok 3b, audit bodu 2).
    let hodnota, platnostMesicu, konkretniMasaz = null;
    if (cenik_id) {
      const { rows: [polozka] } = await client.query('SELECT * FROM cenik WHERE id = $1', [cenik_id]);
      if (!polozka) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Tato masáž nebyla v ceníku nalezena.' }); }
      hodnota = polozka.cena;
      platnostMesicu = 6;
      konkretniMasaz = polozka.skupina + ' – ' + polozka.varianta;
    } else {
      const { rows: [typ] } = await client.query('SELECT * FROM poukazy_typy WHERE id = $1', [poukaz_typ_id]);
      if (!typ) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Tato varianta poukazu nebyla nalezena.' }); }
      hodnota = typ.hodnota;
      platnostMesicu = typ.platnost_mesicu;
    }

    // Krok 3b — kontrola idempotence: shoda klíče MUSÍ sedět i v hodnotě a
    // kupujícím jméně, jinak jde o jiný požadavek se stejným (znovu použitým)
    // klíčem → 409, ne tiché vrácení cizího poukazu.
    if (klic) {
      const { rows: [existujici] } = await client.query('SELECT * FROM poukazy WHERE idempotency_klic = $1', [klic]);
      if (existujici) {
        await client.query('COMMIT');
        const sedi = Number(existujici.hodnota) === Number(hodnota) && (existujici.kupujici_jmeno || null) === (kupujici_jmeno || null);
        if (sedi) return res.json({ ok: true, poukaz: existujici, idempotentni: true });
        return res.status(409).json(CHYBA_IDEMPOTENTNI_KONFLIKT);
      }
      // klíč zatím volný => pokračuje se normálním zápisem níž
    }
    // Klientka (Fáze 6D) — jen pokud je vyplněný telefon; bez telefonu zůstává
    // klientka_id NULL (nelze bezpečně určit jen podle jména/e-mailu).
    const klientkaId = await najitNeboVytvoritKlientku(client, { jmeno: kupujici_jmeno, telefon: kupujici_telefon, email: kupujici_email });

    let poukaz;
    try {
      poukaz = await vytvoritPoukaz(client, {
        hodnota, platnostMesicu, zakoupenoKde: zakoupeno_kde || 'osobne',
        kupujiciJmeno: kupujici_jmeno, kupujiciEmail: kupujici_email, kupujiciTelefon: kupujici_telefon,
        proKoho: pro_koho || null, konkretniMasaz, klientkaId, ucel: ucelPoukazu,
        zpusobPlatby: zpusobPlatbyFinal, stavUhrady, zaplacenoKdy, kontaktniPlatba: kontaktniPlatbaFinal,
        idempotencyKlic: klic
      });
    } catch (e) {
      // Souběh dvou požadavků se STEJNÝM klíčem — stejný princip jako u
      // platby rezervace: unikátní index na poukazy.idempotency_klic je tu
      // skutečná pojistka, SELECT výš je jen rychlý early-exit.
      if (klic && e.code === '23505') {
        await client.query('ROLLBACK');
        const clientOverit = await db.connect();
        try {
          const { rows: [existujici] } = await clientOverit.query('SELECT * FROM poukazy WHERE idempotency_klic = $1', [klic]);
          if (existujici && Number(existujici.hodnota) === Number(hodnota) && (existujici.kupujici_jmeno || null) === (kupujici_jmeno || null)) {
            return res.json({ ok: true, poukaz: existujici, idempotentni: true });
          }
          return res.status(409).json(CHYBA_IDEMPOTENTNI_KONFLIKT);
        } finally {
          clientOverit.release();
        }
      }
      throw e;
    }

    // Krok 3b — EET evidence prodeje poukazu (jen "prodej", ne "dar"; jen
    // když je skutečně zaplaceno PRÁVĚ TEĎ, ne u nezaplaceného/daru).
    let eetVysledekZaevidovani = null;
    if (stavUhrady === 'zaplaceno') {
      const eetCfg = await ziskatEetKonfiguraci(client);
      // Etapa 2 — u poukazu NA ČÁSTKU (hodnotový, konkretni_masaz NULL) se
      // tahle zaplacená hodnota zároveň VYHRAZUJE pro budoucí čerpání
      // (urcenoCerpZuct) — u poukazu na konkrétní masáž se žádné další
      // čerpání neeviduje (viz /uplatnit), takže tam urcenoCerpZuct nemá smysl.
      eetVysledekZaevidovani = await zaevidovatEetZdroj(client, eetCfg, {
        pokladniUdalostId: ziskatPokladniUdalostId(klic),
        smer: 'prijem',
        zdrojTyp: 'poukaz',
        zdrojId: poukaz.id,
        castka: Number(poukaz.hodnota) - Number(poukaz.sleva_kc || 0),
        datTrzby: poukaz.zaplaceno_kdy,
        kontaktni: urcitKontaktniProEet(zpusobPlatbyFinal, kontaktniPlatbaFinal),
        urcenoCerpZuct: poukaz.konkretni_masaz ? null : Number(poukaz.hodnota) - Number(poukaz.sleva_kc || 0)
      });
    }

    await client.query('COMMIT');
    naplanovatOkamziteOdeslaniPoPlatbe(eetVysledekZaevidovani);
    res.json({ ok: true, poukaz });
    if (stavUhrady === 'zaplaceno') {
      odeslatUctenkuEmailem({
        email: poukaz.kupujici_email, jmeno: poukaz.kupujici_jmeno,
        polozky: [{ label: 'Dárkový poukaz' + (poukaz.konkretni_masaz ? ' – ' + poukaz.konkretni_masaz : '') + ' (kód ' + poukaz.kod + ')', hodnota: '' }],
        castka: Number(poukaz.hodnota) - Number(poukaz.sleva_kc || 0), zpusobPlatby: zpusobPlatbyFinal, cislo: poukaz.cislo_paragonu
      });
    }
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Fáze 7G.3 — uzavreno_kdy se udržuje tady atomicky ve stejném UPDATE jako
// stav: přechod na pouzity/zruseny nastaví now(), přechod zpět na
// aktivni/castecne_vyuzity ho vynuluje (viz schema.sql komentář u sloupce).
app.patch('/api/admin/poukazy/:id/stav', async (req, res) => {
  const { stav, zpusob, zpusob_platby, duvod } = req.body || {};
  if (!['aktivni', 'castecne_vyuzity', 'pouzity', 'zruseny'].includes(stav)) return res.status(400).json({ chyba: 'Neplatný stav.' });

  // EET Etapa 3 — zrušení poukazu teď rozlišuje DVA důvody (viz audit storen
  // a vratek, migrace_eet_vratky.sql): 'zneplatneni' (žádné peníze se
  // nevrací) a 'vratka' (vrací se zbylý zůstatek, s vlastní EET evidencí
  // storna). Vlastní transakční větev — ostatní přechody stavu (aktivni/
  // castecne_vyuzity/pouzity) zůstávají beze změny v jednoduché větvi níž.
  //
  // "duvod" je POVINNÝ jen u skutečné vratky (nový, dřív neexistující
  // parametr — nemůže rozbít žádné starší volání). U prostého zneplatnění
  // zůstává nepovinný, ať beze změny fungují všechna starší volání
  // {stav:'zruseny'} (test fixtures, interní úklid), co ho nikdy neposílala —
  // i tak se ale do poukazy_zruseni zapíše auditní záznam (viz níž).
  if (stav === 'zruseny') {
    const zpusobZruseni = zpusob === 'vratka' ? 'vratka' : 'zneplatneni';
    if (zpusobZruseni === 'vratka') {
      if (!duvod || !String(duvod).trim()) return res.status(400).json({ chyba: 'Zadejte prosím důvod zrušení.' });
      if (!['hotove', 'kartou', 'qr', 'prevodem'].includes(zpusob_platby)) {
        return res.status(400).json({ chyba: 'Vyberte prosím způsob vrácení peněz.' });
      }
    }
    const duvodKUlozeni = duvod && String(duvod).trim() ? String(duvod).trim() : '(důvod neuveden)';
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const { rows: [poukaz] } = await client.query('SELECT * FROM poukazy WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!poukaz) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Poukaz nebyl nalezen.' }); }
      if (poukaz.stav === 'zruseny') { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Poukaz je už zrušený.' }); }
      // Poukaz zneplatněný kvůli chybně potvrzené platbě (viz POST
      // .../opravit-chybnou-platbu) je natrvalo uzavřený — žádná další změna
      // stavu, ani zpětná aktivace, už není možná.
      if (poukaz.stav_uhrady === 'zruseno_chybna_platba') {
        await client.query('ROLLBACK');
        return res.status(400).json({ chyba: 'Poukaz byl zneplatněn kvůli chybně potvrzené platbě — stav už nelze měnit.' });
      }
      const zustatekNum = Number(poukaz.zustatek);
      // EET Etapa 3 — vratka smí vrátit NEJVÝŠ to, co bylo skutečně uhrazeno
      // (hodnota − sleva_kc, stejná definice "skutečně zaplaceno" jako všude
      // jinde v kódu, viz EET evidence prodeje poukazu výš) — ne nominální
      // zůstatek. Zlevněný/darovaný poukaz má zůstatek rovný plné hodnotě,
      // i když reálně přišlo méně (nebo nic) peněz; bez tohohle stropu by
      // vratka mohla klientce vyplatit víc hotovosti, než kdy skutečně dala.
      const skutecneZaplacenoNum = Number(poukaz.hodnota) - Number(poukaz.sleva_kc || 0);
      const castkaKVraceni = Math.min(zustatekNum, skutecneZaplacenoNum);
      if (zpusobZruseni === 'vratka') {
        if (zustatekNum <= 0) {
          await client.query('ROLLBACK');
          return res.status(400).json({ chyba: 'Poukaz nemá žádný nevyčerpaný zůstatek k vrácení — použijte zneplatnění.' });
        }
        if (castkaKVraceni <= 0) {
          await client.query('ROLLBACK');
          return res.status(400).json({ chyba: 'Za tento poukaz nebyla přijatá žádná skutečná hotovost k vrácení (zůstatek je jen nominální) — použijte zneplatnění.' });
        }
      } else if (zustatekNum > 0 && poukaz.stav_uhrady !== 'nezaplaceno') {
        // Etapa 2 (audit financnich toku) — zneplatnění poukazu s nevyčerpaným
        // zůstatkem, u kterého peníze buď skutečně přišly (stav_uhrady='zaplaceno'),
        // nebo nevíme jistě, že nepřišly (stav_uhrady IS NULL — historický poukaz),
        // se blokuje, dokud se nezvolí vratka. Jediný bezpečně volný případ
        // zneplatnění je stav_uhrady='nezaplaceno' — tam je jisté, že žádná
        // hotovost nepřišla, takže vrácení peněz nic nevyžaduje.
        await client.query('ROLLBACK');
        return res.status(400).json({ chyba: `Tento poukaz má nevyčerpaný zůstatek ${zustatekNum} Kč a stav úhrady „${poukaz.stav_uhrady || 'neznámý'}“ — zvolte vratku, nebo nejdřív peníze jinak vypořádejte.` });
      }

      // Jednotná řada čísel paragonů (viz pridelitCisloParagonu výš) — jen u
      // skutečné vratky, protože jen tam jde o reálný pohyb peněz s vlastním
      // dokladem; zneplatnění (0 Kč) žádné číslo nedostává.
      const cisloParagonu = zpusobZruseni === 'vratka' ? await pridelitCisloParagonu(client, new Date()) : null;

      // Ochrana proti duplicitě/souběhu: FOR UPDATE zámek na poukazy výš
      // serializuje dva souběžné požadavky na zrušení TÉHOŽ poukazu — druhý
      // se odblokuje až po COMMITu prvního, znovu načte už AKTUALIZOVANÝ
      // řádek a narazí na kontrolu "poukaz.stav === 'zruseny'" o pár řádků
      // výš dřív, než by se vůbec dostal sem (stejný princip jako jinde v
      // kódu). poukaz_id na poukazy_zruseni záměrně NENÍ unique — poukaz jde
      // zrušit víckrát za život (zrušený → vrácen do aktivni → zrušený znovu).
      const { rows: [zruseniRadek] } = await client.query(
        `INSERT INTO poukazy_zruseni (poukaz_id, zpusob, castka, zpusob_platby, cislo_paragonu, duvod) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [req.params.id, zpusobZruseni, zpusobZruseni === 'vratka' ? castkaKVraceni : 0, zpusobZruseni === 'vratka' ? zpusob_platby : null, cisloParagonu, duvodKUlozeni]
      );

      // Skutečná vratka — vlastní EET storno, propojené (je-li to možné) s
      // původní evidovanou tržbou prodeje téhož poukazu (zachování evidenční
      // jednotky, viz audit storen a vratek). Stejný princip jako u vratky
      // platby za rezervaci výš: kontaktnost se u storna neřeší (Etapa 1 se
      // týká jen skutečného příjmu), puvod taky ne (jde o opravu už přijaté
      // platby, ne o nové posouzení jejího původu).
      let eetVysledekZaevidovani = null;
      if (zpusobZruseni === 'vratka') {
        const eetCfg = await ziskatEetKonfiguraci(client);
        eetVysledekZaevidovani = await zaevidovatEetZdroj(client, eetCfg, {
          pokladniUdalostId: ziskatPokladniUdalostId(null),
          smer: 'storno',
          zdrojTyp: 'poukaz_zruseni',
          zdrojId: zruseniRadek.id,
          castka: -castkaKVraceni,
          datTrzby: zruseniRadek.vytvoreno
        });
        if (eetVysledekZaevidovani && eetVysledekZaevidovani.trzba_id) {
          const { rows: [puvodniZdroj] } = await client.query(
            `SELECT evidovana_trzba_id FROM evidovana_trzba_zdroje WHERE zdroj_typ = 'poukaz' AND zdroj_id = $1`,
            [req.params.id]
          );
          if (puvodniZdroj) {
            await client.query(
              `UPDATE evidovana_trzba SET opravuje_trzbu_id = $1 WHERE id = $2 AND opravuje_trzbu_id IS NULL`,
              [puvodniZdroj.evidovana_trzba_id, eetVysledekZaevidovani.trzba_id]
            );
          }
        }
      }

      // "vraceno" (jen u skutečné vratky) natrvalo zamyká poukaz stejně jako
      // 'zruseno_chybna_platba' — peníze už byly vyplacené, takže ani
      // reaktivace, ani další potvrzení platby, ani odeslání e-mailem dál
      // nedávají smysl (viz guardy u PATCH .../stav, potvrdit-platbu a
      // poslat-email).
      await client.query(
        `UPDATE poukazy SET stav = 'zruseny', zustatek = $1, stav_uhrady = CASE WHEN $3 THEN 'vraceno' ELSE stav_uhrady END, uzavreno_kdy = now() WHERE id = $2`,
        [zpusobZruseni === 'vratka' ? 0 : poukaz.zustatek, req.params.id, zpusobZruseni === 'vratka']
      );

      await client.query('COMMIT');
      naplanovatOkamziteOdeslaniPoPlatbe(eetVysledekZaevidovani);
      res.json({ ok: true, poukaz_zruseni: zruseniRadek });
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      res.status(500).json({ chyba: e.message });
    } finally {
      client.release();
    }
    return;
  }

  // Fáze 7G.3 — uzavreno_kdy se udržuje tady atomicky ve stejném UPDATE jako
  // stav: přechod na pouzity nastaví now(), přechod zpět na aktivni/
  // castecne_vyuzity ho vynuluje (viz schema.sql komentář u sloupce).
  try {
    const { rows: [existujici] } = await db.query('SELECT stav_uhrady FROM poukazy WHERE id = $1', [req.params.id]);
    if (!existujici) return res.status(404).json({ chyba: 'Poukaz nebyl nalezen.' });
    if (existujici.stav_uhrady === 'zruseno_chybna_platba') {
      return res.status(400).json({ chyba: 'Poukaz byl zneplatněn kvůli chybně potvrzené platbě — stav už nelze měnit.' });
    }
    // EET Etapa 3 — poukaz po SKUTEČNÉ vratce (peníze už vyplacené, viz
    // poukazy_zruseni) nesmí jít reaktivovat touhle obecnou větví (ta jinak
    // dovoluje libovolný návrat do aktivni/castecne_vyuzity/pouzity) — bez
    // týhle kontroly by šel vrátit do 'aktivni' a znovu uplatnit, přestože
    // byl už jednou proplacen zpátky.
    if (existujici.stav_uhrady === 'vraceno') {
      return res.status(400).json({ chyba: 'Poukaz byl zrušen s vratkou peněz — stav už nelze měnit.' });
    }
    const { rowCount } = await db.query(
      `UPDATE poukazy SET stav = $1, uzavreno_kdy = CASE WHEN $1 = 'pouzity' THEN now() ELSE NULL END WHERE id = $2`,
      [stav, req.params.id]
    );
    if (!rowCount) return res.status(404).json({ chyba: 'Poukaz nebyl nalezen.' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Ruční úprava už VYDANÉHO poukazu — "pro koho", vzhled (šablona) a datum
// platnosti. Typicky když se obdarovaná osoba k poukazu dostane později, než
// kdy byl zakoupen (např. vánoční dárek) a majitelka chce posunout platnost
// od skutečného předání, nebo si zákaznice ještě před vyzvednutím rozmyslí
// šablonu. Hodnota/zůstatek/kód/stav se tu NEupravují — pro ty existují
// samostatné (bezpečnější) endpointy výš. Platnost lze upravit jen u
// aktivního/částečně využitého poukazu — u uzavřeného (použitý/zrušený) by
// to nic neznamenalo; "pro koho" a šablona jdou upravit vždy (čistě popisné).
app.patch('/api/admin/poukazy/:id', async (req, res) => {
  const { pro_koho, sablona, platnost_do, zpusob_doruceni } = req.body || {};
  const sloupce = [];
  const hodnoty = [];
  let i = 1;

  if (pro_koho !== undefined) {
    if (pro_koho && pro_koho.length > 500) return res.status(400).json({ chyba: '"Pro koho" je příliš dlouhé.' });
    sloupce.push(`pro_koho = $${i++}`); hodnoty.push(pro_koho || null);
  }
  if (sablona !== undefined) {
    if (!['klasicky', 'vanocni'].includes(sablona)) return res.status(400).json({ chyba: 'Neplatná šablona poukazu.' });
    sloupce.push(`sablona = $${i++}`); hodnoty.push(sablona);
  }
  if (zpusob_doruceni !== undefined) {
    if (!['osobne', 'email'].includes(zpusob_doruceni)) return res.status(400).json({ chyba: 'Neplatný způsob doručení.' });
    sloupce.push(`zpusob_doruceni = $${i++}`); hodnoty.push(zpusob_doruceni);
  }
  let kontrolaStavuProPlatnost = false;
  if (platnost_do !== undefined) {
    if (!platnost_do) return res.status(400).json({ chyba: 'Zadejte prosím nové datum platnosti.' });
    const datum = new Date(platnost_do);
    if (Number.isNaN(datum.getTime())) return res.status(400).json({ chyba: 'Zadejte prosím platné datum.' });
    sloupce.push(`platnost_do = $${i++}`); hodnoty.push(platnost_do);
    kontrolaStavuProPlatnost = true;
  }
  if (!sloupce.length) return res.status(400).json({ chyba: 'Žádná změna k uložení.' });

  try {
    const { rows: [poukaz] } = await db.query('SELECT stav FROM poukazy WHERE id = $1', [req.params.id]);
    if (!poukaz) return res.status(404).json({ chyba: 'Poukaz nebyl nalezen.' });
    if (kontrolaStavuProPlatnost && !['aktivni', 'castecne_vyuzity'].includes(poukaz.stav)) {
      return res.status(400).json({ chyba: 'Platnost lze upravit jen u aktivního nebo částečně využitého poukazu.' });
    }
    hodnoty.push(req.params.id);
    const { rows: [aktualizovany] } = await db.query(
      `UPDATE poukazy SET ${sloupce.join(', ')} WHERE id = $${i} RETURNING *`,
      hodnoty
    );
    res.json({ ok: true, poukaz: aktualizovany });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Etapa 2 — skutečně nová platba za poukaz, zaznamenaná PRÁVĚ TEĎ. Platí pro
// poukaz čekající na platbu (stav_uhrady='nezaplaceno', typicky vyřízená
// žádost z webu) i pro historický poukaz (stav_uhrady IS NULL), pokud si
// admin je jistá, že se teprve TEĎ platí poprvé — ne pro dodatečné doplnění
// už dřív proběhlé platby (na to je samostatný endpoint níže).
// zaplaceno_zpetne=false → počítá se v kategorii B i F (skutečný nový pohyb
// peněz), na rozdíl od zpětného doplnění historie.
app.patch('/api/admin/poukazy/:id/potvrdit-platbu', async (req, res) => {
  const { zpusob_platby, kontaktni_platba } = req.body || {};
  if (!ZPUSOBY_PLATBY_POUKAZ.includes(zpusob_platby)) {
    return res.status(400).json({ chyba: 'Vyberte prosím skutečný způsob platby.' });
  }
  // Krok 2 — kontaktni_platba se neukládá natvrdo podle metody, ale NENÍ
  // ani tvrdě vyžadovaná (viz shodné zdůvodnění zpětné kompatibility u
  // PATCH /rezervace/:id/platba výš) — chybějící/neplatná hodnota se uloží
  // jako NULL.
  const kontaktniPlatbaKUlozeni = jeKontaktniPlatbaPlatna(kontaktni_platba) ? kontaktni_platba : null;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [poukaz] } = await client.query('SELECT * FROM poukazy WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!poukaz) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Poukaz nebyl nalezen.' }); }
    if (poukaz.ucel !== 'prodej') { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Platbu lze potvrdit jen u prodaného poukazu.' }); }
    if (poukaz.stav_uhrady === 'zaplaceno') { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Tento poukaz je už zaznamenaný jako zaplacený.' }); }
    if (poukaz.stav_uhrady === 'zruseno_chybna_platba') { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Poukaz byl zneplatněn kvůli chybně potvrzené platbě — platbu už nelze znovu potvrdit.' }); }
    // EET Etapa 3 — poukaz po skutečné vratce (peníze už vyplacené) nesmí
    // jít "znovu potvrdit jako zaplacený" — jinak by šel znovu uplatnit po
    // reaktivaci (viz guard u PATCH .../stav).
    if (poukaz.stav_uhrady === 'vraceno') { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Poukaz byl zrušen s vratkou peněz — platbu už nelze znovu potvrdit.' }); }
    const cisloParagonu = await pridelitCisloParagonu(client, new Date());
    const { rows: [aktualizovany] } = await client.query(
      `UPDATE poukazy SET stav_uhrady = 'zaplaceno', zpusob_platby = $1, zaplaceno_kdy = now(), zaplaceno_zpetne = false, kontaktni_platba = $3, cislo_paragonu = $4 WHERE id = $2 RETURNING *`,
      [zpusob_platby, req.params.id, kontaktniPlatbaKUlozeni, cisloParagonu]
    );
    // Krok 3b — EET evidence (bezpečné i bez idempotency_klic: souběžné
    // potvrzení stejného poukazu chrání "FOR UPDATE" zámek výš + kontrola
    // stav_uhrady, druhý požadavek nikdy nedojde až sem).
    const eetCfg = await ziskatEetKonfiguraci(client);
    const eetVysledekZaevidovani = await zaevidovatEetZdroj(client, eetCfg, {
      pokladniUdalostId: ziskatPokladniUdalostId(null),
      smer: 'prijem',
      zdrojTyp: 'poukaz',
      zdrojId: aktualizovany.id,
      castka: Number(aktualizovany.hodnota) - Number(aktualizovany.sleva_kc || 0),
      datTrzby: aktualizovany.zaplaceno_kdy,
      kontaktni: urcitKontaktniProEet(zpusob_platby, kontaktniPlatbaKUlozeni),
      // Etapa 2 — stejný princip jako u POST /admin/poukazy výš.
      urcenoCerpZuct: aktualizovany.konkretni_masaz ? null : Number(aktualizovany.hodnota) - Number(aktualizovany.sleva_kc || 0)
    });
    await client.query('COMMIT');
    naplanovatOkamziteOdeslaniPoPlatbe(eetVysledekZaevidovani);
    res.json({ ok: true, poukaz: aktualizovany });
    odeslatUctenkuEmailem({
      email: aktualizovany.kupujici_email, jmeno: aktualizovany.kupujici_jmeno,
      polozky: [{ label: 'Dárkový poukaz' + (aktualizovany.konkretni_masaz ? ' – ' + aktualizovany.konkretni_masaz : '') + ' (kód ' + aktualizovany.kod + ')', hodnota: '' }],
      castka: Number(aktualizovany.hodnota) - Number(aktualizovany.sleva_kc || 0), zpusobPlatby: zpusob_platby, cislo: cisloParagonu
    });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Oprava omylem potvrzené platby (peníze ve skutečnosti nepřišly) — jen pro
// prodaný poukaz se stav_uhrady='zaplaceno', nevyčerpaný (žádné čerpání v
// "platby", zůstatek == hodnota) a BEZ JAKÉHOKOLI záznamu v evidovana_trzba_
// zdroje. Ta poslední podmínka platí bez ohledu na to, jestli je EET právě
// teď zapnuté nebo ne (zaevidovaná tržba z minulosti, i při dnes vypnuté
// evidenci, vyžaduje formální EET storno, ne tenhle endpoint). Nikdy nic
// nemaže, nepřečísluje paragon ani nevytváří vratku — jen natrvalo uzavře
// poukaz (stav='zruseny') a přepíše stav_uhrady na zvláštní hodnotu, která
// se v GET /api/admin/ucetnictvi (ani nikde jinde) nikdy nepočítá jako
// přijatá platba, se zachovanou auditní stopou (kdy, proč, jaký byl stav
// předtím) a beze změny cislo_paragonu/zaplaceno_kdy/zpusob_platby.
app.post('/api/admin/poukazy/:id/opravit-chybnou-platbu', async (req, res) => {
  const { potvrzuji_ze_penize_neprisly, duvod } = req.body || {};
  if (potvrzuji_ze_penize_neprisly !== true) {
    return res.status(400).json({ chyba: 'Chybí výslovné potvrzení, že peníze nepřišly.' });
  }
  if (!duvod || !String(duvod).trim()) {
    return res.status(400).json({ chyba: 'Zadejte prosím důvod opravy.' });
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [poukaz] } = await client.query('SELECT * FROM poukazy WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!poukaz) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Poukaz nebyl nalezen.' }); }
    if (poukaz.ucel !== 'prodej' || poukaz.stav_uhrady !== 'zaplaceno') {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Tenhle poukaz není prodaný a zaznamenaný jako zaplacený — opravu nelze použít.' });
    }
    const { rows: [cerpani] } = await client.query('SELECT count(*)::int AS pocet FROM platby WHERE poukaz_id = $1', [req.params.id]);
    if (Number(poukaz.zustatek) !== Number(poukaz.hodnota) || cerpani.pocet > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Poukaz má historii čerpání — opravu nelze použít, kontaktujte účetní.' });
    }
    const { rows: [eet] } = await client.query(
      `SELECT count(*)::int AS pocet FROM evidovana_trzba_zdroje WHERE zdroj_typ = 'poukaz' AND zdroj_id = $1`,
      [req.params.id]
    );
    if (eet.pocet > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Tato platba je už zaevidovaná v EET — vyžaduje formální EET storno, ne tuhle opravu.' });
    }
    const { rows: [opraveny] } = await client.query(
      `UPDATE poukazy SET
         puvodni_stav_uhrady = stav_uhrady,
         stav_uhrady = 'zruseno_chybna_platba',
         stav = 'zruseny',
         uzavreno_kdy = now(),
         oprava_chybne_platby_kdy = now(),
         oprava_chybne_platby_duvod = $1
       WHERE id = $2 RETURNING *`,
      [String(duvod).trim(), req.params.id]
    );
    await client.query('COMMIT');
    res.json({ ok: true, poukaz: opraveny });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Zaslání poukazu na dálku jako PDF e-mailem — klientka si místo osobního
// vyzvednutí vybere doručení e-mailem (viz zpusob_doruceni). PDF kartičky
// poukazu se renderuje KLIENTSKY (admin.html, stejné html2canvas/jsPDF jako
// u "Uložit PDF"), server ho jen přibalí k e-mailu — vždy jde o VÝSLOVNOU
// ruční akci admina, nikdy automaticky po schválení žádosti/platbě.
app.post('/api/admin/poukazy/:id/poslat-email', async (req, res) => {
  const { pdfBase64 } = req.body || {};
  if (!pdfBase64 || typeof pdfBase64 !== 'string') {
    return res.status(400).json({ chyba: 'Chybí PDF poukazu k odeslání.' });
  }
  try {
    const { rows: [poukaz] } = await db.query('SELECT * FROM poukazy WHERE id = $1', [req.params.id]);
    if (!poukaz) return res.status(404).json({ chyba: 'Poukaz nebyl nalezen.' });
    if (!poukaz.kupujici_email) return res.status(400).json({ chyba: 'Tento poukaz nemá uložený e-mail kupující.' });
    // Prodaný a dosud nezaplacený poukaz se e-mailem posílat nesmí — platbu
    // je potřeba nejdřív potvrdit. Darované poukazy (ucel !== 'prodej') a
    // historické záznamy (stav_uhrady IS NULL) touto kontrolou omezené nejsou.
    if (poukaz.ucel === 'prodej' && poukaz.stav_uhrady === 'nezaplaceno') {
      return res.status(400).json({ chyba: 'Tento poukaz ještě nebyl zaplacen — nejdřív potvrďte platbu, pak ho půjde odeslat e-mailem.' });
    }
    if (poukaz.stav_uhrady === 'zruseno_chybna_platba') {
      return res.status(400).json({ chyba: 'Poukaz byl zneplatněn kvůli chybně potvrzené platbě — nelze ho odeslat e-mailem.' });
    }
    if (poukaz.stav_uhrady === 'vraceno') {
      return res.status(400).json({ chyba: 'Poukaz byl zrušen s vratkou peněz — nelze ho odeslat e-mailem.' });
    }

    const pdfPoukazu = Buffer.from(pdfBase64.replace(/^data:application\/pdf;base64,/, ''), 'base64');
    const infoPdf = nacistPoukazInfoPdf();
    const prilohy = [{ filename: 'poukaz-' + poukaz.kod + '.pdf', content: pdfPoukazu }];
    if (infoPdf) prilohy.push({ filename: 'info-k-poukazu.pdf', content: infoPdf });

    const telo = `<h2>Dobrý den,</h2>
      <p>v příloze zasíláme váš dárkový poukaz (kód <strong>${poukaz.kod}</strong>), platný do <strong>${new Date(poukaz.platnost_do).toLocaleDateString('cs-CZ')}</strong>${infoPdf ? ', a k němu i informační letáček' : ''}.</p>
      <p>Kód poukazu si prosím uschovejte — kontrolujeme ho osobně při vaší návštěvě salonu.</p>
      <p style="font-size:0.85rem;color:#777">Alena Hasalová · Masáže Alesa · Včelín 1211, 768 24 Hulín · IČO: 03237885</p>
      <p>S pozdravem,<br><strong>Alena Hasalová</strong><br>Masáže Alesa</p>`;
    const uspech = await odeslatEmail(poukaz.kupujici_email, 'Váš dárkový poukaz – Masáže Alesa', emailSablona(telo), prilohy);
    if (!uspech) return res.status(502).json({ chyba: 'E-mail se nepodařilo odeslat.' });

    const { rows: [aktualizovany] } = await db.query(
      'UPDATE poukazy SET odeslano_emailem_kdy = now() WHERE id = $1 RETURNING *',
      [req.params.id]
    );
    res.json({ ok: true, poukaz: aktualizovany });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Etapa 2 — DOPLNĚNÍ historického údaje o platbě, která proběhla v minulosti
// (ne teď). Jen pro poukaz se stav_uhrady IS NULL (opravdu neznámý historický
// stav) — u 'nezaplaceno' nemá "dodatečné doplnění minulé platby" smysl, tam
// je jistota, že se nezaplatilo. zaplaceno_kdy sem admin zadává sama (datum
// skutečné platby v minulosti) — NIKDY se nedosazuje automaticky.
// zaplaceno_zpetne=true → NIKDY se nepočítá do kategorie B/F (mohlo by jít o
// peníze už započítané v dávno uzavřené uzávěrce), jen do kategorie C, a i tam
// beze změny data (viz GET /api/admin/ucetnictvi) — žádný nový příjem nevzniká.
app.patch('/api/admin/poukazy/:id/doplnit-historickou-platbu', async (req, res) => {
  const { zpusob_platby, zaplaceno_kdy, kontaktni_platba } = req.body || {};
  if (!ZPUSOBY_PLATBY_POUKAZ.includes(zpusob_platby)) {
    return res.status(400).json({ chyba: 'Vyberte prosím skutečný způsob platby.' });
  }
  const datum = zaplaceno_kdy ? new Date(zaplaceno_kdy) : null;
  if (!datum || Number.isNaN(datum.getTime())) {
    return res.status(400).json({ chyba: 'Zadejte prosím platné datum skutečné platby.' });
  }
  // Krok 2 — kontaktni_platba se tu neukládá natvrdo podle metody, ale NENÍ
  // ani tvrdě vyžadovaná (viz shodné zdůvodnění zpětné kompatibility u
  // PATCH /rezervace/:id/platba výš) — chybějící/neplatná hodnota se uloží
  // jako NULL.
  const kontaktniPlatbaKUlozeni = jeKontaktniPlatbaPlatna(kontaktni_platba) ? kontaktni_platba : null;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [poukaz] } = await client.query('SELECT * FROM poukazy WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!poukaz) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Poukaz nebyl nalezen.' }); }
    if (poukaz.ucel !== 'prodej') { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Tuto akci lze použít jen u prodaného poukazu.' }); }
    if (poukaz.stav_uhrady !== null) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Tuto akci lze použít jen u historického poukazu s neznámým stavem úhrady.' });
    }
    const { rows: [aktualizovany] } = await client.query(
      `UPDATE poukazy SET stav_uhrady = 'zaplaceno', zpusob_platby = $1, zaplaceno_kdy = $2, zaplaceno_zpetne = true, kontaktni_platba = $4 WHERE id = $3 RETURNING *`,
      [zpusob_platby, datum.toISOString(), req.params.id, kontaktniPlatbaKUlozeni]
    );
    await client.query('COMMIT');
    res.json({ ok: true, poukaz: aktualizovany });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Skutečné uplatnění poukazu (odečtení částky ze zůstatku) — jediné místo, kde se
// zůstatek opravdu mění. Běží v transakci se "SELECT ... FOR UPDATE", což zamkne
// řádek toho konkrétního poukazu, dokud transakce neskončí — kdyby přišly dva
// požadavky na uplatnění stejného poukazu skoro současně (např. dva panely admina
// otevřené najednou), druhý počká, až první dopíše, a pak už vidí správný, už
// snížený zůstatek. Stejný princip jako zámek proti dvojité rezervaci termínu,
// jen tady jde o zámek konkrétního řádku místo dne v kalendáři.
// Nepovinné rezervace_id: pokud se poukaz uplatňuje na konkrétní rezervaci,
// uplatněná částka se ve stejné transakci rovnou zapíše i jako řádek do deníku
// "platby" (typ='platba', zpusob_platby='poukaz', poukaz_id=tenhle poukaz) a
// souhrn rezervace se přepočte — takže propojení rezervace↔poukaz zůstává
// zachované a obě strany (poukaz i rezervace) se buď zapíšou obě, nebo ani jedna.
app.post('/api/admin/poukazy/:id/uplatnit', async (req, res) => {
  const castka = Number(req.body && req.body.castka);
  const rezervaceId = req.body && req.body.rezervace_id ? Number(req.body.rezervace_id) : null;
  if (!Number.isFinite(castka) || castka <= 0) {
    return res.status(400).json({ chyba: 'Zadejte prosím kladnou částku k uplatnění.' });
  }
  // Etapa 2 — nepovinný idempotenční klíč, stejný princip jako u ostatních
  // plateb (chybějící = starší administrace/UI, chová se jako dřív).
  const klic = req.body && req.body.idempotency_klic ? String(req.body.idempotency_klic).trim() : null;
  if (klic && klic.length > 100) return res.status(400).json({ chyba: 'Neplatný idempotenční klíč.' });
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    if (klic) {
      const vysledekIdempotence = await zkontrolovatIdempotentniUplatneniPoukazu(client, klic, req.params.id, castka, rezervaceId);
      if (vysledekIdempotence) { await client.query('COMMIT'); return res.json(vysledekIdempotence); }
      if (vysledekIdempotence === false) { await client.query('ROLLBACK'); return res.status(409).json(CHYBA_IDEMPOTENTNI_KONFLIKT); }
    }

    const { rows: [poukaz] } = await client.query('SELECT * FROM poukazy WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!poukaz) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Poukaz nebyl nalezen.' }); }
    // Souběžný požadavek SE STEJNÝM klíčem mohl mezitím doběhl (čekal na
    // zámek výš) — stejný princip jako u prodejny/produktů.
    if (klic) {
      const vysledekIdempotence = await zkontrolovatIdempotentniUplatneniPoukazu(client, klic, req.params.id, castka, rezervaceId);
      if (vysledekIdempotence) { await client.query('COMMIT'); return res.json(vysledekIdempotence); }
      if (vysledekIdempotence === false) { await client.query('ROLLBACK'); return res.status(409).json(CHYBA_IDEMPOTENTNI_KONFLIKT); }
    }
    if (poukaz.stav === 'zruseny') { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Poukaz je zrušený, nelze ho uplatnit.' }); }
    if (poukaz.stav === 'pouzity' || Number(poukaz.zustatek) <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Poukaz je už plně vyčerpaný.' });
    }
    // Etapa 2 — poukaz čekající na platbu (typicky vyřízená žádost z webu,
    // zákaznice ještě nezaplatila) nelze uplatnit, dokud platba není potvrzená.
    // Historické poukazy (stav_uhrady IS NULL) touto kontrolou NEJSOU dotčené,
    // ať se neomezí dosavadní běžné používání starých poukazů.
    if (poukaz.ucel === 'prodej' && poukaz.stav_uhrady === 'nezaplaceno') {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Tento poukaz ještě nebyl zaplacen — nejdřív potvrďte platbu.' });
    }
    const dnesIso = new Date().toISOString().slice(0, 10);
    if (poukaz.platnost_do < dnesIso) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: `Poukaz je prošlý (platnost do ${formatDatumCz(poukaz.platnost_do)}).` });
    }
    if (castka > Number(poukaz.zustatek)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: `Částka převyšuje zůstatek na poukazu (${poukaz.zustatek} Kč).` });
    }

    let aktualizovanaRezervace = null;
    if (rezervaceId) {
      const { rows: [r] } = await client.query('SELECT * FROM rezervace WHERE id = $1 FOR UPDATE', [rezervaceId]);
      if (!r) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Rezervace k propojení nebyla nalezena.' }); }
      const cena = Number(r.cena) || 0;
      const aktualniUhrazeno = Number(r.uhrazeno) || 0;
      if (aktualniUhrazeno + castka > cena) {
        await client.query('ROLLBACK');
        return res.status(400).json({ chyba: `Částka převyšuje zbývající dluh na rezervaci (zbývá ${cena - aktualniUhrazeno} Kč).` });
      }
      await client.query(
        `INSERT INTO platby (rezervace_id, castka, typ, zpusob_platby, poukaz_id) VALUES ($1,$2,'platba','poukaz',$3)`,
        [rezervaceId, castka, req.params.id]
      );
      aktualizovanaRezervace = await prepocitatSouhrnRezervace(client, rezervaceId);
    }

    const novyZustatek = Number(poukaz.zustatek) - castka;
    const novyStav = novyZustatek <= 0 ? 'pouzity' : 'castecne_vyuzity';
    // Fáze 7G.3 — plné vyčerpání (pouzity) nastaví uzavreno_kdy; částečné
    // uplatnění (castecne_vyuzity) ho nechává NULL (poukaz je pořád otevřený).
    const { rows: [aktualizovany] } = await client.query(
      `UPDATE poukazy SET zustatek = $1, stav = $2, uzavreno_kdy = CASE WHEN $2 = 'pouzity' THEN now() ELSE NULL END WHERE id = $3 RETURNING *`,
      [novyZustatek, novyStav, req.params.id]
    );
    // Historie čerpání (viz poukazy_historie v schema.sql) — zapisuje se VŽDY,
    // i bez návázání na rezervaci, ať je tahle částka v budoucnu dohledatelná.
    let historieRadek;
    try {
      ({ rows: [historieRadek] } = await client.query(
        `INSERT INTO poukazy_historie (poukaz_id, castka, rezervace_id, idempotency_klic) VALUES ($1,$2,$3,$4) RETURNING id, vytvoreno`,
        [req.params.id, castka, rezervaceId, klic]
      ));
    } catch (e) {
      // Souběh dvou požadavků se STEJNÝM klíčem — unikátní index je tu
      // skutečná pojistka (kontroly výš jsou jen rychlý early-exit).
      if (klic && e.code === '23505') {
        await client.query('ROLLBACK');
        const clientOverit = await db.connect();
        try {
          const vysledekIdempotence = await zkontrolovatIdempotentniUplatneniPoukazu(clientOverit, klic, req.params.id, castka, rezervaceId);
          if (vysledekIdempotence) return res.json(vysledekIdempotence);
          return res.status(409).json(CHYBA_IDEMPOTENTNI_KONFLIKT);
        } finally {
          clientOverit.release();
        }
      }
      throw e;
    }
    // Krok 3b / Etapa 2 — EET evidence ČERPÁNÍ poukazu. Jen u poukazu "na
    // částku" (konkretni_masaz je NULL) — u poukazu na konkrétní službu se
    // evidovaná tržba vytvořila už při PRODEJI (viz POST /poukazy výš) a
    // čerpání samo o sobě novou tržbu nevytváří. Kontaktnost u čerpání se
    // posuzuje SAMOSTATNĚ od prodeje — čerpání vzniká jen tím, že se v
    // salonu fyzicky poskytla masáž, proto je vždy kontaktní (na rozdíl od
    // prodeje, který může proběhnout čistě na dálku). Původ hodnoty (darovaný/
    // nedoložený/před metodickou hranicí) se ale posuzuje taky, a může
    // čerpání i tak poslat do fronty "nevyreseno" (viz zaevidovatEetZdroj).
    let eetVysledekZaevidovani = null;
    if (!poukaz.konkretni_masaz) {
      const eetCfg = await ziskatEetKonfiguraci(client);
      eetVysledekZaevidovani = await zaevidovatEetZdroj(client, eetCfg, {
        pokladniUdalostId: ziskatPokladniUdalostId(klic),
        smer: 'prijem',
        zdrojTyp: 'poukaz_historie',
        zdrojId: historieRadek.id,
        castka,
        datTrzby: historieRadek.vytvoreno,
        cerpZuct: castka,
        kontaktni: true,
        puvod: puvodPoukazuProEet(poukaz)
      });
    }
    await client.query('COMMIT');
    naplanovatOkamziteOdeslaniPoPlatbe(eetVysledekZaevidovani);
    res.json({ ok: true, poukaz: aktualizovany, rezervace: aktualizovanaRezervace });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Historie čerpání konkrétního poukazu (jen pro čtení) — pro zobrazení v
// adminu. Spojuje poukazy_historie s rezervací/prodejem, ke kterému čerpání
// patřilo (pokud k nějakému patřilo — viz komentář u poukazy_historie výš).
app.get('/api/admin/poukazy/:id/historie', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT h.*, r.jmeno AS rezervace_jmeno, r.datum AS rezervace_datum, r.masaz AS rezervace_masaz,
              p.masaz AS prodej_masaz
       FROM poukazy_historie h
       LEFT JOIN rezervace r ON r.id = h.rezervace_id
       LEFT JOIN prodeje p ON p.id = h.prodej_id
       WHERE h.poukaz_id = $1
       ORDER BY h.vytvoreno ASC`,
      [req.params.id]
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Smazání jen bez jakékoliv stopy použití (jinak by se nenávratně ztratila
// dohledatelnost — platby.poukaz_id má ON DELETE SET NULL, takže by se řádky
// jen odpojily, ne smazaly, ale vazba na "který poukaz to byl" by zmizela
// napořád). Pro použitý/historický poukaz slouží zrušení (PATCH .../stav
// {stav:'zruseny'}) — zachovává řádek i historii, jen ho vyřadí z dalšího
// uplatnění. Kontrolují se DVĚ věci, ne jen deník "platby": /uplatnit do něj
// zapisuje jen při čerpání propojeném s konkrétní rezervací (rezervace_id) —
// poukaz čerpaný BEZ propojení na rezervaci žádný řádek v "platby" nemá, i
// když byl prokazatelně použitý (zustatek < hodnota). Smazání proto odmítáme
// i v tomhle případě, ať nezmizí stopa po reálném čerpání. "FOR UPDATE"
// zamyká řádek poukazu po dobu kontroly i mazání — kdyby právě souběžně
// probíhalo uplatnění (to drží stejný zámek), DELETE počká, až skončí, a pak
// uvidí stav/zůstatek i historii, kterou uplatnění vytvořilo.
app.delete('/api/admin/poukazy/:id', async (req, res) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [poukaz] } = await client.query('SELECT * FROM poukazy WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!poukaz) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Poukaz nebyl nalezen.' }); }

    const cerpano = Number(poukaz.zustatek) !== Number(poukaz.hodnota);
    const { rows: [pocty] } = await client.query('SELECT count(*) FROM platby WHERE poukaz_id = $1', [req.params.id]);
    if (cerpano || Number(pocty.count) > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Poukaz má historii čerpání, nelze smazat — použij zrušení.' });
    }

    // Etapa 2 (bezpečnostní doplnění) — fyzické smazání na rozdíl od zrušení
    // nenávratně odstraní i evidenci PŘIJATÉ PLATBY, i když poukaz nikdy
    // nebyl čerpaný. Prodaný poukaz (ucel='prodej') lze proto smazat jen když
    // je prokazatelně NEZAPLACENÝ (stav_uhrady='nezaplaceno') — zaplacený
    // (stav_uhrady='zaplaceno') i historický s neznámým stavem úhrady
    // (stav_uhrady IS NULL) se posuzuje konzervativně jako "možná zaplacený"
    // a smazání se odmítá, přesně jako už zaplacený. Dar/vratka (nikdy
    // nejde o platbu) tímto pravidlem nejsou dotčené.
    if (poukaz.ucel === 'prodej' && poukaz.stav_uhrady !== 'nezaplaceno') {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Poukaz má zaznamenanou nebo nejistou platbu, nelze smazat — použij zrušení.' });
    }

    await client.query('DELETE FROM poukazy WHERE id = $1', [req.params.id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// -- Žádosti o poukaz --
app.get('/api/admin/poukazy/zadosti', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM poukazy_zadosti ORDER BY vytvoreno DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Úprava žádosti PŘED schválením — šablona (zákaznice si to mohla rozmyslet
// nebo se domluvila jinak telefonicky), platnost v měsících a domluvený
// termín vyzvednutí. Admin může kterékoli z toho doplnit/opravit, než klikne
// "Schválit" — všechny tři hodnoty se při schválení přenesou na skutečný
// poukaz (viz vytvoritPoukaz výš), takže tenhle endpoint jde použít jen
// dokud je žádost ve stavu "nova"; jednou vytvořený poukaz se upravuje jinde,
// ne zpětně přes žádost. Každé pole je nepovinné — posílá se jen to, co se
// právě měnilo (viz admin.html, inline úprava v tabulce žádostí).
app.patch('/api/admin/poukazy/zadosti/:id', async (req, res) => {
  const { sablona, vyzvednuti_termin, platnost_mesicu } = req.body || {};
  const sloupce = [];
  const hodnoty = [];
  let i = 1;

  if (sablona !== undefined) {
    if (!['klasicky', 'vanocni'].includes(sablona)) {
      return res.status(400).json({ chyba: 'Neplatná šablona poukazu.' });
    }
    sloupce.push(`sablona = $${i++}`); hodnoty.push(sablona);
  }
  if (vyzvednuti_termin !== undefined) {
    let vyzvednutiKUlozeni = null;
    if (vyzvednuti_termin) {
      const datum = new Date(vyzvednuti_termin);
      if (Number.isNaN(datum.getTime())) {
        return res.status(400).json({ chyba: 'Zadejte prosím platné datum, nebo pole vyprázdněte.' });
      }
      vyzvednutiKUlozeni = vyzvednuti_termin;
    }
    sloupce.push(`vyzvednuti_termin = $${i++}`); hodnoty.push(vyzvednutiKUlozeni);
  }
  if (platnost_mesicu !== undefined) {
    const mesicuCislo = Number(platnost_mesicu);
    if (!Number.isInteger(mesicuCislo) || mesicuCislo <= 0 || mesicuCislo > 120) {
      return res.status(400).json({ chyba: 'Zadejte prosím platnost v měsících jako kladné celé číslo.' });
    }
    sloupce.push(`platnost_mesicu = $${i++}`); hodnoty.push(mesicuCislo);
  }
  if (!sloupce.length) return res.status(400).json({ chyba: 'Žádná změna k uložení.' });

  try {
    const { rows: [zadost] } = await db.query('SELECT stav FROM poukazy_zadosti WHERE id = $1', [req.params.id]);
    if (!zadost) return res.status(404).json({ chyba: 'Žádost nenalezena.' });
    if (zadost.stav !== 'nova') {
      return res.status(400).json({ chyba: 'Žádost lze upravit jen dokud je nevyřízená.' });
    }
    hodnoty.push(req.params.id);
    const { rows: [aktualizovana] } = await db.query(
      `UPDATE poukazy_zadosti SET ${sloupce.join(', ')} WHERE id = $${i} RETURNING *`,
      hodnoty
    );
    res.json({ ok: true, zadost: aktualizovana });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Schválení žádosti → automaticky vytvoří aktivní poukaz. "FOR UPDATE" +
// kontrola aktuálního stavu žádosti (musí být "nova") chrání proti
// duplicitnímu vystavení poukazu při dvojkliku nebo souběžném/opakovaném
// požadavku (viz audit poukazů, bod 1 Fáze B) — stejný princip zámku řádku
// jako u /uplatnit výš. Jakmile je žádost jednou rozhodnutá (vyrizena nebo
// zamitnuta), přes tenhle endpoint se už znovu "rozhodnout" nedá.
app.patch('/api/admin/poukazy/zadosti/:id/stav', async (req, res) => {
  const { stav } = req.body || {};
  if (!['nova', 'vyrizena', 'zamitnuta'].includes(stav)) return res.status(400).json({ chyba: 'Neplatný stav.' });
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [zadost] } = await client.query('SELECT * FROM poukazy_zadosti WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!zadost) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Žádost nenalezena.' }); }
    if (zadost.stav !== 'nova') {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Tato žádost už byla vyřízena nebo zamítnuta.' });
    }

    await client.query('UPDATE poukazy_zadosti SET stav = $1 WHERE id = $2', [stav, req.params.id]);
    if (stav === 'zamitnuta') {
      // Zamítnutá žádost → sleva z akce „Stromeček“ se vrací do stropu
      await vratitPromoVyuziti(client, 'poukaz', zadost.id, 'Žádost o poukaz zamítnuta');
    }

    if (stav === 'vyrizena') {
      // platnost_mesicu je snímek z poukazy_typy v době žádosti (viz POST
      // /api/poukazy/zadost) — NULL jen u žádostí na konkrétní masáž (nebo u
      // starších žádostí z doby před touto opravou), kde platí stejných 12
      // měsíců jako u poukazu na konkrétní masáž vydaného přímo v administraci.
      const klientkaId = await najitNeboVytvoritKlientku(client, { jmeno: zadost.kupujici_jmeno, telefon: zadost.kupujici_telefon, email: zadost.kupujici_email });
      // Žádost z webu je vždy skutečný prodej (nikdy dar/tombola — ty se
      // zadávají jen přímo v administraci), proto natvrdo ucel='prodej'.
      // Etapa 2 — "Vyřídit" NEZNAMENÁ "zaplaceno", i když zadost.zpusob_platby
      // je 'qr'/'prevodem' (platba na dálku) — jde jen o PŘISLÍBENÝ způsob,
      // skutečné přijetí peněz se nijak automaticky neověřuje. Poukaz vzniká
      // vždy jako stav_uhrady='nezaplaceno' a skutečnou platbu až zaznamená
      // samostatná akce "Potvrdit platbu", stejně jako u 'pri_prevzeti'.
      const poukaz = await vytvoritPoukaz(client, {
        hodnota: zadost.hodnota, platnostMesicu: zadost.platnost_mesicu || 6, zakoupenoKde: 'web',
        kupujiciJmeno: zadost.kupujici_jmeno, kupujiciEmail: zadost.kupujici_email, kupujiciTelefon: zadost.kupujici_telefon,
        proKoho: zadost.pro_koho, konkretniMasaz: zadost.konkretni_masaz,
        klientkaId, ucel: 'prodej', slevaKc: Number(zadost.sleva_kc) || 0, stavUhrady: 'nezaplaceno',
        sablona: zadost.sablona || 'klasicky', vyzvednutiTermin: zadost.vyzvednuti_termin,
        zpusobDoruceni: zadost.zpusob_doruceni || 'osobne'
      });
      await client.query('COMMIT');
      res.json({ ok: true, poukaz });
      odeslatPotvrzeniZadostiEmailem(poukaz, zadost.zpusob_platby, zadost.zpusob_doruceni).catch(e => console.error('odeslatPotvrzeniZadostiEmailem selhalo:', e));
      return;
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

app.delete('/api/admin/poukazy/zadosti/:id', async (req, res) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Nevyřízená žádost se slevou → sleva se vrací do stropu. U vyřízené
    // žádosti už existuje (zaplacený) poukaz, takže sleva platí dál.
    const { rows: [zadost] } = await client.query('SELECT id, stav FROM poukazy_zadosti WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (zadost && zadost.stav !== 'vyrizena') await vratitPromoVyuziti(client, 'poukaz', zadost.id, 'Žádost o poukaz smazána');
    await client.query('DELETE FROM poukazy_zadosti WHERE id = $1', [req.params.id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// -- Odstoupení od smlouvy (online formulář, čl. 4 obchodních podmínek) --
app.get('/api/admin/odstoupeni', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM odstoupeni_zadosti ORDER BY vytvoreno DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.patch('/api/admin/odstoupeni/:id/stav', async (req, res) => {
  const { stav } = req.body || {};
  if (!['nova', 'vyrizena'].includes(stav)) return res.status(400).json({ chyba: 'Neplatný stav.' });
  try {
    const { rowCount } = await db.query('UPDATE odstoupeni_zadosti SET stav = $1 WHERE id = $2', [stav, req.params.id]);
    if (!rowCount) return res.status(404).json({ chyba: 'Oznámení nebylo nalezeno.' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.delete('/api/admin/odstoupeni/:id', async (req, res) => {
  try {
    const { rowCount } = await db.query('DELETE FROM odstoupeni_zadosti WHERE id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ chyba: 'Oznámení nebylo nalezeno.' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Klientky (Fáze 6D) — zdroj pravdy pro CRM (starý model "zakaznici" +
// odvozené seskupování podle telefonu byl odstraněn ve Fázi 7B.2). Stejná
// pravidla jako Fáze 6B, jen napojení přes klientka_id (skutečná FK), ne
// přes shodu telefonního řetězce:
// - "pocetNavstev"/"celkemUtraceno" jen ze stav='dokoncena', částka z
//   rezervace.uhrazeno (skutečně zaplaceno, ne cena),
// - "posledniNavstiva" jen z dokončených,
// - "dalsiRezervace" nejbližší budoucí, není zrušená/nedostavila se,
// - "prumernaNavsteva" = celkemUtraceno/pocetNavstev, null při 0 návštěvách,
// - "aktivniPoukazy" jen skutečně aktivní (stav='aktivni' A platnost_do
//   neprošla — viz jePoukazSkutecneAktivni, Fáze 7F.1); castecne_vyuzity se
//   do tohoto počtu záměrně nepočítá stejně jako předtím.
// - "zalohyNaBudoucich" (Etapa 3, audit financnich toku) — SAMOSTATNY soucet,
//   NEMENI "celkemUtraceno" vyse. Zachycuje penize uz skutecne prijate
//   (rezervace.uhrazeno) na rezervacich, ktere jeste nejsou "dokoncena" ani
//   zrusene/nedostavene — tedy zalohy/castecne uhrady na neco, co se jeste
//   neodehralo. Bez tohoto cisla by takove prijate penize na karte klientky
//   nebyly videt v zadnem souctu (jen v jednotlivem radku historie rezervaci).
async function nacistKlientkyReal() {
  const [klienti, rez, pouk] = await Promise.all([
    db.query('SELECT * FROM klientky WHERE aktivni = true'),
    db.query(`SELECT id, klientka_id, jmeno, telefon, email, datum, cas_od, cas_do, masaz, cena, uhrazeno,
                      stav, stav_platby, zpusob_platby, poukaz_kod, poznamka
               FROM rezervace WHERE klientka_id IS NOT NULL`),
    db.query(`SELECT id, klientka_id, kod, hodnota, zustatek, stav, platnost_do
               FROM poukazy WHERE klientka_id IS NOT NULL ORDER BY vytvoreno DESC`)
  ]);

  const mapa = new Map();
  klienti.rows.forEach(k => mapa.set(k.id, {
    id: k.id, jmeno: k.jmeno, telefon: k.telefon, email: k.email,
    marketing_odhlasen: k.marketing_odhlasen,
    poznamka: k.poznamka || '', alergie: k.alergie || '', preference: k.preference || '',
    pocetNavstev: 0, celkemUtraceno: 0, posledniNavstiva: null, dalsiRezervace: null,
    pocetZrusenych: 0, pocetNedostavenaSe: 0, zalohyNaBudoucich: 0,
    aktivniPoukazy: 0, poukazySeznam: [], rezervace: []
  }));

  const ted = new Date();
  rez.rows.forEach(r => {
    const k = mapa.get(r.klientka_id);
    if (!k) return; // FK garantuje konzistenci, ale pro jistotu
    k.rezervace.push({
      id: r.id, datum: r.datum, cas_od: r.cas_od, cas_do: r.cas_do, masaz: r.masaz,
      cena: Number(r.cena) || 0, uhrazeno: Number(r.uhrazeno) || 0, stav: r.stav,
      stav_platby: r.stav_platby, zpusob_platby: r.zpusob_platby,
      poukaz_kod: r.poukaz_kod, poznamka: r.poznamka
    });
    if (r.stav === 'dokoncena') {
      k.pocetNavstev++;
      k.celkemUtraceno += Number(r.uhrazeno) || 0;
      if (!k.posledniNavstiva || r.datum > k.posledniNavstiva) k.posledniNavstiva = r.datum;
    }
    if (r.stav === 'zrusena') k.pocetZrusenych++;
    if (r.stav === 'nedostavila_se') k.pocetNedostavenaSe++;
    if (!['dokoncena', 'zrusena', 'nedostavila_se'].includes(r.stav)) {
      k.zalohyNaBudoucich += Number(r.uhrazeno) || 0;
    }
    if (!['zrusena', 'nedostavila_se'].includes(r.stav)) {
      const terminCas = new Date(r.datum + 'T' + String(r.cas_od).slice(0, 5) + ':00');
      if (terminCas > ted) {
        const stavajiciCas = k.dalsiRezervace
          ? new Date(k.dalsiRezervace.datum + 'T' + String(k.dalsiRezervace.cas_od).slice(0, 5) + ':00')
          : null;
        if (!stavajiciCas || terminCas < stavajiciCas) {
          k.dalsiRezervace = { datum: r.datum, cas_od: r.cas_od, cas_do: r.cas_do, masaz: r.masaz, stav: r.stav };
        }
      }
    }
  });
  pouk.rows.forEach(p => {
    const k = mapa.get(p.klientka_id);
    if (!k) return;
    k.poukazySeznam.push({ id: p.id, kod: p.kod, hodnota: Number(p.hodnota), zustatek: Number(p.zustatek), stav: p.stav, platnost_do: p.platnost_do });
    if (jePoukazSkutecneAktivni(p)) k.aktivniPoukazy++;
  });

  mapa.forEach(k => {
    k.prumernaNavsteva = k.pocetNavstev > 0 ? Math.round(k.celkemUtraceno / k.pocetNavstev) : null;
    k.rezervace.sort((a, b) => (b.datum + String(b.cas_od)).localeCompare(a.datum + String(a.cas_od)));
  });

  return mapa; // Map<klientka.id, {...}>
}

app.get('/api/admin/klientky', async (req, res) => {
  try {
    const mapa = await nacistKlientkyReal();
    const seznam = [...mapa.values()]
      .map(({ rezervace, poukazySeznam, ...zbytek }) => zbytek)
      .sort((a, b) => {
        if (!a.posledniNavstiva) return 1;
        if (!b.posledniNavstiva) return -1;
        return b.posledniNavstiva.localeCompare(a.posledniNavstiva);
      });
    res.json(seznam);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.get('/api/admin/klientky/:id', async (req, res) => {
  try {
    const mapa = await nacistKlientkyReal();
    const k = mapa.get(Number(req.params.id));
    if (!k) return res.status(404).json({ chyba: 'Klientka nebyla nalezena.' });
    res.json(k);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Globální vyhledávání napříč klientkami/rezervacemi/poukazy pro horní lištu
// adminu (Fáze "Rozvoj administrace" bod 1). Klientky se hledají přes stejné
// normalizované sloupce jako deduplikace při zakládání (viz normalizovatTelefon/
// normalizovatEmail výš) — stejný princip "co je stejné" jako jinde v projektu.
// Anonymizované klientky/rezervace mají dotčené sloupce NULL, takže se do
// výsledků samy nedostanou (ILIKE proti NULL nikdy nevyhoví).
app.get('/api/admin/hledat', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ klientky: [], rezervace: [], poukazy: [] });
  const vzor = '%' + q.toLowerCase() + '%';
  const qEmail = normalizovatEmail(q) || '';
  const qTelefon = normalizovatTelefon(q) || '';
  try {
    const [klientky, rezervace, poukazy] = await Promise.all([
      db.query(
        `SELECT id, jmeno, telefon, email FROM klientky
         WHERE jmeno ILIKE $1 OR email_normalizovany ILIKE $1
            OR ($2 <> '' AND telefon_normalizovany ILIKE '%' || $2 || '%')
         ORDER BY jmeno LIMIT 5`,
        [vzor, qTelefon]
      ),
      db.query(
        `SELECT id, jmeno, datum, cas_od, masaz, stav FROM rezervace
         WHERE jmeno ILIKE $1 OR poukaz_kod ILIKE $1 OR email ILIKE $1
            OR ($2 <> '' AND telefon ILIKE '%' || $2 || '%')
         ORDER BY datum DESC LIMIT 5`,
        [vzor, qTelefon]
      ),
      db.query(
        `SELECT id, kod, hodnota, zustatek, stav, platnost_do, kupujici_jmeno FROM poukazy
         WHERE kod ILIKE $1 OR kupujici_jmeno ILIKE $1
            OR ($2 <> '' AND kupujici_email ILIKE '%' || $2 || '%')
         ORDER BY vytvoreno DESC LIMIT 5`,
        [vzor, qEmail]
      )
    ]);
    res.json({ klientky: klientky.rows, rezervace: rezervace.rows, poukazy: poukazy.rows });
  } catch (e) { console.error('GET /api/admin/hledat selhalo:', e); res.status(500).json({ chyba: 'Interní chyba serveru.' }); }
});

// Ruční přidání klientky bez rezervace (nebo doplnění jména/e-mailu k
// existující) — najde/založí podle normalizovaného telefonu, stejně jako
// najitNeboVytvoritKlientku, ale mimo transakci rezervace/poukazu.
app.post('/api/admin/klientky', async (req, res) => {
  const { telefon, jmeno, email, poznamka, alergie, preference } = req.body || {};
  if (!telefon) return res.status(400).json({ chyba: 'Chybí telefon.' });
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const id = await najitNeboVytvoritKlientku(client, { jmeno, telefon, email, alergie, preference, poznamka });
    const { rows: [klientka] } = await client.query('SELECT * FROM klientky WHERE id = $1', [id]);
    await client.query('COMMIT');
    res.json({ ok: true, klientka });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Úprava kontaktních údajů existující klientky (jméno/telefon/e-mail) —
// na rozdíl od najitNeboVytvoritKlientku (COALESCE, nikdy nepřepíše) tohle je
// výslovná ruční oprava z karty klientky v adminu, proto smí přepsat i už
// vyplněné hodnoty. Telefon zůstává povinný a je to JEDINÝ identifikační
// údaj (unique index na telefon_normalizovany) — změna na číslo, které už
// patří JINÉ klientce, se vždy celá odmítne (409), nikdy automatické sloučení
// (to by muselo být samostatný, výslovně schválený proces). Stejná validační
// pravidla (min. 9 číslic po normalizaci, max. délky, e-mail s '@') jako u
// POST /api/rezervace výš, ať se chová konzistentně v celém projektu.
// Anonymizovanou klientku nejde upravovat — znovu zapsaný kontakt by jinak
// fakticky zrušil efekt anonymizace.
app.patch('/api/admin/klientky/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ chyba: 'Neplatné ID klientky.' });

  let { jmeno, telefon, email } = req.body || {};
  jmeno = typeof jmeno === 'string' ? jmeno.trim() : '';
  telefon = typeof telefon === 'string' ? telefon.trim() : '';
  email = typeof email === 'string' ? email.trim() : '';

  if (!telefon) return res.status(400).json({ chyba: 'Telefonní číslo je povinné.' });
  if (email && !email.includes('@')) return res.status(400).json({ chyba: 'Zadejte prosím platný e-mail.' });
  if (jmeno.length > 100 || email.length > 200 || telefon.length > 30) {
    return res.status(400).json({ chyba: 'Některé z vyplněných polí je příliš dlouhé.' });
  }
  const tn = normalizovatTelefon(telefon);
  if (!tn || tn.length < 9) return res.status(400).json({ chyba: 'Zadejte prosím platné telefonní číslo.' });

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Advisory zámek MUSÍ se vzít dřív než "SELECT ... FOR UPDATE" na řádek
    // klientky — stejné pořadí jako v najitNeboVytvoritKlientku (zámek, pak
    // až práce s řádkem). Kdyby to bylo obráceně, běžná souběžná situace
    // (někdo tady upravuje kontakt klientky X zrovna ve chvíli, kdy si ona
    // sama telefonicky objednává novou rezervaci se stejným telefonem, který
    // už má) by vytvořila opačné pořadí zámků než najitNeboVytvoritKlientku
    // (ten bere nejdřív advisory zámek, pak řádek) → reálná hrozba deadlocku
    // mezi touhle úpravou kontaktu a BĚŽNÝM zakládáním rezervace/poukazu.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['klientka:' + tn]);

    const { rows: [existujici] } = await client.query('SELECT * FROM klientky WHERE id = $1 FOR UPDATE', [id]);
    if (!existujici) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Klientka nebyla nalezena.' }); }
    if (existujici.anonymizovano_kdy) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Klientka je anonymizovaná, údaje nelze upravit.' });
    }

    if (tn !== existujici.telefon_normalizovany) {
      const { rows: [duplicita] } = await client.query(
        'SELECT id FROM klientky WHERE telefon_normalizovany = $1 AND id != $2', [tn, id]
      );
      if (duplicita) {
        await client.query('ROLLBACK');
        return res.status(409).json({ chyba: 'Toto telefonní číslo už patří jiné klientce.' });
      }
    }

    const emailNorm = normalizovatEmail(email);
    const zmenenaPole = [];
    if ((jmeno || null) !== existujici.jmeno) zmenenaPole.push('jmeno');
    if (telefon !== existujici.telefon || tn !== existujici.telefon_normalizovany) zmenenaPole.push('telefon');
    if ((email || null) !== existujici.email) zmenenaPole.push('email');

    const { rows: [aktualizovana] } = await client.query(
      `UPDATE klientky SET jmeno = $1, telefon = $2, telefon_normalizovany = $3, email = $4, email_normalizovany = $5, upraveno = now()
       WHERE id = $6 RETURNING *`,
      [jmeno || null, telefon, tn, email || null, emailNorm, id]
    );

    // Auditní stopa — jen NÁZVY změněných polí, nikdy původní/nové hodnoty:
    // tahle tabulka musí přežít i budoucí anonymizaci klientky (viz
    // anonymizovatKlientku), takže do ní záměrně nesmí uniknout osobní obsah,
    // který by anonymizaci fakticky obešel.
    if (zmenenaPole.length) {
      await client.query(
        `INSERT INTO klientky_udalosti (klientka_id, udalost, pole) VALUES ($1, 'upraveno_kontakt', $2)`,
        [id, zmenenaPole.join(',')]
      );
    }

    await client.query('COMMIT');
    res.json({ ok: true, klientka: aktualizovana });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    // Záchranná síť nad už provedenou kontrolou duplicity výš: unique index
    // na telefon_normalizovany je poslední, autoritativní pojistka (kontrola
    // v kódu + advisory zámek dělají kolizi prakticky nemožnou, ale radši
    // vracet srozumitelnou 409 než syrovou chybu Postgresu, kdyby k ní přesto
    // došlo).
    if (e.code === '23505') {
      return res.status(409).json({ chyba: 'Toto telefonní číslo už patří jiné klientce.' });
    }
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Hromadný import klientek (Fáze 9D) — admin v adminu sám sestaví a odškrtá
// náhled (viz zpracovatHromadnyImport v admin.html), sem už přijde jen
// seznam, který admin výslovně potvrdil. Znovu se tu ale ověřuje telefon
// (nikdy nedůvěřovat jen klientské kontrole) — řádek bez platného telefonu se
// přeskočí, ne celý import nespadne. Běží v JEDNÉ transakci a používá stejnou
// najitNeboVytvoritKlientku jako kdekoliv jinde v appce, takže se chová úplně
// stejně (sloučení podle normalizovaného telefonu, COALESCE doplnění, ne
// přepsání) — žádná vlastní/duplicitní logika pro import.
app.post('/api/admin/klientky/hromadny-import', async (req, res) => {
  const { klientky } = req.body || {};
  if (!Array.isArray(klientky) || !klientky.length) {
    return res.status(400).json({ chyba: 'Chybí seznam klientek k importu.' });
  }
  if (klientky.length > 300) {
    return res.status(400).json({ chyba: 'Příliš mnoho záznamů najednou (max. 300).' });
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    let zpracovano = 0;
    const preskoceno = [];
    for (const z of klientky) {
      const telefon = z && z.telefon;
      const tn = normalizovatTelefon(telefon);
      if (!tn || tn.length < 9) { preskoceno.push(z && z.jmeno || '(bez jména)'); continue; }
      await najitNeboVytvoritKlientku(client, { jmeno: z.jmeno, telefon, email: z.email, alergie: null, preference: null, poznamka: null });
      zpracovano++;
    }
    await client.query('COMMIT');
    res.json({ ok: true, zpracovano, preskoceno });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Úprava poznámky/alergie/preference existující klientky — přímé nastavení
// (ne COALESCE), stejné chování jako dřívější PUT /api/admin/zakaznici/poznamka:
// admin tu explicitně zadává hodnotu, prázdné pole hodnotu smaže.
app.put('/api/admin/klientky/:id', async (req, res) => {
  const { poznamka, alergie, preference } = req.body || {};
  try {
    const { rows: [klientka] } = await db.query(
      'UPDATE klientky SET poznamka = $2, alergie = $3, preference = $4, upraveno = now() WHERE id = $1 RETURNING *',
      [req.params.id, poznamka || null, alergie || null, preference || null]
    );
    if (!klientka) return res.status(404).json({ chyba: 'Klientka nebyla nalezena.' });
    res.json({ ok: true, klientka });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Smazání klientky — POVOLENO jen když nemá žádnou rezervaci ani poukaz (jinak
// by se nenávratně přišlo o CRM vazbu na reálnou historii — na rozdíl od staré
// "zakaznici", kde se řádek při dalším načtení tiše obnovil, tady je klientka
// skutečná trvalá entita, viz Fáze 6C/6D). Historické rezervace/poukazy samotné
// se tímhle nikdy nemažou.
app.delete('/api/admin/klientky/:id', async (req, res) => {
  try {
    const { rows: [pocty] } = await db.query(
      `SELECT
         (SELECT count(*) FROM rezervace WHERE klientka_id = $1) AS rezervaci,
         (SELECT count(*) FROM poukazy WHERE klientka_id = $1) AS poukazu`,
      [req.params.id]
    );
    if (Number(pocty.rezervaci) > 0 || Number(pocty.poukazu) > 0) {
      return res.status(400).json({ chyba: `Klientku nelze smazat — má ${pocty.rezervaci} rezervací a ${pocty.poukazu} poukazů, historie by se ztratila.` });
    }
    await db.query('DELETE FROM klientky WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Fáze 7D.2B — GDPR anonymizace klientky (viz anonymizovatKlientku výš). Ne
// veřejný endpoint (za vyzadovatAdmina jako celé /api/admin), navíc vyžaduje
// explicitní { potvrzeno: true } v těle jako pojistku proti omylu navíc
// k potvrzovacímu dialogu v adminu — akce je nevratná.
app.post('/api/admin/klientky/:id/anonymizovat', async (req, res) => {
  if (!(req.body && req.body.potvrzeno === true)) {
    return res.status(400).json({ chyba: 'Chybí potvrzení akce.' });
  }
  const klientkaId = Number(req.params.id);
  if (!Number.isInteger(klientkaId)) {
    return res.status(404).json({ chyba: 'Klientka nebyla nalezena.' });
  }
  const client = await db.connect();
  try {
    const vysledek = await anonymizovatKlientku(client, klientkaId);
    if (!vysledek.ok) return res.status(vysledek.kod).json({ chyba: vysledek.chyba });
    res.json({ ok: true, klientka: vysledek.klientka });
  } catch (e) {
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Hromadný e-mail všem klientkám (ne jen newsletterovým odběratelkám) — stejný
// princip jako POST /api/admin/newsletter/odeslat: každé se posílá SAMOSTATNĚ,
// takže žádná klientka nikdy neuvidí e-mail/jméno jiné (GDPR). Vynechává
// anonymizované klientky (bez e-mailu) a ty, co se z hromadných e-mailů
// odhlásily přes odkaz v předchozí zprávě (marketing_odhlasen).
app.post('/api/admin/klientky/hromadny-email', async (req, res) => {
  const { predmet, obsah } = req.body || {};
  if (!predmet || !obsah) return res.status(400).json({ chyba: 'Vyplňte prosím předmět a obsah.' });
  if (!process.env.RESEND_API_KEY) {
    return res.status(500).json({ chyba: 'Rozesílání e-mailů zatím není nastavené (na Renderu chybí RESEND_API_KEY).' });
  }
  try {
    const { rows: klientky } = await db.query(
      `SELECT id, email, marketing_odhlasovaci_token FROM klientky
       WHERE email IS NOT NULL AND email <> '' AND anonymizovano_kdy IS NULL AND marketing_odhlasen = false`
    );
    if (!klientky.length) return res.status(400).json({ chyba: 'Nejsou žádné klientky s e-mailem, které se dají oslovit.' });

    let odeslano = 0;
    for (const k of klientky) {
      let token = k.marketing_odhlasovaci_token;
      if (!token) {
        token = crypto.randomBytes(20).toString('hex');
        await db.query('UPDATE klientky SET marketing_odhlasovaci_token = $1 WHERE id = $2', [token, k.id]);
      }
      const odhlasitUrl = `${API_URL}/api/klientky/odhlasit-marketing?token=${token}`;
      const html = emailSablona(`${obsah}
        <p style="font-size:12px;color:#999;margin-top:30px;border-top:1px solid #f0ece6;padding-top:15px;">
          Nechcete už tyto e-maily dostávat? <a href="${odhlasitUrl}" style="color:#bfa14f;">Odhlásit se z hromadných e-mailů</a>
        </p>`);
      if (await odeslatEmail(k.email, predmet, html)) odeslano++;
    }
    res.json({ ok: true, odeslano, celkem: klientky.length });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Fáze 7G.3 — retenční engine, dry-run (READ-ONLY, nic nemění, nic nezapisuje
// ani do retence_udalosti). Admin-only (/api/admin middleware výš).
app.get('/api/admin/retence/dry-run', async (req, res) => {
  try {
    const report = await sestavitRetenciReport(db);
    res.json(report);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Fáze 7G.3 — retenční engine, skutečné provedení. Vyžaduje explicitní
// { dry_run: false, potvrzeno: true } — žádná jiná kombinace těla požadavku
// neprojde, apply je vždy jen na vědomé ruční vyžádání (spousteno='rucne'),
// nikdy automaticky (viz POST /api/cron/retence níž, ten jen reportuje).
app.post('/api/admin/retence/apply', async (req, res) => {
  const telo = req.body || {};
  if (telo.dry_run !== false) return res.status(400).json({ chyba: 'Chybí nebo neplatné dry_run (musí být přesně false).' });
  if (telo.potvrzeno !== true) return res.status(400).json({ chyba: 'Chybí potvrzení akce (potvrzeno musí být přesně true).' });
  try {
    const vysledek = await provestRetenciApply('rucne');
    res.json({ ok: true, ...vysledek });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Newsletter --
app.get('/api/admin/newsletter', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT id, email, jmeno, aktivni, odhlaseno_kdy, vytvoreno FROM newsletter_odberatele ORDER BY vytvoreno DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.delete('/api/admin/newsletter/:id', async (req, res) => {
  try {
    await db.query('DELETE FROM newsletter_odberatele WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.get('/api/admin/newsletter/historie', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM newsletter_zpravy ORDER BY odeslano DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Odešle newsletter všem aktivním odběratelkám přes Resend (RESEND_API_KEY v env)
app.post('/api/admin/newsletter/odeslat', async (req, res) => {
  const { predmet, obsah } = req.body || {};
  if (!predmet || !obsah) return res.status(400).json({ chyba: 'Vyplňte prosím předmět a obsah.' });
  if (!process.env.RESEND_API_KEY) {
    return res.status(500).json({ chyba: 'Rozesílání e-mailů zatím není nastavené (na Renderu chybí RESEND_API_KEY).' });
  }
  try {
    const { rows: odberatele } = await db.query(
      'SELECT email, odhlasovaci_token FROM newsletter_odberatele WHERE aktivni = true'
    );
    if (!odberatele.length) return res.status(400).json({ chyba: 'Nejsou žádné aktivní odběratelky.' });

    let odeslano = 0;
    for (const o of odberatele) {
      const odhlasitUrl = `${API_URL}/api/newsletter/odhlasit?token=${o.odhlasovaci_token}`;
      const html = emailSablona(`${obsah}
        <p style="font-size:12px;color:#999;margin-top:30px;border-top:1px solid #f0ece6;padding-top:15px;">
          Nechcete už tyto e-maily dostávat? <a href="${odhlasitUrl}" style="color:#bfa14f;">Odhlásit se z newsletteru</a>
        </p>`);
      if (await odeslatEmail(o.email, predmet, html)) odeslano++;
    }

    await db.query(
      'INSERT INTO newsletter_zpravy (predmet, obsah, pocet_prijemcu) VALUES ($1,$2,$3)',
      [predmet, obsah, odeslano]
    );
    res.json({ ok: true, odeslano, celkem: odberatele.length });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Recenze --
// Veřejný endpoint (bez hesla) — jen zveřejněné recenze, pro web. "jmeno"
// je vždy jen křestní, na webu se navíc skládá do "Paní {jmeno}" — ochrana
// soukromí (nikdy se tu neposílá celé jméno/příjmení).
app.get('/api/recenze', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT id, jmeno, text, hvezdicky FROM recenze WHERE stav = 'zverejneno' ORDER BY poradi ASC, zverejneno_kdy DESC`
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.get('/api/admin/recenze', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM recenze ORDER BY stav = \'koncept\' DESC, poradi ASC, vytvoreno DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.post('/api/admin/recenze', async (req, res) => {
  const { jmeno, text, hvezdicky, poradi } = req.body || {};
  if (!jmeno || !jmeno.trim() || !text || !text.trim()) {
    return res.status(400).json({ chyba: 'Vyplňte prosím jméno a text recenze.' });
  }
  const hvezdickyNum = Number(hvezdicky) || 5;
  if (hvezdickyNum < 1 || hvezdickyNum > 5) return res.status(400).json({ chyba: 'Počet hvězdiček musí být 1 až 5.' });
  try {
    const { rows: [recenze] } = await db.query(
      `INSERT INTO recenze (jmeno, text, hvezdicky, poradi) VALUES ($1,$2,$3,$4) RETURNING *`,
      [jmeno.trim(), text.trim(), hvezdickyNum, Number(poradi) || 0]
    );
    res.json({ ok: true, recenze });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Upravuje text/jméno/hvězdičky/pořadí I stav (koncept↔zverejneno) — jeden
// endpoint pro obojí, ať se nemusí řešit dva zvlášť pro malou administraci.
app.patch('/api/admin/recenze/:id', async (req, res) => {
  const existujici = (await db.query('SELECT * FROM recenze WHERE id = $1', [req.params.id])).rows[0];
  if (!existujici) return res.status(404).json({ chyba: 'Recenze nebyla nalezena.' });
  const jmeno = req.body?.jmeno !== undefined ? String(req.body.jmeno).trim() : existujici.jmeno;
  const text = req.body?.text !== undefined ? String(req.body.text).trim() : existujici.text;
  const hvezdicky = req.body?.hvezdicky !== undefined ? Number(req.body.hvezdicky) : existujici.hvezdicky;
  const poradi = req.body?.poradi !== undefined ? Number(req.body.poradi) : existujici.poradi;
  const stav = req.body?.stav !== undefined ? req.body.stav : existujici.stav;
  if (!jmeno || !text) return res.status(400).json({ chyba: 'Vyplňte prosím jméno a text recenze.' });
  if (!Number.isFinite(hvezdicky) || hvezdicky < 1 || hvezdicky > 5) return res.status(400).json({ chyba: 'Počet hvězdiček musí být 1 až 5.' });
  if (!['koncept', 'zverejneno'].includes(stav)) return res.status(400).json({ chyba: 'Neplatný stav.' });
  try {
    const zverejnenoKdy = stav === 'zverejneno' && existujici.stav !== 'zverejneno' ? new Date() : existujici.zverejneno_kdy;
    const { rows: [recenze] } = await db.query(
      `UPDATE recenze SET jmeno=$1, text=$2, hvezdicky=$3, poradi=$4, stav=$5, zverejneno_kdy=$6 WHERE id=$7 RETURNING *`,
      [jmeno, text, hvezdicky, poradi, stav, zverejnenoKdy, req.params.id]
    );
    res.json({ ok: true, recenze });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.delete('/api/admin/recenze/:id', async (req, res) => {
  try {
    await db.query('DELETE FROM recenze WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Ceník --
app.get('/api/admin/cenik', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM cenik ORDER BY poradi_skupiny, poradi_varianty');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.post('/api/admin/cenik', async (req, res) => {
  const { skupina, emoji, varianta, delka_min, cena, rezervovatelna, aktivni, poradi_skupiny, poradi_varianty } = req.body || {};
  if (!skupina || !varianta || !delka_min || cena === undefined) return res.status(400).json({ chyba: 'Vyplňte název masáže, variantu, délku a cenu.' });
  try {
    const { rows: [polozka] } = await db.query(
      `INSERT INTO cenik (skupina, emoji, varianta, delka_min, cena, rezervovatelna, aktivni, poradi_skupiny, poradi_varianty)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [skupina, emoji || '💆', varianta, delka_min, cena, rezervovatelna !== false, aktivni !== false, poradi_skupiny || 0, poradi_varianty || 0]
    );
    res.json({ ok: true, polozka });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.put('/api/admin/cenik/:id', async (req, res) => {
  // COALESCE + ?? null: tabulkový editor v adminu posílá jen varianta/delka_min/cena/
  // rezervovatelna/aktivni (bez skupina/emoji) — bez téhle ochrany by nám chybějící
  // pole (undefined) spadla na "pg nepovoluje undefined parametr" a skupina/emoji by
  // se při každém uložení jedné položky vynulovaly.
  const { skupina, emoji, varianta, delka_min, cena, rezervovatelna, aktivni } = req.body || {};
  try {
    await db.query(
      `UPDATE cenik SET
         skupina = COALESCE($1, skupina),
         emoji = COALESCE($2, emoji),
         varianta = COALESCE($3, varianta),
         delka_min = COALESCE($4, delka_min),
         cena = COALESCE($5, cena),
         rezervovatelna = COALESCE($6, rezervovatelna),
         aktivni = COALESCE($7, aktivni)
       WHERE id = $8`,
      [skupina ?? null, emoji ?? null, varianta ?? null, delka_min ?? null, cena ?? null,
       rezervovatelna === undefined ? null : rezervovatelna,
       aktivni === undefined ? null : aktivni,
       req.params.id]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.delete('/api/admin/cenik/:id', async (req, res) => {
  try {
    await db.query('DELETE FROM cenik WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Prodejna (masáže prodané osobně na místě) --
app.get('/api/admin/prodejna', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT pr.*, p.kod AS poukaz_kod
       FROM prodeje pr
       LEFT JOIN poukazy p ON p.id = pr.poukaz_id
       ORDER BY pr.vytvoreno DESC`
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Nepovinné kupon_kod: pokud je vyplněný, spotřebování kupónu a zápis prodeje
// proběhnou v JEDNÉ transakci — buď se zapíše prodej A kupón se spotřebuje
// oba, nebo ani jedno (žádný kupón "spálený" bez odpovídajícího prodeje,
// žádný prodej se slevou bez skutečně spotřebovaného kupónu). Cena se tu
// nepřepočítává/nekontroluje proti slevě — stejná důvěra jako u zbytku
// tohohle formuláře, kde admin cenu může volně upravit pro libovolný důvod.
app.post('/api/admin/prodejna', async (req, res) => {
  const { masaz, cena, zpusob_platby, poznamka, kupon_kod, poukaz_kod, idempotency_klic, kontaktni_platba } = req.body || {};
  if (!masaz || !cena) return res.status(400).json({ chyba: 'Vyberte masáž a zadejte cenu.' });
  const cenaNum = Number(cena);
  // Krok 3b — nepovinný idempotenční klíč (ochrana proti dvojkliku/opakování
  // po výpadku spojení/souběžnému requestu); chybějící = starší administrace,
  // chová se jako dřív.
  const klic = idempotency_klic ? String(idempotency_klic).trim() : null;
  if (klic && klic.length > 100) return res.status(400).json({ chyba: 'Neplatný idempotenční klíč.' });
  // Krok 3b, bod 4 — prodejna je VŽDY osobní prodej v salonu (žádný vzdálený
  // prodej v appce neexistuje), takže kontaktni_platba se nedosazuje podle
  // vstupu, ale je VŽDY true — explicitní sloupec, ne jen předpoklad v kódu.
  const kontaktniPlatbaKUlozeni = true;
  const client = await db.connect();
  // Krok 3b oprava — některé "už spotřebováno/vyčerpáno" chyby níž mohou
  // nastat NE proto, že by kód/poukaz byl použitý na něco JINÉHO, ale
  // protože souběžný požadavek SE STEJNÝM idempotenčním klíčem mezitím
  // doběhl a commitnul (viz FOR UPDATE / implicitní zámek na UPDATE níž —
  // druhý požadavek čeká na zámek, a po jeho uvolnění vidí stav PO prvním
  // požadavku, ne "beze změny"). Před vrácením takové chyby se proto vždy
  // nejdřív zkontroluje, jestli klíč už nemá svůj vlastní, úspěšně dokončený
  // výsledek — pokud ano, vrátí se TEN (idempotentní odpověď), ne chyba.
  // Vrací null (klíč zatím volný), nebo { sedi, existujici } — "sedi" říká,
  // jestli uložený řádek pod tímhle klíčem odpovídá TÉTO žádosti (masáž +
  // cena) — jinak jde o znovu použitý klíč na JINOU žádost, ne o opakování/
  // souběh téže (Krok 3b, audit bodu 2).
  async function zkusIdempotentniShoduPredChybou() {
    if (!klic) return null;
    const { rows: [existujici] } = await client.query('SELECT * FROM prodeje WHERE idempotency_klic = $1', [klic]);
    if (!existujici) return null;
    const sedi = existujici.masaz === masaz && Number(existujici.cena) === cenaNum;
    return { sedi, existujici };
  }
  function odpovedetIdempotentneNeboKonflikt(vysledek) {
    if (vysledek.sedi) return res.json({ ok: true, prodej: vysledek.existujici, idempotentni: true });
    return res.status(409).json(CHYBA_IDEMPOTENTNI_KONFLIKT);
  }
  try {
    await client.query('BEGIN');

    // Idempotentní návrat HNED na začátku, PŘED spotřebováním kupónu/poukazu
    // — opakovaný/souběžný požadavek se stejným klíčem nesmí žádný z nich
    // spotřebovat podruhé.
    if (klic) {
      const vysledek = await zkusIdempotentniShoduPredChybou();
      if (vysledek) {
        await client.query(vysledek.sedi ? 'COMMIT' : 'ROLLBACK');
        return odpovedetIdempotentneNeboKonflikt(vysledek);
      }
    }

    if (kupon_kod && kupon_kod.trim()) {
      const { rows: [spotrebovan] } = await client.query(
        `UPDATE slevove_kupony SET pouzito_kdy = now() WHERE upper(kod) = upper($1) AND pouzito_kdy IS NULL RETURNING *`,
        [kupon_kod.trim()]
      );
      if (!spotrebovan) {
        const vysledek = await zkusIdempotentniShoduPredChybou();
        if (vysledek) { await client.query(vysledek.sedi ? 'COMMIT' : 'ROLLBACK'); return odpovedetIdempotentneNeboKonflikt(vysledek); }
        const { rows: [existuje] } = await client.query('SELECT pouzito_kdy FROM slevove_kupony WHERE upper(kod) = upper($1)', [kupon_kod.trim()]);
        await client.query('ROLLBACK');
        if (existuje) return res.status(400).json({ chyba: 'Tento kupón už byl použit.' });
        return res.status(404).json({ chyba: 'Kupón s tímto kódem nebyl nalezen.' });
      }
    }

    // Platba dárkovým poukazem — stejná pravidla jako POST .../poukazy/:id/uplatnit
    // (nalezen, nezrušený, nevyčerpaný, neprošlý), jen bez volitelného navázání
    // na rezervaci (žádná tu není) a bez zápisu do "platby" (ten deník je svázán
    // jen s rezervacemi — viz FK rezervace_id). Poukaz nemusí pokrýt celou cenu
    // (hodnota poukazu bývá nižší než cena masáže) — strhne se z něj nejvýš
    // jeho zůstatek, zbytek ceny platí vybraný zpusob_platby (hotove/qr).
    let poukazId = null;
    let poukazCastka = null;
    let poukazKonkretniMasaz = null;
    let poukazPuvod = null;
    let zbytek = cenaNum;
    if (poukaz_kod && poukaz_kod.trim()) {
      const { rows: [poukaz] } = await client.query('SELECT * FROM poukazy WHERE upper(kod) = upper($1) FOR UPDATE', [poukaz_kod.trim()]);
      if (!poukaz) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Poukaz s tímto kódem nebyl nalezen.' }); }
      if (poukaz.stav === 'zruseny') { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Poukaz je zrušený, nelze ho uplatnit.' }); }
      if (poukaz.stav === 'pouzity' || Number(poukaz.zustatek) <= 0) {
        const vysledek = await zkusIdempotentniShoduPredChybou();
        if (vysledek) { await client.query(vysledek.sedi ? 'COMMIT' : 'ROLLBACK'); return odpovedetIdempotentneNeboKonflikt(vysledek); }
        await client.query('ROLLBACK');
        return res.status(400).json({ chyba: 'Poukaz je už plně vyčerpaný.' });
      }
      // Etapa 2 — stejná kontrola jako u POST .../uplatnit: čekající-na-platbu
      // poukaz nelze uplatnit ani zde. Historické (stav_uhrady NULL) nedotčeny.
      if (poukaz.ucel === 'prodej' && poukaz.stav_uhrady === 'nezaplaceno') {
        await client.query('ROLLBACK');
        return res.status(400).json({ chyba: 'Tento poukaz ještě nebyl zaplacen — nejdřív potvrďte platbu.' });
      }
      const dnesIso = new Date().toISOString().slice(0, 10);
      if (poukaz.platnost_do < dnesIso) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: `Poukaz je prošlý (platnost do ${formatDatumCz(poukaz.platnost_do)}).` }); }
      poukazCastka = Math.min(cenaNum, Number(poukaz.zustatek));
      zbytek = cenaNum - poukazCastka;
      const novyZustatek = Number(poukaz.zustatek) - poukazCastka;
      const novyStav = novyZustatek <= 0 ? 'pouzity' : 'castecne_vyuzity';
      await client.query(
        `UPDATE poukazy SET zustatek = $1, stav = $2, uzavreno_kdy = CASE WHEN $2 = 'pouzity' THEN now() ELSE NULL END WHERE id = $3`,
        [novyZustatek, novyStav, poukaz.id]
      );
      poukazId = poukaz.id;
      poukazKonkretniMasaz = poukaz.konkretni_masaz;
      poukazPuvod = puvodPoukazuProEet(poukaz);
    }
    // Zbytek ceny (po odečtení poukazu, pokud byl zadaný) musí mít platný,
    // VÝSLOVNĚ potvrzený způsob platby — bez poukazu je tohle prostě celá
    // cena jako dřív. Krok 1 (sjednocení plateb) — dřív se tahle kontrola
    // prováděla jen když byl zadaný poukaz; běžný prodej bez poukazu se
    // nevalidoval vůbec a tichý fallback níž z něj tiše udělal "hotove",
    // i když admin žádnou platbu výslovně nepotvrdila. Teď platí stejně
    // přísně pro oba případy, beze změny povolených hodnot (historicky
    // vždy jen hotove/qr pro zbytek ceny v prodejně).
    if (zbytek > 0 && !ZPUSOBY_PLATBY_PRODEJNA.includes(zpusob_platby)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Vyberte prosím způsob platby pro zbytek ceny.' });
    }
    const zpusobPlatbyFinal = zbytek <= 0 ? 'poukaz' : zpusob_platby;
    const cisloParagonu = await pridelitCisloParagonu(client, new Date());

    let prodej;
    try {
      ({ rows: [prodej] } = await client.query(
        'INSERT INTO prodeje (masaz, cena, zpusob_platby, poznamka, poukaz_id, poukaz_castka, idempotency_klic, kontaktni_platba, cislo_paragonu) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
        [masaz, cenaNum, zpusobPlatbyFinal, poznamka || null, poukazId, poukazCastka, klic, kontaktniPlatbaKUlozeni, cisloParagonu]
      ));
    } catch (e) {
      // Souběh dvou požadavků se STEJNÝM klíčem — unikátní index na
      // prodeje.idempotency_klic je tu skutečná pojistka (SELECT na začátku
      // je jen rychlý early-exit). Kupón/poukaz spotřebovaný TOUHLE transakcí
      // se vrátí zpět ROLLBACKEM níž, žádné dvojí odečtení nepřežije.
      if (klic && e.code === '23505') {
        await client.query('ROLLBACK');
        const clientOverit = await db.connect();
        try {
          const { rows: [existujici] } = await clientOverit.query('SELECT * FROM prodeje WHERE idempotency_klic = $1', [klic]);
          if (existujici && existujici.masaz === masaz && Number(existujici.cena) === cenaNum) {
            return res.json({ ok: true, prodej: existujici, idempotentni: true });
          }
          return res.status(409).json(CHYBA_IDEMPOTENTNI_KONFLIKT);
        } finally {
          clientOverit.release();
        }
      }
      throw e;
    }
    let historieRadek = null;
    if (poukazId) {
      ({ rows: [historieRadek] } = await client.query(
        `INSERT INTO poukazy_historie (poukaz_id, castka, prodej_id) VALUES ($1,$2,$3) RETURNING id, vytvoreno`,
        [poukazId, poukazCastka, prodej.id]
      ));
    }

    // Krok 3b — EET evidence, případně KOMBINOVANÁ (poukaz na částku + zbytek
    // v hotovosti/QR v JEDNÉ zprávě, viz zpráva k Kroku 3b, bod 7). Poukaz na
    // konkrétní službu se tu NEeviduje (byl evidovaný už při prodeji).
    const eetCfg = await ziskatEetKonfiguraci(client);
    const pokladniUdalostId = ziskatPokladniUdalostId(klic);
    let eetVysledekZaevidovani = null;
    if (poukazId && Number(poukazCastka) > 0 && !poukazKonkretniMasaz) {
      // Etapa 2 — stejný princip jako u /uplatnit: čerpání v prodejně se
      // eviduje přes cerpZuct (ne urcenoCerpZuct), kontaktnost je tu vždy
      // jistá (prodejna = vždy osobně v salonu) a původ se posuzuje zvlášť.
      eetVysledekZaevidovani = await zaevidovatEetZdroj(client, eetCfg, {
        pokladniUdalostId, smer: 'prijem', zdrojTyp: 'poukaz_historie',
        zdrojId: historieRadek.id,
        castka: Number(poukazCastka), datTrzby: prodej.vytvoreno,
        cerpZuct: Number(poukazCastka), kontaktni: true, puvod: poukazPuvod
      });
    }
    if (zbytek > 0) {
      // Stejná pokladniUdalostId jako zdroj výš → sloučí se do STEJNÉ
      // evidované tržby (eet_zaevidovat_zdroj, Krok 3a) — vysledek z tohoto
      // druhého volání nese stejné trzba_id, takže stačí ho použít k
      // naplánování odeslání (nepřepisuje se zbytečně dvakrát, jde o tutéž
      // tržbu, odeslání se spustí jen jednou podle finálního výsledku).
      eetVysledekZaevidovani = await zaevidovatEetZdroj(client, eetCfg, {
        pokladniUdalostId, smer: 'prijem', zdrojTyp: 'prodej',
        zdrojId: prodej.id, castka: Number(zbytek), datTrzby: prodej.vytvoreno
      });
    }

    await client.query('COMMIT');
    naplanovatOkamziteOdeslaniPoPlatbe(eetVysledekZaevidovani);
    res.json({ ok: true, prodej });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Smazání prodeje v jedné transakci s navrácením zůstatku na poukaz (pokud byl
// prodej zaplacen nebo částečně zaplacen poukazem) — jinak by smazáním omylem
// zapsaného prodeje ty peníze z poukazu beze stopy zmizely, i když se služba
// fakticky neuskutečnila. Zrušený poukaz (stav='zruseny') zůstává zrušený —
// navrácení zůstatku ho samo o sobě znovu neotevírá.
app.delete('/api/admin/prodejna/:id', async (req, res) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [prodej] } = await client.query('SELECT * FROM prodeje WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!prodej) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Prodej nebyl nalezen.' }); }
    // Krok 3b, bod 6 — stejná ochrana jako u poukazů/produktů: smazání
    // prodeje, který je už zaevidovaný pro EET (přímo, nebo přes čerpání
    // poukazu navázané na tenhle prodej), by nenávratně odpojilo evidovanou
    // tržbu od jejího zdroje. Opravu chybného prodeje řeší storno/korekce v
    // samotné EET evidenci (budoucí Krok), ne mazání obchodního záznamu.
    const { rows: [eetKontrola] } = await client.query(
      `SELECT count(*) FROM evidovana_trzba_zdroje
         WHERE (zdroj_typ = 'prodej' AND zdroj_id = $1)
            OR (zdroj_typ = 'poukaz_historie' AND zdroj_id IN (SELECT id FROM poukazy_historie WHERE prodej_id = $1))`,
      [req.params.id]
    );
    if (Number(eetKontrola.count) > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: 'Tento prodej je už evidovaný pro EET, nelze ho smazat — pro opravu chybného prodeje použijte storno (viz zpráva k Kroku 3b).' });
    }
    if (prodej.poukaz_id && Number(prodej.poukaz_castka) > 0) {
      const { rows: [poukaz] } = await client.query('SELECT * FROM poukazy WHERE id = $1 FOR UPDATE', [prodej.poukaz_id]);
      if (poukaz) {
        const novyZustatek = Math.min(Number(poukaz.hodnota), Number(poukaz.zustatek) + Number(prodej.poukaz_castka));
        const novyStav = poukaz.stav === 'zruseny' ? 'zruseny' : (novyZustatek >= Number(poukaz.hodnota) ? 'aktivni' : 'castecne_vyuzity');
        await client.query(
          `UPDATE poukazy SET zustatek = $1, stav = $2, uzavreno_kdy = CASE WHEN $2 = 'zruseny' THEN uzavreno_kdy ELSE NULL END WHERE id = $3`,
          [novyZustatek, novyStav, poukaz.id]
        );
      }
      await client.query('DELETE FROM poukazy_historie WHERE prodej_id = $1', [req.params.id]);
    }
    await client.query('DELETE FROM prodeje WHERE id = $1', [req.params.id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// -- Slevové kupóny (jednorázové, na konkrétní marketingovou akci) --
app.get('/api/admin/slevove-kupony', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM slevove_kupony ORDER BY vytvoreno DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Čisté vyhledání kódu PRO NÁHLED (admin.html ho používá k ukázání slevy ve
// formuláři "Rychlý prodej" ještě PŘED potvrzením prodeje) — nic nemění,
// nespotřebovává. Skutečné spotřebování kupónu dělá výhradně POST
// /api/admin/prodejna výš, atomicky spolu se zápisem prodeje.
app.get('/api/admin/slevove-kupony/:kod', async (req, res) => {
  try {
    const { rows: [kupon] } = await db.query('SELECT * FROM slevove_kupony WHERE upper(kod) = upper($1)', [req.params.kod]);
    if (!kupon) return res.status(404).json({ chyba: 'Kupón s tímto kódem nebyl nalezen.' });
    res.json({ ok: true, kupon });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Hromadné vygenerování N nových kódů na jednu akci (max 100 najednou —
// bezpečnostní strop, ne provozní nastavení). V jedné transakci: buď vzniknou
// všechny, nebo žádný.
app.post('/api/admin/slevove-kupony/vygenerovat', async (req, res) => {
  const { pocet, nazev_akce, sleva_castka } = req.body || {};
  const pocetNum = Number(pocet);
  const slevaNum = Number(sleva_castka);
  if (!Number.isInteger(pocetNum) || pocetNum < 1 || pocetNum > 100) {
    return res.status(400).json({ chyba: 'Zadejte prosím počet kupónů mezi 1 a 100.' });
  }
  if (!nazev_akce || !nazev_akce.trim()) return res.status(400).json({ chyba: 'Vyplňte prosím název akce.' });
  if (!Number.isFinite(slevaNum) || slevaNum <= 0) return res.status(400).json({ chyba: 'Zadejte prosím kladnou výši slevy v Kč.' });

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const vytvorene = [];
    for (let i = 0; i < pocetNum; i++) {
      const { rows: [kupon] } = await client.query(
        'INSERT INTO slevove_kupony (kod, nazev_akce, sleva_castka) VALUES ($1,$2,$3) RETURNING *',
        [vygenerovatKuponKod(), nazev_akce.trim(), slevaNum]
      );
      vytvorene.push(kupon);
    }
    await client.query('COMMIT');
    res.json({ ok: true, kupony: vytvorene });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// "Vydáno" je čistě manuální evidence majitelky (fyzicky předala/napsala kód
// na kupón) — nezávislá na "použito" (to se nastavuje jen při uplatnění u
// prodeje). Jednoduchý toggle: nastavit/zrušit časové razítko.
app.patch('/api/admin/slevove-kupony/:id/vydano', async (req, res) => {
  try {
    const { rows: [kupon] } = await db.query('SELECT vydano_kdy FROM slevove_kupony WHERE id = $1', [req.params.id]);
    if (!kupon) return res.status(404).json({ chyba: 'Kupón nebyl nalezen.' });
    const nove = kupon.vydano_kdy ? null : new Date();
    const { rows: [aktualizovany] } = await db.query(
      'UPDATE slevove_kupony SET vydano_kdy = $1 WHERE id = $2 RETURNING *',
      [nove, req.params.id]
    );
    res.json({ ok: true, kupon: aktualizovany });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Nic jiného na slevove_kupony neodkazuje (na rozdíl od dárkových poukazů a
// jejich platební historie) — smazání je tedy vždy bezpečné, bez ohledu na to,
// jestli byl kupón použitý.
app.delete('/api/admin/slevove-kupony/:id', async (req, res) => {
  try {
    const { rowCount } = await db.query('DELETE FROM slevove_kupony WHERE id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ chyba: 'Kupón nebyl nalezen.' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Produkty a sklad (Fáze 9E) --
app.get('/api/admin/produkty', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM produkty ORDER BY skupina, varianta');
    res.json(rows);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
app.post('/api/admin/produkty', async (req, res) => {
  const { skupina, varianta, cena, nakupni_cena, dodavatel, sklad, minimalni_sklad } = req.body || {};
  if (!skupina || !varianta || cena === undefined || cena === null || cena === '') {
    return res.status(400).json({ chyba: 'Vyplňte prosím skupinu, variantu a prodejní cenu.' });
  }
  const cenaNum = Number(cena);
  if (!Number.isFinite(cenaNum) || cenaNum < 0) return res.status(400).json({ chyba: 'Zadejte prosím platnou prodejní cenu.' });
  try {
    const { rows: [produkt] } = await db.query(
      `INSERT INTO produkty (skupina, varianta, cena, nakupni_cena, dodavatel, sklad, minimalni_sklad)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [skupina, varianta, cenaNum, nakupni_cena || null, dodavatel || null, Number(sklad) || 0, minimalni_sklad || null]
    );
    res.json({ ok: true, produkt });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
app.put('/api/admin/produkty/:id', async (req, res) => {
  const { skupina, varianta, cena, nakupni_cena, dodavatel, minimalni_sklad, aktivni } = req.body || {};
  if (!skupina || !varianta || cena === undefined || cena === null || cena === '') {
    return res.status(400).json({ chyba: 'Vyplňte prosím skupinu, variantu a prodejní cenu.' });
  }
  const cenaNum = Number(cena);
  if (!Number.isFinite(cenaNum) || cenaNum < 0) return res.status(400).json({ chyba: 'Zadejte prosím platnou prodejní cenu.' });
  try {
    const { rows: [produkt] } = await db.query(
      `UPDATE produkty SET skupina=$1, varianta=$2, cena=$3, nakupni_cena=$4, dodavatel=$5, minimalni_sklad=$6, aktivni=$7 WHERE id=$8 RETURNING *`,
      [skupina, varianta, cenaNum, nakupni_cena || null, dodavatel || null, minimalni_sklad || null, aktivni !== false, req.params.id]
    );
    if (!produkt) return res.status(404).json({ chyba: 'Produkt nebyl nalezen.' });
    res.json({ ok: true, produkt });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
// Smazání jen bez historie pohybů (jinak by se nenávratně ztratila dohledatelnost
// starých prodejů/naskladnění) — pro vyřazení produktu z nabídky slouží "aktivni".
app.delete('/api/admin/produkty/:id', async (req, res) => {
  try {
    const { rows: [pocty] } = await db.query(
      `SELECT (SELECT count(*) FROM prodeje_produktu WHERE produkt_id = $1) AS prodeju,
              (SELECT count(*) FROM naskladneni_produktu WHERE produkt_id = $1) AS naskladneni`,
      [req.params.id]
    );
    if (Number(pocty.prodeju) > 0 || Number(pocty.naskladneni) > 0) {
      return res.status(400).json({ chyba: 'Produkt má historii prodejů/naskladnění, nelze smazat — místo toho ho deaktivuj.' });
    }
    await db.query('DELETE FROM produkty WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});
// Prodej produktu klientce — atomicky sníží sklad a zapíše tržbu (zámek řádku
// produktu chrání proti dvěma souběžným prodejům, co by si jinak mohly
// přečíst stejný "sklad" a oba projít, i když by dohromady přečerpaly zásobu).
app.post('/api/admin/produkty/:id/prodat', async (req, res) => {
  const { mnozstvi, zpusob_platby, idempotency_klic } = req.body || {};
  const mnozstviNum = Number(mnozstvi);
  if (!Number.isInteger(mnozstviNum) || mnozstviNum <= 0) return res.status(400).json({ chyba: 'Zadejte prosím kladný celočíselný počet kusů.' });
  // Krok 1 (sjednocení plateb) — dřív tu nebyla žádná validace a chybějící
  // hodnota se tiše stala "hotove", i bez výslovného potvrzení.
  if (!ZPUSOBY_PLATBY_PRODUKT.includes(zpusob_platby)) {
    return res.status(400).json({ chyba: 'Vyberte prosím způsob platby.' });
  }
  // Krok 3b — nepovinný idempotenční klíč, stejný princip jako u prodejny.
  const klic = idempotency_klic ? String(idempotency_klic).trim() : null;
  if (klic && klic.length > 100) return res.status(400).json({ chyba: 'Neplatný idempotenční klíč.' });
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    if (klic) {
      const vysledekIdempotence = await zkontrolovatIdempotentniProdejProduktu(client, klic, req.params.id, mnozstviNum, zpusob_platby);
      if (vysledekIdempotence) { await client.query('COMMIT'); return res.json(vysledekIdempotence); }
      if (vysledekIdempotence === false) { await client.query('ROLLBACK'); return res.status(409).json(CHYBA_IDEMPOTENTNI_KONFLIKT); }
    }

    const { rows: [produkt] } = await client.query('SELECT * FROM produkty WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!produkt) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Produkt nebyl nalezen.' }); }
    if (produkt.sklad < mnozstviNum) {
      // Krok 3b oprava — stejný princip jako u prodejny: tahle chyba může
      // nastat PROTO, že souběžný požadavek SE STEJNÝM klíčem mezitím
      // doběhl a snížil sklad (FOR UPDATE výš čekal na jeho zámek) — ne
      // proto, že by na skladě skutečně nebylo dost kusů na TUTO žádost.
      if (klic) {
        const vysledekIdempotence = await zkontrolovatIdempotentniProdejProduktu(client, klic, req.params.id, mnozstviNum, zpusob_platby);
        if (vysledekIdempotence) { await client.query('COMMIT'); return res.json(vysledekIdempotence); }
      }
      await client.query('ROLLBACK');
      return res.status(400).json({ chyba: `Na skladě je jen ${produkt.sklad} ks.` });
    }
    const cenaCelkem = Number(produkt.cena) * mnozstviNum;
    // Krok 3b, bod 4 — prodej produktu je VŽDY osobní prodej v salonu (žádný
    // vzdálený prodej v appce neexistuje) — kontaktni_platba je VŽDY true,
    // jako explicitní sloupec, ne jen předpoklad v kódu.
    const cisloParagonu = await pridelitCisloParagonu(client, new Date());
    let prodej;
    try {
      ({ rows: [prodej] } = await client.query(
        `INSERT INTO prodeje_produktu (produkt_id, nazev, mnozstvi, cena_za_kus, cena_celkem, zpusob_platby, idempotency_klic, kontaktni_platba, cislo_paragonu)
         VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8) RETURNING *`,
        [produkt.id, produkt.skupina + ' – ' + produkt.varianta, mnozstviNum, produkt.cena, cenaCelkem, zpusob_platby, klic, cisloParagonu]
      ));
    } catch (e) {
      // Souběh dvou požadavků se STEJNÝM klíčem — unikátní index je tu
      // skutečná pojistka (kontrola výš je jen rychlý early-exit).
      if (klic && e.code === '23505') {
        await client.query('ROLLBACK');
        const clientOverit = await db.connect();
        try {
          const vysledekIdempotence = await zkontrolovatIdempotentniProdejProduktu(clientOverit, klic, req.params.id, mnozstviNum, zpusob_platby);
          if (vysledekIdempotence) return res.json(vysledekIdempotence);
          return res.status(409).json(CHYBA_IDEMPOTENTNI_KONFLIKT);
        } finally {
          clientOverit.release();
        }
      }
      throw e;
    }
    const { rows: [aktualizovany] } = await client.query('UPDATE produkty SET sklad = sklad - $1 WHERE id = $2 RETURNING *', [mnozstviNum, produkt.id]);

    // Krok 3b — EET evidence prodeje produktu.
    const eetCfg = await ziskatEetKonfiguraci(client);
    const eetVysledekZaevidovani = await zaevidovatEetZdroj(client, eetCfg, {
      pokladniUdalostId: ziskatPokladniUdalostId(klic),
      smer: 'prijem', zdrojTyp: 'prodej_produktu', zdrojId: prodej.id,
      castka: Number(cenaCelkem), datTrzby: prodej.vytvoreno
    });

    await client.query('COMMIT');
    naplanovatOkamziteOdeslaniPoPlatbe(eetVysledekZaevidovani);
    res.json({ ok: true, prodej, produkt: aktualizovany });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});
// Naskladnění (nákup od dodavatele) — atomicky zvýší sklad a zapíše záznam.
app.post('/api/admin/produkty/:id/naskladnit', async (req, res) => {
  const { mnozstvi, nakupni_cena_celkem, dodavatel, poznamka } = req.body || {};
  const mnozstviNum = Number(mnozstvi);
  if (!Number.isInteger(mnozstviNum) || mnozstviNum <= 0) return res.status(400).json({ chyba: 'Zadejte prosím kladný celočíselný počet kusů.' });
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [produkt] } = await client.query('SELECT id FROM produkty WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!produkt) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Produkt nebyl nalezen.' }); }
    const { rows: [zaznam] } = await client.query(
      `INSERT INTO naskladneni_produktu (produkt_id, mnozstvi, nakupni_cena_celkem, dodavatel, poznamka)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [produkt.id, mnozstviNum, nakupni_cena_celkem || null, dodavatel || null, poznamka || null]
    );
    const { rows: [aktualizovany] } = await client.query('UPDATE produkty SET sklad = sklad + $1 WHERE id = $2 RETURNING *', [mnozstviNum, produkt.id]);
    await client.query('COMMIT');
    res.json({ ok: true, naskladneni: zaznam, produkt: aktualizovany });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});
// Historie pohybů skladu u jednoho produktu (prodeje + naskladnění chronologicky pohromadě).
app.get('/api/admin/produkty/:id/historie', async (req, res) => {
  try {
    const [prodeje, naskladneni] = await Promise.all([
      db.query('SELECT id, mnozstvi, cena_celkem, zpusob_platby, vytvoreno FROM prodeje_produktu WHERE produkt_id = $1 ORDER BY vytvoreno DESC', [req.params.id]),
      db.query('SELECT id, mnozstvi, nakupni_cena_celkem, dodavatel, poznamka, vytvoreno FROM naskladneni_produktu WHERE produkt_id = $1 ORDER BY vytvoreno DESC', [req.params.id])
    ]);
    const historie = [
      ...prodeje.rows.map(p => ({ typ: 'prodej', zmena: -p.mnozstvi, castka: Number(p.cena_celkem), zpusob_platby: p.zpusob_platby, vytvoreno: p.vytvoreno })),
      ...naskladneni.rows.map(n => ({ typ: 'naskladneni', zmena: n.mnozstvi, castka: n.nakupni_cena_celkem !== null ? Number(n.nakupni_cena_celkem) : null, dodavatel: n.dodavatel, poznamka: n.poznamka, vytvoreno: n.vytvoreno }))
    ].sort((a, b) => new Date(b.vytvoreno) - new Date(a.vytvoreno));
    res.json(historie);
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Účetnictví (Fáze 3B, rozšířeno 9E): 5 oddělených přehledů, ať jedno číslo
// nemusí představovat pět různých věcí najednou.
//
// A) TRŽBY ZA SLUŽBY — hodnota uskutečněné/objednané služby podle DATA MASÁŽE
//    (rezervace.datum), bez ohledu na to, kdy/jestli už je zaplacená. Prodejna
//    (walk-in prodej) sem patří taky, tam ale datum vytvoření = datum služby
//    (platí se na místě hned), takže žádný rozdíl není. Prodej PRODUKTŮ sem
//    záměrně NEPATŘÍ — produkt není odvedená služba (viz E).
// B) PŘIJATÉ PLATBY — skutečný pohyb peněz podle deníku "platby" (+prodejna
//    +prodej produktů, obojí se platí na místě hned). Platby se
//    zpusob_platby='poukaz' se sem NEPOČÍTAJÍ — ty peníze už byly jednou
//    započítané v okamžiku PRODEJE poukazu (viz C), takže by se jinak
//    počítaly dvakrát. Vratky (záporné částky) se přirozeně odečtou.
// C) PRODEJ POUKAZŮ — kdy a kolik se prodalo dárkových poukazů (podle
//    poukazy.vytvoreno = okamžik prodeje/platby za poukaz).
// D) VRATKY — přehled všech vrácení peněz z deníku "platby" (typ='vratka'),
//    bez ohledu na to, jestli šlo o platbu hotově/kartou/poukazem.
// E) PRODEJ PRODUKTŮ — tržba z prodeje_produktu, odděleně od A (viz výš).
//
// Nepovinné query parametry ?od=YYYY-MM-DD&do=YYYY-MM-DD omezí období (podle
// data té které položky — masáže, platby, nebo prodeje poukazu/produktu).
app.get('/api/admin/ucetnictvi', async (req, res) => {
  try {
    const { od, do: doParam } = req.query;
    const vObdobi = iso => (!od || iso >= od) && (!doParam || iso <= doParam);
    const seskupitPodleDne = (radky, castka, datum) => {
      const mapa = {};
      radky.forEach(r => { const d = datum(r); mapa[d] = (mapa[d] || 0) + castka(r); });
      return Object.entries(mapa).sort((a, b) => b[0].localeCompare(a[0])).map(([den, c]) => ({ den, castka: c }));
    };

    const [rez, prod, pouk, plat, prodProd, pouzZrus] = await Promise.all([
      db.query("SELECT cena, datum FROM rezervace WHERE stav IN ('potvrzena', 'dokoncena')"),
      db.query('SELECT cena, zpusob_platby, poukaz_castka, vytvoreno FROM prodeje'),
      // hodnota - sleva_kc = kolik se za poukaz skutečně zaplatilo (akce „Stromeček“).
      // Etapa 2 (audit financnich toku) — navíc stav_uhrady/zaplaceno_kdy/
      // zaplaceno_zpetne/zpusob_platby, potřebné k rozlišení historických a
      // nově potvrzených plateb (viz zpracování níže).
      db.query(`SELECT id, hodnota - COALESCE(sleva_kc, 0) AS hodnota, vytvoreno,
                       stav_uhrady, zaplaceno_kdy, zaplaceno_zpetne, zpusob_platby
                FROM poukazy WHERE ucel = 'prodej'`),
      db.query('SELECT id, rezervace_id, castka, typ, zpusob_platby, vytvoreno FROM platby'),
      db.query('SELECT id, nazev, mnozstvi, cena_celkem, zpusob_platby, vytvoreno FROM prodeje_produktu'),
      // EET Etapa 3 — skutečné vratky zrušených poukazů (viz poukazy_zruseni)
      // jsou taky reálná hotovost opouštějící pokladnu a patří do kategorie D
      // stejně jako vratky plateb za rezervaci — bez tohohle řádku by o nich
      // účetnictví vůbec nevědělo.
      db.query(`SELECT id, poukaz_id, castka, zpusob_platby, cislo_paragonu, vytvoreno FROM poukazy_zruseni WHERE zpusob = 'vratka'`)
    ]);

    const prodejnaPolozky = prod.rows.map(p => ({
      castka: Number(p.cena) || 0,
      // Jen skutečně přijatá hotovost/QR — část kryta poukazem (viz
      // poukaz_castka) byla jako hotovost přijata už dřív, při prodeji
      // samotného poukazu (stejný princip jako u vyloučení zpusob_platby
      // 'poukaz' z deníku plateb níž).
      hotovostCastka: (Number(p.cena) || 0) - (Number(p.poukaz_castka) || 0),
      datum: p.vytvoreno.toISOString().slice(0, 10),
      zpusob_platby: p.zpusob_platby
    }));
    const produktyPolozky = prodProd.rows.map(p => ({ ...p, castka: Number(p.cena_celkem) || 0, datum: p.vytvoreno.toISOString().slice(0, 10) }));

    // A) Tržby za služby (rezervace podle data masáže + prodejna podle data prodeje)
    const trzbyPolozky = [
      ...rez.rows.filter(r => vObdobi(r.datum)).map(r => ({ castka: Number(r.cena) || 0, datum: r.datum })),
      ...prodejnaPolozky.filter(p => vObdobi(p.datum))
    ];

    // Deník plateb/vratek v období — sdílený základ pro kategorie B i D níž.
    const platbyFiltr = plat.rows
      .map(p => ({ ...p, den: p.vytvoreno.toISOString().slice(0, 10) }))
      .filter(p => vObdobi(p.den));
    // C) Prodej poukazů — rozdělené na dvě navzájem VYLUČUJÍCÍ se skupiny (Etapa 2):
    // - "nove": stav_uhrady='zaplaceno' A zaplaceno_zpetne=false — skutečně
    //   nová platba, počítaná podle dne SKUTEČNÉ ÚHRADY (zaplaceno_kdy). Tahle
    //   skupina navíc vstupuje i do kategorie B a F (viz níž).
    // - "historicke": stav_uhrady IS NULL (neznámý historický stav) NEBO
    //   zaplaceno_zpetne=true (dodatečně doplněný údaj o dávno proběhlé
    //   platbě) — počítaná podle dne VYTVOŘENÍ poukazu (vytvoreno), NIKDY
    //   podle zaplaceno_kdy, aby dodatečné doplnění nikdy neposunulo částku do
    //   jiného období a nezměnilo historický součet, který už byl jednou
    //   zobrazený. Nikdy nevstupuje do B ani F — nevíme jistě, zda tahle
    //   hotovost nebyla už započítaná v dávno uzavřené uzávěrce z té doby.
    // Poukaz se stav_uhrady='nezaplaceno' (čeká na platbu) není v žádné z
    // těchto skupin — do kategorie C nevstupuje vůbec, dokud není zaplacený.
    const poukazyNoveZaplacene = pouk.rows
      .filter(p => p.stav_uhrady === 'zaplaceno' && p.zaplaceno_zpetne === false)
      .map(p => ({ ...p, den: p.zaplaceno_kdy.toISOString().slice(0, 10) }))
      .filter(p => vObdobi(p.den));
    const poukazyHistoricke = pouk.rows
      .filter(p => p.stav_uhrady === null || p.zaplaceno_zpetne === true)
      .map(p => ({ ...p, den: p.vytvoreno.toISOString().slice(0, 10) }))
      .filter(p => vObdobi(p.den));
    const poukazyFiltr = [...poukazyNoveZaplacene, ...poukazyHistoricke];

    // B) Přijaté platby — deník bez poukazových řádků (ty patří do C) + prodejna
    // (taky bez poukazových — ty peníze už byly přijaté dřív, při prodeji
    // poukazu, ne teď při jeho uplatnění) + produkty + nově zaplacené poukazy
    // (Etapa 2 — jen "nove", NIKDY "historicke", viz vysvětlení u kategorie C).
    const prijatePlatbyPolozky = [
      ...platbyFiltr.filter(p => p.zpusob_platby !== 'poukaz').map(p => ({ castka: Number(p.castka), datum: p.den, zpusob_platby: p.zpusob_platby })),
      ...prodejnaPolozky.filter(p => vObdobi(p.datum) && p.zpusob_platby !== 'poukaz').map(p => ({ castka: p.hotovostCastka, datum: p.datum, zpusob_platby: p.zpusob_platby })),
      ...produktyPolozky.filter(p => vObdobi(p.datum)),
      ...poukazyNoveZaplacene.map(p => ({ castka: Number(p.hodnota), datum: p.den, zpusob_platby: p.zpusob_platby }))
    ];

    // D) Vratky — bez vratek "jako poukaz" (zpusob_platby='poukaz'): tam
    // nejde žádná hotovost z pokladny, místo toho vznikl nový poukaz (viz
    // PATCH /api/admin/rezervace/:id/platba) se svým vlastním ucel='vratka',
    // který se nepočítá ani do prodejPoukazu výš. EET Etapa 3 — skutečné
    // vratky zrušených poukazů (poukazy_zruseni) patří sem taky, sjednocené
    // na stejný tvar (záporná castka, rezervace_id vždy null).
    const poukazZruseniVratkyFiltr = pouzZrus.rows
      .map(p => ({ ...p, den: p.vytvoreno.toISOString().slice(0, 10) }))
      .filter(p => vObdobi(p.den));
    const vratkyFiltr = [
      ...platbyFiltr.filter(p => p.typ === 'vratka' && p.zpusob_platby !== 'poukaz').map(p => ({ ...p, rezervace_id: p.rezervace_id, zdroj: 'rezervace' })),
      ...poukazZruseniVratkyFiltr.map(p => ({ id: p.id, rezervace_id: null, castka: -Number(p.castka), zpusob_platby: p.zpusob_platby, cislo_paragonu: p.cislo_paragonu, vytvoreno: p.vytvoreno, zdroj: 'poukaz_zruseni', poukaz_id: p.poukaz_id }))
    ];

    // E) Prodej produktů
    const produktyFiltr = produktyPolozky.filter(p => vObdobi(p.datum));

    // F) Uzávěrka — skutečný pohyb peněz (stejná položková sada jako B,
    // "přijaté platby") rozdělený podle způsobu platby, pro denní/měsíční/
    // roční uzávěrku pokladny. Poukaz je tu záměrně vynechán stejně jako v B
    // — ty peníze se počítají v den PRODEJE poukazu (C), ne při uplatnění.
    // Etapa 2 — chybějící/neznámý způsob platby se NIKDY nepovažuje za hotové
    // bez důkazu (na rozdíl od "hotove" výchozí hodnoty přímo u vzniku záznamu
    // v prodejně/produktech, což je explicitní volba admina, ne hádání zde) —
    // v praxi by se sem dnes žádný takový řádek ani nemohl dostat (každý zdroj
    // má zpusob_platby vynucené při vzniku), tohle je jen bezpečná pojistka.
    const zpusobyMapa = {};
    prijatePlatbyPolozky.forEach(p => {
      const z = p.zpusob_platby || 'neprirazeno';
      zpusobyMapa[z] = (zpusobyMapa[z] || 0) + p.castka;
    });

    res.json({
      obdobi: { od: od || null, do: doParam || null },
      trzbyZaSluzby: {
        celkem: trzbyPolozky.reduce((s, p) => s + p.castka, 0),
        podleDne: seskupitPodleDne(trzbyPolozky, p => p.castka, p => p.datum)
      },
      prijatePlatby: {
        celkem: prijatePlatbyPolozky.reduce((s, p) => s + p.castka, 0),
        podleDne: seskupitPodleDne(prijatePlatbyPolozky, p => p.castka, p => p.datum),
        // I seznam jednotlivých položek musí vynechat zpusob_platby='poukaz' —
        // jinak by se ta samá platba objevila v přehledu, i když do součtu výš
        // (celkem/podleDne) správně nevstupuje. Peníze z UPLATNĚNÍ poukazu
        // jsou vidět zvlášť v prodejPoukazu (v den PRODEJE poukazu, ne
        // uplatnění) — ale peníze ze SAMOTNÉHO PRODEJE nového poukazu (Etapa
        // 2, "nove" skupina) do tohoto seznamu patří, aby součet jednotlivých
        // položek odpovídal celkovému součtu výš (ne jen ten součet samotný).
        seznam: [
          ...platbyFiltr.filter(p => p.zpusob_platby !== 'poukaz').map(p => ({
            id: p.id, rezervace_id: p.rezervace_id, castka: Number(p.castka), typ: p.typ,
            zpusob_platby: p.zpusob_platby, vytvoreno: p.vytvoreno.toISOString(), cislo_paragonu: p.cislo_paragonu
          })),
          ...poukazyNoveZaplacene.map(p => ({
            id: p.id, rezervace_id: null, castka: Number(p.hodnota), typ: 'prodej_poukazu',
            zpusob_platby: p.zpusob_platby, vytvoreno: p.zaplaceno_kdy.toISOString(), cislo_paragonu: p.cislo_paragonu
          }))
        ].sort((a, b) => b.vytvoreno.localeCompare(a.vytvoreno))
      },
      prodejPoukazu: {
        celkem: poukazyFiltr.reduce((s, p) => s + Number(p.hodnota), 0),
        pocet: poukazyFiltr.length,
        podleDne: seskupitPodleDne(poukazyFiltr, p => Number(p.hodnota), p => p.den),
        // Etapa 2 — rozpad na skutečně nově potvrzené platby (jdou i do B/F)
        // a historické/dodatečně doplněné záznamy (jen tady v C, nikdy v B/F).
        nove: {
          celkem: poukazyNoveZaplacene.reduce((s, p) => s + Number(p.hodnota), 0),
          pocet: poukazyNoveZaplacene.length
        },
        historicke: {
          celkem: poukazyHistoricke.reduce((s, p) => s + Number(p.hodnota), 0),
          pocet: poukazyHistoricke.length
        }
      },
      prodejProduktu: {
        celkem: produktyFiltr.reduce((s, p) => s + p.castka, 0),
        pocet: produktyFiltr.length,
        podleDne: seskupitPodleDne(produktyFiltr, p => p.castka, p => p.datum)
      },
      vratky: {
        celkem: vratkyFiltr.reduce((s, p) => s + Math.abs(Number(p.castka)), 0),
        pocet: vratkyFiltr.length,
        seznam: vratkyFiltr.map(p => ({
          id: p.id, rezervace_id: p.rezervace_id, poukaz_id: p.poukaz_id || null, castka: Number(p.castka),
          zpusob_platby: p.zpusob_platby, vytvoreno: p.vytvoreno.toISOString(), cislo_paragonu: p.cislo_paragonu
        }))
      },
      podleZpusobuPlatby: Object.entries(zpusobyMapa).map(([zpusob_platby, castka]) => ({ zpusob_platby, castka }))
    });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Provedené masáže: jednotný, READ-ONLY přehled dokončených rezervací +
// prodejny (žádné kopírování dat mezi tabulkami, jen společné čtení) — řeší
// stížnost, že dokončení masáže (PATCH /rezervace/:id/stav) samo o sobě nikdy
// nezapisuje žádnou platbu ani prodej (ten endpoint jen mění "stav", viz jeho
// komentář), takže admin neměla jedno místo, kde by viděla VŠECHNY skutečně
// odvedené masáže a jejich úhrady najednou.
// Tři oddělené součty (zadáno výslovně, nesmí se plést dohromady):
//  - hodnotaSluzeb: cena (už PO SLEVĚ — sleva_kc je jen informativní, cena v
//    rezervaci/prodejně je vždy finální účtovaná částka) PROVEDENÝCH/
//    PRODANÝCH položek podle DATA MASÁŽE (rezervace) / DATA PRODEJE (prodejna)
//  - uhrazenoKSluzbam: kolik z týchž položek už bylo uhrazeno, BEZ OHLEDU na
//    to, kdy byla platba zapsaná (např. záloha zaplacená dávno předem)
//  - skutecnePrijato: skutečně přijatá hotovost PODLE DATA PLATBY ve stejném
//    období — STEJNÁ definice a vyloučení zpusob_platby='poukaz' jako
//    kategorie B v /api/admin/ucetnictvi (uplatnění poukazu už bylo přijato
//    jako hotovost dřív, při PRODEJI poukazu, ne teď při uplatnění) — ať
//    nevznikne druhá, nekonzistentní definice "přijatých peněz". Poukazy jsou
//    jinak v tomhle přehledu úmyslně ponechané stranou (vlastní agenda).
// Zrušené rezervace (storna) jsou vynechané už filtrem stav='dokoncena'.
app.get('/api/admin/provedene-masaze', async (req, res) => {
  try {
    const { od, do: doParam, zpusobPlatby } = req.query;
    const vObdobi = iso => (!od || iso >= od) && (!doParam || iso <= doParam);

    const [rez, prod, plat] = await Promise.all([
      db.query(`SELECT id, datum, cas_od, jmeno, masaz, cena, sleva_kc, uhrazeno, stav_platby
                FROM rezervace WHERE stav = 'dokoncena'`),
      db.query('SELECT id, masaz, cena, zpusob_platby, poukaz_castka, vytvoreno FROM prodeje'),
      db.query('SELECT rezervace_id, castka, zpusob_platby, vytvoreno FROM platby')
    ]);

    // Rozpis plateb PODLE METODY za každou rezervaci zvlášť — na rozdíl od
    // rezervace.zpusob_platby (který pamatuje jen POSLEDNÍ platbu, viz
    // prepocitatSouhrnRezervace), tady se sečtou VŠECHNY, ať jde víc plateb
    // různými způsoby u jedné masáže zobrazit jako rozpis, ne zavádějící
    // jedinou metodu. castka je už kladná/záporná (vratka má zápornou), takže
    // prostý součet správně vyčistí vratky ze součtu dané metody.
    const rozpisyPodleRezervace = {};
    plat.rows.forEach(p => {
      if (!p.rezervace_id) return;
      const mapa = rozpisyPodleRezervace[p.rezervace_id] || (rozpisyPodleRezervace[p.rezervace_id] = {});
      const z = p.zpusob_platby || 'neprirazeno';
      mapa[z] = (mapa[z] || 0) + Number(p.castka);
    });
    const vycistitRozpis = mapa => {
      const vysledek = {};
      Object.entries(mapa || {}).forEach(([z, c]) => { if (Math.round(c * 100) !== 0) vysledek[z] = c; });
      return vysledek;
    };

    const polozkyRezervace = rez.rows
      .filter(r => vObdobi(r.datum))
      .map(r => {
        const cena = Number(r.cena) || 0;
        const uhrazeno = Number(r.uhrazeno) || 0;
        return {
          zdroj: 'rezervace', id: r.id, datum: r.datum, cas: r.cas_od, jmeno: r.jmeno, nazev: r.masaz,
          cena, sleva_kc: Number(r.sleva_kc) || 0, uhrazeno, zbytek: Math.max(0, cena - uhrazeno),
          stav_platby: r.stav_platby, rozpisPlatby: vycistitRozpis(rozpisyPodleRezervace[r.id])
        };
      });

    const polozkyProdejna = prod.rows
      .map(p => ({ ...p, den: p.vytvoreno.toISOString().slice(0, 10) }))
      .filter(p => vObdobi(p.den))
      .map(p => {
        // Prodejna (walk-in) se vždy platí celá hned při vzniku — žádný
        // koncept "nedoplaceno" tu neexistuje (viz schema.sql — žádný
        // sloupec pro částečnou úhradu, jen poukaz_castka + zpusob_platby na
        // zbytek, které musí dát součtem přesně "cena").
        const cena = Number(p.cena) || 0;
        const poukazCastka = Number(p.poukaz_castka) || 0;
        const rozpis = vycistitRozpis({
          ...(poukazCastka > 0 ? { poukaz: poukazCastka } : {}),
          [p.zpusob_platby || 'neprirazeno']: cena - poukazCastka
        });
        return {
          zdroj: 'prodejna', id: p.id, datum: p.den, cas: null, jmeno: null, nazev: p.masaz,
          cena, sleva_kc: 0, uhrazeno: cena, zbytek: 0, stav_platby: 'zaplaceno', rozpisPlatby: rozpis
        };
      });

    let polozky = [...polozkyRezervace, ...polozkyProdejna];
    if (zpusobPlatby) {
      polozky = polozky.filter(p => Object.keys(p.rozpisPlatby).includes(zpusobPlatby));
    }
    polozky.sort((a, b) => b.datum.localeCompare(a.datum) || (b.cas || '').localeCompare(a.cas || ''));

    // "Skutečně přijaté peníze podle data platby" — nezávislá třetí dimenze,
    // STEJNÁ definice jako kategorie B v /api/admin/ucetnictvi (deník plateb
    // bez poukazových řádků + prodejna bez poukazové části), jen omezená na
    // stejné období od/do a případný filtr metody. Počítá se ze SAMOSTATNÉHO
    // dotazu na data podle data PLATBY, ne z "polozky" výš (ty jsou filtrované
    // podle data MASÁŽE/PRODEJE — jiná osa, viz komentář nad endpointem).
    const prijatePlatbyPolozky = [
      ...plat.rows
        .map(p => ({ ...p, den: p.vytvoreno.toISOString().slice(0, 10) }))
        .filter(p => vObdobi(p.den) && p.zpusob_platby !== 'poukaz' && (!zpusobPlatby || p.zpusob_platby === zpusobPlatby))
        .map(p => Number(p.castka)),
      ...prod.rows
        .map(p => ({ ...p, den: p.vytvoreno.toISOString().slice(0, 10) }))
        .filter(p => vObdobi(p.den) && p.zpusob_platby !== 'poukaz' && (!zpusobPlatby || p.zpusob_platby === zpusobPlatby))
        .map(p => (Number(p.cena) || 0) - (Number(p.poukaz_castka) || 0))
    ];

    res.json({
      obdobi: { od: od || null, do: doParam || null, zpusobPlatby: zpusobPlatby || null },
      polozky,
      souhrn: {
        hodnotaSluzeb: polozky.reduce((s, p) => s + p.cena, 0),
        uhrazenoKSluzbam: polozky.reduce((s, p) => s + p.uhrazeno, 0),
        skutecnePrijato: prijatePlatbyPolozky.reduce((s, c) => s + c, 0)
      }
    });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Statistiky (Rozvoj administrace, bod 4): trend v čase a provozní čísla,
// která /admin/ucetnictvi neřeší (to je účetní přehled peněz, ne provozu).
// "trzbyPoMesicich" schválně použije STEJNÁ pravidla jako kategorie A výš
// (stav potvrzena+dokoncena podle data masáže + prodejna) — ať v aplikaci
// nevznikne druhá, nekonzistentní definice "tržby". Zbytek (počet, oblíbenost,
// průměrná cena) už vychází jen z "dokoncena" — skutečně odvedené masáže, ne
// jen objednané (budoucí "potvrzena" by to zkreslovalo).
app.get('/api/admin/statistiky', async (req, res) => {
  try {
    const { od, do: doParam } = req.query;
    const vObdobi = iso => (!od || iso >= od) && (!doParam || iso <= doParam);

    const [rez, prod] = await Promise.all([
      db.query('SELECT stav, datum, cena, masaz FROM rezervace'),
      db.query('SELECT cena, vytvoreno FROM prodeje')
    ]);
    const rezVObdobi = rez.rows.filter(r => vObdobi(r.datum));
    const prodejnaVObdobi = prod.rows
      .map(p => ({ castka: Number(p.cena) || 0, datum: p.vytvoreno.toISOString().slice(0, 10) }))
      .filter(p => vObdobi(p.datum));

    const mapaMesice = {};
    rezVObdobi.filter(r => r.stav === 'potvrzena' || r.stav === 'dokoncena')
      .forEach(r => { const m = r.datum.slice(0, 7); mapaMesice[m] = (mapaMesice[m] || 0) + (Number(r.cena) || 0); });
    prodejnaVObdobi.forEach(p => { const m = p.datum.slice(0, 7); mapaMesice[m] = (mapaMesice[m] || 0) + p.castka; });
    const trzbyPoMesicich = Object.entries(mapaMesice).sort((a, b) => a[0].localeCompare(b[0])).map(([mesic, castka]) => ({ mesic, castka }));

    const dokoncene = rezVObdobi.filter(r => r.stav === 'dokoncena');
    const pocetDokoncenychMasazi = dokoncene.length;

    const mapaMasaze = {};
    dokoncene.forEach(r => {
      const k = r.masaz || '(bez názvu)';
      if (!mapaMasaze[k]) mapaMasaze[k] = { masaz: k, pocet: 0, trzba: 0 };
      mapaMasaze[k].pocet++;
      mapaMasaze[k].trzba += Number(r.cena) || 0;
    });
    const nejzadanejsiMasaze = Object.values(mapaMasaze).sort((a, b) => b.pocet - a.pocet).slice(0, 10);

    const trzbaDokoncene = dokoncene.reduce((s, r) => s + (Number(r.cena) || 0), 0);
    const prumernaUtrata = pocetDokoncenychMasazi > 0 ? Math.round(trzbaDokoncene / pocetDokoncenychMasazi) : null;

    // Míra zrušení/nedostavení — jmenovatel je VŠECHNY rezervace v období bez
    // ohledu na aktuální stav (včetně "cekajici", tedy i budoucí, zatím
    // nerozhodnuté) — jednoduchá, ale majitelka s tím musí počítat při čtení.
    const pocetCelkem = rezVObdobi.length;
    const pocetZrusenych = rezVObdobi.filter(r => r.stav === 'zrusena').length;
    const pocetNedostavenaSe = rezVObdobi.filter(r => r.stav === 'nedostavila_se').length;

    res.json({
      obdobi: { od: od || null, do: doParam || null },
      trzbyPoMesicich,
      pocetDokoncenychMasazi,
      nejzadanejsiMasaze,
      prumernaUtrata,
      zruseni: {
        pocetCelkem, pocetZrusenych, pocetNedostavenaSe,
        podilZrusenych: pocetCelkem > 0 ? pocetZrusenych / pocetCelkem : null,
        podilNedostavenaSe: pocetCelkem > 0 ? pocetNedostavenaSe / pocetCelkem : null
      }
    });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Denní (resp. libovolně častěji volaná — viz níže) úloha spouštěná zvenčí
// (cron-job.org apod.) přes tajný klíč v URL: GET /api/cron/denni?klic=...
//
// 1) PŘIPOMÍNKY — místo přesného "datum = zítra" se teď bere časové OKNO:
//    "termín je v budoucnu a zároveň už je blíž než nastavený předstih"
//    (výchozí 24 h, nastavitelné v adminu, viz ziskatNastaveniPripominek).
//    Díky tomu funguje endpoint správně i když:
//      - je volán vícekrát denně / v jiný čas než přesně o půlnoci,
//      - běžel s výpadkem (rezervace, které v mezičase "propadly" do okna,
//        se prostě chytí na dalším běhu — ale rezervace daleko v budoucnu se
//        NIKDY nepošle předčasně, protože do okna ještě nespadá),
//      - je rezervace vytvořená pozdě (např. večer na zítřejší ráno) — i ta
//        spadne do okna a připomínku dostane, dokud termín ještě neproběhl.
//    Datum/čas rezervace jsou uložené jako "místní" hodnoty bez časové zóny
//    (stejně jako jinde v projektu) — okno se proto počítá v JS na hodiny/dny,
//    ne přesně na minuty, s běžnou tolerancí řádu jednotek hodin (viz níže).
//
//    ATOMICKÉ "CLAIMNUTÍ" (ochrana proti duplicitnímu odeslání při souběžném
//    volání): než se e-mail vůbec pošle, jediným atomickým UPDATE se rezervace
//    "zabere" (nastaví se pripomenuto_pokus_kdy = now()), a to jen když ještě
//    není odeslaná A není zabraná (nebo je zabraná už > 10 minut, což bereme
//    jako zaseklý/spadlý pokus a dovolíme převzetí). Teprve PAK se posílá
//    e-mail — DB zámek se tedy nedrží po dobu síťového volání na Resend.
//    Když odeslání selže, claim se hned uvolní (pripomenuto zůstává false),
//    takže to může zkusit i úplně následující běh, ne až za 10 minut.
//
// 2) ŽÁDOSTI O RECENZI — beze změny (nezávislý mechanismus, viz Fáze 5A audit),
//    pořád "datum = včera", pořád vlastní pozadano_recenze, není ovlivněný
//    vypnutím připomínek.
app.get('/api/cron/denni', async (req, res) => {
  if (!overenCronKlic(req)) {
    return res.status(401).json({ chyba: 'Neplatný klíč.' });
  }
  try {
    const pripominky = { zapnuto: true, zkontrolovano: 0, odeslano: 0, selhalo: 0, preskoceno: 0, predstihHodin: 24 };
    const { zapnuto, predstihHodin } = await ziskatNastaveniPripominek();
    pripominky.zapnuto = zapnuto;
    pripominky.predstihHodin = predstihHodin;

    if (zapnuto) {
      const ted = new Date();
      const oknoKonec = new Date(ted.getTime() + predstihHodin * 60 * 60 * 1000);
      const dnesIso = ted.toISOString().slice(0, 10);

      // Levný SQL předfiltr jen podle data (od dneška), přesné okno na hodiny
      // se řeší až v JS níže — viz komentář výš u časových zón.
      const { rows: kandidati } = await db.query(
        `SELECT * FROM rezervace WHERE stav IN ('cekajici','potvrzena') AND pripomenuto = false AND email IS NOT NULL AND datum >= $1`,
        [dnesIso]
      );

      for (const r of kandidati) {
        const terminCas = new Date(r.datum + 'T' + String(r.cas_od).slice(0, 5) + ':00');
        if (!(terminCas > ted && terminCas <= oknoKonec)) continue; // mimo okno — moc brzo, nebo už proběhlo

        pripominky.zkontrolovano++;

        const { rows: [claimnuto] } = await db.query(
          `UPDATE rezervace SET pripomenuto_pokus_kdy = now()
           WHERE id = $1 AND pripomenuto = false
             AND (pripomenuto_pokus_kdy IS NULL OR pripomenuto_pokus_kdy < now() - interval '10 minutes')
           RETURNING *`,
          [r.id]
        );
        if (!claimnuto) { pripominky.preskoceno++; continue; }

        const { predmet: pripPredmet, html: pripHtml } = await vykreslitEmail('pripomenka', { jmeno: claimnuto.jmeno, masaz: claimnuto.masaz, datum: formatDatumCz(claimnuto.datum), cas: String(claimnuto.cas_od).slice(0,5) + '–' + String(claimnuto.cas_do).slice(0,5) });
        const odeslano = await odeslatEmail(claimnuto.email, pripPredmet, pripHtml);
        if (odeslano) {
          await db.query('UPDATE rezervace SET pripomenuto = true WHERE id = $1', [r.id]);
          pripominky.odeslano++;
        } else {
          await db.query('UPDATE rezervace SET pripomenuto_pokus_kdy = NULL WHERE id = $1', [r.id]);
          pripominky.selhalo++;
        }
      }
    }

    const recenze = { zkontrolovano: 0, odeslano: 0, selhalo: 0 };
    const vcera = new Date(); vcera.setDate(vcera.getDate() - 1);
    const vceraIso = vcera.toISOString().slice(0, 10);
    const { rows: vcerejsi } = await db.query(
      `SELECT * FROM rezervace WHERE datum = $1 AND stav IN ('potvrzena','dokoncena') AND pozadano_recenze = false AND email IS NOT NULL`,
      [vceraIso]
    );
    recenze.zkontrolovano = vcerejsi.length;
    for (const r of vcerejsi) {
      const { predmet: recPredmet, html: recHtml } = await vykreslitEmail('recenze', { jmeno: r.jmeno });
      const odeslano = await odeslatEmail(r.email, recPredmet, recHtml);
      if (odeslano) {
        await db.query('UPDATE rezervace SET pozadano_recenze = true WHERE id = $1', [r.id]);
        recenze.odeslano++;
      } else {
        recenze.selhalo++;
      }
    }

    // Upozornění na docházející zásobu produktů (Fáze 9E) — jeden souhrnný
    // e-mail denně, dokud je aspoň jeden aktivní produkt pod nastavenou
    // hranicí (žádné "již odesláno" sledování navíc — prostý denní souhrn,
    // stejně jako u newsletteru/Účetnictví nejde o automatizaci kritickou na
    // duplicitu, jen o připomínku).
    const sklad = { nizkychProduktu: 0, odeslano: false };
    const { rows: nizkySklad } = await db.query(
      'SELECT skupina, varianta, sklad, minimalni_sklad FROM produkty WHERE aktivni = true AND minimalni_sklad IS NOT NULL AND sklad <= minimalni_sklad ORDER BY skupina, varianta'
    );
    sklad.nizkychProduktu = nizkySklad.length;
    if (nizkySklad.length) {
      const seznamHtml = nizkySklad.map(p => `<li>${p.skupina} – ${p.varianta}: skladem ${p.sklad} ks (hranice ${p.minimalni_sklad})</li>`).join('');
      sklad.odeslano = await odeslatEmail(
        'info@masazealesa.cz',
        `Dochází zásoba — ${nizkySklad.length} produktů`,
        emailSablona(`<h2>Dochází zásoba</h2><p>Tyto produkty jsou na skladě pod nastavenou hranicí:</p><ul>${seznamHtml}</ul>`)
      );
    }

    res.json({ ok: true, pripominky, recenze, sklad });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Ranní souhrn dnešního programu pro majitelku — samostatný cron endpoint
// (ne součást /api/cron/denni výš), ať si ho majitelka může v cron-job.org
// naplánovat na přesný čas podle sebe (např. 7:00 ráno), nezávisle na tom,
// jak často/kdy běží connect úloha pro připomínky. Stejný sdílený CRON_KLIC.
app.get('/api/cron/ranni-prehled', async (req, res) => {
  if (!overenCronKlic(req)) {
    return res.status(401).json({ chyba: 'Neplatný klíč.' });
  }
  try {
    const dnesIso = new Date().toISOString().slice(0, 10);
    const { rows: dnesniRezervace } = await db.query(
      `SELECT cas_od, cas_do, jmeno, masaz, stav FROM rezervace
       WHERE datum = $1 AND stav != 'zrusena' ORDER BY cas_od`,
      [dnesIso]
    );

    const radky = dnesniRezervace.map(r => {
      const cas = String(r.cas_od).slice(0, 5) + '–' + String(r.cas_do).slice(0, 5);
      const nepotvrzeno = r.stav === 'cekajici' ? ' <strong style="color:#b23b3b">(nepotvrzeno)</strong>' : '';
      return `<li><strong>${cas}</strong> — ${r.jmeno} (${r.masaz})${nepotvrzeno}</li>`;
    }).join('');

    const telo = dnesniRezervace.length
      ? `<h2>Dnešní program — ${formatDatumCz(dnesIso)}</h2><p>${dnesniRezervace.length} rezervací:</p><ul>${radky}</ul>`
      : `<h2>Dnešní program — ${formatDatumCz(dnesIso)}</h2><p>Na dnešek nemáte žádnou rezervaci.</p>`;

    const odeslano = await odeslatEmail(
      EMAIL_MAJITELKY,
      `Dnešní program (${dnesniRezervace.length}) — ${formatDatumCz(dnesIso)}`,
      emailSablona(telo)
    );

    res.json({ ok: true, pocetRezervaci: dnesniRezervace.length, odeslano });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Fáze 7G.3 — retenční cron. Fail-closed stejným mechanismem jako /api/cron/
// denni výš (sdílený CRON_KLIC). ZÁSADNÍ: smí jen DRY-RUN/report, NIKDY
// neprovádí APPLY — automatický scheduler nesmí sám anonymizovat data, ani
// když jsou retenční lhůty nastavené (viz 7G.2 sekce 11/18, bod 10).
app.post('/api/cron/retence', async (req, res) => {
  if (!overenCronKlic(req)) {
    return res.status(401).json({ chyba: 'Neplatný klíč.' });
  }
  try {
    const report = await sestavitRetenciReport(db);
    res.json({ ok: true, ...report });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Krok 3e — dávkový worker pro EET (eet/odesilaci-sluzba.js: zpracovatDavku).
// Dohání cokoli, co se nestihlo/nepodařilo odeslat OKAMŽITĚ po platbě (např.
// "nejisté" výsledky po timeoutu, nebo cokoli zamčené předchozím během, co
// spadlo na výjimce) — stejný pattern jako ostatní /api/cron/* (externí
// cron-job.org + CRON_KLIC). Bez produkčního certifikátu (TEST, nebo
// produkce před aktivací) je to bezpečný no-op.
app.get('/api/cron/eet-odeslat', async (req, res) => {
  if (!overenCronKlic(req)) {
    return res.status(401).json({ chyba: 'Neplatný klíč.' });
  }
  try {
    const produkcniOpts = ziskatProdukcniEetOpts();
    if (!produkcniOpts) {
      return res.json({ ok: true, zpracovano: 0, info: 'EET_CERT_PEM/EET_KEY_PEM nejsou na serveru nastavené — nic k odeslání.' });
    }
    const eetCfg = await ziskatEetKonfiguraci(db);
    const { rows: maxRows } = await db.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_max_pokusu'`);
    const maxPokusu = Number(maxRows[0]?.hodnota) || 10;
    const { zpracovatDavku } = require('./eet/odesilaci-sluzba');
    const { REZIM } = require('./eet/playground-klient');
    const vysledky = await zpracovatDavku(db, {
      rezim: REZIM.OFFICIAL_PRODUCTION, potvrzenoOdeslaniNaProdukci: true,
      certificatePem: produkcniOpts.certificatePem, privateKeyPem: produkcniOpts.privateKeyPem,
      eicPopl: eetCfg.eicPopl, duveryhodneKotvyPem: produkcniOpts.duveryhodneKotvyPem, maxPokusu
    }, 20, 'cron-eet-odeslat');
    res.json({ ok: true, zpracovano: vysledky.length, vysledky: vysledky.map(v => ({ trzbaId: v.trzbaId, stav: v.stav })) });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// EET Etapa 4 — dohled (expirace certifikátu, dlouhodobě nevyřízená/
// chybující fronta), stejný bezpečný vzor jako ostatní /api/cron/* (sdílený
// CRON_KLIC, fail-closed). PŘIPRAVENO, ale VÝSLOVNĚ ZATÍM NEZALOŽENÉ v
// cron-job.org (viz zadání Etapa 4, bod 5) — do té doby jediná cesta ke
// kontrole je ruční tlačítko v adminu (POST /admin/eet/dohled/zkontrolovat),
// co volá přesně tuhle stejnou funkci.
app.get('/api/cron/eet-dohled', async (req, res) => {
  if (!overenCronKlic(req)) {
    return res.status(401).json({ chyba: 'Neplatný klíč.' });
  }
  try {
    const vysledek = await zkontrolovatEetDohled();
    res.json({ ok: true, ...vysledek });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// -- Vánoční akce „Stromeček“ (veřejný slevový kód) --
// Přehled: nastavení akcí + všechna využití i se jménem z rezervace/žádosti
app.get('/api/admin/promo', async (req, res) => {
  try {
    const [akce, vyuziti, zobrazeni] = await Promise.all([
      db.query(`SELECT k.*,
          (SELECT count(*)::int FROM promo_poukaz_vyuziti v WHERE v.kod = k.kod AND v.status = 'pouzito') AS pouzito,
          (SELECT count(*)::int FROM promo_poukaz_vyuziti v WHERE v.kod = k.kod AND v.status = 'vraceno') AS vraceno,
          (SELECT COALESCE(SUM(v.sleva_kc), 0) FROM promo_poukaz_vyuziti v WHERE v.kod = k.kod AND v.status = 'pouzito') AS sleva_celkem
        FROM promo_kody k ORDER BY k.vytvoreno DESC`),
      db.query(`SELECT v.*,
          r.jmeno AS rez_jmeno, r.datum AS rez_datum, r.cas_od AS rez_cas_od, r.masaz AS rez_masaz, r.stav AS rez_stav,
          z.kupujici_jmeno AS zad_jmeno, z.hodnota AS zad_hodnota, z.stav AS zad_stav
        FROM promo_poukaz_vyuziti v
        LEFT JOIN rezervace r ON v.typ = 'rezervace' AND r.id = v.objednavka_id
        LEFT JOIN poukazy_zadosti z ON v.typ = 'poukaz' AND z.id = v.objednavka_id
        WHERE v.objednavka_id IS NOT NULL
        ORDER BY v.vytvoreno DESC`),
      // Kolikrát se načetla stránka stromecek.html (QR kód na stromečku) —
      // nezávislé na konkrétním promo kódu, jen přehled zájmu.
      db.query('SELECT count(*)::int AS pocet, min(vytvoreno) AS prvni FROM stromecek_zobrazeni')
    ]);
    res.json({
      akce: akce.rows.map(a => ({ ...a, zbyva: a.strop === null ? null : Math.max(0, a.strop - a.pouzito) })),
      vyuziti: vyuziti.rows,
      zobrazeniStromecku: zobrazeni.rows[0]
    });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Nová akce (pro další akce v budoucnu, a pro testy)
app.post('/api/admin/promo', async (req, res) => {
  const { kod, nazev, sleva_kc, plati_od, plati_do, strop } = req.body || {};
  const kodNorm = normalizovatPromoKod(kod);
  if (!kodNorm || kodNorm.length > 40 || !/^[A-Z0-9-]+$/.test(kodNorm)) return res.status(400).json({ chyba: 'Zadejte prosím kód akce — jen písmena, číslice a pomlčky, max. 40 znaků.' });
  if (!(Number(sleva_kc) > 0)) return res.status(400).json({ chyba: 'Zadejte prosím kladnou výši slevy v Kč.' });
  if (!plati_do || isNaN(Date.parse(plati_do))) return res.status(400).json({ chyba: 'Zadejte prosím platné datum konce akce.' });
  if (plati_od && isNaN(Date.parse(plati_od))) return res.status(400).json({ chyba: 'Neplatné datum začátku akce.' });
  if (strop !== undefined && strop !== null && strop !== '' && !(Number.isInteger(Number(strop)) && Number(strop) >= 0)) {
    return res.status(400).json({ chyba: 'Strop musí být celé číslo, nebo prázdný (bez limitu).' });
  }
  try {
    const { rows: [akce] } = await db.query(
      `INSERT INTO promo_kody (kod, nazev, sleva_kc, plati_od, plati_do, strop) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [kodNorm, nazev || null, Number(sleva_kc), plati_od || null, plati_do, strop === undefined || strop === null || strop === '' ? null : Number(strop)]
    );
    res.json({ ok: true, akce });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ chyba: 'Akce s tímto kódem už existuje.' });
    res.status(500).json({ chyba: e.message });
  }
});

// Úprava akce: strop, aktivni (pauza), plati_od, plati_do, sleva_kc, nazev
app.patch('/api/admin/promo/:kod', async (req, res) => {
  const b = req.body || {};
  const sloupce = [];
  const hodnoty = [];
  const pridat = (sloupec, hodnota) => { hodnoty.push(hodnota); sloupce.push(`${sloupec} = $${hodnoty.length}`); };
  if ('aktivni' in b) pridat('aktivni', !!b.aktivni);
  if ('nazev' in b) pridat('nazev', b.nazev || null);
  if ('strop' in b) {
    if (b.strop === null || b.strop === '') pridat('strop', null);
    else if (Number.isInteger(Number(b.strop)) && Number(b.strop) >= 0) pridat('strop', Number(b.strop));
    else return res.status(400).json({ chyba: 'Strop musí být celé číslo, nebo prázdný (bez limitu).' });
  }
  if ('sleva_kc' in b) {
    if (!(Number(b.sleva_kc) > 0)) return res.status(400).json({ chyba: 'Sleva musí být kladné číslo.' });
    pridat('sleva_kc', Number(b.sleva_kc));
  }
  if ('plati_od' in b) {
    if (b.plati_od && isNaN(Date.parse(b.plati_od))) return res.status(400).json({ chyba: 'Neplatné datum začátku.' });
    pridat('plati_od', b.plati_od || null);
  }
  if ('plati_do' in b) {
    if (!b.plati_do || isNaN(Date.parse(b.plati_do))) return res.status(400).json({ chyba: 'Neplatné datum konce.' });
    pridat('plati_do', b.plati_do);
  }
  if (!sloupce.length) return res.status(400).json({ chyba: 'Nic ke změně.' });
  try {
    hodnoty.push(normalizovatPromoKod(req.params.kod));
    const { rows: [akce] } = await db.query(
      `UPDATE promo_kody SET ${sloupce.join(', ')} WHERE kod = $${hodnoty.length} RETURNING *`, hodnoty
    );
    if (!akce) return res.status(404).json({ chyba: 'Akce nebyla nalezena.' });
    res.json({ ok: true, akce });
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

// Ruční „Vrátit (storno)“ u jednoho využití → status 'vraceno' (UPDATE, ne DELETE).
// Když rezervace/žádost dál platí, sleva se z ní odebere (cena zpět na plnou),
// ať účetnictví sedí. Běžně to ale není potřeba — zrušení rezervace nebo
// zamítnutí žádosti slevu vrací automaticky.
app.post('/api/admin/promo/vyuziti/:id/vratit', async (req, res) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [v] } = await client.query('SELECT * FROM promo_poukaz_vyuziti WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!v) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Záznam nebyl nalezen.' }); }
    if (v.status !== 'pouzito') { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Tato sleva už je vrácená.' }); }
    await client.query(
      `UPDATE promo_poukaz_vyuziti SET status = 'vraceno', vraceno_kdy = now(), poznamka = 'Vráceno v administraci' WHERE id = $1`, [v.id]
    );
    let upraveno = null;
    if (v.typ === 'rezervace') {
      const { rows: [r] } = await client.query('SELECT * FROM rezervace WHERE id = $1 FOR UPDATE', [v.objednavka_id]);
      if (r && r.stav !== 'zrusena' && Number(r.sleva_kc) > 0) {
        await client.query('UPDATE rezervace SET cena = cena + sleva_kc, sleva_kc = 0, promo_kod = NULL WHERE id = $1', [r.id]);
        await prepocitatSouhrnRezervace(client, r.id);
        upraveno = 'rezervace';
      }
    } else {
      const { rows: [z] } = await client.query('SELECT * FROM poukazy_zadosti WHERE id = $1 FOR UPDATE', [v.objednavka_id]);
      if (z && z.stav === 'nova' && Number(z.sleva_kc) > 0) {
        await client.query('UPDATE poukazy_zadosti SET sleva_kc = 0, promo_kod = NULL WHERE id = $1', [z.id]);
        upraveno = 'zadost';
      }
    }
    await client.query('COMMIT');
    res.json({ ok: true, upraveno });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    res.status(500).json({ chyba: e.message });
  } finally {
    client.release();
  }
});

// Export využití do CSV (středník, UTF-8 s BOM — otevře se rovnou v Excelu)
app.get('/api/admin/promo/export.csv', async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT v.*,
        COALESCE(r.jmeno, z.kupujici_jmeno) AS jmeno, r.masaz, r.datum AS termin, z.hodnota AS hodnota_poukazu
      FROM promo_poukaz_vyuziti v
      LEFT JOIN rezervace r ON v.typ = 'rezervace' AND r.id = v.objednavka_id
      LEFT JOIN poukazy_zadosti z ON v.typ = 'poukaz' AND z.id = v.objednavka_id
      WHERE v.objednavka_id IS NOT NULL ORDER BY v.vytvoreno`);
    const esc = v => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
    const dt = d => (d ? new Date(d).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague' }) : '');
    const hlavicka = ['Datum', 'Kód', 'Typ', 'ID', 'Jméno', 'Masáž / poukaz', 'Termín', 'Původní cena', 'Sleva', 'Status', 'Vráceno', 'Poznámka'];
    const radky = rows.map(v => [
      dt(v.vytvoreno), v.kod, v.typ === 'poukaz' ? 'Poukaz' : 'Rezervace', v.objednavka_id, v.jmeno || '(smazáno)',
      v.typ === 'poukaz' ? (v.hodnota_poukazu ? 'Poukaz ' + v.hodnota_poukazu + ' Kč' : '') : (v.masaz || ''),
      v.termin ? formatDatumCz(v.termin) : '', v.cena_puvodni, v.sleva_kc,
      v.status === 'pouzito' ? 'Použito' : 'Vráceno', dt(v.vraceno_kdy), v.poznamka
    ].map(esc).join(';'));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="stromecek-slevy.csv"');
    res.send('\uFEFF' + [hlavicka.map(esc).join(';'), ...radky].join('\r\n'));
  } catch (e) { res.status(500).json({ chyba: e.message }); }
});

app.get('/', (req, res) => res.send('Masáže Alesa API běží 🌸'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Server běží na portu ' + PORT));
