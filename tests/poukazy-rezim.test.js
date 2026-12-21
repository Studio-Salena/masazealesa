// Test: prodej dárkových poukazů — ruční režim bezny/elektronicky/pozastaveno
// (viz ziskatEfektivniPoukazyRezim v server.js). Žádné automatické/časované
// přepínání — jen ruční volba admina, výchozí 'bezny'.
//
// Ověřuje: validaci ručního přepnutí (jen povolené hodnoty), výchozí 'bezny'
// bez uloženého nastavení, vynucení režimu na POST /api/poukazy/zadost
// (blokace v 'pozastaveno', vynucené e-mailové doručení a zahozený termín
// vyzvednutí v 'elektronicky', odmítnutí platby "při převzetí"), dokončení
// starší žádosti i během pozastavení prodeje a blokaci odeslání PDF u
// nezaplaceného prodaného poukazu (darovaný poukaz bez omezení).
//
// Běží VÝHRADNĚ proti izolovanému testovacímu prostředí (env-guard.js).
// Spuštění:  ADMIN_HESLO=... TEST_API_BASE=http://localhost:3001/api node tests/poukazy-rezim.test.js

const assert = require('node:assert/strict');
const { ziskatTestApiBase } = require('./env-guard');
const API = ziskatTestApiBase();
const HESLO = process.env.ADMIN_HESLO;
if (!HESLO) { console.error('Chybí ADMIN_HESLO v prostředí — test se přeskakuje.'); process.exit(0); }

function adminFetch(cesta, options = {}) {
  return fetch(API + cesta, { ...options, headers: { 'Content-Type': 'application/json', 'x-admin-heslo': HESLO, ...(options.headers || {}) } });
}
async function adminJson(cesta, options) { const r = await adminFetch(cesta, options); return { status: r.status, data: await r.json() }; }
async function verejne(cesta, telo) {
  const r = await fetch(API + cesta, telo === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(telo) });
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data };
}

const vysledky = [];
function ok(popis) { vysledky.push(popis); console.log('PASS — ' + popis); }

let puvodniRadek = null; // celý řádek nastaveni (nebo undefined, pokud neexistoval)
let zmeneno = false;
const uklidPoukazy = [];
const uklidZadosti = [];

async function nastavRezim(hodnota) {
  const r = await adminJson('/admin/nastaveni/poukazy_rezim', { method: 'PUT', body: JSON.stringify({ hodnota }) });
  assert.equal(r.status, 200, 'nastavení poukazy_rezim selhalo: ' + JSON.stringify(r.data));
  zmeneno = true;
}

