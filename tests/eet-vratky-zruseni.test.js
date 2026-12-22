// Regresní test: EET Etapa 3 — vratky propojené s původní platbou/EET
// událostí a zrušení poukazu rozlišující zneplatnění od skutečné vratky
// (viz migrace_eet_vratky.sql a audit storen a vratek v server.js).
//
// Tenhle test VYŽADUJE eet_evidence_zapnuta='true' po dobu svého běhu —
// stejný ohraničený princip jako eet-kontaktni-platby.test.js/eet-cerpani-
// poukazu.test.js.
//
// Cíl testu:
//  1) Vratka s puvodni_platba_id propíše platby.opravuje_platbu_id a storno
//     propíše evidovana_trzba.opravuje_trzbu_id na PŮVODNÍ evidovanou tržbu.
//  2) Dvě samostatné platby na jedné rezervaci — vratka vázaná na KONKRÉTNÍ
//     platbu nesmí vrátit víc, než na TU KONKRÉTNÍ platbu ještě zbývá, i když
//     by to souhrnně (celkové uhrazeno) ještě povolilo.
//  3) Zrušení poukazu bez zůstatku (zneplatnění) nevytváří žádný EET záznam.
//  4) Zrušení poukazu s nevyčerpaným zůstatkem a potvrzenou platbou VYŽADUJE
//     vratku; ta vynuluje zůstatek, vytvoří vlastní EET storno a propojí ho
//     s původní evidovanou tržbou prodeje poukazu.
//  5) Vratka bez důvodu je odmítnuta (400) — u zneplatnění zůstává
//     nepovinný kvůli zpětné kompatibilitě (viz 3b).
//  6) Vratka bez zůstatku je odmítnuta (400) — "použijte zneplatnění".
//  7) Zneplatnění poukazu se zůstatkem a potvrzenou platbou je odmítnuto
//     (400) — musí se zvolit vratka.
//  8) Opakované zrušení už zrušeného poukazu je odmítnuto (400).
//  9) Skutečný SOUBĚH dvou zrušení-s-vratkou téhož poukazu uspěje jen JEDNOU
//     (FOR UPDATE zámek na poukazy, ne UNIQUE — poukaz jde zrušit víckrát za
//     život) — zůstatek klesne na 0 jen jednou.
// 10) Vratka BEZ puvodni_platba_id dál respektuje souhrnný limit (nelze
//     vrátit víc, než je skutečně uhrazeno) — žádné obejití bez vazby.
// 11) Poukaz po SKUTEČNÉ vratce nejde reaktivovat (PATCH .../stav),
//     znovu potvrdit platbu, ani odeslat e-mailem — natrvalo uzavřený.
// 12) Vratka poukazu se slevou (sleva_kc): vrácená částka je omezená na
//     skutečně uhrazenou částku (hodnota − sleva_kc), NE na nominální
//     zůstatek, i když je zůstatek vyšší.
// 13) Poukaz bez jakékoli skutečně přijaté hotovosti (sleva_kc = hodnota)
//     nejde vrátit vratkou vůbec, přestože má nenulový nominální zůstatek.
// 14) Skutečná vratka zrušeného poukazu se musí objevit v kategorii D
//     (vratky) účetnictví GET /admin/ucetnictvi.
//
// Spuštění:  ADMIN_HESLO=... TEST_API_BASE=http://localhost:3001/api DATABASE_URL=... node tests/eet-vratky-zruseni.test.js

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
const uklidPoukazy = [];
const uklidRezervace = [];

async function trzbaProZdroj(zdrojTyp, zdrojId) {
  const radky = await dotaz(
    `SELECT et.* FROM evidovana_trzba_zdroje z JOIN evidovana_trzba et ON et.id = z.evidovana_trzba_id
     WHERE z.zdroj_typ = $1 AND z.zdroj_id = $2`, [zdrojTyp, zdrojId]
  );
  radky.forEach(r => uklidTrzbaId.add(r.id));
  return radky[0] || null;
}

