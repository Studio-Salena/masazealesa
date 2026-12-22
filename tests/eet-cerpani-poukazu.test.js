// Regresní test: EET Etapa 2 — čerpání poukazů (viz puvodPoukazuProEet,
// rozšířený zaevidovatEetZdroj a idempotence /uplatnit v server.js).
//
// Tenhle test VYŽADUJE eet_evidence_zapnuta='true' po dobu svého běhu —
// stejný ohraničený princip jako eet-kontaktni-platby.test.js.
//
// Cíl testu:
//  1) Prodej hodnotového poukazu (kontaktní, zaplaceno PRÁVĚ TEĎ) nastaví
//     urceno_cerp_zuct = hodnota; čerpání TÉHOŽ poukazu vytvoří SAMOSTATNOU
//     evidovanou tržbu s cerp_zuct = čerpaná částka (ne urceno_cerp_zuct).
//  2) Poukaz na konkrétní masáž: čerpání (/uplatnit) NEvytváří žádnou
//     novou evidovanou tržbu (byla evidovaná už při prodeji úhrady).
//  3) Darovaný poukaz (ucel='dar'): čerpání se NIKDY automaticky
//     nezaeviduje — založí čekající položku s duvod='puvod', puvod='darovany'.
//  4) Nedoložený/historický poukaz (stav_uhrady IS NULL): čerpání založí
//     čekající položku s puvod='nedolozeny'.
//  5) Poukaz zaplacený PŘED metodickou hranicí (EET_HRANICE_METODIKY):
//     čerpání založí čekající položku s puvod='predaktivaci'.
//  6) Ruční dořešení "ano" položky s duvod='puvod' dodatečně zaeviduje
//     tržbu a zachová cerp_zuct uložený při založení položky.
//  7) Doplatek k rezervaci (zbytek ceny mimo poukaz) se posuzuje SAMOSTATNĚ
//     od čerpání poukazu — nejasná kontaktnost doplatku skončí ve VLASTNÍ
//     frontě (duvod='kontaktnost'), čerpání poukazu se eviduje nezávisle.
//  8) Idempotence čerpání: opakované /uplatnit se STEJNÝM idempotency_klic
//     nevytvoří druhý řádek historie ani druhou evidovanou tržbu a zůstatek
//     se nesníží podruhé; jiná částka se stejným klíčem je odmítnuta (409).
//  9) Skutečný SOUBĚH dvou čerpání se STEJNÝM klíčem sníží zůstatek jen JEDNOU.
// 10) Poukaz zakoupený ČISTĚ NA DÁLKU (nekontaktní prodej, bez prodejní
//     evidence) a uplatněný OSOBNĚ — čerpání se vyhodnocuje NEZÁVISLE na
//     kontaktnosti prodeje a eviduje se normálně (cerp_zuct).
// 11) Částečné čerpání ve DVOU po sobě jdoucích krocích — každý krok má
//     svůj VLASTNÍ správný cerp_zuct, částky se nepřepíšou ani nesečtou.
// 12) Nevyřešené případy (duvod='puvod' i 'kontaktnost') nijak nemění
//     zůstatek poukazu ani se nepromítnou do účetnictví (GET /ucetnictvi
//     čte "platby"/"poukazy"/"prodeje", ne EET tabulky) — běžný provoz
//     pokračuje beze změny, jen EET evidence čeká na ruční dořešení.
//
// Spuštění:  ADMIN_HESLO=... TEST_API_BASE=http://localhost:3001/api DATABASE_URL=... node tests/eet-cerpani-poukazu.test.js

const assert = require('node:assert/strict');
const { Client } = require('pg');
const { ziskatTestApiBase, ziskatTestDatabaseUrl } = require('./env-guard');
const { uklidRezervaciSFallbackem } = require('./test-helpers');
const API = ziskatTestApiBase();
const DB_URL = ziskatTestDatabaseUrl();
const HESLO = process.env.ADMIN_HESLO;
if (!HESLO) { console.error('Chybí ADMIN_HESLO v prostředí.'); process.exit(1); }

function adminFetch(cesta, opts = {}) {
  return fetch(API + cesta, { ...opts, headers: { 'Content-Type': 'application/json', 'x-admin-heslo': HESLO, ...(opts.headers || {}) } });
}
async function adminJson(cesta, opts) { const r = await adminFetch(cesta, opts); return { status: r.status, data: await r.json() }; }

