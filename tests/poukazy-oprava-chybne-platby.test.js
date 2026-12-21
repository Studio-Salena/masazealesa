// Test: oprava omylem potvrzené platby u prodaného dárkového poukazu (viz
// POST /api/admin/poukazy/:id/opravit-chybnou-platbu v server.js).
//
// Ověřuje: povinné výslovné potvrzení a důvod, happy path (stav_uhrady →
// 'zruseno_chybna_platba', stav → 'zruseny', audit sloupce, zachované
// cislo_paragonu/zaplaceno_kdy/zpusob_platby), blokaci při historii čerpání,
// blokaci při existenci EET záznamu (nezávisle na aktuálním zapnutí EET),
// trvalé zablokování opraveného poukazu proti opětovné aktivaci/potvrzení
// platby/odeslání e-mailem/smazání, a vyloučení z /admin/ucetnictvi.
//
// Běží VÝHRADNĚ proti izolovanému testovacímu prostředí (env-guard.js).
// Spuštění:  ADMIN_HESLO=... TEST_API_BASE=http://localhost:3001/api DATABASE_URL=... node tests/poukazy-oprava-chybne-platby.test.js

const assert = require('node:assert/strict');
const { Client } = require('pg');
const { ziskatTestApiBase, ziskatTestDatabaseUrl } = require('./env-guard');
const API = ziskatTestApiBase();
const DB_URL = ziskatTestDatabaseUrl();
const HESLO = process.env.ADMIN_HESLO;
if (!HESLO) { console.error('Chybí ADMIN_HESLO v prostředí — test se přeskakuje.'); process.exit(0); }

function adminFetch(cesta, options = {}) {
  return fetch(API + cesta, { ...options, headers: { 'Content-Type': 'application/json', 'x-admin-heslo': HESLO, ...(options.headers || {}) } });
}
async function adminJson(cesta, options) { const r = await adminFetch(cesta, options); return { status: r.status, data: await r.json() }; }

const vysledky = [];
function ok(popis) { vysledky.push(popis); console.log('PASS — ' + popis); }

let db;
const uklidPoukazy = [];

async function novyZaplacenyPoukaz(telefon) {
  const typy = await fetch(API + '/poukazy/typy').then(r => r.json());
  assert.ok(typy.length, 'potřebuji aspoň jednu variantu poukazu pro test');
  const vydany = await adminJson('/admin/poukazy', {
    method: 'POST',
    body: JSON.stringify({ poukaz_typ_id: typy[0].id, kupujici_jmeno: 'TEST-OPRAVA (smazat)', kupujici_email: 'test-oprava@example.invalid', kupujici_telefon: telefon, ucel: 'prodej', zaplaceno: false })
  });
  assert.equal(vydany.status, 200, JSON.stringify(vydany.data));
  const id = vydany.data.poukaz.id;
  uklidPoukazy.push(id);
  const potvrzeno = await adminJson('/admin/poukazy/' + id + '/potvrdit-platbu', { method: 'PATCH', body: JSON.stringify({ zpusob_platby: 'qr' }) });
  assert.equal(potvrzeno.status, 200, JSON.stringify(potvrzeno.data));
  return potvrzeno.data.poukaz;
}

