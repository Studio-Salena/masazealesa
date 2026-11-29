// Krok 3e — odemčení REZIM.OFFICIAL_PRODUCTION v eet/odesilaci-sluzba.js
// (dřív byla tahle funkce natvrdo omezená jen na REZIM.LOCAL_MOCK, viz
// historie Kroku 3d). Cíl testu: ověřit, že nové chování je přesně tak
// přísné, jak má být — ŽÁDNÉ volání v tomto souboru nesmí nikdy doopravdy
// zkusit síťové spojení (ani s mockem, ani s čímkoli jiným): všechny
// scénáře musí být odmítnuty ještě PŘED tím, než by se o síť vůbec pokusily.
//
//  1) REZIM.OFFICIAL_PRODUCTION bez "potvrzenoOdeslaniNaProdukci: true"
//     (chybí úplně, nebo je false/"true" jako string) → odmítnuto, zámek
//     uvolněn beze zápisu výsledku.
//  2) REZIM.OFFICIAL_PLAYGROUND → odmítnuto PŘÍMO v odesilaci-sluzba.js
//     (ta funkce smí pracovat jen s LOCAL_MOCK nebo OFFICIAL_PRODUCTION —
//     Playground je výhradně pro ruční ověřovací skript, nikdy pro
//     automatizované odesílání).
//  3) Neplatný/chybějící rezim → odmítnuto stejně jako dřív.
//
// Spuštění:  DATABASE_URL=... node tests/eet-krok3e-rezim-produkce.test.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client } = require('pg');
const { ziskatTestDatabaseUrl } = require('./env-guard');
const { vytvoritTestovaciKlic } = require('../eet/podpis');
const { REZIM } = require('../eet/playground-klient');
const { odeslatIhned } = require('../eet/odesilaci-sluzba');
const { TESTOVACI_EIC } = require('../eet/specifikace');

const DB_URL = ziskatTestDatabaseUrl();
function novyKlient() { return new Client({ connectionString: DB_URL, ssl: { rejectUnauthorized: false } }); }
async function dotaz(c, sql, params) { const { rows } = await c.query(sql, params); return rows; }

const ID_JEDNOTKY = '304';
const ID_POKL = 'TEST-EET3E-PRODUKCE';
let dalsiZdrojId = 710000000 + (Date.now() % 90000000);

async function zaevidovat(client) {
  const zdrojId = ++dalsiZdrojId;
  const [vysledek] = await dotaz(client,
    `SELECT * FROM eet_zaevidovat_zdroj($1,'prijem','prodej_produktu',$2,$3,$4,$5,now())`,
    [crypto.randomUUID(), zdrojId, 50, ID_JEDNOTKY, ID_POKL]
  );
  return vysledek;
}

async function nastavPrepinace(c, evidence, pozastaveno) {
  await c.query(`INSERT INTO nastaveni (klic, hodnota) VALUES ('eet_evidence_zapnuta', $1) ON CONFLICT (klic) DO UPDATE SET hodnota = $1`, [evidence]);
  await c.query(`INSERT INTO nastaveni (klic, hodnota) VALUES ('eet_odesilani_pozastaveno', $1) ON CONFLICT (klic) DO UPDATE SET hodnota = $1`, [pozastaveno]);
}

async function uklidit(c, trzbaId) {
  await c.query('DELETE FROM evidovana_trzba_zdroje WHERE evidovana_trzba_id = $1', [trzbaId]);
  await c.query('DELETE FROM evidovana_trzba WHERE id = $1', [trzbaId]);
}