let c;
async function dotaz(sql, params) { return (await c.query(sql, params)).rows; }

const uklidTrzbaId = new Set();
const uklidNevyreseneId = new Set();
const uklidPoukazy = [];
const uklidRezervace = [];

async function pocetZdroju(zdrojTyp, zdrojId) {
  const radky = await dotaz(
    `SELECT et.id, et.urceno_cerp_zuct, et.cerp_zuct FROM evidovana_trzba_zdroje z JOIN evidovana_trzba et ON et.id = z.evidovana_trzba_id
     WHERE z.zdroj_typ = $1 AND z.zdroj_id = $2`, [zdrojTyp, zdrojId]
  );
  radky.forEach(r => uklidTrzbaId.add(r.id));
  return radky;
}
async function najdiNevyresenou(zdrojTyp, zdrojId) {
  const radky = await dotaz(`SELECT * FROM eet_nevyresena_kontaktnost WHERE zdroj_typ = $1 AND zdroj_id = $2`, [zdrojTyp, zdrojId]);
  radky.forEach(r => uklidNevyreseneId.add(r.id));
  return radky[0] || null;
}
async function historieId(poukazId) {
  return (await dotaz('SELECT id FROM poukazy_historie WHERE poukaz_id=$1 ORDER BY id DESC LIMIT 1', [poukazId]))[0].id;
}
// Reálné "dnes" může být PŘED EET_HRANICE_METODIKY (server.js) — poukaz
// prodaný právě teď by se tím pádem při čerpání choval jako "predaktivaci",
// ne jako běžný "zaplaceny". Scénáře, co testují BĚŽNÉ chování, si proto
// zaplaceno_kdy ručně posunou za hranici — stejně jako kdyby šlo o poukaz
// prodaný až po skutečné aktivaci.
async function posunoutZaHranici(poukazId) {
  await c.query(`UPDATE poukazy SET zaplaceno_kdy = '2027-03-01' WHERE id = $1`, [poukazId]);
}

let telefonCitac = 96000;
async function najitVolnyTermin(datum, cenikId) {
  const terminy = await fetch(`${API}/rezervace/volne-terminy?datum=${datum}&cenik_id=${cenikId}`).then(r => r.json());
  const volny = Array.isArray(terminy) ? terminy.find(t => t.volno) : null;
  return volny ? volny.cas : null;
}
async function novyVolnyTermin(cenikId, odpocetDni) {
  for (let i = odpocetDni; i < odpocetDni + 90; i += 3) {
    const d = new Date(); d.setDate(d.getDate() + i);
    const iso = d.toISOString().slice(0, 10);
    const cas = await najitVolnyTermin(iso, cenikId);
    if (cas) return { datum: iso, cas };
  }
  throw new Error('Nenalezen volný termín pro test');
}
async function vytvorRezervaci(cenikId, sufix) {
  telefonCitac++;
  const { datum, cas } = await novyVolnyTermin(cenikId, 1800 + telefonCitac);
  const res = await adminFetch('/admin/rezervace', {
    method: 'POST',
    body: JSON.stringify({ cenik_id: cenikId, datum, cas_od: cas, jmeno: 'TEST-EETCERPANI ' + sufix + ' (smazat)', telefon: '0000' + telefonCitac, email: 'test-eetcerpani@example.cz' })
  });
  const data = await res.json();
  assert.equal(res.status, 200, 'vytvoření testovací rezervace musí uspět: ' + JSON.stringify(data));
  uklidRezervace.push(data.rezervace.id);
  return data.rezervace;
}
async function prodatHodnotovyPoukaz(typId) {
  const prodej = await adminJson('/admin/poukazy', {
    method: 'POST',
    body: JSON.stringify({ poukaz_typ_id: typId, kupujici_jmeno: 'TEST-EETCERPANI (smazat)', ucel: 'prodej', zaplaceno: true, zpusob_platby: 'prevodem', kontaktni_platba: true })
  });
  assert.equal(prodej.status, 200, JSON.stringify(prodej.data));
  uklidPoukazy.push(prodej.data.poukaz.id);
  return prodej.data.poukaz;
}