async function main() {
  console.log('=== Oprava omylem potvrzené platby u poukazu ===');
  db = new Client({ connectionString: DB_URL, ssl: { rejectUnauthorized: false } });
  await db.connect();

  // O1 — chybí výslovné potvrzení / důvod → 400
  {
    const p = await novyZaplacenyPoukaz('602200100');
    const bezPotvrzeni = await adminJson('/admin/poukazy/' + p.id + '/opravit-chybnou-platbu', { method: 'POST', body: JSON.stringify({ duvod: 'test' }) });
    assert.equal(bezPotvrzeni.status, 400, JSON.stringify(bezPotvrzeni.data));
    const bezDuvodu = await adminJson('/admin/poukazy/' + p.id + '/opravit-chybnou-platbu', { method: 'POST', body: JSON.stringify({ potvrzuji_ze_penize_neprisly: true }) });
    assert.equal(bezDuvodu.status, 400, JSON.stringify(bezDuvodu.data));
    ok('O1) chybějící výslovné potvrzení nebo důvod → 400');
  }

  // O2 — happy path: audit, zachované údaje, vyloučení z /admin/ucetnictvi
  {
    const p = await novyZaplacenyPoukaz('602200200');
    const dnes = new Date().toISOString().slice(0, 10);
    const ucetnictviPred = await adminJson('/admin/ucetnictvi?od=' + dnes + '&do=' + dnes);
    assert.equal(ucetnictviPred.status, 200, JSON.stringify(ucetnictviPred.data));
    const celkemPred = ucetnictviPred.data.prodejPoukazu.celkem;

    const oprava = await adminJson('/admin/poukazy/' + p.id + '/opravit-chybnou-platbu', { method: 'POST', body: JSON.stringify({ potvrzuji_ze_penize_neprisly: true, duvod: 'Platba omylem potvrzena, peníze nedorazily (test).' }) });
    assert.equal(oprava.status, 200, JSON.stringify(oprava.data));
    const opraveny = oprava.data.poukaz;
    assert.equal(opraveny.stav_uhrady, 'zruseno_chybna_platba');
    assert.equal(opraveny.stav, 'zruseny');
    assert.equal(opraveny.puvodni_stav_uhrady, 'zaplaceno');
    assert.ok(opraveny.oprava_chybne_platby_kdy);
    assert.equal(opraveny.oprava_chybne_platby_duvod, 'Platba omylem potvrzena, peníze nedorazily (test).');
    assert.equal(opraveny.cislo_paragonu, p.cislo_paragonu, 'číslo účtenky se nesmí změnit');
    assert.equal(opraveny.zpusob_platby, p.zpusob_platby, 'způsob platby se nesmí změnit');
    assert.equal(new Date(opraveny.zaplaceno_kdy).getTime(), new Date(p.zaplaceno_kdy).getTime(), 'datum platby se nesmí změnit');

    const ucetnictviPo = await adminJson('/admin/ucetnictvi?od=' + dnes + '&do=' + dnes);
    assert.equal(ucetnictviPo.data.prodejPoukazu.celkem, celkemPred - Number(p.hodnota), 'opravený poukaz musí po opravě z /admin/ucetnictvi zmizet (celkem klesne přesně o jeho hodnotu)');
    ok('O2) oprava uloží audit, zachová účtenku/platbu a vyloučí poukaz z /admin/ucetnictvi');
  }

  // O3 — blokace při historii čerpání (poukaz má platbu/čerpání)
  {
    const p = await novyZaplacenyPoukaz('602200300');
    await db.query('UPDATE poukazy SET zustatek = zustatek - 1 WHERE id = $1', [p.id]);
    const pokus = await adminJson('/admin/poukazy/' + p.id + '/opravit-chybnou-platbu', { method: 'POST', body: JSON.stringify({ potvrzuji_ze_penize_neprisly: true, duvod: 'test' }) });
    assert.equal(pokus.status, 400, JSON.stringify(pokus.data));
    assert.match(pokus.data.chyba, /čerpání/);
    await db.query('UPDATE poukazy SET zustatek = hodnota WHERE id = $1', [p.id]);
    ok('O3) poukaz s historií čerpání (zůstatek ≠ hodnota) → 400');
  }

  // O4 — blokace při existenci EET záznamu, bez ohledu na dnešní zapnutí EET
  {
    const p = await novyZaplacenyPoukaz('602200400');
    const { rows: [eetZapnuta] } = await db.query("SELECT hodnota FROM nastaveni WHERE klic = 'eet_evidence_zapnuta'");
    assert.equal(eetZapnuta ? eetZapnuta.hodnota : 'false', 'false', 'test počítá s vypnutým EET v TEST prostředí — ověřuje se blokace NEZÁVISLE na tomhle přepínači');
    await db.query(
      `SELECT * FROM eet_zaevidovat_zdroj(gen_random_uuid(), 'prijem', 'poukaz', $1, $2, 'TEST', 'TEST', now())`,
      [p.id, p.hodnota]
    );
    const pokus = await adminJson('/admin/poukazy/' + p.id + '/opravit-chybnou-platbu', { method: 'POST', body: JSON.stringify({ potvrzuji_ze_penize_neprisly: true, duvod: 'test' }) });
    assert.equal(pokus.status, 400, JSON.stringify(pokus.data));
    assert.match(pokus.data.chyba, /EET/);
    await db.query(`DELETE FROM evidovana_trzba_zdroje WHERE zdroj_typ = 'poukaz' AND zdroj_id = $1`, [p.id]);
    ok('O4) existující EET záznam blokuje opravu, i když je EET dnes vypnuté');
  }

  // O5 — opravený poukaz je natrvalo uzamčený (reaktivace, potvrzení platby, e-mail, smazání)
  {
    const p = await novyZaplacenyPoukaz('602200500');
    const oprava = await adminJson('/admin/poukazy/' + p.id + '/opravit-chybnou-platbu', { method: 'POST', body: JSON.stringify({ potvrzuji_ze_penize_neprisly: true, duvod: 'test' }) });
    assert.equal(oprava.status, 200, JSON.stringify(oprava.data));

    const reaktivace = await adminJson('/admin/poukazy/' + p.id + '/stav', { method: 'PATCH', body: JSON.stringify({ stav: 'aktivni' }) });
    assert.equal(reaktivace.status, 400, JSON.stringify(reaktivace.data));

    const potvrzeniZnovu = await adminJson('/admin/poukazy/' + p.id + '/potvrdit-platbu', { method: 'PATCH', body: JSON.stringify({ zpusob_platby: 'qr' }) });
    assert.equal(potvrzeniZnovu.status, 400, JSON.stringify(potvrzeniZnovu.data));

    const email = await adminJson('/admin/poukazy/' + p.id + '/poslat-email', { method: 'POST', body: JSON.stringify({ pdfBase64: 'JVBERi0=' }) });
    assert.equal(email.status, 400, JSON.stringify(email.data));

    const smazani = await adminJson('/admin/poukazy/' + p.id, { method: 'DELETE' });
    assert.equal(smazani.status, 400, JSON.stringify(smazani.data));

    ok('O5) opravený poukaz nelze znovu aktivovat, potvrdit platbu, odeslat e-mailem ani smazat');
  }
}

