# Plán: protokoly agentního nakupování a společné jádro kanálů

Stav k 14. 12. 2026. Návrhy z této složky se implementují ve větvích
`feat/mcp-dual-era-channel-core-impl` (fáze 1) a `feat/webmcp-cimd` (fáze 2) — viz
[Průběh implementace](#průběh-implementace).
Tento soubor je pro majitele projektu: co se zjistilo, v jakém pořadí to dělat, kolik je
to práce a co je potřeba rozhodnout. Podrobné specifikace pro implementaci jsou anglicky
v ostatních souborech.

| Soubor                                             | Co řeší                                                                                 | Pracnost |
| -------------------------------------------------- | --------------------------------------------------------------------------------------- | -------- |
| [channel-architecture.md](channel-architecture.md) | Společné obchodní jádro + tenké adaptéry pro jednotlivé kanály; místo pro budoucí feedy | L        |
| [mcp-2026-07-28.md](mcp-2026-07-28.md)             | MCP server: bezstavová revize 2026-07-28 vedle stávající, ověřená identita volajícího   | S + M    |
| [webmcp.md](webmcp.md)                             | Nástroje pro AI přímo ve stránce obchodu; souběh s WebMCP od Cloudflare                 | M        |
| [ucp-2026-08-25.md](ucp-2026-08-25.md)             | UCP podle specifikace 2026-08-25 (se souběžnou 2026-04-08)                              | XL       |
| [acp-2026-04-17.md](acp-2026-04-17.md)             | ACP podle specifikace 2026-04-17 — s doporučením zatím nedělat                          | L        |

Pracnost: **S** = jedna změna (PR), **M** = 2–4 PR, **L** = 5–8 PR, **XL** = 10 a více PR.
Je to hrubý odhad rozsahu, ne časový závazek.

## Co se při průzkumu ukázalo jinak, než se předpokládalo

1. **UCP a ACP v šabloně nejsou „starší verze" protokolů, ale vlastní API protokoly jen
   inspirované.** Liší se adresy, tvar dat, stavy, chybové odpovědi i podepisování. Skutečný
   klient (Google, ChatGPT) by se s nimi nedomluvil v žádné verzi. Nejde tedy o zvýšení
   čísla verze, ale o přepsání obou rozhraní podle specifikace. Proto dává smysl nejdřív
   udělat společné jádro a oba protokoly na něj napojit jako tenké adaptéry.
2. **MCP 2026-07-28 už oficiální SDK umí.** V `docs/MAINTENANCE.md` stojí, že se čeká na
   SDK. Není to tak: SDK 2.x tuto revizi podporuje od verze 2.0.0 (27. 7. 2026), jen se
   musí výslovně zapnout a konstanta `LATEST_PROTOCOL_VERSION` záměrně zůstává na starší
   hodnotě. Nainstalovaná verze 2.5.0 má vše potřebné. Přechod je malá změna a obě revize
   lze obsluhovat z jedné adresy současně.
3. **ACP vypadá jako slepá ulička.** Poslední vydání je z dubna 2026, poslední změna v
   repozitáři z července, OpenAI ani Stripe už ACP ve své dokumentaci pro obchodníky
   neuvádějí (OpenAI dnes popisuje nahrávání produktového feedu, Stripe na stejné adrese
   popisuje UCP). Web protokolu navíc uvádí jako nejnovější jinou verzi než repozitář.
4. **Google UCP je zatím jen v USA** a jeho návody pro nativní nákup jsou psané pro verzi
   2026-04-08, ne pro nejnovější 2026-08-25. Pro nativní nákup vyžaduje Google Pay.
   O Evropě dokumentace nemluví.
5. **WebMCP se od prvních článků změnilo.** Rozhraní je `document.modelContext` (dřívější
   `navigator.modelContext` je zastaralé), několik metod zmizelo a deklarativní zápis přes
   atributy formulářů byl ze specifikace v říjnu 2026 odstraněn, přestože ho Chrome stále
   dokumentuje. Běží jen ve zkušebním režimu (origin trial) v Chrome a Edge.
6. **Bezpečnostní nález SEC-04 (MCP nástroje bez kontroly vlastnictví a limitů) není v
   zadání bezpečnostní větve vyjmenovaný.** Návrh MCP ho proto řeší sám. Pokud ho větev
   `fix/security-review-2026-12` nakonec opraví, příslušné kroky se vypustí.

## Doporučené pořadí

| #   | Krok                                                                                                                                                          | Pracnost | Závisí na  | Proč teď                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------- | ------------------------------------------------------------------------------------ |
| 0   | Sloučit `fix/security-review-2026-12`                                                                                                                         | —        | —          | Všechny plány počítají s jejími opravami a neduplikují je.                           |
| 1   | MCP: obě revize z jedné adresy (kroky 1–2 ve specifikaci)                                                                                                     | S        | nic        | Rychlý výsledek, nulové riziko, odstraní zastaralou položku v údržbě.                |
| 2   | Společné jádro, kroky 1–4 (model, identita, jednotný ochranný řetězec)                                                                                        | M        | krok 0     | Základ pro všechno ostatní.                                                          |
| 3   | MCP: rozdělení na veřejnou a přihlášenou část, kontroly u všech nástrojů, OAuth pro MCP klienty (kroky 3, 4 a 6; anonymní košík z kroku 5 až po kroku 4 níže) | M        | kroky 0, 2 | Zavírá SEC-04, nejzávažnější otevřený nález.                                         |
| 4   | Společné jádro, kroky 5–8 (služby košíku, pokladny, katalogu; přesun adaptérů)                                                                                | M–L      | krok 2     | Nutné pro WebMCP i UCP.                                                              |
| 5   | UCP milník M1 „poctivý discovery profil"                                                                                                                      | S        | nic        | Přestaneme inzerovat schopnosti, které neodpovídají specifikaci. Lze udělat kdykoli. |
| 6   | WebMCP — nativní nástroje ve stránce                                                                                                                          | M        | krok 4     | Funguje na každém obchodě bez registrace u třetí strany.                             |
| 7   | UCP 2026-08-25, milníky M2–M7                                                                                                                                 | XL       | krok 4     | Největší položka; přínos až s dostupností Google UCP pro naše trhy.                  |
| 8   | ACP 2026-04-17                                                                                                                                                | L        | krok 4     | Jen pokud se změní situace (viz rozhodnutí R4).                                      |
| 9   | Feedové kanály (Google Merchant Center, Heureka, Zboží.cz, Glami)                                                                                             | —        | krok 4     | Mimo tento plán; jádro pro ně nechává připravená místa.                              |

Kroky 1 a 5 jsou na ostatních nezávislé a dají se udělat hned.

## Průběh implementace

Fáze 1 je větev `feat/mcp-dual-era-channel-core-impl` (nad `feat/mcp-dual-era-channel-core`),
fáze 2 větev `feat/webmcp-cimd` (nad fází 1):

| Část                                 | Stav             | Poznámka                                                                                                                                                                                                                                           |
| ------------------------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP kroky 1–2 (dvě revize na `/mcp`) | hotovo           | 2026-07-28 i 2025-11-25 z jedné adresy, testy obou revizí                                                                                                                                                                                          |
| Jádro kroky 1–4                      | hotovo           | Saleor klient, kanonický model, `Principal`, `runGuarded`                                                                                                                                                                                          |
| MCP kroky 3, 4, 6                    | hotovo           | `/mcp` veřejné, `/mcp/shop` s přihlášením; OAuth discovery, `iss`, tokeny vázané na `resource`; CIMD ve fázi 2                                                                                                                                     |
| MCP krok 5 (anonymní košíky)         | odloženo         | otevřené rozhodnutí                                                                                                                                                                                                                                |
| Jádro kroky 5–8                      | hotovo           | služby cart/checkout/catalog/orders/returns, hranice importů v lintu, adaptéry v `src/lib/channels`                                                                                                                                                |
| UCP M1 (poctivý profil)              | hotovo           | profil ověřený proti oficiálnímu schématu; od M3 nahrazen profilem 2026-08-25                                                                                                                                                                      |
| ACP krok 0                           | hotovo           | experimentální, vypnuto bez `ACP_ENABLED=true`                                                                                                                                                                                                     |
| MCP krok 6 — CIMD (fáze 2)           | hotovo           | MCP host se může připojit bez ruční registrace (https `client_id`); souhlasová stránka ho označí jako neověřený; vypínač `OAUTH_CIMD_ENABLED`; po kontrole Fable zpřísněno podle draftu -03 (výchozí rozsah bez `addresses`, limity, mezipaměť)    |
| MCP krok 7 (fáze 2)                  | hotovo           | `@modelcontextprotocol/ext-apps` 2.1.0, dokumentace MCP Apps znovu připnutá                                                                                                                                                                        |
| WebMCP kroky 1–4 (fáze 2)            | hotovo           | rozhraní `/api/storefront/<kanál>/…`, 8 nástrojů ve stránce za `NEXT_PUBLIC_WEBMCP_ENABLED`, tokeny origin trial, test v prohlížeči (jen lokálně)                                                                                                  |
| WebMCP kroky 5–6                     | čeká na nasazení | potřebují nasazený obchod s tokenem; kontrolní seznamy ve `webmcp.md` §10                                                                                                                                                                          |
| UCP M2–M7                            | hotovo           | větev `feat/ucp-2026-08-25`: 13 operací spec (REST + MCP `/api/ucp/mcp`), 2026-08-25 + 2026-04-08, RFC 9421, order webhooky, identity linking, conformance (baseline v `scripts/ucp-conformance/`); CI job `.github/workflows/ucp-conformance.yml` |
| MCP krok 8                           | nezačato         |                                                                                                                                                                                                                                                    |

## Stav rozhodnutí (14. 12. 2026)

Schválil majitel:

- **R1** UCP: dnešní vlastní rozhraní nahradit implementací shodnou se specifikací (po ověření, že ho nikdo reálně nepoužívá).
- **R4** ACP: zmrazit, udělat jen krok 0 (označit jako experimentální, vypnout ve výchozím stavu).
- **R7** WebMCP: vlastní nástroje v šabloně jako hlavní cesta, balíček Cloudflare „Site MCP Server“ vypnutý.
- **R9** Pořadí prací podle doporučení: bezpečnostní opravy → MCP ve dvou revizích → jádro kroky 1–4 → přihlašování MCP → jádro 5–8 → WebMCP → UCP → (ACP) → feedy.

Ve fázi 2 doplnil majitel:

- **R8** WebMCP: rozsah a) — hledání, detail, kategorie, informace o obchodě a košík návštěvníka; pokladnu dokončuje člověk. Tokeny origin trial pro každý obchod zvlášť přes proměnnou prostředí.
- Veřejné `/mcp` zůstává jen katalog (bez anonymních košíků), dokud se vazba košíku nepřesune na server; tokeny pro `/mcp/shop` nesou `aud`.
- **CIMD** implementovat (varianta b), aby se skutečné MCP hosty připojily bez ruční registrace klienta.

