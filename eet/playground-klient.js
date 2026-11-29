// HTTP klient pro odeslání podepsané SOAP zprávy — Krok 3c, rozšířeno
// Krokem 3e o skutečné produkční odeslání.
//
// VYŘEŠENÍ ROZPORU z předchozí verze tohoto modulu: dřív existovala JEDNA
// "produkčně vypadající" funkce (odeslatNaPlayground, adresa napevno, ale
// NIKDY netestovaná) a JEDNA testovací funkce (jen localhost, nikdy
// nemůže otestovat nic blízkého reálné cestě). To je logická mezera — kód,
// co by se jednou opravdu použil, zůstával bez jakéhokoli ověření.
//
// Řešení: TŘI VÝSLOVNĚ POJMENOVANÉ REŽIMY přes jednu funkci
// `odeslatZpravu(xml, { rezim, ... })`:
//   - REZIM.LOCAL_MOCK          — jen 127.0.0.1, pro ofline testy (bod 9)
//   - REZIM.OFFICIAL_PLAYGROUND — JEN přesná oficiální adresa Playgroundu,
//     s TLS ověřením, bez přesměrování, adresu nejde zvenčí přepsat
//   - REZIM.OFFICIAL_PRODUCTION — JEN přesná produkční adresa Finanční
//     správy, stejná TLS přísnost jako Playground, adresu nejde zvenčí
//     přepsat, A NAVÍC vyžaduje `potvrzenoOdeslaniNaProdukci: true` (ne
//     jen samotný rezim) — jedna další, nezávislá pojistka proti tomu, aby
//     se produkce zavolala jen omylem/copy-paste chybou z testovacího kódu.
// Žádná veřejná funkce tohoto modulu nebere cílovou adresu jako parametr
// volný k libovolnému nastavení — adresa je u všech tří režimů pevně daná
// uvnitř modulu.
const https = require('node:https');
const { PODKLADY, SOAP_ACTION } = require('./specifikace');

const REZIM = Object.freeze({ LOCAL_MOCK: 'LOCAL_MOCK', OFFICIAL_PLAYGROUND: 'OFFICIAL_PLAYGROUND', OFFICIAL_PRODUCTION: 'OFFICIAL_PRODUCTION' });

// Přesná, oficiálně zdokumentovaná adresa (eet_specifikace/MANIFEST.md,
// EET_pristupove_provozni_informace_playground_1_2.pdf, kap. 2.1).
const ADRESA_PLAYGROUND = PODKLADY.playground.url;
// Přesná produkční adresa (EET_pristupove_provozni_informace_produkce_v1_2.pdf,
// kap. 2.1, staženo a ověřeno 19.11.2026). Od Kroku 3e ji SMÍ použít výhradně
// _odeslatOficialniProdukci níž (stejně pevně zadrátovaná jako adresa
// Playgroundu) — žádná jiná cesta v tomto modulu k ní nemá přístup.
const ADRESA_PRODUKCE = 'https://trzbyeet.gov.cz/eet/services/EETServiceSOAP/v4';

if (ADRESA_PLAYGROUND === ADRESA_PRODUKCE) {
  // Nemůže nastat (jsou to různé řetězce), ale kdyby někdy někdo omylem
  // sjednotil konstanty při refaktoringu, tenhle modul se radši vůbec
  // nenačte, než aby tiše dovolil odeslání na produkci pod jménem "Playground".
  throw new Error('KRITICKÁ CHYBA KONFIGURACE: ADRESA_PLAYGROUND a ADRESA_PRODUKCE se nesmí shodovat.');
}

class EetSitovaChyba extends Error {}
class EetTimeout extends EetSitovaChyba {
  constructor() { super('Žádná odpověď do stanoveného limitu (mezní doba odezvy) — výsledek odeslání je NEJISTÝ, ne chyba.'); }
}
class EetZakazanaAdresa extends Error {}

// "povolenaAdresa" je JEDINÁ adresa na doméně Finanční správy, kterou tahle
// konkrétní volající funkce směla zacílit (ADRESA_PLAYGROUND pro Playground,
// ADRESA_PRODUKCE pro produkci, null pro LOCAL_MOCK — tj. žádná adresa na FS
// doméně není pro mock nikdy v pořádku, i kdyby náhodou sama sobě odpovídala).
function overitNeniZakazanaAdresa(urlText, povolenaAdresa) {
  let parsed;
  try {
    parsed = new URL(urlText);
  } catch {
    throw new EetZakazanaAdresa(`Neplatná URL: ${urlText}`);
  }
  if (/(^|\.)trzbyeet\.gov\.cz$/i.test(parsed.hostname) && urlText !== povolenaAdresa) {
    // Cokoli na doméně Finanční správy, co NENÍ přesně ta jedna adresa
    // povolená PRO TENTO KONKRÉTNÍ REŽIM — zakázáno (včetně záměny
    // Playground<->produkce i jakékoli jiné subdomény).
    throw new EetZakazanaAdresa(`Adresa na doméně Finanční správy, která není přesná povolená adresa pro tento režim: ${urlText}`);
  }
}