async function main() {
  console.log('=== Prodej dárkových poukazů — režim ===');

  const nastaveniPred = await adminFetch('/admin/nastaveni').then(r => r.json());
  puvodniRadek = nastaveniPred.find(n => n.klic === 'poukazy_rezim');

  // R1 — validace ručního přepnutí (jen povolené hodnoty), žádné 'auto'
  {
    const spatne = await adminJson('/admin/nastaveni/poukazy_rezim', { method: 'PUT', body: JSON.stringify({ hodnota: 'auto' }) });
    assert.equal(spatne.status, 400, JSON.stringify(spatne.data));
    for (const h of ['bezny', 'elektronicky', 'pozastaveno']) {
      await nastavRezim(h);
      const d = await adminJson('/admin/poukazy/rezim');
      assert.equal(d.data.rezim, h);
      const verej = await verejne('/poukazy/rezim');
      assert.equal(verej.data.rezim, h);
    }
    ok("R1) PUT poukazy_rezim odmítne 'auto'/neplatnou hodnotu; platné hodnoty se projeví v admin i veřejném stavu");
  }

  // R2 — bez uloženého nastavení je výchozí režim 'bezny'
  {
    await adminFetch('/admin/nastaveni/poukazy_rezim', { method: 'DELETE' });
    const d = await adminJson('/admin/poukazy/rezim');
    assert.equal(d.data.rezim, 'bezny');
    const verej = await verejne('/poukazy/rezim');
    assert.equal(verej.data.rezim, 'bezny');
    ok("R2) bez uloženého nastavení je výchozí režim 'bezny'");
  }

  // R3 — 'pozastaveno': nové žádosti se nepřijímají
  {
    await nastavRezim('pozastaveno');
    const z = await verejne('/poukazy/zadost', { hodnota: 500, kupujici_jmeno: 'TEST-REZIM (smazat)', kupujici_email: 'test-rezim@example.invalid', kupujici_telefon: '602100200', zpusob_platby: 'qr' });
    assert.equal(z.status, 400, JSON.stringify(z.data));
    assert.match(z.data.chyba, /pozastaven/);
    ok("R3) v režimu 'pozastaveno' POST /poukazy/zadost vrací 400");
  }

  // R4 — 'elektronicky': vynucené e-mailové doručení, zahozený termín, odmítnutá platba "při převzetí"
  {
    await nastavRezim('elektronicky');
    const prevzeti = await verejne('/poukazy/zadost', { hodnota: 500, kupujici_jmeno: 'TEST-REZIM (smazat)', kupujici_email: 'test-rezim@example.invalid', kupujici_telefon: '602100200', zpusob_platby: 'pri_prevzeti', zpusob_doruceni: 'osobne' });
    assert.equal(prevzeti.status, 400, JSON.stringify(prevzeti.data));

    const z = await verejne('/poukazy/zadost', {
      hodnota: 500, kupujici_jmeno: 'TEST-REZIM (smazat)', kupujici_email: 'test-rezim@example.invalid', kupujici_telefon: '602100200',
      zpusob_platby: 'qr', zpusob_doruceni: 'osobne', vyzvednuti_termin: new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10)
    });
    assert.equal(z.status, 200, JSON.stringify(z.data));
    uklidZadosti.push(z.data.zadost.id);
    assert.equal(z.data.zadost.zpusob_doruceni, 'email', "i když klient pošle 'osobne', v elektronickém režimu se vynutí 'email'");
    assert.equal(z.data.zadost.vyzvednuti_termin, null, 'termín vyzvednutí se v elektronickém režimu ignoruje');
    ok("R4) v režimu 'elektronicky': platba 'při převzetí' odmítnuta, doručení vynuceno na 'email', termín vyzvednutí zahozen");
  }

  // R5 — starší žádost (vzniklá ještě v běžném režimu) lze dokončit i během pozastavení
  {
    await nastavRezim('bezny');
    const z = await verejne('/poukazy/zadost', { hodnota: 500, kupujici_jmeno: 'TEST-REZIM (smazat)', kupujici_email: 'test-rezim@example.invalid', kupujici_telefon: '602100300', zpusob_platby: 'pri_prevzeti' });
    assert.equal(z.status, 200, JSON.stringify(z.data));
    await nastavRezim('pozastaveno');
    const s = await adminJson('/admin/poukazy/zadosti/' + z.data.zadost.id + '/stav', { method: 'PATCH', body: JSON.stringify({ stav: 'vyrizena' }) });
    assert.equal(s.status, 200, JSON.stringify(s.data));
    uklidPoukazy.push(s.data.poukaz.id);
    ok("R5) žádost vzniklá v běžném režimu jde dokončit (schválit) i v režimu 'pozastaveno'");
  }

  // R6 — blokace odeslání PDF u nezaplaceného prodaného poukazu; darovaný poukaz bez omezení
  {
    await nastavRezim('bezny');
    const typy = await fetch(API + '/poukazy/typy').then(r => r.json());
    assert.ok(typy.length, 'potřebuji aspoň jednu variantu poukazu pro test');
    const typId = typy[0].id;

    const nezaplaceny = await adminJson('/admin/poukazy', {
      method: 'POST', body: JSON.stringify({ poukaz_typ_id: typId, kupujici_jmeno: 'TEST-REZIM (smazat)', kupujici_email: 'test-rezim@example.invalid', kupujici_telefon: '602100400', ucel: 'prodej', zaplaceno: false })
    });
    assert.equal(nezaplaceny.status, 200, JSON.stringify(nezaplaceny.data));
    uklidPoukazy.push(nezaplaceny.data.poukaz.id);
    const pokusNezaplaceny = await adminJson('/admin/poukazy/' + nezaplaceny.data.poukaz.id + '/poslat-email', { method: 'POST', body: JSON.stringify({ pdfBase64: 'JVBERi0=' }) });
    assert.equal(pokusNezaplaceny.status, 400, JSON.stringify(pokusNezaplaceny.data));
    assert.match(pokusNezaplaceny.data.chyba, /nebyl zaplacen/);

    const darovany = await adminJson('/admin/poukazy', {
      method: 'POST', body: JSON.stringify({ poukaz_typ_id: typId, kupujici_jmeno: 'TEST-REZIM (smazat)', kupujici_email: 'test-rezim@example.invalid', kupujici_telefon: '602100500', ucel: 'dar' })
    });
    assert.equal(darovany.status, 200, JSON.stringify(darovany.data));
    uklidPoukazy.push(darovany.data.poukaz.id);
    const pokusDarovany = await adminJson('/admin/poukazy/' + darovany.data.poukaz.id + '/poslat-email', { method: 'POST', body: JSON.stringify({ pdfBase64: 'JVBERi0=' }) });
    // Darovaný poukaz NESMÍ dostat tu samou "nezaplaceno" chybu jako výš — v
    // testovacím prostředí bez RESEND_API_KEY odeslání samo skutečně neuspěje
    // (502), což je tu v pořádku, testujeme jen platební blokaci, ne odeslání.
    assert.notEqual(pokusDarovany.status, 400, JSON.stringify(pokusDarovany.data));

    ok('R6) nezaplacený prodaný poukaz → 400 (musí se nejdřív zaplatit); darovaný poukaz bez omezení');
  }
}

main()
  .then(() => { console.log('\n✅ VŠECHNY TESTY REŽIMU PRODEJE POUKAZŮ PROŠLY (' + vysledky.length + ' scénářů)'); })
  .catch(e => { console.error('CHYBA:', e); process.exitCode = 1; })
  .finally(async () => {
    console.log('\n--- úklid ---');
    for (const id of uklidZadosti) await adminFetch('/admin/poukazy/zadosti/' + id, { method: 'DELETE' }).catch(() => {});
    for (const id of uklidPoukazy) await adminFetch('/admin/poukazy/' + id, { method: 'DELETE' }).catch(() => {});
    // Nastavení vrátit přesně do stavu před testem — řádek buď obnovit (PUT),
    // nebo smazat, pokud předtím vůbec neexistoval (stejný princip jako
    // tests/pripominky.test.js).
    if (zmeneno) {
      if (puvodniRadek) {
        await adminFetch('/admin/nastaveni/poukazy_rezim', { method: 'PUT', body: JSON.stringify({ hodnota: puvodniRadek.hodnota }) }).catch(() => {});
      } else {
        await adminFetch('/admin/nastaveni/poukazy_rezim', { method: 'DELETE' }).catch(() => {});
      }
    }
    console.log(`(uklizeno: ${uklidZadosti.length} testovacích žádostí, ${uklidPoukazy.length} testovacích poukazů, nastavení poukazy_rezim vráceno)`);
  });