Bezpečné výchozí volby fáze 2, které zatím nikdo nepotvrdil (podrobnosti v `webmcp.md` §10, `mcp-2026-07-28.md` a `MIGRATION.md`):

- CIMD klient smí dostat jen `profile checkout orders` (bez zápisu do adresáře zákazníka); mění se `OAUTH_CIMD_DEFAULT_SCOPES`.
- ~~CIMD klient bez mapování na agenta má limity syntetického agenta (1 000 000 nejmenších jednotek měny na relaci).~~ Nahrazeno rozhodnutím níže (2 000 Kč, `OAUTH_UNREGISTERED_SESSION_CAP_MINOR`), hotovo ve fázi 3.
- Hostingy se sdíleným názvem (raw.githubusercontent.com, jsDelivr, S3 …) se jako `client_id` neberou; logo nad 32 KB se nezobrazí (týká se i VS Code).
- Košík ve stránce: nejvýš 100 kusů na řádek, limity podle IP a košíku; rozhraní `/api/storefront` běží i při vypnutém WebMCP.
- Tokeny origin trial jako `<meta>` značky, čtené při sestavení.

Ostatní (R2, R3, R5, R6, R10–R12) zatím platí doporučení z textu níže, dokud je majitel nezmění.

Doplněno 14. 12. 2026 po fázi 2:

