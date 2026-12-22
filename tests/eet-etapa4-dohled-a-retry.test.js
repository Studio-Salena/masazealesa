// EET Etapa 4 — opravené statistiky, přehled chybných/nejistých tržeb,
// bezpečné ruční opakování odeslání a dohled (expirace certifikátu,
// dlouhodobě nevyřízená/chybující fronta) bez opakovaného zahlcování.
//
// BEZPEČNOSTNÍ OMEZENÍ (stejný princip jako tests/pripominky.test.js):
// tenhle test NIKDY nevolá GET /api/cron/eet-dohled se správným CRON_KLIC
// (ten v testovacím prostředí ani není nastavený) — ověřuje jen odmítnutí
// bez/se špatným klíčem. Logika samotného dohledu (eet/dohled.js) se
// testuje přímo (unit), s INJEKTOVANOU "odeslat" funkcí místo skutečného
// e-mailu — žádný reálný e-mail se v tomto testu nikdy neposílá.
//
// Spuštění:  ADMIN_HESLO=... DATABASE_URL=... TEST_API_BASE=... node tests/eet-etapa4-dohled-a-retry.test.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client, Pool } = require('pg');
const { ziskatTestApiBase, ziskatTestDatabaseUrl } = require('./env-guard');
const { zjistitProblemy, zkontrolovatAOdeslat } = require('../eet/dohled');

const API = ziskatTestApiBase();
const HESLO = process.env.ADMIN_HESLO;
if (!HESLO) {
  console.error('Chybí ADMIN_HESLO v prostředí — test se přeskakuje.');
  process.exit(0);
}
const DB_URL = ziskatTestDatabaseUrl();

