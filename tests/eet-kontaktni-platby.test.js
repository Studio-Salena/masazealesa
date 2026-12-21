// Regresní test: EET Etapa 1 — kontaktní platby (viz urcitKontaktniProEet a
// rozšířený zaevidovatEetZdroj v server.js).
//
// Tenhle test VYŽADUJE eet_evidence_zapnuta='true' po dobu svého běhu (jinak
// by scénáře triviálně prošly tím, že se neeviduje vůbec nic) — stejné
// ohraničené zapnutí/vrácení zpět jako eet-krok3b-platby.test.js, aby
// zbytek regresní sady zůstal nedotčený.
//
// Cíl testu:
//  1) Hotovost je VŽDY kontaktní, i kdyby přišlo kontaktni_platba=false.
//  2) Bezhotovostní platba s kontaktni_platba=false se neeviduje vůbec
//     (ani jako evidovaná tržba, ani jako "nevyreseno").
//  3) Bezhotovostní platba BEZ kontaktni_platba (NULL) se neeviduje rovnou,
//     ale založí čekající položku v eet_nevyresena_kontaktnost.
//  4) Bezhotovostní platba s kontaktni_platba=true se eviduje normálně.
//  5) Prodej poukazu bez kontaktni_platba založí čekající položku (ne jen
//     platby rezervace).
//  6) Ruční dořešení "ano" čekající položky dodatečně vytvoří evidovanou
//     tržbu a položku označí jako vyřešenou; zachová PŮVODNÍ čas platby a
//     částku (ne čas dořešení) a uloží auditní poznámku.
//  7) Dvojí SEKVENČNÍ dořešení stejné položky je odmítnuto.
//  8) GET nevyresene-kontaktnosti vrací jen nevyřešené položky.
//  9) Čtvrtá platební cesta — prodej produktu — se eviduje VŽDY okamžitě,
//     i když se kontaktni_platba vůbec neposílá (je to admin-only osobní
//     prodej v salonu, žádná vzdálená cesta neexistuje).
// 10) Vypnuté EET (eet_evidence_zapnuta=false) nevytvoří ani evidovanou
//     tržbu, ani čekající položku k dořešení — žádný vedlejší efekt.
// 11) Skutečný SOUBĚH dvou dořešení téže položky (ne jen sekvenční
//     opakování jako ve scénáři 7) vytvoří jen JEDNU evidovanou tržbu.
//
// Spuštění:  ADMIN_HESLO=... TEST_API_BASE=http://localhost:3001/api DATABASE_URL=... node tests/eet-kontaktni-platby.test.js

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
async function pocetZdroju(zdrojTyp, zdrojId) {
  const radky = await dotaz(
    `SELECT et.id FROM evidovana_trzba_zdroje z JOIN evidovana_trzba et ON et.id = z.evidovana_trzba_id
     WHERE z.zdroj_typ = $1 AND z.zdroj_id = $2`, [zdrojTyp, zdrojId]
  );
  radky.forEach(r => uklidTrzbaId.add(r.id));
  return radky.length;
}
async function najdiNevyresenou(zdrojTyp, zdrojId) {
  const radky = await dotaz(`SELECT * FROM eet_nevyresena_kontaktnost WHERE zdroj_typ = $1 AND zdroj_id = $2`, [zdrojTyp, zdrojId]);
  radky.forEach(r => uklidNevyreseneId.add(r.id));
  return radky[0] || null;
}

const uklidRezervace = [];
const uklidPoukazy = [];
const uklidProdukty = [];

let telefonCitac = 95000;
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
    body: JSON.stringify({ cenik_id: cenikId, datum, cas_od: cas, jmeno: 'TEST-EETKONTAKT ' + sufix + ' (smazat)', telefon: '0000' + telefonCitac, email: 'test-eetkontakt@example.cz' })
  });
  const data = await res.json();
  assert.equal(res.status, 200, 'vytvoření testovací rezervace musí uspět: ' + JSON.stringify(data));
  uklidRezervace.push(data.rezervace.id);
  return data.rezervace;
}
async function platbaId(rezervaceId) {
  return (await dotaz('SELECT id FROM platby WHERE rezervace_id=$1 ORDER BY id DESC LIMIT 1', [rezervaceId]))[0].id;
}