- **Limit útraty neregistrovaných OAuth/CIMD klientů:** 2 000 Kč na relaci (v minimálních jednotkách měny kanálu, konfigurovatelné per obchod). Registrovaní agenti mají dál své limity.
- **UCP — stávající klienti:** dnešní vlastní UCP rozhraní nikdo reálně nepoužívá → R1 a R11 bez přechodného období (nové rozhraní i podpisy RFC 9421 nahradí staré rovnou).
- **Otevřená rozhodnutí z fází 1–2** (veřejné `/mcp` jen katalog, povinné `aud` na `/mcp/shop`, profil UCP 2026-08-25 až s M3, výchozí práva CIMD `profile checkout orders`, logo do 32 KB): platí doporučení agenta.

## Rozhodnutí, která potřebuji od majitele

Čísla odpovídají odkazům „decision D…" v anglických specifikacích (R1 = D1 atd.).

### R1 — UCP: nahradit dnešní vlastní rozhraní, nebo ho nechat vedle nového?

- **a) Nahradit** — staré adresy a tvary dat zmizí, zůstane jen rozhraní podle specifikace.
- b) Nechat obojí — dvojí údržba, dvojí plocha pro útok.
- **Doporučení: a).** Podmínka: potvrdit, že dnešní rozhraní nepoužívá žádný skutečný
  klient (v ukázkové konfiguraci je UCP i ACP vypnuté).