async function main() {
  console.log('--- EET Etapa 2: čerpání poukazů ---');

  const cenikRes = await adminFetch('/admin/cenik').then(r => r.json());
  const polozka = cenikRes.find(p => Number(p.cena) > 0 && p.rezervovatelna !== false);
  assert.ok(polozka, 'ceník musí mít aspoň jednu rezervovatelnou položku s cenou > 0');
  const typy = await fetch(API + '/poukazy/typy').then(r => r.json());
  assert.ok(typy.length, 'potřebuji aspoň jednu variantu poukazu pro test');
  const typ = typy[0];

  // 1) Prodej hodnotového poukazu → urceno_cerp_zuct; čerpání → cerp_zuct (samostatně)
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    const hodnota = Number(poukaz.hodnota);
    const zdrojeProdej = await pocetZdroju('poukaz', poukaz.id);
    assert.equal(zdrojeProdej.length, 1, '1a) prodej musí vytvořit přesně jednu evidovanou tržbu');
    assert.equal(Number(zdrojeProdej[0].urceno_cerp_zuct), hodnota, '1b) prodej hodnotového poukazu musí nastavit urceno_cerp_zuct');
    assert.equal(zdrojeProdej[0].cerp_zuct, null, '1c) prodej nesmí nastavit cerp_zuct');

    await posunoutZaHranici(poukaz.id);
    const castkaCerpani = Math.min(100, hodnota);
    const uplatnit = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka: castkaCerpani }) });
    assert.equal(uplatnit.status, 200, JSON.stringify(uplatnit.data));
    const hId = await historieId(poukaz.id);
    const zdrojeCerpani = await pocetZdroju('poukaz_historie', hId);
    assert.equal(zdrojeCerpani.length, 1, '1d) čerpání musí vytvořit vlastní evidovanou tržbu');
    assert.equal(zdrojeCerpani[0].urceno_cerp_zuct, null, '1e) čerpání nesmí znovu nastavit urceno_cerp_zuct');
    assert.equal(Number(zdrojeCerpani[0].cerp_zuct), castkaCerpani, '1f) čerpání musí nastavit cerp_zuct');
  }

  // 2) Poukaz na konkrétní masáž: čerpání nevytváří žádnou DALŠÍ evidovanou tržbu
  {
    const prodej = await adminJson('/admin/poukazy', {
      method: 'POST', body: JSON.stringify({ cenik_id: polozka.id, kupujici_jmeno: 'TEST-EETCERPANI (smazat)', ucel: 'prodej', zaplaceno: true, zpusob_platby: 'prevodem', kontaktni_platba: true })
    });
    assert.equal(prodej.status, 200, JSON.stringify(prodej.data));
    const poukaz = prodej.data.poukaz;
    uklidPoukazy.push(poukaz.id);
    assert.ok(poukaz.konkretni_masaz, '2a) poukaz na konkrétní masáž musí mít vyplněné konkretni_masaz');
    const zdrojeProdej = await pocetZdroju('poukaz', poukaz.id);
    assert.equal(zdrojeProdej.length, 1, '2b) prodej úhrady se eviduje jako dřív');

    const uplatnit = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka: Number(poukaz.zustatek) }) });
    assert.equal(uplatnit.status, 200, JSON.stringify(uplatnit.data));
    const hId = await historieId(poukaz.id);
    const zdrojeCerpani = await pocetZdroju('poukaz_historie', hId);
    assert.equal(zdrojeCerpani.length, 0, '2c) čerpání poukazu na konkrétní masáž se nesmí evidovat znovu');
  }

  // 3) Darovaný poukaz: čerpání se nezaeviduje automaticky, jde do fronty "puvod"
  let darPolozkaId;
  {
    const dar = await adminJson('/admin/poukazy', {
      method: 'POST', body: JSON.stringify({ poukaz_typ_id: typ.id, kupujici_jmeno: 'TEST-EETCERPANI (smazat)', ucel: 'dar' })
    });
    assert.equal(dar.status, 200, JSON.stringify(dar.data));
    const poukaz = dar.data.poukaz;
    uklidPoukazy.push(poukaz.id);
    assert.equal(poukaz.ucel, 'dar');

    const castka = Math.min(50, Number(poukaz.zustatek));
    const uplatnit = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka }) });
    assert.equal(uplatnit.status, 200, JSON.stringify(uplatnit.data));
    const hId = await historieId(poukaz.id);
    const zdroje = await pocetZdroju('poukaz_historie', hId);
    assert.equal(zdroje.length, 0, '3a) čerpání darovaného poukazu se nesmí automaticky zaevidovat');
    const nevyresena = await najdiNevyresenou('poukaz_historie', hId);
    assert.ok(nevyresena, '3b) čerpání darovaného poukazu musí založit čekající položku');
    assert.equal(nevyresena.duvod, 'puvod', '3c) důvod čekání musí být "puvod", ne "kontaktnost"');
    assert.equal(nevyresena.puvod, 'darovany', '3d) původ musí být rozpoznaný jako darovaný');
    assert.equal(Number(nevyresena.cerp_zuct), castka, '3e) cerp_zuct se musí uložit i u čekající položky');
    darPolozkaId = nevyresena.id;
    // Nevyřešená EET evidence nesmí blokovat běžný provoz — zůstatek a stav
    // poukazu se musí aktualizovat STEJNĚ, jako by se bývalo normálně zaevidovalo.
    const poPoukaz = (await dotaz('SELECT zustatek, stav FROM poukazy WHERE id = $1', [poukaz.id]))[0];
    assert.equal(Number(poPoukaz.zustatek), Number(poukaz.zustatek) - castka, '3f) zůstatek se musí snížit bez ohledu na nevyřešenou EET evidenci');
  }

  // 4) Nedoložený/historický poukaz (stav_uhrady IS NULL): čerpání → puvod='nedolozeny'
  {
    const platnostDo = new Date(); platnostDo.setMonth(platnostDo.getMonth() + 12);
    const vlozeny = (await dotaz(
      `INSERT INTO poukazy (kod, hodnota, zustatek, platnost_do, zakoupeno_kde, kupujici_jmeno, stav, ucel, stav_uhrady, zpusob_platby, zaplaceno_kdy, zaplaceno_zpetne)
       VALUES ($1,300,300,$2,'osobne','TEST-EETCERPANI-HIST (smazat)','aktivni','prodej',NULL,NULL,NULL,false) RETURNING *`,
      ['ALESA-TEST-EETCERP-HIST-' + Date.now(), platnostDo.toISOString().slice(0, 10)]
    ))[0];
    uklidPoukazy.push(vlozeny.id);

    const uplatnit = await adminJson(`/admin/poukazy/${vlozeny.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka: 100 }) });
    assert.equal(uplatnit.status, 200, JSON.stringify(uplatnit.data));
    const hId = await historieId(vlozeny.id);
    const nevyresena = await najdiNevyresenou('poukaz_historie', hId);
    assert.ok(nevyresena, '4a) čerpání historického poukazu musí založit čekající položku');
    assert.equal(nevyresena.puvod, 'nedolozeny', '4b) původ musí být "nedolozeny"');
  }

  // 5) Poukaz zaplacený PŘED metodickou hranicí: čerpání → puvod='predaktivaci'
  {
    const platnostDo = new Date(); platnostDo.setMonth(platnostDo.getMonth() + 12);
    const vlozeny = (await dotaz(
      `INSERT INTO poukazy (kod, hodnota, zustatek, platnost_do, zakoupeno_kde, kupujici_jmeno, stav, ucel, stav_uhrady, zpusob_platby, zaplaceno_kdy, zaplaceno_zpetne)
       VALUES ($1,300,300,$2,'osobne','TEST-EETCERPANI-STARY (smazat)','aktivni','prodej',NULL,NULL,NULL,false) RETURNING *`,
      ['ALESA-TEST-EETCERP-STARY-' + Date.now(), platnostDo.toISOString().slice(0, 10)]
    ))[0];
    uklidPoukazy.push(vlozeny.id);

    const doplneni = await adminJson(`/admin/poukazy/${vlozeny.id}/doplnit-historickou-platbu`, {
      method: 'PATCH', body: JSON.stringify({ zpusob_platby: 'hotove', zaplaceno_kdy: '2026-06-01', kontaktni_platba: true })
    });
    assert.equal(doplneni.status, 200, JSON.stringify(doplneni.data));

    const uplatnit = await adminJson(`/admin/poukazy/${vlozeny.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka: 100 }) });
    assert.equal(uplatnit.status, 200, JSON.stringify(uplatnit.data));
    const hId = await historieId(vlozeny.id);
    const nevyresena = await najdiNevyresenou('poukaz_historie', hId);
    assert.ok(nevyresena, '5a) čerpání poukazu zaplaceného před hranicí musí založit čekající položku');
    assert.equal(nevyresena.puvod, 'predaktivaci', '5b) původ musí být "predaktivaci"');
  }

  // 6) Ruční dořešení "ano" položky s duvod='puvod' zachová cerp_zuct a dodatečně zaeviduje
  {
    const vyresit = await adminJson(`/admin/eet/nevyresene-kontaktnosti/${darPolozkaId}/vyresit`, {
      method: 'POST', body: JSON.stringify({ kontaktni: true, poznamka: 'TEST — přece jen zaevidovat' })
    });
    assert.equal(vyresit.status, 200, JSON.stringify(vyresit.data));
    const po = (await dotaz('SELECT * FROM eet_nevyresena_kontaktnost WHERE id = $1', [darPolozkaId]))[0];
    assert.ok(po.vyreseno_kdy, '6a) položka musí být označená jako vyřešená');
    const [zdroj] = await dotaz(
      `SELECT et.* FROM evidovana_trzba_zdroje z JOIN evidovana_trzba et ON et.id = z.evidovana_trzba_id WHERE z.zdroj_typ = $1 AND z.zdroj_id = $2`,
      [po.zdroj_typ, po.zdroj_id]
    );
    assert.ok(zdroj, '6b) dořešení "ano" musí dodatečně vytvořit evidovanou tržbu');
    uklidTrzbaId.add(zdroj.id);
    assert.equal(Number(zdroj.cerp_zuct), Number(po.cerp_zuct), '6c) dodatečná evidence musí zachovat původní cerp_zuct');
    assert.equal(zdroj.urceno_cerp_zuct, null, '6d) dodatečná evidence nesmí nastavit urceno_cerp_zuct');
  }

  // 7) Doplatek k rezervaci se posuzuje samostatně od čerpání poukazu
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    await posunoutZaHranici(poukaz.id);

    const r = await vytvorRezervaci(polozka.id, '7-doplatek');
    const cena = Number(r.cena);
    const castkaPoukazem = Math.min(Number(poukaz.zustatek), Math.max(1, Math.floor(cena / 2)));
    const uplatnit = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka: castkaPoukazem, rezervace_id: r.id }) });
    assert.equal(uplatnit.status, 200, JSON.stringify(uplatnit.data));
    const hId = await historieId(poukaz.id);
    const zdrojeCerpani = await pocetZdroju('poukaz_historie', hId);
    assert.equal(zdrojeCerpani.length, 1, '7a) čerpání poukazu na doplatkové rezervaci se musí zaevidovat samostatně');

    const doplatek = cena - castkaPoukazem;
    if (doplatek > 0) {
      const platba = await adminFetch(`/admin/rezervace/${r.id}/platba`, { method: 'PATCH', body: JSON.stringify({ castka: doplatek, zpusob_platby: 'prevodem' }) });
      assert.equal(platba.status, 200);
      const pid = (await dotaz('SELECT id FROM platby WHERE rezervace_id=$1 AND typ=$2 ORDER BY id DESC LIMIT 1', [r.id, 'platba']))[0].id;
      const zdrojeDoplatek = await pocetZdroju('platba', pid);
      assert.equal(zdrojeDoplatek.length, 0, '7b) doplatek bez kontaktni_platba se nesmí automaticky zaevidovat');
      const nevyresenyDoplatek = await najdiNevyresenou('platba', pid);
      assert.ok(nevyresenyDoplatek, '7c) nejasná kontaktnost DOPLATKU musí založit VLASTNÍ čekající položku');
      assert.equal(nevyresenyDoplatek.duvod, 'kontaktnost', '7d) doplatek se posuzuje jako kontaktnost, ne jako puvod');
    }
  }

  // 8) Idempotence čerpání — opakování se stejným klíčem nic nezdvojí, jiná částka je odmítnuta
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    await posunoutZaHranici(poukaz.id);
    const zustatekPred = Number(poukaz.zustatek);

    const klic = require('crypto').randomUUID();
    const castka = Math.min(50, zustatekPred);
    const prvni = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka, idempotency_klic: klic }) });
    assert.equal(prvni.status, 200, JSON.stringify(prvni.data));
    const druhy = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka, idempotency_klic: klic }) });
    assert.equal(druhy.status, 200, JSON.stringify(druhy.data));
    assert.equal(druhy.data.idempotentni, true, '8a) opakování se stejným klíčem musí vrátit idempotentní odpověď');
    assert.equal(Number(druhy.data.poukaz.zustatek), zustatekPred - castka, '8b) zůstatek se nesmí snížit podruhé');

    const pocetHistorie = await dotaz('SELECT count(*)::int AS n FROM poukazy_historie WHERE poukaz_id=$1', [poukaz.id]);
    assert.equal(pocetHistorie[0].n, 1, '8c) musí vzniknout jen JEDEN řádek historie čerpání');
    const hId = await historieId(poukaz.id);
    const zdroje = await pocetZdroju('poukaz_historie', hId);
    assert.equal(zdroje.length, 1, '8d) musí vzniknout jen JEDNA evidovaná tržba');

    const jinaCastka = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka: castka + 1, idempotency_klic: klic }) });
    assert.equal(jinaCastka.status, 409, '8e) stejný klíč s JINOU částkou musí být odmítnut');
  }

  // 9) Skutečný souběh dvou čerpání se STEJNÝM klíčem sníží zůstatek jen JEDNOU
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    await posunoutZaHranici(poukaz.id);
    const zustatekPred = Number(poukaz.zustatek);
    const klic = require('crypto').randomUUID();
    const castka = Math.min(30, zustatekPred);

    const [v1, v2] = await Promise.all([
      adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka, idempotency_klic: klic }) }),
      adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka, idempotency_klic: klic }) })
    ]);
    assert.ok(v1.status === 200 && v2.status === 200, '9a) oba souběžné požadavky se stejným klíčem musí uspět (idempotentně)');
    const konecny = (await dotaz('SELECT zustatek FROM poukazy WHERE id=$1', [poukaz.id]))[0];
    assert.equal(Number(konecny.zustatek), zustatekPred - castka, '9b) zůstatek se smí snížit jen JEDNOU i při skutečném souběhu');
    const pocetHistorie = await dotaz('SELECT count(*)::int AS n FROM poukazy_historie WHERE poukaz_id=$1', [poukaz.id]);
    assert.equal(pocetHistorie[0].n, 1, '9c) i při souběhu smí vzniknout jen JEDEN řádek historie');
  }

  // 10) Poukaz zakoupený ČISTĚ NA DÁLKU (prodej nikdy nezaevidovaný, protože
  //     kontaktni=false), uplatněný OSOBNĚ — čerpání se posuzuje NEZÁVISLE
  //     na kontaktnosti prodeje a eviduje se normálně.
  {
    const prodej = await adminJson('/admin/poukazy', {
      method: 'POST', body: JSON.stringify({ poukaz_typ_id: typ.id, kupujici_jmeno: 'TEST-EETCERPANI (smazat)', ucel: 'prodej', zaplaceno: true, zpusob_platby: 'prevodem', kontaktni_platba: false })
    });
    assert.equal(prodej.status, 200, JSON.stringify(prodej.data));
    const poukaz = prodej.data.poukaz;
    uklidPoukazy.push(poukaz.id);
    assert.equal((await pocetZdroju('poukaz', poukaz.id)).length, 0, '10a) nekontaktní prodej se nesmí zaevidovat vůbec (ani jako nevyřešený)');
    assert.equal(await najdiNevyresenou('poukaz', poukaz.id), null, '10b) nekontaktní prodej nesmí skončit ani ve frontě "nevyreseno"');

    await posunoutZaHranici(poukaz.id);
    const castka = Math.min(80, Number(poukaz.zustatek));
    const uplatnit = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka }) });
    assert.equal(uplatnit.status, 200, JSON.stringify(uplatnit.data));
    const hId = await historieId(poukaz.id);
    const zdrojeCerpani = await pocetZdroju('poukaz_historie', hId);
    assert.equal(zdrojeCerpani.length, 1, '10c) čerpání se musí zaevidovat normálně, bez ohledu na nekontaktní prodej');
    assert.equal(Number(zdrojeCerpani[0].cerp_zuct), castka, '10d) cerp_zuct musí sedět s čerpanou částkou');
  }

  // 11) Částečné čerpání ve DVOU krocích — každý krok má svůj VLASTNÍ cerp_zuct
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    await posunoutZaHranici(poukaz.id);
    const zustatekPred = Number(poukaz.zustatek);
    assert.ok(zustatekPred >= 60, 'potřebuji poukaz s dost velkým zůstatkem pro dva kroky čerpání');

    const krok1 = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka: 20 }) });
    assert.equal(krok1.status, 200, JSON.stringify(krok1.data));
    const hId1 = await historieId(poukaz.id);
    const zdroj1 = await pocetZdroju('poukaz_historie', hId1);
    assert.equal(zdroj1.length, 1, '11a) první krok musí vytvořit vlastní evidovanou tržbu');
    assert.equal(Number(zdroj1[0].cerp_zuct), 20, '11b) první krok musí mít cerp_zuct přesně 20');

    const krok2 = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka: 35 }) });
    assert.equal(krok2.status, 200, JSON.stringify(krok2.data));
    const hId2 = await historieId(poukaz.id);
    assert.notEqual(hId2, hId1, '11c) druhý krok musí vytvořit NOVÝ řádek historie, ne přepsat první');
    const zdroj2 = await pocetZdroju('poukaz_historie', hId2);
    assert.equal(zdroj2.length, 1, '11d) druhý krok musí vytvořit svou VLASTNÍ evidovanou tržbu');
    assert.equal(Number(zdroj2[0].cerp_zuct), 35, '11e) druhý krok musí mít cerp_zuct přesně 35 (ne 20, ne 55)');

    const konecny = (await dotaz('SELECT zustatek FROM poukazy WHERE id=$1', [poukaz.id]))[0];
    assert.equal(Number(konecny.zustatek), zustatekPred - 20 - 35, '11f) zůstatek musí odečíst oba kroky přesně');
  }

  // 12) Nevyřešené případy nijak nemění zůstatek ani neblokují účetnictví —
  //     GET /ucetnictvi čte "platby"/"poukazy"/"prodeje", ne EET tabulky,
  //     takže přítomnost čekajících položek z předchozích scénářů nesmí
  //     způsobit chybu ani zkreslit čísla.
  {
    const dnes = new Date().toISOString().slice(0, 10);
    const res = await adminFetch(`/admin/ucetnictvi?od=2020-01-01&do=${dnes}`);
    const data = await res.json();
    assert.equal(res.status, 200, '12a) účetnictví musí fungovat i s nevyřešenými EET položkami v DB: ' + JSON.stringify(data));
    assert.ok(data.prodejPoukazu, '12b) účetnictví musí vrátit přehled prodeje poukazů');
    assert.ok(data.prijatePlatby, '12c) účetnictví musí vrátit přehled přijatých plateb');
  }

  console.log('\n✅ VŠECHNY TESTY EET ETAPY 2 (ČERPÁNÍ POUKAZŮ) PROŠLY');
}