// ── Sdílená implementace pro OBA "oficiální" režimy (Playground i produkce) ──
// Adresa je u volajících níž pevně daná konstantou, NIKDY parametrem zvenčí.
// Používá přímo "https" modul (ne fetch/undici), aby šlo explicitně (ne jen
// spoléháním na výchozí chování knihovny):
//   - vynutit ověření TLS certifikátu serveru (rejectUnauthorized: true)
//   - NIKDY nenásledovat přesměrování — klientský kód přesměrování vůbec
//     neumí zpracovat, 3xx odpověď je vždy vyhodnocena jako neočekávaná chyba
function _odeslatHttps(cil, signedSoapXml, { timeoutMs, popisAdresy }) {
  if (cil.protocol !== 'https:') {
    // Nedosažitelné (obě konstanty jsou pevně https), ale explicitní pojistka.
    throw new EetZakazanaAdresa(`${popisAdresy} musí být vždy adresován přes HTTPS.`);
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    // Nejčastější způsob, jak se v Node.js omylem vypne ověřování TLS
    // certifikátů (globální proměnná prostředí). Kdyby byla nastavená,
    // odmítáme pokračovat, místo abychom tiše poslali zprávu bez ověřeného
    // spojení.
    throw new EetZakazanaAdresa(
      `NODE_TLS_REJECT_UNAUTHORIZED=0 je nastaveno v prostředí — to by vypnulo ověřování TLS certifikátu ${popisAdresy}. Odmítnuto.`
    );
  }

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: cil.hostname,
        port: cil.port || 443,
        path: cil.pathname + cil.search,
        method: 'POST',
        // Explicitní (ne jen výchozí) vynucení ověření TLS certifikátu serveru
        // proti důvěryhodným kořenovým autoritám — přesně dle specifikace,
        // kap. 5.1: "Pokladní zařízení musí... povinně kontrolovat platnost
        // TLS certifikátu serveru".
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          'SOAPAction': SOAP_ACTION,
          'Content-Length': Buffer.byteLength(signedSoapXml)
        },
        timeout: timeoutMs
      },
      (res) => {
        // ŽÁDNÉ sledování přesměrování — 3xx je vždy jen vrácen jako
        // neočekávaný stav, nikdy automaticky nenásledován.
        const kusy = [];
        res.on('data', (k) => kusy.push(k));
        res.on('end', () => {
          resolve({ httpStatus: res.statusCode, telo: Buffer.concat(kusy).toString('utf8') });
        });
        res.on('error', (e) => reject(new EetSitovaChyba(`Chyba při čtení odpovědi: ${e.message}`)));
      }
    );
    req.on('timeout', () => { req.destroy(new EetTimeout()); });
    req.on('error', (e) => {
      if (e instanceof EetTimeout) return reject(e);
      reject(new EetSitovaChyba(`Síťová chyba při odesílání na ${popisAdresy}: ${e.message}`));
    });
    req.end(signedSoapXml);
  });
}

// ── REZIM.OFFICIAL_PLAYGROUND ───────────────────────────────────────────
// Jediná cesta k reálnému Playgroundu. Adresa NENÍ parametr — je rozebraná
// z konstanty ADRESA_PLAYGROUND přímo tady, takže volající nemá ŽÁDNOU
// možnost ji ovlivnit.
async function _odeslatOficialniPlayground(signedSoapXml, { timeoutMs = 15000 } = {}) {
  overitNeniZakazanaAdresa(ADRESA_PLAYGROUND, ADRESA_PLAYGROUND);
  const cil = new URL(ADRESA_PLAYGROUND);
  return _odeslatHttps(cil, signedSoapXml, { timeoutMs, popisAdresy: 'Playground' });
}