### R2 — UCP: které verze obsluhovat

- **a) 2026-08-25 jako hlavní a 2026-04-08 souběžně** — Google dnes pracuje s 04-08.
- b) Jen 2026-08-25 — méně práce, ale Google by se nemusel domluvit.
- c) Jen 2026-04-08 — hned zastaralé.
- **Doporučení: a).** Starší verzi vypnout 90 dní poté, co Google vydá návody pro nativní
  nákup ve verzi 2026-08-25.

### R3 — Vratky a další funkce, které UCP nezná

- **a) Z UCP je teď vypustit** (zůstanou v obchodě a přes MCP), později případně vydat
  jako vlastní rozšíření `cz.algaweb.*` se schématem na algaweb.cz.
- b) Vlastní rozšíření hned — znamená trvale provozovat veřejné schéma na naší doméně.
- **Doporučení: a).**

### R4 — ACP: dělat, nebo zmrazit?

- **a) Zmrazit** — udělat jen krok 0 (označit dnešní ACP jako experimentální a ve výchozím
  stavu vypnuté) a vrátit se k tomu, až nastane některý ze spouštěčů ve specifikaci
  (nové vydání protokolu, návrat ACP do dokumentace OpenAI/Stripe, konkrétní zájem klienta).
- b) Implementovat teď — pracnost L bez klienta, na kterém by se to dalo ověřit.
- c) Odstranit ACP z šablony úplně.
- **Doporučení: a).** Jádro bude připravené, takže pozdější doplnění bude levnější.

### R5 — MCP: jak oddělit veřejné a citlivé nástroje

- **a) Dvě adresy:** `/mcp` veřejná (katalog, případně anonymní košík s odkazem na
  dokončení člověkem) a `/mcp/shop` jen po přihlášení (OAuth nebo klíč agenta), kde každý
  nástroj prochází stejnými kontrolami jako ostatní kanály. Klíč předávaný jako parametr
  nástroje a přepínač `MCP_TRUST_TRANSPORT` se zruší.
- b) Jedna adresa, přihlášení vyžádat až u citlivých nástrojů — složitější, horší pro
  ukládání do mezipaměti, snáz se udělá chyba.
- **Doporučení: a).** K rozhodnutí zvlášť: zda na veřejné adrese povolit anonymní košík
  (doporučuji ano, je to samostatný krok a dá se vynechat).

### R6 — MCP: jak dlouho obsluhovat starou revizi 2025-11-25

- **a) Obě bez termínu**, čtvrtletně vyhodnotit; starou vypnout, až bude pod 1 % provozu
  po 90 dní a SDK oznámí její konec.
- b) Vypnout starou hned — riziko, že přestanou fungovat dnešní klienti (nevíme, kteří už
  novou revizi umějí).
- **Doporučení: a).** Souběh nic nestojí.

### R7 — WebMCP: vlastní nástroje, nebo spoléhat na Cloudflare?

- **a) Vlastní nástroje v šabloně jako hlavní; u Cloudflare vypnout balíček „Site MCP
  Server"**, aby se nástroje nezdvojovaly (balíček Content Credentials může zůstat).
- b) Jen Cloudflare — bez práce, ale funguje pouze za Cloudflare, neumí pracovat s košíkem
  návštěvníka a je zdokumentované jen v blogových příspěvcích.
- c) Obojí naplno — hrozí kolize stejně pojmenovaných nástrojů; chování není popsané.
- **Doporučení: a).** Součástí plánu je test souběhu na jedné zkušební doméně.