(async () => {
  c = new Client({ connectionString: DB_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const { rows: [puvodniCfg] } = await c.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_evidence_zapnuta'`);
  const puvodniHodnota = puvodniCfg ? puvodniCfg.hodnota : 'false';
  await c.query(`UPDATE nastaveni SET hodnota = 'true' WHERE klic = 'eet_evidence_zapnuta'`);
  try {
    await main();
    process.exitCode = 0;
  } catch (e) {
    console.error('❌ CHYBA TESTU:', e.message);
    process.exitCode = 1;
  } finally {
    await c.query(`UPDATE nastaveni SET hodnota = $1 WHERE klic = 'eet_evidence_zapnuta'`, [puvodniHodnota]).catch(() => {});
    const bezpecne = async (sql, params, popis) => { try { await c.query(sql, params); } catch (e) { console.error(`(úklid "${popis}" se nepodařil):`, e.message); } };
    if (uklidNevyreseneId.size) await bezpecne(`DELETE FROM eet_nevyresena_kontaktnost WHERE id = ANY($1)`, [[...uklidNevyreseneId]], 'eet_nevyresena_kontaktnost');
    if (uklidTrzbaId.size) await bezpecne(`DELETE FROM evidovana_trzba_zdroje WHERE evidovana_trzba_id = ANY($1)`, [[...uklidTrzbaId]], 'zdroje (podle evidovane trzby)');
    for (const id of uklidTrzbaId) {
      await bezpecne(`DELETE FROM evidovana_trzba WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM eet_odeslani WHERE evidovana_trzba_id = $1)`, [id], 'evidovana_trzba ' + id);
    }
    if (uklidPoukazy.length) await bezpecne(`DELETE FROM poukazy WHERE id = ANY($1)`, [uklidPoukazy], 'poukazy');
    for (const id of uklidRezervace) { await uklidRezervaciSFallbackem(adminFetch, id).catch(() => {}); }
    await c.end();
  }
})();