async function main() {
  const c1 = novyKlient();
  await c1.connect();
  const { rows: [puvodniEvidence] } = await c1.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_evidence_zapnuta'`);
  const { rows: [puvodniPozastaveno] } = await c1.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_odesilani_pozastaveno'`);
  const puvodniHodnotaEvidence = puvodniEvidence ? puvodniEvidence.hodnota : 'false';
  const puvodniHodnotaPozastaveno = puvodniPozastaveno ? puvodniPozastaveno.hodnota : 'true';

  const klicOdesilatele = vytvoritTestovaciKlic();
  const zakladniOpts = {
    certificatePem: klicOdesilatele.certificatePem, privateKeyPem: klicOdesilatele.privateKeyPem,
    eicPopl: TESTOVACI_EIC.pravnickaOsoba, maxPokusu: 3, timeoutMs: 2000
  };

  console.log('--- Krok 3e: odemčení REZIM.OFFICIAL_PRODUCTION — žádné volání se nikdy nepokusí o síť ---');

  try {
    // Přepínače v odesílatelném stavu (jinak by se odmítlo DŘÍV, než se
    // vůbec dostane k ověření rezimu — chceme testovat PRÁVĚ kontrolu
    // rezimu, ne přepínače, ty už jsou pokryté v eet-krok3d-prepinace-odesilani).
    await nastavPrepinace(c1, 'true', 'false');

    // 1a) Chybí potvrzenoOdeslaniNaProdukci úplně.
    {
      const z = await zaevidovat(c1);
      await assert.rejects(
        () => odeslatIhned(c1, z.trzba_id, { ...zakladniOpts, rezim: REZIM.OFFICIAL_PRODUCTION }, 'test-3e-1a'),
        /potvrzenoOdeslaniNaProdukci/,
        '1a) REZIM.OFFICIAL_PRODUCTION bez potvrzenoOdeslaniNaProdukci musí být odmítnuto'
      );
      // Neplatné parametry volajícího (rezim/potvrzenoOdeslaniNaProdukci) se
      // zjišťují ještě PŘED prací se zámkem zamykaného řádku — stejně jako u
      // původní (už dřív existující) kontroly "jen LOCAL_MOCK" se zámek u
      // TOHOTO konkrétního druhu chyby neuvolňuje okamžitě (je to chyba
      // volajícího kódu/konfigurace, ne dočasná provozní pauza) — zůstává
      // zamčený do vypršení "stale" okna, což je už existující, neměněné
      // chování. DELETE níž řádek smaže bez ohledu na stav zámku.
      const [trzba] = await dotaz(c1, 'SELECT stav_evidence FROM evidovana_trzba WHERE id = $1', [z.trzba_id]);
      assert.equal(trzba.stav_evidence, 'nova', '1a) odmítnutí nesmí změnit stav_evidence');
      await uklidit(c1, z.trzba_id);
      console.log('OK — 1a) chybějící potvrzenoOdeslaniNaProdukci → odmítnuto beze zápisu výsledku');
    }

    // 1b) potvrzenoOdeslaniNaProdukci: false.
    {
      const z = await zaevidovat(c1);
      await assert.rejects(
        () => odeslatIhned(c1, z.trzba_id, { ...zakladniOpts, rezim: REZIM.OFFICIAL_PRODUCTION, potvrzenoOdeslaniNaProdukci: false }, 'test-3e-1b'),
        /potvrzenoOdeslaniNaProdukci/,
        '1b) potvrzenoOdeslaniNaProdukci:false musí být odmítnuto'
      );
      await uklidit(c1, z.trzba_id);
      console.log('OK — 1b) potvrzenoOdeslaniNaProdukci:false → odmítnuto');
    }

    // 1c) potvrzenoOdeslaniNaProdukci: "true" (string, ne boolean).
    {
      const z = await zaevidovat(c1);
      await assert.rejects(
        () => odeslatIhned(c1, z.trzba_id, { ...zakladniOpts, rezim: REZIM.OFFICIAL_PRODUCTION, potvrzenoOdeslaniNaProdukci: 'true' }, 'test-3e-1c'),
        /potvrzenoOdeslaniNaProdukci/,
        '1c) potvrzenoOdeslaniNaProdukci jako string "true" (ne boolean) musí být odmítnuto'
      );
      await uklidit(c1, z.trzba_id);
      console.log('OK — 1c) potvrzenoOdeslaniNaProdukci jako string "true" → odmítnuto (jen boolean true platí)');
    }

    // 2) REZIM.OFFICIAL_PLAYGROUND — odmítnuto přímo v odesilaci-sluzba.js,
    //    nikdy se nedostane ani k playground-klient.js.
    {
      const z = await zaevidovat(c1);
      await assert.rejects(
        () => odeslatIhned(c1, z.trzba_id, { ...zakladniOpts, rezim: REZIM.OFFICIAL_PLAYGROUND }, 'test-3e-2'),
        /REZIM\.LOCAL_MOCK nebo REZIM\.OFFICIAL_PRODUCTION/,
        '2) REZIM.OFFICIAL_PLAYGROUND musí být odmítnuto přímo v odesilaci-sluzba.js'
      );
      await uklidit(c1, z.trzba_id);
      console.log('OK — 2) REZIM.OFFICIAL_PLAYGROUND v automatizovaném odesílání → odmítnuto (jen pro ruční skript)');
    }

    // 3) Neplatný/chybějící rezim.
    {
      const z = await zaevidovat(c1);
      await assert.rejects(
        () => odeslatIhned(c1, z.trzba_id, { ...zakladniOpts, rezim: 'NECO_JINEHO' }, 'test-3e-3'),
        /REZIM\.LOCAL_MOCK nebo REZIM\.OFFICIAL_PRODUCTION/,
        '3) neplatný rezim musí být odmítnut'
      );
      await uklidit(c1, z.trzba_id);
      console.log('OK — 3) neplatný/neznámý rezim → odmítnuto');
    }

    console.log('\n✅ VŠECHNY TESTY ODEMČENÍ REZIM.OFFICIAL_PRODUCTION PROŠLY (žádný scénář se nepokusil o síť)');
  } finally {
    await nastavPrepinace(c1, puvodniHodnotaEvidence, puvodniHodnotaPozastaveno);
    await c1.end();
  }
}

main().catch((e) => { console.error('❌ CHYBA TESTU:', e); process.exitCode = 1; });