// ── REZIM.OFFICIAL_PRODUCTION (Krok 3e) ─────────────────────────────────
// Jediná cesta ke SKUTEČNÉ produkci Finanční správy. Adresa NENÍ parametr
// — je rozebraná z konstanty ADRESA_PRODUKCE přímo tady, takže volající
// nemá ŽÁDNOU možnost ji ovlivnit. Navíc (na rozdíl od Playgroundu)
// vyžaduje, aby volající poslal `potvrzenoOdeslaniNaProdukci: true` —
// samotná hodnota `rezim: REZIM.OFFICIAL_PRODUCTION` NESTAČÍ. Důvod: tohle
// je JEDINÉ místo v celém projektu, které umí odeslat skutečnou daňovou
// evidenci — další, nezávislá pojistka proti omylu/copy-paste z testu.
async function _odeslatOficialniProdukci(signedSoapXml, { timeoutMs = 15000, potvrzenoOdeslaniNaProdukci } = {}) {
  if (potvrzenoOdeslaniNaProdukci !== true) {
    throw new Error(
      'REZIM.OFFICIAL_PRODUCTION vyžaduje explicitně "potvrzenoOdeslaniNaProdukci: true" — samotný rezim nestačí ' +
      '(záměrná druhá, nezávislá pojistka proti omylem odeslané zprávě na skutečnou produkci).'
    );
  }
  overitNeniZakazanaAdresa(ADRESA_PRODUKCE, ADRESA_PRODUKCE);
  const cil = new URL(ADRESA_PRODUKCE);
  return _odeslatHttps(cil, signedSoapXml, { timeoutMs, popisAdresy: 'produkce Finanční správy' });
}

// ── REZIM.LOCAL_MOCK ─────────────────────────────────────────────────────
// Pro ofline testy (Krok 3c, bod 9). "mockUrl" MUSÍ být na
// localhost/127.0.0.1/::1 — cokoli jiného (včetně Playgroundu samotného a
// produkce) je zakázáno. Používá obyčejný fetch — nejde o cestu, která by
// kdy komunikovala s Finanční správou, takže nepotřebuje stejnou úroveň
// explicitní TLS kontroly jako OFFICIAL_PLAYGROUND (mock běží přes HTTP, ne
// HTTPS, protože je to jen loopback test server).
async function _odeslatLokalniMock(signedSoapXml, mockUrl, { timeoutMs = 15000 } = {}) {
  let parsed;
  try {
    parsed = new URL(mockUrl);
  } catch {
    throw new EetZakazanaAdresa(`Neplatná URL pro mock server: ${mockUrl}`);
  }
  const povoleneHostname = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  if (!povoleneHostname.has(parsed.hostname)) {
    throw new EetZakazanaAdresa(
      `Režim LOCAL_MOCK smí cílit JEN na localhost/127.0.0.1/::1 — dostal "${parsed.hostname}". ` +
      `Pro Playground použijte rezim: REZIM.OFFICIAL_PLAYGROUND.`
    );
  }
  overitNeniZakazanaAdresa(mockUrl, null);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const odpoved = await fetch(mockUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8', 'SOAPAction': SOAP_ACTION },
      body: signedSoapXml,
      signal: controller.signal
    });
    const telo = await odpoved.text();
    return { httpStatus: odpoved.status, telo };
  } catch (e) {
    if (e.name === 'AbortError') throw new EetTimeout();
    throw new EetSitovaChyba(`Síťová chyba při odesílání na mock: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
}

// Jediný veřejný vstupní bod. "rezim" je POVINNÝ a musí být jedna z hodnot
// REZIM — žádná výchozí hodnota, aby nikdy nedošlo k nechtěnému odeslání na
// Playground jen proto, že se zapomněl parametr.
async function odeslatZpravu(signedSoapXml, { rezim, mockUrl, timeoutMs = 15000, potvrzenoOdeslaniNaProdukci } = {}) {
  if (rezim === REZIM.OFFICIAL_PLAYGROUND) {
    return _odeslatOficialniPlayground(signedSoapXml, { timeoutMs });
  }
  if (rezim === REZIM.OFFICIAL_PRODUCTION) {
    return _odeslatOficialniProdukci(signedSoapXml, { timeoutMs, potvrzenoOdeslaniNaProdukci });
  }
  if (rezim === REZIM.LOCAL_MOCK) {
    if (!mockUrl) throw new Error('REZIM.LOCAL_MOCK vyžaduje mockUrl.');
    return _odeslatLokalniMock(signedSoapXml, mockUrl, { timeoutMs });
  }
  throw new Error(`Neplatný nebo chybějící "rezim" (dostal: ${JSON.stringify(rezim)}). Povolené hodnoty: ${Object.values(REZIM).join(', ')}.`);
}

module.exports = {
  REZIM,
  ADRESA_PLAYGROUND,
  ADRESA_PRODUKCE,
  EetSitovaChyba,
  EetTimeout,
  EetZakazanaAdresa,
  odeslatZpravu
};
