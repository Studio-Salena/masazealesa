// EET Etapa 4 — dohled nad EET mimo administraci: kontrola blížící se
// expirace certifikátu a dlouhodobě nevyřízené/chybující fronty odesílání.
// Záměrně DVĚ oddělené funkce (stejný princip jako jinde v projektu —
// detekce odděleně od rozhodnutí/akce, snadno testovatelné bez e-mailu/sítě):
//   zjistitProblemy      — čisté READ-ONLY zjištění, nic nezapisuje.
//   zkontrolovatAOdeslat — rozhodne, co je NOVÉ/TRVAJÍCÍ/VYŘEŠENÉ oproti
//                          eet_dohled_stav, a zavolá "odeslat" jen tehdy,
//                          když je opravdu co hlásit (anti-flood).
//
// Respektuje vypnuté/pozastavené EET: kontrola fronty (chybující/dlouho
// čekající tržby) se provádí JEN když je evidence zapnutá A odesílání NENÍ
// pozastavené (cfg.zapnuta && !cfg.pozastaveno) — jinak jde o VĚDOMÉ
// rozhodnutí administrátorky, ne o provozní problém, a hlásit by to byl
// falešný poplach. Kontrola certifikátu je na tomhle nezávislá (platnost
// certifikátu je potřeba hlídat i před aktivací).
'use strict';

function dnyDoExpirace(platnyDo, ted) {
  return Math.floor((new Date(platnyDo) - ted) / 86400000);
}

// "certifikat" — buď null (na serveru žádný není, nic k hlídání), nebo
// { chyba } (neplatný/nenačitatelný), nebo { platnyDo } (parsovaný X509).
// "cfg" — { zapnuta, pozastaveno } ze "nastaveni" (eet_evidence_zapnuta/
// eet_odesilani_pozastaveno), stejný tvar jako ziskatEetKonfiguraci.
async function zjistitProblemy(db, { certifikat, cfg, prahDniCert, prahHodinFronty, ted = new Date() }) {
  const n = [];
  const pridat = (klic, zavaznost, text) => n.push({ klic, zavaznost, text });

  if (certifikat) {
    if (certifikat.chyba) {
      pridat('certifikat', 'kriticke', `Certifikát EET na serveru je neplatný: ${certifikat.chyba}`);
    } else {
      const dny = dnyDoExpirace(certifikat.platnyDo, ted);
      if (dny <= prahDniCert) {
        pridat('certifikat', dny <= 7 ? 'kriticke' : 'varovani',
          `Certifikát EET na serveru platí už jen ${Math.max(0, dny)} dní (do ${new Date(certifikat.platnyDo).toLocaleDateString('cs-CZ')}) — požádejte o nový v aplikaci Moje daně/DIS+.`);
      }
    }
  }

  const frontaBezi = cfg.zapnuta && !cfg.pozastaveno;
  if (frontaBezi) {
    const { rows: [s] } = await db.query(
      `SELECT count(*) FILTER (WHERE stav_evidence = 'chyba')::int AS chyby,
              count(*) FILTER (WHERE stav_evidence IN ('nova','nejiste') AND vytvoreno < $1::timestamptz - ($2 || ' hours')::interval)::int AS stare,
              min(vytvoreno) FILTER (WHERE stav_evidence IN ('nova','nejiste') AND vytvoreno < $1::timestamptz - ($2 || ' hours')::interval) AS nejstarsi
       FROM evidovana_trzba`,
      [ted.toISOString(), String(prahHodinFronty)]
    );
    if (s.chyby > 0) {
      pridat('fronta_chyba', 'kriticke', `${s.chyby} evidovaných tržeb EET skončilo trvalou chybou odeslání — vyžaduje ruční zásah (administrace → EET).`);
    }
    if (s.stare > 0) {
      pridat('fronta_stare', 'varovani', `${s.stare} evidovaných tržeb EET čeká na odeslání déle než ${prahHodinFronty} h (nejstarší od ${new Date(s.nejstarsi).toLocaleString('cs-CZ')}).`);
    }
  }
  return n;
}

// "odeslat({ poslat, vyresene })" — volající (server.js) rozhoduje JAK
// upozornění doručit (e-mail/log); tahle funkce jen rozhodne, JESTLI a CO.
// Vrací souhrn, nikdy sama nevyhazuje z "odeslat" (chyba = ROLLBACK celé
// kontroly, zkusí se znovu příští volání — stav se nezapíše jako odeslaný).
async function zkontrolovatAOdeslat(db, { certifikat, cfg, prahDniCert = 30, prahHodinFronty = 24, opakovatHodin = 24, odeslat, ted = new Date() }) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Zámek proti souběhu dvou kontrol najednou (ruční tlačítko v adminu +
    // cron ve stejnou chvíli) — ať se nestane, že obě najdou "nic ještě
    // neposláno" a pošlou dvě stejné zprávy.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['eet-dohled']);

    const nalezy = await zjistitProblemy(client, { certifikat, cfg, prahDniCert, prahHodinFronty, ted });
    const { rows: existujiciRadky } = await client.query('SELECT * FROM eet_dohled_stav WHERE vyreseno_kdy IS NULL');
    const dosud = new Map(existujiciRadky.map(r => [r.klic, r]));
    const opakovatMs = opakovatHodin * 3600000;
    const poslat = nalezy.filter(x => {
      const d = dosud.get(x.klic);
      return !d || d.text !== x.text || !d.odeslano_kdy || (ted - new Date(d.odeslano_kdy)) >= opakovatMs;
    });
    const noveKlice = new Set(nalezy.map(x => x.klic));
    const vyresene = existujiciRadky.filter(d => !noveKlice.has(d.klic));

    let odeslanoVysledek = null;
    if (poslat.length || vyresene.length) {
      odeslanoVysledek = await odeslat({ poslat, vyresene });
    }

    for (const x of nalezy) {
      const jdePoslatTeto = poslat.includes(x);
      await client.query(
        `INSERT INTO eet_dohled_stav (klic, zavaznost, text, vyreseno_kdy, odeslano_kdy, aktualizovano_kdy)
         VALUES ($1,$2,$3, NULL, CASE WHEN $4 THEN $5::timestamptz END, $5::timestamptz)
         ON CONFLICT (klic) DO UPDATE SET
           zavaznost = EXCLUDED.zavaznost, text = EXCLUDED.text, vyreseno_kdy = NULL,
           aktualizovano_kdy = EXCLUDED.aktualizovano_kdy,
           odeslano_kdy = CASE WHEN $4 THEN EXCLUDED.aktualizovano_kdy ELSE eet_dohled_stav.odeslano_kdy END`,
        [x.klic, x.zavaznost, x.text, jdePoslatTeto, ted.toISOString()]
      );
    }
    for (const d of vyresene) {
      await client.query('UPDATE eet_dohled_stav SET vyreseno_kdy = $2 WHERE klic = $1', [d.klic, ted.toISOString()]);
    }

    await client.query('COMMIT');
    return {
      nalezy,
      odeslanoUpozorneni: poslat.map(x => x.klic),
      vyreseno: vyresene.map(d => d.klic),
      odeslanoVysledek
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { zjistitProblemy, zkontrolovatAOdeslat };
