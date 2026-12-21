-- Sjednocení oslovení v e-mailových šablonách rezervací na neutrální
-- "Dobrý den," bez odvozování pohlaví/jména (viz stejná úprava VYCHOZI_SABLONY
-- v server.js). Mění POUZE vlastní řádek pozdravu v tělech ULOŽENÝCH v DB
-- (email_sablony) — žádný jiný text šablony se nedotkne. Čistě idempotentní:
-- běží jen na řádcích, které ještě obsahují starý vzor, opakované spuštění
-- je bezpečné no-op.

update email_sablony
set telo = replace(telo, 'Dobrý den, {{jmeno}},', 'Dobrý den,')
where telo like '%Dobrý den, {{jmeno}},%';

\echo '--- PO: zbývající výskyty starého oslovení v email_sablony (má být 0) ---'
select count(*) as pocet from email_sablony where telo like '%Dobrý den, {{jmeno}},%';