function adminFetch(cesta, options = {}) {
  return fetch(API + cesta, {
    ...options,
    headers: { 'Content-Type': 'application/json', 'x-admin-heslo': HESLO, ...(options.headers || {}) }
  });
}
async function adminJson(cesta, options) {
  const res = await adminFetch(cesta, options);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
async function dotaz(c, sql, params) { const { rows } = await c.query(sql, params); return rows; }

const ID_JEDNOTKY = '777';
const ID_POKL = 'TEST-ETAPA4-POKL';
let dalsiZdrojId = 800000000 + (Date.now() % 90000000);
const uklidTrzby = [];
const uklidZdroje = [];

async function vytvoritTrzbu(c, { castka = 100, smer = 'prijem' } = {}) {
  const zdrojId = ++dalsiZdrojId;
  const pokladniUdalostId = crypto.randomUUID();
  const [vysledek] = await dotaz(
    c,
    `SELECT * FROM eet_zaevidovat_zdroj($1,$2,'prodej_produktu',$3,$4,$5,$6,now(),null,null)`,
    [pokladniUdalostId, smer, zdrojId, castka, ID_JEDNOTKY, ID_POKL]
  );
  uklidTrzby.push(vysledek.trzba_id);
  uklidZdroje.push(['prodej_produktu', zdrojId]);
  return vysledek.trzba_id;
}

async function main() {
  // Pool, ne prostý Client — zkontrolovatAOdeslat (eet/dohled.js) si pro
  // vlastní transakci (BEGIN/advisory lock/COMMIT) interně volá db.connect(),
  // což prostý jednorázově připojený Client neumí (stejné rozhraní, jaké
  // má "db" v server.js).
  const c1 = new Pool({ connectionString: DB_URL, ssl: { rejectUnauthorized: false } });

  // Ruční opakování odeslání (sekce B) prochází STEJNOU kontrolou přepínačů
  // jako okamžité odeslání/worker (zkontrolovatPrepinaceOdesilani) — ať to
  // jde skutečně vyzkoušet (ne jen narazit na "EET je vypnuté"), musí být
  // po dobu testu výslovně v odesílatelném stavu, stejně jako to řeší
  // tests/eet-krok3d-koordinovane-odesilani.test.js. Původní hodnoty se
  // vrátí v "finally" níž.
  const { rows: [puvodniEvidence] } = await c1.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_evidence_zapnuta'`);
  const { rows: [puvodniPozastaveno] } = await c1.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_odesilani_pozastaveno'`);
  const puvodniHodnotaEvidence = puvodniEvidence ? puvodniEvidence.hodnota : 'false';
  const puvodniHodnotaPozastaveno = puvodniPozastaveno ? puvodniPozastaveno.hodnota : 'true';
  await c1.query(`UPDATE nastaveni SET hodnota = 'true' WHERE klic = 'eet_evidence_zapnuta'`);
  await c1.query(`UPDATE nastaveni SET hodnota = 'false' WHERE klic = 'eet_odesilani_pozastaveno'`);

  try {
  console.log('--- EET Etapa 4: dohled a ruční opakování odeslání ---');

  // ── A) eet/dohled.js — přímé (unit) testy, bez HTTP, bez e-mailu ──

  // 1) Certifikát — blížící se/propadlá expirace se pozná, v pořádku ne.
  {
    const ted = new Date('2026-06-01T00:00:00Z');
    const brzyVyprsi = await zjistitProblemy(c1, {
      certifikat: { platnyDo: '2026-06-20T00:00:00Z' }, // 19 dní
      cfg: { zapnuta: false, pozastaveno: true },
      prahDniCert: 30, prahHodinFronty: 24, ted
    });
    assert.ok(brzyVyprsi.some(x => x.klic === 'certifikat' && x.zavaznost === 'varovani'), '1a) cert do 30 dní, ale nad 7 dní -> varovani');

    const kritickyVyprsi = await zjistitProblemy(c1, {
      certifikat: { platnyDo: '2026-06-05T00:00:00Z' }, // 4 dny
      cfg: { zapnuta: false, pozastaveno: true },
      prahDniCert: 30, prahHodinFronty: 24, ted
    });
    assert.ok(kritickyVyprsi.some(x => x.klic === 'certifikat' && x.zavaznost === 'kriticke'), '1b) cert do 7 dní -> kriticke');

    const vPoradku = await zjistitProblemy(c1, {
      certifikat: { platnyDo: '2027-01-01T00:00:00Z' },
      cfg: { zapnuta: false, pozastaveno: true },
      prahDniCert: 30, prahHodinFronty: 24, ted
    });
    assert.ok(!vPoradku.some(x => x.klic === 'certifikat'), '1c) cert daleko od expirace -> žádný nález');

    const neplatny = await zjistitProblemy(c1, {
      certifikat: { chyba: 'podpis se neshoduje' },
      cfg: { zapnuta: false, pozastaveno: true },
      prahDniCert: 30, prahHodinFronty: 24, ted
    });
    assert.ok(neplatny.some(x => x.klic === 'certifikat' && x.zavaznost === 'kriticke' && /podpis se neshoduje/.test(x.text)), '1d) neplatný certifikát -> kriticke s detailem chyby');

    console.log('OK — 1) certifikát: expirace/neplatnost se pozná, v pořádku nehlásí nic');
  }

  // 2) Respektuje vypnuté/pozastavené EET — fronta se kontroluje JEN když
  //    je evidence zapnutá a odesílání NENÍ pozastavené, i když problémové
  //    tržby reálně existují.
  {
    const trzbaId = await vytvoritTrzbu(c1);
    await c1.query(`UPDATE evidovana_trzba SET stav_evidence = 'chyba' WHERE id = $1`, [trzbaId]);

    const aktivni = await zjistitProblemy(c1, {
      certifikat: null, cfg: { zapnuta: true, pozastaveno: false },
      prahDniCert: 30, prahHodinFronty: 24
    });
    assert.ok(aktivni.some(x => x.klic === 'fronta_chyba'), '2a) EET aktivní a chybová tržba existuje -> nález fronta_chyba');

    const pozastavene = await zjistitProblemy(c1, {
      certifikat: null, cfg: { zapnuta: true, pozastaveno: true },
      prahDniCert: 30, prahHodinFronty: 24
    });
    assert.ok(!pozastavene.some(x => x.klic.startsWith('fronta_')), '2b) odesílání pozastavené -> žádný nález fronty, i když chybová tržba existuje');

    const vypnute = await zjistitProblemy(c1, {
      certifikat: null, cfg: { zapnuta: false, pozastaveno: false },
      prahDniCert: 30, prahHodinFronty: 24
    });
    assert.ok(!vypnute.some(x => x.klic.startsWith('fronta_')), '2c) evidence vypnutá -> žádný nález fronty, i když chybová tržba existuje');

    console.log('OK — 2) dohled respektuje vypnuté/pozastavené EET (žádný falešný poplach)');
  }

  // 3) Dlouho čekající 'nova'/'nejiste' tržba (starší než práh) se pozná.
  {
    const trzbaId = await vytvoritTrzbu(c1);
    await c1.query(`UPDATE evidovana_trzba SET vytvoreno = now() - interval '48 hours' WHERE id = $1`, [trzbaId]);

    const nalezy = await zjistitProblemy(c1, {
      certifikat: null, cfg: { zapnuta: true, pozastaveno: false },
      prahDniCert: 30, prahHodinFronty: 24
    });
    assert.ok(nalezy.some(x => x.klic === 'fronta_stare'), '3) tržba čekající 48 h při prahu 24 h -> nález fronta_stare');
    console.log('OK — 3) dlouho nevyřízená tržba (nad práh) se pozná');
  }

  // 4) zkontrolovatAOdeslat — anti-flood: stejné upozornění se neposílá
  //    znovu, dokud se nezmění nebo neuplyne "opakovatHodin"; vyřešení se
  //    oznámí právě jednou. Cfg s pozastaveno=true vynechává frontu úplně,
  //    aby byl test nezávislý na reálném stavu evidovana_trzba v TEST DB.
  {
    await c1.query(`DELETE FROM eet_dohled_stav WHERE klic = 'certifikat'`);
    const volani = [];
    const odeslatFake = async ({ poslat, vyresene }) => { volani.push({ poslat: poslat.map(x => x.klic), vyresene: vyresene.map(x => x.klic) }); return { odeslano: true }; };
    const cfg = { zapnuta: false, pozastaveno: true };
    const T0 = new Date('2026-07-01T00:00:00Z');
    // "platnyDo" se posouvá spolu s "ted" o STEJNÝ rozdíl — dny do expirace
    // (a tedy i text upozornění) tak zůstávají mezi voláními shodné; jinak
    // by i pouhé plynutí času samo o sobě měnilo text ("zbývá už jen N
    // dní") a maskovalo by to, co se tu doopravdy testuje (anti-flood podle
    // ČASU, ne podle změny textu).
    const platnyDoZaDevetDni = (ted) => new Date(ted.getTime() + 9 * 86400000).toISOString();

    const v1 = await zkontrolovatAOdeslat(c1, { certifikat: { platnyDo: platnyDoZaDevetDni(T0) }, cfg, prahDniCert: 30, prahHodinFronty: 24, opakovatHodin: 24, odeslat: odeslatFake, ted: T0 });
    assert.deepEqual(v1.odeslanoUpozorneni, ['certifikat'], '4a) první výskyt -> pošle se');
    assert.equal(volani.length, 1, '4a) odeslat se zavolalo přesně jednou');

    const tedPlus1h = new Date(T0.getTime() + 60 * 60000);
    const v2 = await zkontrolovatAOdeslat(c1, { certifikat: { platnyDo: platnyDoZaDevetDni(tedPlus1h) }, cfg, prahDniCert: 30, prahHodinFronty: 24, opakovatHodin: 24, odeslat: odeslatFake, ted: tedPlus1h });
    assert.deepEqual(v2.odeslanoUpozorneni, [], '4b) stejné upozornění do hodiny znovu -> neposílá se');
    assert.equal(volani.length, 1, '4b) odeslat se znovu nezavolalo (anti-flood)');

    const tedPlus25h = new Date(T0.getTime() + 25 * 3600000);
    const v3 = await zkontrolovatAOdeslat(c1, { certifikat: { platnyDo: platnyDoZaDevetDni(tedPlus25h) }, cfg, prahDniCert: 30, prahHodinFronty: 24, opakovatHodin: 24, odeslat: odeslatFake, ted: tedPlus25h });
    assert.deepEqual(v3.odeslanoUpozorneni, ['certifikat'], '4c) po uplynutí opakovatHodin se STEJNÉ trvající upozornění pošle znovu');
    assert.equal(volani.length, 2, '4c) odeslat se zavolalo podruhé');

    const v4 = await zkontrolovatAOdeslat(c1, { certifikat: null, cfg, prahDniCert: 30, prahHodinFronty: 24, opakovatHodin: 24, odeslat: odeslatFake, ted: new Date(T0.getTime() + 26 * 3600000) });
    assert.deepEqual(v4.vyreseno, ['certifikat'], '4d) problém zmizel -> oznámí se jako vyřešený');
    assert.equal(volani.length, 3, '4d) odeslat se zavolalo potřetí (vyřešení)');

    const v5 = await zkontrolovatAOdeslat(c1, { certifikat: null, cfg, prahDniCert: 30, prahHodinFronty: 24, opakovatHodin: 24, odeslat: odeslatFake, ted: new Date(T0.getTime() + 27 * 3600000) });
    assert.deepEqual(v5.nalezy, [], '4e) žádný nález potřetí');
    assert.equal(volani.length, 3, '4e) odeslat se znovu nezavolalo — vyřešení už bylo oznámené');

    await c1.query(`DELETE FROM eet_dohled_stav WHERE klic = 'certifikat'`);
    console.log('OK — 4) anti-flood: trvající problém se nezahlcuje, vyřešení se oznámí jen jednou');
  }

  // ── B) Admin HTTP API ──

  // 5) GET /admin/eet/stav — opravené počty (nejiste/chyba/potvrzeno/rucneVyreseno).
  {
    const pred = await adminJson('/admin/eet/stav');
    assert.equal(pred.status, 200);
    const baseChyba = pred.data.trzby.chyba, baseNejiste = pred.data.trzby.nejiste, basePotvrzeno = pred.data.trzby.potvrzeno;

    const chybaId = await vytvoritTrzbu(c1);
    await c1.query(`UPDATE evidovana_trzba SET stav_evidence = 'chyba' WHERE id = $1`, [chybaId]);
    const nejisteId = await vytvoritTrzbu(c1);
    await c1.query(`UPDATE evidovana_trzba SET stav_evidence = 'nejiste' WHERE id = $1`, [nejisteId]);
    const potvrzenoId = await vytvoritTrzbu(c1);
    await c1.query(`UPDATE evidovana_trzba SET stav_evidence = 'potvrzeno' WHERE id = $1`, [potvrzenoId]);

    const po = await adminJson('/admin/eet/stav');
    assert.equal(po.status, 200);
    assert.equal(po.data.trzby.chyba, baseChyba + 1, '5a) počet chyba +1');
    assert.equal(po.data.trzby.nejiste, baseNejiste + 1, '5b) počet nejiste +1');
    assert.equal(po.data.trzby.potvrzeno, basePotvrzeno + 1, '5c) počet potvrzeno +1 (dřív se vůbec nezobrazovalo)');
    assert.equal(typeof po.data.trzby.rucneVyreseno, 'number', '5d) rucneVyreseno je v odpovědi');
    assert.ok(!('odeslano' in po.data.trzby), '5e) mrtvý stav "odeslano" se už nevrací');
    console.log('OK — 5) /admin/eet/stav vrací opravené, skutečné počty');
  }

  // 6) GET /admin/eet/problemove-trzby — jen chyba/nejiste, s detailem.
  let problemChybaId, problemNovaId;
  {
    problemChybaId = await vytvoritTrzbu(c1);
    await c1.query(`UPDATE evidovana_trzba SET stav_evidence = 'chyba' WHERE id = $1`, [problemChybaId]);
    await c1.query(
      `INSERT INTO eet_odeslani (evidovana_trzba_id, pokus_id, uuid_zpravy, prvni_zaslani, stav, chyba_kod, chyba_text) VALUES ($1, gen_random_uuid(), gen_random_uuid(), true, 'chyba', '5', 'testovací chyba FS')`,
      [problemChybaId]
    );
    problemNovaId = await vytvoritTrzbu(c1); // zůstává 'nova' — nesmí se objevit

    const { status, data } = await adminJson('/admin/eet/problemove-trzby');
    assert.equal(status, 200);
    const nalezena = data.find(t => t.id === problemChybaId);
    assert.ok(nalezena, '6a) chybová tržba je v přehledu');
    assert.equal(nalezena.chyba_text, 'testovací chyba FS', '6b) poslední chybové hlášení FS je vidět');
    assert.ok(Array.isArray(nalezena.zdroje) && nalezena.zdroje.length === 1, '6c) obchodní zdroj tržby je vidět');
    assert.ok(!data.some(t => t.id === problemNovaId), '6d) tržba ve stavu "nova" se v přehledu k ručnímu řešení neukazuje');
    console.log('OK — 6) /admin/eet/problemove-trzby ukazuje jen chyba/nejiste s detailem');
  }

  // 7) POST /admin/eet/trzby/:id/opakovat-odeslani
  {
    const neexistujici = await adminJson('/admin/eet/trzby/999999999/opakovat-odeslani', { method: 'POST', body: JSON.stringify({ poznamka: 'x' }) });
    assert.equal(neexistujici.status, 404, '7a) neexistující tržba -> 404');

    const bezPoznamky = await adminJson(`/admin/eet/trzby/${problemChybaId}/opakovat-odeslani`, { method: 'POST', body: JSON.stringify({}) });
    assert.equal(bezPoznamky.status, 400, '7b) "chyba" bez poznámky -> 400 (vyžaduje auditní poznámku)');

    const sPoznamkou = await adminJson(`/admin/eet/trzby/${problemChybaId}/opakovat-odeslani`, { method: 'POST', body: JSON.stringify({ poznamka: 'opraveno v testu' }) });
    assert.equal(sPoznamkou.status, 200, '7c) s poznámkou uspěje: ' + JSON.stringify(sPoznamkou.data));
    const poResetu = (await dotaz(c1, 'SELECT stav_evidence, rucni_reset_poznamka FROM evidovana_trzba WHERE id = $1', [problemChybaId]))[0];
    assert.equal(poResetu.stav_evidence, 'nova', '7d) tržba se vrátila do fronty (stav "nova")');
    assert.equal(poResetu.rucni_reset_poznamka, 'opraveno v testu', '7e) poznámka se uložila jako audit');

    // Po úspěšném resetu je tržba ve stavu "nova" — další opakování na ní
    // je naprosto legitimní (worker by to zkusil taky), jen už nejde přes
    // znovuZaraditDoFronty (ta funguje jen od "chyba"), žádná poznámka
    // navíc se tedy nevyžaduje.
    const znovuPoResetu = await adminJson(`/admin/eet/trzby/${problemChybaId}/opakovat-odeslani`, { method: 'POST', body: JSON.stringify({}) });
    assert.equal(znovuPoResetu.status, 200, '7f) tržba ve stavu "nova" (po resetu) jde zkusit odeslat rovnou znovu: ' + JSON.stringify(znovuPoResetu.data));

    const nejisteTrzba = await vytvoritTrzbu(c1);
    await c1.query(`UPDATE evidovana_trzba SET stav_evidence = 'nejiste' WHERE id = $1`, [nejisteTrzba]);
    const retryNejiste = await adminJson(`/admin/eet/trzby/${nejisteTrzba}/opakovat-odeslani`, { method: 'POST', body: JSON.stringify({}) });
    assert.equal(retryNejiste.status, 200, '7g) "nejiste" lze zkusit odeslat rovnou bez poznámky: ' + JSON.stringify(retryNejiste.data));
    assert.equal(retryNejiste.data.odeslanoIhned, false, '7h) bez konfigurace certifikátu/mocku v TEST prostředí se jen zařadí do fronty, neselže');

    const potvrzenaTrzba = await vytvoritTrzbu(c1);
    await c1.query(`UPDATE evidovana_trzba SET stav_evidence = 'potvrzeno' WHERE id = $1`, [potvrzenaTrzba]);
    const retryPotvrzena = await adminJson(`/admin/eet/trzby/${potvrzenaTrzba}/opakovat-odeslani`, { method: 'POST', body: JSON.stringify({}) });
    assert.equal(retryPotvrzena.status, 400, '7i) "potvrzeno" nelze ručně odeslat znovu');

    console.log('OK — 7) ruční opakování odeslání: validace stavů, audit poznámky, bezpečný no-op bez konfigurace');
  }

  // 8) Respektuje pozastavené EET i u ručního opakování.
  {
    const chybaProPauzu = await vytvoritTrzbu(c1);
    await c1.query(`UPDATE evidovana_trzba SET stav_evidence = 'chyba' WHERE id = $1`, [chybaProPauzu]);

    const { rows: [puvodni] } = await c1.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_odesilani_pozastaveno'`);
    const puvodniHodnota = puvodni ? puvodni.hodnota : 'true';
    await c1.query(`INSERT INTO nastaveni (klic, hodnota) VALUES ('eet_odesilani_pozastaveno','true') ON CONFLICT (klic) DO UPDATE SET hodnota = 'true'`);
    try {
      const res = await adminJson(`/admin/eet/trzby/${chybaProPauzu}/opakovat-odeslani`, { method: 'POST', body: JSON.stringify({ poznamka: 'test pauzy' }) });
      assert.equal(res.status, 400, '8a) pozastavené odesílání -> 400');
      assert.match(res.data.chyba, /pozastaven/i, '8b) chybová zpráva zmiňuje pozastavení');
      const stavPoPokusu = (await dotaz(c1, 'SELECT stav_evidence FROM evidovana_trzba WHERE id = $1', [chybaProPauzu]))[0].stav_evidence;
      assert.equal(stavPoPokusu, 'chyba', '8c) tržba zůstala beze změny (reset se vůbec neprovedl)');
    } finally {
      await c1.query(`INSERT INTO nastaveni (klic, hodnota) VALUES ('eet_odesilani_pozastaveno',$1) ON CONFLICT (klic) DO UPDATE SET hodnota = $1`, [puvodniHodnota]);
    }
    console.log('OK — 8) ruční opakování respektuje pozastavené EET, stav se bez úspěšné kontroly nemění');
  }

  // 9) Souběh — dvojí znovu-zařazení TÉŽE chybové tržby do fronty uspěje
  //    jen jednou. Přímo na úrovni DB funkce (eet_znovu_zaradit_do_fronty),
  //    ne přes HTTP — dvě souběžná UPDATE...WHERE stav_evidence='chyba' na
  //    STEJNÉM řádku se v Postgresu (MVCC, re-check WHERE po odblokování)
  //    serializují samy, bez další aplikační ochrany navíc. Přes HTTP by
  //    šlo o stejnou záruku, ale výsledek by závisel na tom, jak přesně
  //    Node/Express naplánuje dva souběžné požadavky — ne na tom, co se
  //    testuje tady.
  {
    const soubezna = await vytvoritTrzbu(c1);
    await c1.query(`UPDATE evidovana_trzba SET stav_evidence = 'chyba' WHERE id = $1`, [soubezna]);
    const [vysledekA, vysledekB] = await Promise.all([
      c1.query('SELECT eet_znovu_zaradit_do_fronty($1,$2) AS ok', [soubezna, 'souběh A']),
      c1.query('SELECT eet_znovu_zaradit_do_fronty($1,$2) AS ok', [soubezna, 'souběh B'])
    ]);
    const vysledky = [vysledekA.rows[0].ok, vysledekB.rows[0].ok].sort();
    assert.deepEqual(vysledky, [false, true], '9a) přesně jedno ze dvou souběžných znovu-zařazení uspěje');
    const poSoubehu = (await dotaz(c1, 'SELECT stav_evidence, rucni_reset_poznamka FROM evidovana_trzba WHERE id = $1', [soubezna]))[0];
    assert.equal(poSoubehu.stav_evidence, 'nova', '9b) tržba skončila v konzistentním stavu "nova", ne napůl');
    assert.ok(['souběh A', 'souběh B'].includes(poSoubehu.rucni_reset_poznamka), '9c) poznámka je přesně jedna z těch dvou zadaných, ne zkombinovaná/poškozená');
    console.log('OK — 9) souběžné znovu-zařazení téže tržby do fronty uspěje jen jednou (DB zaručuje serializaci)');
  }

  // 10) POST /admin/eet/dohled/zkontrolovat — reálně dostupné z adminu,
  //     nevyhodí chybu (i když reálná TEST DB může obsahovat libovolné
  //     cizí 'chyba'/'nejiste' řádky ze zbytku regrese).
  {
    const { status, data } = await adminJson('/admin/eet/dohled/zkontrolovat', { method: 'POST' });
    assert.equal(status, 200, '10a) ruční kontrola dohledu uspěje: ' + JSON.stringify(data));
    assert.ok(Array.isArray(data.nalezy), '10b) vrací pole nálezů');
    console.log('OK — 10) ruční spuštění dohledu z adminu funguje');
  }

  // 11) GET /api/cron/eet-dohled — jen ověření odmítnutí bez/se špatným
  //     klíčem (CRON_KLIC v TEST prostředí není nastavený, NIKDY ho sem
  //     nedávat se správnou hodnotou, viz hlavička souboru).
  {
    assert.ok(!process.env.CRON_KLIC, '11) bezpečnostní předpoklad: CRON_KLIC není v testovacím prostředí nastavený');
    const bezKlice = await fetch(API + '/cron/eet-dohled');
    assert.equal(bezKlice.status, 401, '11a) bez klíče -> 401');
    const spatnyKlic = await fetch(API + '/cron/eet-dohled?klic=spatny-klic-123');
    assert.equal(spatnyKlic.status, 401, '11b) se špatným klíčem -> 401');
    const telo = await spatnyKlic.text();
    assert.ok(!/CRON_KLIC/i.test(telo), '11c) odpověď neprozrazuje jméno proměnné s tajným klíčem');
    console.log('OK — 11) /api/cron/eet-dohled je fail-closed (401 bez/se špatným klíčem)');
  }

  console.log('\n✅ VŠECHNY TESTY EET ETAPY 4 (DOHLED A RUČNÍ OPAKOVÁNÍ) PROŠLY');
  } finally {
    await c1.query(`UPDATE nastaveni SET hodnota = $1 WHERE klic = 'eet_evidence_zapnuta'`, [puvodniHodnotaEvidence]).catch(() => {});
    await c1.query(`UPDATE nastaveni SET hodnota = $1 WHERE klic = 'eet_odesilani_pozastaveno'`, [puvodniHodnotaPozastaveno]).catch(() => {});
    await c1.end();
  }
}

main()
  .catch(e => { console.error('❌ CHYBA TESTU:', e.message); process.exitCode = 1; })
  .finally(async () => {
    const c = new Client({ connectionString: DB_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    try {
      await c.query(`DELETE FROM eet_dohled_stav WHERE klic IN ('certifikat','fronta_chyba','fronta_stare')`);
      for (const [zdrojTyp, zdrojId] of uklidZdroje) {
        await c.query('DELETE FROM evidovana_trzba_zdroje WHERE zdroj_typ = $1 AND zdroj_id = $2', [zdrojTyp, zdrojId]);
      }
      const jedinecneIdy = [...new Set(uklidTrzby)];
      if (jedinecneIdy.length) {
        // eet_odeslani se nikdy nemaže (ochranný trigger, viz schema.sql) —
        // evidovana_trzba, co má jakýkoli záznam v eet_odeslani (scénář 6 v
        // tomhle testu si jeden takový sám vytváří), proto zůstává jako
        // neškodná auditní historie, stejně jako v tests/eet-krok3a.test.js.
        await c.query(`DELETE FROM evidovana_trzba WHERE id = ANY($1) AND id NOT IN (SELECT evidovana_trzba_id FROM eet_odeslani)`, [jedinecneIdy]);
      }
    } catch (e) {
      console.error('Úklid Etapy 4 selhal:', e.message);
    } finally {
      await c.end();
    }
  });