main()
  .then(() => { console.log('\n✅ VŠECHNY TESTY OPRAVY CHYBNÉ PLATBY PROŠLY (' + vysledky.length + ' scénářů)'); })
  .catch(e => { console.error('CHYBA:', e); process.exitCode = 1; })
  .finally(async () => {
    console.log('\n--- úklid ---');
    for (const id of uklidPoukazy) {
      await db.query(`DELETE FROM evidovana_trzba_zdroje WHERE zdroj_typ = 'poukaz' AND zdroj_id = $1`, [id]).catch(() => {});
      await adminFetch('/admin/poukazy/' + id, { method: 'DELETE' }).catch(() => {});
    }
    // Poukazy opravené / s historií čerpání nejde smazat přes API (schválně) —
    // u nich smažeme přímo v DB, ať testovací prostředí zůstane čisté.
    if (uklidPoukazy.length) await db.query('DELETE FROM poukazy WHERE id = ANY($1)', [uklidPoukazy]).catch(() => {});
    // Osiřelý řádek evidovana_trzba (založený eet_zaevidovat_zdroj v O4, bez
    // jediného zdroje) po úklidu výš — stejný princip jako v eet-krok3b-platby.test.js.
    await db.query('DELETE FROM evidovana_trzba WHERE id NOT IN (SELECT DISTINCT evidovana_trzba_id FROM evidovana_trzba_zdroje)').catch(() => {});
    if (db) await db.end().catch(() => {});
    console.log(`(uklizeno: ${uklidPoukazy.length} testovacích poukazů)`);
  });