let telefonCitac = 97000;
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
    body: JSON.stringify({ cenik_id: cenikId, datum, cas_od: cas, jmeno: 'TEST-EETVRATKY ' + sufix + ' (smazat)', telefon: '0000' + telefonCitac, email: 'test-eetvratky@example.cz' })
  });
  const data = await res.json();
  assert.equal(res.status, 200, 'vytvoření testovací rezervace musí uspět: ' + JSON.stringify(data));
  uklidRezervace.push(data.rezervace.id);
  return data.rezervace;
}
async function prodatHodnotovyPoukaz(typId) {
  const prodej = await adminJson('/admin/poukazy', {
    method: 'POST',
    body: JSON.stringify({ poukaz_typ_id: typId, kupujici_jmeno: 'TEST-EETVRATKY (smazat)', ucel: 'prodej', zaplaceno: true, zpusob_platby: 'prevodem', kontaktni_platba: true })
  });
  assert.equal(prodej.status, 200, JSON.stringify(prodej.data));
  uklidPoukazy.push(prodej.data.poukaz.id);
  return prodej.data.poukaz;
}

async function main() {
  console.log('--- EET Etapa 3: vratky a zrušení poukazů ---');

  const cenikRes = await adminFetch('/admin/cenik').then(r => r.json());
  const polozka = cenikRes.find(p => Number(p.cena) >= 200 && p.rezervovatelna !== false);
  assert.ok(polozka, 'ceník musí mít aspoň jednu rezervovatelnou položku s cenou >= 200');
  const typy = await fetch(API + '/poukazy/typy').then(r => r.json());
  assert.ok(typy.length, 'potřebuji aspoň jednu variantu poukazu pro test');
  const typ = typy[0];

  // 1) Vratka vázaná na konkrétní platbu propíše opravuje_platbu_id a storno
  //    propíše opravuje_trzbu_id na PŮVODNÍ evidovanou tržbu.
  {
    const r = await vytvorRezervaci(polozka.id, '1-vazba');
    const cena = Number(r.cena);
    const platba = await adminJson(`/admin/rezervace/${r.id}/platba`, {
      method: 'PATCH', body: JSON.stringify({ castka: cena, zpusob_platby: 'hotove', kontaktni_platba: true })
    });
    assert.equal(platba.status, 200, JSON.stringify(platba.data));
    const puvodniId = (await dotaz('SELECT id FROM platby WHERE rezervace_id=$1 AND typ=$2 ORDER BY id DESC LIMIT 1', [r.id, 'platba']))[0].id;
    const puvodniTrzba = await trzbaProZdroj('platba', puvodniId);
    assert.ok(puvodniTrzba, '1a) původní platba musí být zaevidovaná');

    const vratkaCastka = Math.min(50, cena);
    const vratka = await adminJson(`/admin/rezervace/${r.id}/platba`, {
      method: 'PATCH', body: JSON.stringify({ castka: vratkaCastka, zpusob_platby: 'hotove', typ: 'vratka', puvodni_platba_id: puvodniId })
    });
    assert.equal(vratka.status, 200, JSON.stringify(vratka.data));
    const vratkaRadek = (await dotaz('SELECT * FROM platby WHERE rezervace_id=$1 AND typ=$2 ORDER BY id DESC LIMIT 1', [r.id, 'vratka']))[0];
    assert.equal(vratkaRadek.opravuje_platbu_id, puvodniId, '1b) vratka musí mít vyplněný opravuje_platbu_id');

    const stornoTrzba = await trzbaProZdroj('platba', vratkaRadek.id);
    assert.ok(stornoTrzba, '1c) vratka musí vytvořit vlastní EET storno');
    assert.equal(stornoTrzba.opravuje_trzbu_id, puvodniTrzba.id, '1d) storno musí propojit opravuje_trzbu_id na PŮVODNÍ evidovanou tržbu');
    console.log('OK — 1) vratka propojená s původní platbou i EET událostí');
  }

  // 2) Dvě platby na jedné rezervaci — vratka vázaná na KONKRÉTNÍ platbu
  //    nesmí vrátit víc, než na ni zbývá, i když by to souhrn dovolil.
  {
    const r = await vytvorRezervaci(polozka.id, '2-limit');
    const cena = Number(r.cena);
    assert.ok(cena >= 200, 'potřebuji rezervaci s cenou aspoň 200 Kč pro tenhle scénář');
    const prvniCastka = 100;
    const druhaCastka = cena - prvniCastka;

    const p1 = await adminJson(`/admin/rezervace/${r.id}/platba`, { method: 'PATCH', body: JSON.stringify({ castka: prvniCastka, zpusob_platby: 'hotove', kontaktni_platba: true }) });
    assert.equal(p1.status, 200, JSON.stringify(p1.data));
    const p2 = await adminJson(`/admin/rezervace/${r.id}/platba`, { method: 'PATCH', body: JSON.stringify({ castka: druhaCastka, zpusob_platby: 'hotove', kontaktni_platba: true }) });
    assert.equal(p2.status, 200, JSON.stringify(p2.data));
    const platbyRadky = await dotaz('SELECT id, castka FROM platby WHERE rezervace_id=$1 AND typ=$2 ORDER BY id ASC', [r.id, 'platba']);
    assert.equal(platbyRadky.length, 2, 'musí existovat přesně dvě samostatné platby');
    const prvniId = platbyRadky[0].id;
    for (const pp of platbyRadky) await trzbaProZdroj('platba', pp.id); // jen kvůli úklidu EET záznamů po testu

    // Souhrnně je uhrazeno celé "cena", takže vratka 150 Kč by prošla
    // souhrnnou kontrolou — ale z PRVNÍ platby (100 Kč) zbývá vrátit jen 100.
    const prilisVelka = Math.min(150, cena);
    if (prilisVelka > prvniCastka) {
      const vratka = await adminJson(`/admin/rezervace/${r.id}/platba`, {
        method: 'PATCH', body: JSON.stringify({ castka: prilisVelka, zpusob_platby: 'hotove', typ: 'vratka', puvodni_platba_id: prvniId })
      });
      assert.equal(vratka.status, 400, '2a) vratka přes rámec KONKRÉTNÍ platby musí být odmítnuta i když souhrn vyhovuje: ' + JSON.stringify(vratka.data));
    }
    const vratkaOk = await adminJson(`/admin/rezervace/${r.id}/platba`, {
      method: 'PATCH', body: JSON.stringify({ castka: prvniCastka, zpusob_platby: 'hotove', typ: 'vratka', puvodni_platba_id: prvniId })
    });
    assert.equal(vratkaOk.status, 200, '2b) vratka přesně do výše vybrané platby musí uspět: ' + JSON.stringify(vratkaOk.data));
    const vratkaOkId = (await dotaz('SELECT id FROM platby WHERE rezervace_id=$1 AND typ=$2 ORDER BY id DESC LIMIT 1', [r.id, 'vratka']))[0].id;
    await trzbaProZdroj('platba', vratkaOkId); // jen kvůli úklidu EET záznamů po testu
    console.log('OK — 2) vratka respektuje limit KONKRÉTNÍ vybrané platby, ne jen souhrn');
  }

  // 3) Zrušení poukazu bez zůstatku (zneplatnění) — žádný EET záznam.
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    const uplatnit = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka: Number(poukaz.zustatek) }) });
    assert.equal(uplatnit.status, 200, JSON.stringify(uplatnit.data));

    const zruseni = await adminJson(`/admin/poukazy/${poukaz.id}/stav`, {
      method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'zneplatneni', duvod: 'TEST — plně vyčerpaný, jen uzavřít' })
    });
    assert.equal(zruseni.status, 200, JSON.stringify(zruseni.data));
    assert.equal(zruseni.data.poukaz_zruseni.zpusob, 'zneplatneni', '3a) musí se zapsat jako zneplatnění');
    assert.equal(Number(zruseni.data.poukaz_zruseni.castka), 0, '3b) zneplatnění nesmí mít žádnou částku');
    const trzba = await trzbaProZdroj('poukaz_zruseni', zruseni.data.poukaz_zruseni.id);
    assert.equal(trzba, null, '3c) zneplatnění nesmí vytvořit žádný EET záznam');
    const poPoukaz = (await dotaz('SELECT stav FROM poukazy WHERE id=$1', [poukaz.id]))[0];
    assert.equal(poPoukaz.stav, 'zruseny', '3d) poukaz musí přejít do stavu zruseny');
    console.log('OK — 3) zneplatnění poukazu bez zůstatku nevytváří EET záznam');
  }

  // 3b) Starší volání bez zpusob/duvod ({stav:'zruseny'}) musí dál fungovat
  //     beze změny (zpětná kompatibilita se staršími test fixtures/interním
  //     úklidem) — zneplatnění s nahrazeným důvodem v auditním záznamu.
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    const uplatnit = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka: Number(poukaz.zustatek) }) });
    assert.equal(uplatnit.status, 200, JSON.stringify(uplatnit.data));
    const zruseni = await adminJson(`/admin/poukazy/${poukaz.id}/stav`, { method: 'PATCH', body: JSON.stringify({ stav: 'zruseny' }) });
    assert.equal(zruseni.status, 200, '3b-a) starší volání bez zpusob/duvod musí dál uspět: ' + JSON.stringify(zruseni.data));
    assert.equal(zruseni.data.poukaz_zruseni.zpusob, 'zneplatneni', '3b-b) bez zpusob musí defaultovat na zneplatneni');
    assert.ok(zruseni.data.poukaz_zruseni.duvod, '3b-c) auditní záznam musí mít vyplněný důvod i bez explicitního zadání');
    console.log('OK — 3b) starší volání {stav:"zruseny"} bez zpusob/duvod dál funguje beze změny');
  }

  // 4) Zrušení poukazu s nevyčerpaným zůstatkem VYŽADUJE vratku — ta vynuluje
  //    zůstatek, vytvoří EET storno a propojí ho s původní evidovanou tržbou.
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    const puvodniTrzba = await trzbaProZdroj('poukaz', poukaz.id);
    assert.ok(puvodniTrzba, '4a) prodej poukazu musí být zaevidovaný');

    const zustatekPred = Number(poukaz.zustatek);
    const zruseni = await adminJson(`/admin/poukazy/${poukaz.id}/stav`, {
      method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'vratka', zpusob_platby: 'hotove', duvod: 'TEST — klientka si přeje vrátit zbylou hodnotu' })
    });
    assert.equal(zruseni.status, 200, JSON.stringify(zruseni.data));
    assert.equal(zruseni.data.poukaz_zruseni.zpusob, 'vratka', '4b) musí se zapsat jako vratka');
    assert.equal(Number(zruseni.data.poukaz_zruseni.castka), zustatekPred, '4c) vrácená částka musí sedět se zůstatkem');

    const poPoukaz = (await dotaz('SELECT stav, zustatek FROM poukazy WHERE id=$1', [poukaz.id]))[0];
    assert.equal(poPoukaz.stav, 'zruseny', '4d) poukaz musí přejít do stavu zruseny');
    assert.equal(Number(poPoukaz.zustatek), 0, '4e) zůstatek musí být vynulovaný');

    const stornoTrzba = await trzbaProZdroj('poukaz_zruseni', zruseni.data.poukaz_zruseni.id);
    assert.ok(stornoTrzba, '4f) vratka musí vytvořit vlastní EET storno');
    assert.equal(Number(stornoTrzba.celk_trzba), -zustatekPred, '4g) storno musí mít zápornou částku rovnou vrácenému zůstatku');
    assert.equal(stornoTrzba.opravuje_trzbu_id, puvodniTrzba.id, '4h) storno musí propojit opravuje_trzbu_id na původní prodej poukazu');
    console.log('OK — 4) vratka zrušeného poukazu vynuluje zůstatek a propojí EET storno s prodejem');
  }

  // 5) Vratka bez důvodu je odmítnuta (u zneplatnění zůstává důvod nepovinný
  //    — kvůli zpětné kompatibili se staršími voláními {stav:'zruseny'} bez
  //    něj, viz komentář u endpointu — ale skutečná vratka peněz ho vyžaduje).
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    const zruseni = await adminJson(`/admin/poukazy/${poukaz.id}/stav`, { method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'vratka', zpusob_platby: 'hotove' }) });
    assert.equal(zruseni.status, 400, '5a) vratka bez důvodu musí být odmítnuta: ' + JSON.stringify(zruseni.data));
    console.log('OK — 5) vratka bez důvodu je odmítnuta');
  }

  // 6) Vratka bez zůstatku je odmítnuta — má se použít zneplatnění.
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    const uplatnit = await adminJson(`/admin/poukazy/${poukaz.id}/uplatnit`, { method: 'POST', body: JSON.stringify({ castka: Number(poukaz.zustatek) }) });
    assert.equal(uplatnit.status, 200, JSON.stringify(uplatnit.data));
    const zruseni = await adminJson(`/admin/poukazy/${poukaz.id}/stav`, {
      method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'vratka', zpusob_platby: 'hotove', duvod: 'TEST' })
    });
    assert.equal(zruseni.status, 400, '6a) vratka poukazu bez zůstatku musí být odmítnuta: ' + JSON.stringify(zruseni.data));
    console.log('OK — 6) vratka bez zůstatku je odmítnuta');
  }

  // 7) Zneplatnění poukazu se zůstatkem a potvrzenou platbou je odmítnuto —
  //    musí se zvolit vratka.
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    const zruseni = await adminJson(`/admin/poukazy/${poukaz.id}/stav`, {
      method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'zneplatneni', duvod: 'TEST' })
    });
    assert.equal(zruseni.status, 400, '7a) zneplatnění poukazu se zůstatkem a zaplacenou platbou musí být odmítnuto: ' + JSON.stringify(zruseni.data));
    console.log('OK — 7) zneplatnění se zůstatkem a potvrzenou platbou je odmítnuto');
  }

  // 8) Opakované zrušení už zrušeného poukazu je odmítnuto.
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    const prvni = await adminJson(`/admin/poukazy/${poukaz.id}/stav`, {
      method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'vratka', zpusob_platby: 'hotove', duvod: 'TEST' })
    });
    assert.equal(prvni.status, 200, JSON.stringify(prvni.data));
    const druhy = await adminJson(`/admin/poukazy/${poukaz.id}/stav`, {
      method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'zneplatneni', duvod: 'TEST — opakovaně' })
    });
    assert.equal(druhy.status, 400, '8a) opakované zrušení už zrušeného poukazu musí být odmítnuto: ' + JSON.stringify(druhy.data));
    console.log('OK — 8) opakované zrušení je odmítnuto');
  }

  // 9) Skutečný souběh dvou zrušení-s-vratkou téhož poukazu uspěje jen JEDNOU.
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    const [v1, v2] = await Promise.all([
      adminJson(`/admin/poukazy/${poukaz.id}/stav`, { method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'vratka', zpusob_platby: 'hotove', duvod: 'TEST — souběh A' }) }),
      adminJson(`/admin/poukazy/${poukaz.id}/stav`, { method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'vratka', zpusob_platby: 'hotove', duvod: 'TEST — souběh B' }) })
    ]);
    const uspesne = [v1, v2].filter(v => v.status === 200);
    assert.equal(uspesne.length, 1, '9a) ze dvou souběžných zrušení smí uspět jen JEDNO: ' + JSON.stringify([v1.status, v2.status]));
    const pocet = await dotaz('SELECT count(*)::int AS n FROM poukazy_zruseni WHERE poukaz_id=$1', [poukaz.id]);
    assert.equal(pocet[0].n, 1, '9b) i při souběhu smí vzniknout jen JEDEN řádek poukazy_zruseni');
    const poPoukaz = (await dotaz('SELECT zustatek FROM poukazy WHERE id=$1', [poukaz.id]))[0];
    assert.equal(Number(poPoukaz.zustatek), 0, '9c) zůstatek smí klesnout na 0 jen jednou (ne do záporu)');
    console.log('OK — 9) souběžné zrušení téhož poukazu uspěje jen jednou');
  }

  // 10) Vratka BEZ puvodni_platba_id dál respektuje souhrnný limit.
  {
    const r = await vytvorRezervaci(polozka.id, '10-bez-vazby');
    const cena = Number(r.cena);
    const platba = await adminJson(`/admin/rezervace/${r.id}/platba`, { method: 'PATCH', body: JSON.stringify({ castka: cena, zpusob_platby: 'hotove', kontaktni_platba: true }) });
    assert.equal(platba.status, 200, JSON.stringify(platba.data));
    const pid = (await dotaz('SELECT id FROM platby WHERE rezervace_id=$1 AND typ=$2 ORDER BY id DESC LIMIT 1', [r.id, 'platba']))[0].id;
    await trzbaProZdroj('platba', pid); // jen kvůli úklidu

    const prilis = await adminJson(`/admin/rezervace/${r.id}/platba`, { method: 'PATCH', body: JSON.stringify({ castka: cena + 1, zpusob_platby: 'hotove', typ: 'vratka' }) });
    assert.equal(prilis.status, 400, '10a) vratka bez vazby nad rámec uhrazeného musí být odmítnuta: ' + JSON.stringify(prilis.data));
    console.log('OK — 10) vratka bez puvodni_platba_id dál respektuje souhrnný limit');
  }

  // 11) Poukaz po SKUTEČNÉ vratce nejde reaktivovat, znovu potvrdit platbu,
  //     ani odeslat e-mailem.
  {
    const poukaz = await prodatHodnotovyPoukaz(typ.id);
    const zruseni = await adminJson(`/admin/poukazy/${poukaz.id}/stav`, {
      method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'vratka', zpusob_platby: 'hotove', duvod: 'TEST' })
    });
    assert.equal(zruseni.status, 200, JSON.stringify(zruseni.data));
    const poPoukaz = (await dotaz('SELECT stav_uhrady FROM poukazy WHERE id=$1', [poukaz.id]))[0];
    assert.equal(poPoukaz.stav_uhrady, 'vraceno', '11a) stav_uhrady musí přejít na "vraceno"');

    const reaktivace = await adminJson(`/admin/poukazy/${poukaz.id}/stav`, { method: 'PATCH', body: JSON.stringify({ stav: 'aktivni' }) });
    assert.equal(reaktivace.status, 400, '11b) reaktivace po vratce musí být odmítnuta: ' + JSON.stringify(reaktivace.data));

    const potvrzeni = await adminJson(`/admin/poukazy/${poukaz.id}/potvrdit-platbu`, { method: 'PATCH', body: JSON.stringify({ zpusob_platby: 'hotove' }) });
    assert.equal(potvrzeni.status, 400, '11c) znovupotvrzení platby po vratce musí být odmítnuto: ' + JSON.stringify(potvrzeni.data));

    const email = await adminJson(`/admin/poukazy/${poukaz.id}/poslat-email`, { method: 'POST', body: JSON.stringify({ pdfBase64: 'data:application/pdf;base64,AAAA' }) });
    assert.equal(email.status, 400, '11d) odeslání e-mailem po vratce musí být odmítnuto: ' + JSON.stringify(email.data));
    console.log('OK — 11) poukaz po skutečné vratce nejde reaktivovat ani znovu proplatit');
  }

  // 12) Vratka poukazu se slevou — vrácená částka omezená na skutečně
  //     uhrazenou částku (hodnota − sleva_kc), ne na nominální zůstatek.
  let slevaPoukazId;
  {
    const platnostDo = new Date(); platnostDo.setMonth(platnostDo.getMonth() + 12);
    const vlozeny = (await dotaz(
      `INSERT INTO poukazy (kod, hodnota, zustatek, platnost_do, zakoupeno_kde, kupujici_jmeno, stav, ucel, sleva_kc, stav_uhrady, zpusob_platby, zaplaceno_kdy, zaplaceno_zpetne)
       VALUES ($1,500,500,$2,'osobne','TEST-EETVRATKY-SLEVA (smazat)','aktivni','prodej',200,'zaplaceno','hotove',now(),false) RETURNING *`,
      ['ALESA-TEST-EETVRATKY-SLEVA-' + Date.now(), platnostDo.toISOString().slice(0, 10)]
    ))[0];
    uklidPoukazy.push(vlozeny.id);
    slevaPoukazId = vlozeny.id;

    const zruseni = await adminJson(`/admin/poukazy/${vlozeny.id}/stav`, {
      method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'vratka', zpusob_platby: 'hotove', duvod: 'TEST — se slevou' })
    });
    assert.equal(zruseni.status, 200, JSON.stringify(zruseni.data));
    assert.equal(Number(zruseni.data.poukaz_zruseni.castka), 300, '12a) vrácená částka musí být omezená na skutečně zaplacené (500 − 200 = 300), ne na zůstatek (500)');
    console.log('OK — 12) vratka poukazu se slevou respektuje skutečně uhrazenou částku, ne nominální zůstatek');
  }

  // 13) Poukaz bez jakékoli skutečně přijaté hotovosti (sleva_kc = hodnota)
  //     nejde vrátit vratkou vůbec, přestože zůstatek je nenulový.
  {
    const platnostDo = new Date(); platnostDo.setMonth(platnostDo.getMonth() + 12);
    const vlozeny = (await dotaz(
      `INSERT INTO poukazy (kod, hodnota, zustatek, platnost_do, zakoupeno_kde, kupujici_jmeno, stav, ucel, sleva_kc, stav_uhrady, zpusob_platby, zaplaceno_kdy, zaplaceno_zpetne)
       VALUES ($1,500,500,$2,'osobne','TEST-EETVRATKY-DARMO (smazat)','aktivni','prodej',500,'zaplaceno','hotove',now(),false) RETURNING *`,
      ['ALESA-TEST-EETVRATKY-DARMO-' + Date.now(), platnostDo.toISOString().slice(0, 10)]
    ))[0];
    uklidPoukazy.push(vlozeny.id);

    const zruseni = await adminJson(`/admin/poukazy/${vlozeny.id}/stav`, {
      method: 'PATCH', body: JSON.stringify({ stav: 'zruseny', zpusob: 'vratka', zpusob_platby: 'hotove', duvod: 'TEST — bez hotovosti' })
    });
    assert.equal(zruseni.status, 400, '13a) vratka bez jakékoli skutečně přijaté hotovosti musí být odmítnuta: ' + JSON.stringify(zruseni.data));
    console.log('OK — 13) poukaz bez skutečně přijaté hotovosti nejde vrátit vratkou');
  }

  // 14) Skutečná vratka zrušeného poukazu se musí objevit v kategorii D
  //     (vratky) účetnictví.
  {
    const dnes = new Date().toISOString().slice(0, 10);
    const ucet = await adminJson(`/admin/ucetnictvi?od=2020-01-01&do=${dnes}`, {});
    assert.equal(ucet.status, 200, JSON.stringify(ucet.data));
    const polozka14 = ucet.data.vratky.seznam.find(v => v.poukaz_id === slevaPoukazId);
    assert.ok(polozka14, '14a) vratka zrušeného poukazu (scénář 12) musí být vidět v kategorii D účetnictví');
    assert.equal(Number(polozka14.castka), -300, '14b) částka v účetnictví musí sedět se skutečně vrácenou (−300, ne nominální zůstatek)');
    console.log('OK — 14) vratka zrušeného poukazu se objevuje v účetnictví (kategorie D)');
  }

  console.log('\n✅ VŠECHNY TESTY EET ETAPY 3 (VRATKY A ZRUŠENÍ) PROŠLY');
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
    if (uklidTrzbaId.size) await bezpecne(`DELETE FROM evidovana_trzba_zdroje WHERE evidovana_trzba_id = ANY($1)`, [[...uklidTrzbaId]], 'zdroje (podle evidovane trzby)');
    for (const id of uklidTrzbaId) {
      await bezpecne(`UPDATE evidovana_trzba SET opravuje_trzbu_id = NULL WHERE opravuje_trzbu_id = $1`, [id], 'odpojeni opravuje_trzbu_id ' + id);
    }
    for (const id of uklidTrzbaId) {
      await bezpecne(`DELETE FROM evidovana_trzba WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM eet_odeslani WHERE evidovana_trzba_id = $1)`, [id], 'evidovana_trzba ' + id);
    }
    if (uklidPoukazy.length) {
      await bezpecne(`DELETE FROM poukazy_zruseni WHERE poukaz_id = ANY($1)`, [uklidPoukazy], 'poukazy_zruseni');
      await bezpecne(`DELETE FROM poukazy_historie WHERE poukaz_id = ANY($1)`, [uklidPoukazy], 'poukazy_historie');
      await bezpecne(`DELETE FROM poukazy WHERE id = ANY($1)`, [uklidPoukazy], 'poukazy');
    }
    for (const id of uklidRezervace) { await uklidRezervaciSFallbackem(adminFetch, id).catch(() => {}); }
    await c.end();
  }
})();
