// Test: sjednocení oslovení e-mailových šablon rezervací na neutrální
// "Dobrý den," (bez {{jmeno}}/pohlaví) — viz VYCHOZI_SABLONY v server.js a
// migrace_sablony_neutralni_oslovovani.sql.
//
// Ověřuje: všech 6 výchozích šablon (bez úpravy v DB) používá neutrální
// pozdrav; migrace na DB-uložené (adminem upravené) šabloně nahradí jen
// pozdrav a zachová zbytek vlastní úpravy; migrace je idempotentní (druhé
// spuštění je no-op); šablona bez starého vzoru zůstává beze změny.
//
// Běží VÝHRADNĚ proti izolovanému testovacímu prostředí (env-guard.js).
// Spuštění:  ADMIN_HESLO=... TEST_API_BASE=http://localhost:3001/api DATABASE_URL=... node tests/sablony-neutralni-oslovovani.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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

function nacistMigraci() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrace_sablony_neutralni_oslovovani.sql'), 'utf8');
  // \echo je psql meta-příkaz, přes "pg" ho musíme před spuštěním odstranit
  // (stejný princip jako u ostatních migrací v projektu, spouštěných přímo z testu).
  return sql.split('\n').filter(radek => !radek.trim().startsWith('\\echo')).join('\n');
}

const vysledky = [];
function ok(popis) { vysledky.push(popis); console.log('PASS — ' + popis); }

let db;

async function main() {
  console.log('=== Neutrální oslovení e-mailových šablon rezervací ===');
  db = new Client({ connectionString: DB_URL, ssl: { rejectUnauthorized: false } });
  await db.connect();

  // S1 — všech 6 výchozích šablon (bez vlastní úpravy v DB) má neutrální pozdrav
  {
    await db.query("DELETE FROM email_sablony WHERE klic IN ('prijata','potvrzovaci','pripomenka','recenze','zmena','zruseni')");
    const vse = await adminJson('/admin/email-sablony');
    assert.equal(vse.status, 200, JSON.stringify(vse.data));
    assert.equal(vse.data.length, 6);
    for (const s of vse.data) {
      assert.match(s.telo, /<h2>Dobrý den,<\/h2>/, 'šablona ' + s.klic + ' musí mít neutrální pozdrav');
      assert.doesNotMatch(s.telo, /\{\{jmeno\}\}/, 'šablona ' + s.klic + ' nesmí odkazovat na {{jmeno}} v pozdravu');
    }
    ok('S1) všech 6 výchozích šablon používá "Dobrý den," bez {{jmeno}}');
  }

  // S2 — migrace nahradí pozdrav v DB-uložené šabloně se starým vzorem a zachová zbytek úpravy
  {
    const vlastniTelo = '<h2>Dobrý den, {{jmeno}},</h2>\n<p>VLASTNÍ TEXT ADMINA — nemazat (test).</p>';
    await db.query(
      `INSERT INTO email_sablony (klic, predmet, telo, upraveno) VALUES ('prijata', 'Test předmět', $1, now())
       ON CONFLICT (klic) DO UPDATE SET predmet = $2, telo = $1, upraveno = now()`,
      [vlastniTelo, 'Test předmět']
    );
    await db.query(nacistMigraci());
    const po = await adminJson('/admin/email-sablony');
    const prijata = po.data.find(s => s.klic === 'prijata');
    assert.equal(prijata.telo, '<h2>Dobrý den,</h2>\n<p>VLASTNÍ TEXT ADMINA — nemazat (test).</p>');
    ok('S2) migrace nahradí jen pozdrav v upravené šabloně a zachová vlastní text');
  }

  // S3 — migrace je idempotentní (druhé spuštění beze změny/chyby)
  {
    await db.query(nacistMigraci());
    const po = await adminJson('/admin/email-sablony');
    const prijata = po.data.find(s => s.klic === 'prijata');
    assert.equal(prijata.telo, '<h2>Dobrý den,</h2>\n<p>VLASTNÍ TEXT ADMINA — nemazat (test).</p>');
    const { rows } = await db.query("SELECT count(*)::int AS pocet FROM email_sablony WHERE telo LIKE '%Dobrý den, {{jmeno}},%'");
    assert.equal(rows[0].pocet, 0);
    ok('S3) opakované spuštění migrace je no-op');
  }

  // S4 — šablona bez starého vzoru (jiná vlastní úprava) zůstává migrací nedotčená
  {
    const jinaUprava = '<h2>Ahoj,</h2>\n<p>Zcela jiný pozdrav — nemazat (test).</p>';
    await db.query(
      `INSERT INTO email_sablony (klic, predmet, telo, upraveno) VALUES ('potvrzovaci', 'Test předmět 2', $1, now())
       ON CONFLICT (klic) DO UPDATE SET predmet = $2, telo = $1, upraveno = now()`,
      [jinaUprava, 'Test předmět 2']
    );
    await db.query(nacistMigraci());
    const po = await adminJson('/admin/email-sablony');
    const potvrzovaci = po.data.find(s => s.klic === 'potvrzovaci');
    assert.equal(potvrzovaci.telo, jinaUprava, 'migrace nesmí měnit šablonu bez starého vzoru pozdravu');
    ok('S4) šablona s vlastním, jinak znějícím pozdravem zůstává migrací nedotčená');
  }
}

main()
  .then(() => { console.log('\n✅ VŠECHNY TESTY NEUTRÁLNÍHO OSLOVENÍ ŠABLON PROŠLY (' + vysledky.length + ' scénářů)'); })
  .catch(e => { console.error('CHYBA:', e); process.exitCode = 1; })
  .finally(async () => {
    console.log('\n--- úklid ---');
    await db.query("DELETE FROM email_sablony WHERE klic IN ('prijata','potvrzovaci')").catch(() => {});
    if (db) await db.end().catch(() => {});
    console.log('(uklizeno: testovací úpravy šablon prijata/potvrzovaci)');
  });
