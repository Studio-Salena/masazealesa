// Krok 3e — admin API pro EET (GET /api/admin/eet/stav, POST
// /api/admin/eet/aktivovat, POST /api/admin/eet/pozastavit). Tyhle tři
// endpointy jsou VÝSLOVNÁ, úzká výjimka z pravidla "eet_* klíče nelze měnit
// přes obecné administrační API" (server.js, jeEetKlic) — test ověřuje, že
// aktivace je fail-closed (odmítne bez EIČ i bez certifikátu na serveru) a
// že pozastavení je vždy bez podmínek dostupné (nouzová brzda).
//
// Spuštění:  ADMIN_HESLO=... DATABASE_URL=... node tests/eet-krok3e-admin-api.test.js
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { ziskatTestApiBase, ziskatTestDatabaseUrl } = require('./env-guard');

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

async function main() {
  const c = new Client({ connectionString: DB_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();

  const { rows: puvodni } = await c.query(
    `SELECT klic, hodnota FROM nastaveni WHERE klic IN ('eet_evidence_zapnuta','eet_odesilani_pozastaveno','eet_aktivovano_od','eet_eic_popl','eet_id_jednotky','eet_id_pokl')`
  );
  const puvodniM = {};
  puvodni.forEach(r => { puvodniM[r.klic] = r.hodnota; });

  async function nastav(klic, hodnota) {
    if (hodnota === undefined || hodnota === null) {
      await c.query('DELETE FROM nastaveni WHERE klic = $1', [klic]);
    } else {
      await c.query(`INSERT INTO nastaveni (klic, hodnota) VALUES ($1,$2) ON CONFLICT (klic) DO UPDATE SET hodnota = $2`, [klic, hodnota]);
    }
  }

  console.log('--- Krok 3e: admin API pro EET ---');

  try {
    // 1) GET /api/admin/eet/stav — základní tvar odpovědi.
    {
      await nastav('eet_eic_popl', 'CZ99999999');
      const res = await adminFetch('/admin/eet/stav');
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.eicPopl, 'CZ99999999');
      assert.equal(typeof data.zapnuta, 'boolean');
      assert.equal(typeof data.pozastaveno, 'boolean');
      assert.equal(typeof data.certifikatNaServeru, 'boolean');
      assert.ok(data.trzby && typeof data.trzby.ceka === 'number');
      console.log('OK — 1) GET /admin/eet/stav vrací očekávaný tvar');
    }

    // 2) Aktivace bez EIČ → 400, přepínače se NESMÍ změnit.
    {
      await nastav('eet_eic_popl', '');
      await nastav('eet_evidence_zapnuta', 'false');
      await nastav('eet_odesilani_pozastaveno', 'true');
      const res = await adminFetch('/admin/eet/aktivovat', { method: 'POST' });
      assert.equal(res.status, 400);
      const data = await res.json();
      assert.ok(/EIČ/i.test(data.chyba), 'chybová hláška musí zmínit chybějící EIČ');
      const { rows: [ev] } = await c.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_evidence_zapnuta'`);
      assert.equal(ev.hodnota, 'false', 'odmítnutá aktivace nesmí změnit eet_evidence_zapnuta');
      console.log('OK — 2) aktivace bez EIČ poplatníka je odmítnuta (400), přepínače nezměněny');
    }

    // 2b) EIČ je v pořádku, ale chybí číslo provozovny/označení pokladny → 400.
    {
      await nastav('eet_eic_popl', 'CZ99999999');
      await nastav('eet_id_jednotky', '');
      await nastav('eet_id_pokl', '');
      const res = await adminFetch('/admin/eet/aktivovat', { method: 'POST' });
      assert.equal(res.status, 400);
      const data = await res.json();
      assert.ok(/provozovny/i.test(data.chyba), 'chybová hláška musí zmínit chybějící číslo provozovny');
      console.log('OK — 2b) aktivace bez čísla provozovny/pokladny je odmítnuta (400)');
    }

    // 2c) POST /admin/eet/zakladni-udaje — validace formátu.
    {
      let res = await adminFetch('/admin/eet/zakladni-udaje', { method: 'POST', body: JSON.stringify({ idJednotky: '0123', idPokl: 'RECEPCE' }) });
      assert.equal(res.status, 400, 'číslo provozovny začínající nulou musí být odmítnuto');
      res = await adminFetch('/admin/eet/zakladni-udaje', { method: 'POST', body: JSON.stringify({ idJednotky: '123', idPokl: '' }) });
      assert.equal(res.status, 400, 'prázdné označení pokladny musí být odmítnuto');
      res = await adminFetch('/admin/eet/zakladni-udaje', { method: 'POST', body: JSON.stringify({ idJednotky: '123', idPokl: 'RECEPCE' }) });
      assert.equal(res.status, 200);
      const { rows: [ij] } = await c.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_id_jednotky'`);
      const { rows: [ip] } = await c.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_id_pokl'`);
      assert.equal(ij.hodnota, '123');
      assert.equal(ip.hodnota, 'RECEPCE');
      console.log('OK — 2c) POST /admin/eet/zakladni-udaje validuje formát a platnou hodnotu uloží');
    }

    // 3) Aktivace s EIČ i provozovnou/pokladnou, ale BEZ certifikátu na
    //    serveru (TEST prostředí nikdy nemá EET_CERT_PEM/EET_KEY_PEM
    //    nastavené) → stále 400.
    {
      const res = await adminFetch('/admin/eet/aktivovat', { method: 'POST' });
      assert.equal(res.status, 400);
      const data = await res.json();
      assert.ok(/certifik/i.test(data.chyba), 'chybová hláška musí zmínit chybějící certifikát');
      const { rows: [ev] } = await c.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_evidence_zapnuta'`);
      assert.equal(ev.hodnota, 'false', 'odmítnutá aktivace nesmí změnit eet_evidence_zapnuta ani s EIČ, bez certifikátu');
      console.log('OK — 3) aktivace s EIČ, ale bez certifikátu na serveru, je stále odmítnuta (400)');
    }

    // 4) Pozastavení je vždy dostupné bez podmínek (nouzová brzda).
    {
      await nastav('eet_odesilani_pozastaveno', 'false');
      const res = await adminFetch('/admin/eet/pozastavit', { method: 'POST' });
      assert.equal(res.status, 200);
      const { rows: [poz] } = await c.query(`SELECT hodnota FROM nastaveni WHERE klic = 'eet_odesilani_pozastaveno'`);
      assert.equal(poz.hodnota, 'true', 'pozastavení musí nastavit eet_odesilani_pozastaveno na true');
      console.log('OK — 4) pozastavení odesílání je vždy dostupné a nastaví eet_odesilani_pozastaveno=true');
    }

    // 5) Generický endpoint pro nastavení dál odmítá "eet_*" klíče (ochrana
    //    zůstává nedotčená, nový úzký endpoint ji nijak neobchází).
    {
      const res = await adminFetch('/admin/nastaveni/eet_evidence_zapnuta', { method: 'PUT', body: JSON.stringify({ hodnota: 'true' }) });
      assert.equal(res.status, 403);
      console.log('OK — 5) obecný /admin/nastaveni/:klic dál odmítá "eet_*" klíče (nový endpoint tuhle ochranu neobchází)');
    }

    console.log('\n✅ VŠECHNY TESTY ADMIN API PRO EET PROŠLY');
  } finally {
    await nastav('eet_eic_popl', puvodniM.eet_eic_popl);
    await nastav('eet_evidence_zapnuta', puvodniM.eet_evidence_zapnuta ?? 'false');
    await nastav('eet_odesilani_pozastaveno', puvodniM.eet_odesilani_pozastaveno ?? 'true');
    await nastav('eet_aktivovano_od', puvodniM.eet_aktivovano_od);
    await nastav('eet_id_jednotky', puvodniM.eet_id_jednotky);
    await nastav('eet_id_pokl', puvodniM.eet_id_pokl);
    await c.end();
  }
}

main().catch((e) => { console.error('❌ CHYBA TESTU:', e); process.exitCode = 1; });