### R8 — WebMCP: co smí agent ve stránce a kdo spravuje zkušební tokeny

- Rozsah: **a) hledání, detail produktu, košík, otevření pokladny; platbu a adresu vyplní
  člověk** / b) i dokončení objednávky.
- Tokeny origin trial jsou vázané na doménu a vyprší — pro každý obchod je musí někdo
  zaregistrovat a obnovovat.
- **Doporučení: a)**; tokeny registruje Algaweb při nasazení obchodu (přidat do
  kontrolního seznamu nasazení).

### R9 — Pořadí prací

- **Doporučení:** podle tabulky výše. Alternativa je začít UCP dřív, pokud je cílem
  ukázka pro Google — pak ale stejně nejdřív kroky 0, 2 a 4.

### R10 — Google Pay pro UCP

- Nativní nákup přes Google vyžaduje Google Pay a obchodní účet v podporované zemi (dnes
  USA).
- a) Řešit teď / **b) odložit**, dokud Google neoznámí dostupnost pro naše trhy.
- **Doporučení: b).** UCP mezitím postavit s platbou přes Stripe a s možností předat
  dokončení člověku (`continue_url`).

### R11 — UCP: nový způsob podepisování

- Specifikace vyžaduje podpisy podle RFC 9421 s klíčem ES256. Dnešní vlastní schéma
  (hlavičky `UCP-Signature`, `UCP-Timestamp`, `UCP-Nonce`) se odstraní — pro případné
  dnes registrované agenty je to nekompatibilní změna.
- **Doporučení:** odstranit bez přechodného období; potřebuji potvrzení, že žádní takoví
  agenti neexistují. Každý obchod dostane nový podpisový klíč.
- **Stav:** potvrzeno a provedeno v UCP M5 (větev `feat/ucp-2026-08-25`).

### R12 — Přenos do odvozených projektů

- Změny v jádru se dotknou projektů postavených na šabloně (např. algaweb-site).
- a) Přenášet průběžně po každém kroku / **b) přenést najednou po kroku 4** (stabilní
  jádro) a pak po dokončení každého protokolu.
- **Doporučení: b).**

## Místo pro feedové kanály

Feedy se teď nenavrhují. `channel-architecture.md` (část 7) jen zajišťuje, aby pro ně
bylo místo: jeden průchod katalogem pro všechny kanály, rozhraní pro cílový formát,
vyhrazený jmenný prostor metadat pro doplňkové údaje (kategorie Heureky, GTIN apod.) a
napojení na změny katalogu. Produktový feed pro ChatGPT patří do stejné rodiny.

## Co se nepodařilo ověřit

- Kterou verzi UCP posílají agenti Googlu ve skutečnosti a kdy bude UCP dostupné v EU.
- Zda velcí MCP klienti (ChatGPT, Claude, Gemini) už používají revizi 2026-07-28, a jak
  se na ní chovají MCP Apps — dokumentace rozšíření o tom mlčí; ověří se testem.
- WebMCP od Cloudflare: existují jen dva blogové příspěvky, vývojářská dokumentace chybí.
  Neznámé jsou požadavky na tarif, chování při kolizi názvů a dopad na CSP; příspěvky se
  navíc neshodují, zda jde o „preview", nebo „beta".
- Stav WebMCP na chromestatus.com (stránka se bez JavaScriptu nenačte); použita byla
  dokumentace Chrome a soubor o stavu implementací v repozitáři specifikace.
- Omezení Instant Checkout u OpenAI a spuštění „ChatGPT Wallet" jsou doložené jen z
  druhotných zdrojů; z prvotních zdrojů je jisté pouze to, že dokumentace OpenAI a Stripe
  už ACP neuvádí.
- Rozpor mezi webem ACP (nejnovější 2026-01-30) a repozitářem (2026-04-17); datum konce
  podpory starší verze není nikde uvedeno.
- Stránky Googlu k autentizaci, životnímu cyklu objednávky, MCP transportu a propojení
  účtů jsem nečetl celé; implementátor je má projít před příslušným milníkem.
- Context7 nemá dokumentaci MCP SDK přesně pro verzi 2.5.0; údaje jsou ověřené z
  nainstalovaného balíčku a z repozitáře SDK na příslušné značce.