async function main() {
  console.log('--- EET Etapa 1: kontaktní platby ---');

  const cenikRes = await adminFetch('/admin/cenik').then(r => r.json());
  const polozka = cenikRes.find(p => Number(p.cena) > 0 && p.rezervovatelna !== false);
  assert.ok(polozka, 'ceník musí mít aspoň jednu rezervovatelnou položku s cenou > 0');

  // 1) Hotovost je vždy kontaktní, i kdyby přišlo kontaktni_platba=false
  {
    const r = await vytvorRezervaci(polozka.id, '1-hotove-false');
    const res = await adminFetch(`/admin/rezervace/${r.id}/platba`, { method: 'PATCH', body: JSON.stringify({ castka: Number(r.cena), zpusob_platby: 'hotove', kontaktni_platba: false }) });
    assert.equal(res.status, 200);
    const pid = await platbaId(r.id);
    assert.equal(await pocetZdroju('platba', pid), 1, '1) hotovost se musí zaevidovat bez ohledu na kontaktni_platba=false');
    assert.equal(await najdiNevyresenou('platba', pid), null, '1b) hotovost nikdy nesmí skončit jako nevyreseno');
  }

  // 2) Bezhotovostní platba s kontaktni_platba=false se neeviduje vůbec
  {
    const r = await vytvorRezervaci(polozka.id, '2-prevodem-false');
    const res = await adminFetch(`/admin/rezervace/${r.id}/platba`, { method: 'PATCH', body: JSON.stringify({ castka: Number(r.cena), zpusob_platby: 'prevodem', kontaktni_platba: false }) });
    assert.equal(res.status, 200);
    const pid = await platbaId(r.id);
    assert.equal(await pocetZdroju('platba', pid), 0, '2) nekontaktní platba se nesmí zaevidovat');
    assert.equal(await najdiNevyresenou('platba', pid), null, '2b) vyřešené "ne" nesmí skončit v nevyreseno');
  }

  // 3) Bezhotovostní platba bez kontaktni_platba (NULL) → čeká na dořešení
  let cekajiciId;
  {
    const r = await vytvorRezervaci(polozka.id, '3-prevodem-null');
    const res = await adminFetch(`/admin/rezervace/${r.id}/platba`, { method: 'PATCH', body: JSON.stringify({ castka: Number(r.cena), zpusob_platby: 'prevodem' }) });
    assert.equal(res.status, 200);
    const pid = await platbaId(r.id);
    assert.equal(await pocetZdroju('platba', pid), 0, '3) nejasná kontaktnost se nesmí rovnou zaevidovat');
    const cekajici = await najdiNevyresenou('platba', pid);
    assert.ok(cekajici, '3b) musí vzniknout čekající položka k dořešení');
    assert.equal(cekajici.vyreseno_kdy, null);
    assert.equal(Number(cekajici.castka), Number(r.cena));
    cekajiciId = cekajici.id;
  }

  // 4) Bezhotovostní platba s kontaktni_platba=true se eviduje normálně
  {
    const r = await vytvorRezervaci(polozka.id, '4-kartou-true');
    const res = await adminFetch(`/admin/rezervace/${r.id}/platba`, { method: 'PATCH', body: JSON.stringify({ castka: Number(r.cena), zpusob_platby: 'kartou', kontaktni_platba: true }) });
    assert.equal(res.status, 200);
    const pid = await platbaId(r.id);
    assert.equal(await pocetZdroju('platba', pid), 1, '4) výslovně potvrzená kontaktní platba se musí zaevidovat');
  }

  // 5) Prodej poukazu bez kontaktni_platba → čeká na dořešení (ne jen platby rezervace)
  {
    const typy = await fetch(API + '/poukazy/typy').then(r => r.json());
    assert.ok(typy.length, 'potřebuji aspoň jednu variantu poukazu pro test');
    const res = await adminJson('/admin/poukazy', {
      method: 'POST', body: JSON.stringify({ poukaz_typ_id: typy[0].id, kupujici_jmeno: 'TEST-EETKONTAKT (smazat)', kupujici_telefon: '602300100', ucel: 'prodej', zaplaceno: true, zpusob_platby: 'prevodem' })
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    uklidPoukazy.push(res.data.poukaz.id);
    assert.equal(await pocetZdroju('poukaz', res.data.poukaz.id), 0, '5) prodej poukazu s nejasnou kontaktností se nesmí rovnou zaevidovat');
    const cekajici = await najdiNevyresenou('poukaz', res.data.poukaz.id);
    assert.ok(cekajici, '5b) musí vzniknout čekající položka i pro prodej poukazu');
  }

  // 6) Ruční dořešení "ano" dodatečně zaeviduje a označí jako vyřešené —
  //    a zachová PŮVODNÍ čas platby i částku (ne čas samotného dořešení).
  {
    const pred = (await dotaz('SELECT * FROM eet_nevyresena_kontaktnost WHERE id = $1', [cekajiciId]))[0];
    const vyresit = await adminJson(`/admin/eet/nevyresene-kontaktnosti/${cekajiciId}/vyresit`, { method: 'POST', body: JSON.stringify({ kontaktni: true, poznamka: 'TEST — ověřeno telefonicky' }) });
    assert.equal(vyresit.status, 200, JSON.stringify(vyresit.data));
    const po = (await dotaz('SELECT * FROM eet_nevyresena_kontaktnost WHERE id = $1', [cekajiciId]))[0];
    assert.ok(po.vyreseno_kdy, '6a) položka musí mít vyplněný čas dořešení');
    assert.equal(po.vyreseno_kontaktni, true);
    assert.equal(po.vyreseno_poznamka, 'TEST — ověřeno telefonicky', '6b) auditní poznámka se musí uložit');
    assert.equal(Number(po.castka), Number(pred.castka), '6c) částka se dořešením nesmí změnit');
    const [zdroj] = await dotaz(
      `SELECT et.* FROM evidovana_trzba_zdroje z JOIN evidovana_trzba et ON et.id = z.evidovana_trzba_id WHERE z.zdroj_typ = $1 AND z.zdroj_id = $2`,
      [po.zdroj_typ, po.zdroj_id]
    );
    assert.ok(zdroj, '6d) dořešení "ano" musí dodatečně vytvořit evidovanou tržbu');
    uklidTrzbaId.add(zdroj.id);
    assert.equal(Number(zdroj.celk_trzba), Number(pred.castka), '6e) evidovaná částka musí sedět s původní platbou');
    assert.equal(new Date(zdroj.dat_trzby).getTime(), new Date(pred.dat_trzby).getTime(), '6f) datum tržby musí zůstat PŮVODNÍ čas platby, ne čas dořešení');
  }

  // 7) Dvojí dořešení stejné položky je odmítnuto
  {
    const znovu = await adminJson(`/admin/eet/nevyresene-kontaktnosti/${cekajiciId}/vyresit`, { method: 'POST', body: JSON.stringify({ kontaktni: false }) });
    assert.equal(znovu.status, 400, JSON.stringify(znovu.data));
    assert.match(znovu.data.chyba, /vyřešen/);
  }

  // 8) GET vrací jen nevyřešené položky (scénář 6 už mezi nimi nesmí být)
  {
    const seznam = await adminJson('/admin/eet/nevyresene-kontaktnosti');
    assert.equal(seznam.status, 200);
    assert.ok(!seznam.data.some(p => p.id === cekajiciId), '8) vyřešená položka se nesmí objevit v seznamu čekajících');
  }

  // 9) Čtvrtá platební cesta — prodej produktu — se eviduje vždy okamžitě
  {
    const resProdukt = await adminJson('/admin/produkty', { method: 'POST', body: JSON.stringify({ skupina: 'TEST-EETKONTAKT', varianta: 'produkt (smazat)', cena: 199, sklad: 5 }) });
    assert.equal(resProdukt.status, 200, JSON.stringify(resProdukt.data));
    const produkt = resProdukt.data.produkt;
    uklidProdukty.push(produkt.id);
    const res = await adminJson(`/admin/produkty/${produkt.id}/prodat`, { method: 'POST', body: JSON.stringify({ mnozstvi: 1, zpusob_platby: 'kartou' }) });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(await pocetZdroju('prodej_produktu', res.data.prodej.id), 1, '9a) prodej produktu se musí zaevidovat i bez kontaktni_platba v požadavku');
    assert.equal(await najdiNevyresenou('prodej_produktu', res.data.prodej.id), null, '9b) prodej produktu nikdy nesmí skončit v nevyreseno');
  }

  // 10) Vypnuté EET nevytvoří ani tržbu, ani čekající položku
  {
    await c.query(`UPDATE nastaveni SET hodnota = 'false' WHERE klic = 'eet_evidence_zapnuta'`);
    try {
      const r = await vytvorRezervaci(polozka.id, '10-eet-vypnute');
      const res = await adminFetch(`/admin/rezervace/${r.id}/platba`, { method: 'PATCH', body: JSON.stringify({ castka: Number(r.cena), zpusob_platby: 'prevodem' }) });
      assert.equal(res.status, 200);
      const pid = await platbaId(r.id);
      assert.equal(await pocetZdroju('platba', pid), 0, '10a) při vypnutém EET nesmí vzniknout evidovaná tržba');
      assert.equal(await najdiNevyresenou('platba', pid), null, '10b) při vypnutém EET nesmí vzniknout ani čekající položka');
    } finally {
      await c.query(`UPDATE nastaveni SET hodnota = 'true' WHERE klic = 'eet_evidence_zapnuta'`);
    }
  }

  // 11) Skutečný souběh dvou dořešení téže položky → jen JEDNA evidovaná tržba
  {
    const r = await vytvorRezervaci(polozka.id, '11-soubeh-dporeseni');
    await adminFetch(`/admin/rezervace/${r.id}/platba`, { method: 'PATCH', body: JSON.stringify({ castka: Number(r.cena), zpusob_platby: 'prevodem' }) });
    const pid = await platbaId(r.id);
    const cekajici = await najdiNevyresenou('platba', pid);
    assert.ok(cekajici, '11a) musí vzniknout čekající položka pro test souběhu');
    const [v1, v2] = await Promise.all([
      adminJson(`/admin/eet/nevyresene-kontaktnosti/${cekajici.id}/vyresit`, { method: 'POST', body: JSON.stringify({ kontaktni: true }) }),
      adminJson(`/admin/eet/nevyresene-kontaktnosti/${cekajici.id}/vyresit`, { method: 'POST', body: JSON.stringify({ kontaktni: true }) })
    ]);
    const statusy = [v1.status, v2.status].sort();
    assert.deepEqual(statusy, [200, 400], '11b) ze dvou souběžných dořešení musí uspět přesně jedno');
    assert.equal(await pocetZdroju('platba', pid), 1, '11c) i při souběhu smí vzniknout jen JEDNA evidovaná tržba');
  }

  console.log('\n✅ VŠECHNY TESTY EET ETAPY 1 (KONTAKTNÍ PLATBY) PROŠLY');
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
    if (uklidProdukty.length) await bezpecne(`DELETE FROM prodeje_produktu WHERE produkt_id = ANY($1)`, [uklidProdukty], 'prodeje_produktu');
    if (uklidProdukty.length) await bezpecne(`DELETE FROM produkty WHERE id = ANY($1)`, [uklidProdukty], 'produkty');
    for (const id of uklidRezervace) { await uklidRezervaciSFallbackem(adminFetch, id).catch(() => {}); }
    await c.end();
  }
})();
