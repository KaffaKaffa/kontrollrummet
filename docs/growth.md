# Tillväxt och försäljning i kontrollrummet: plan

Målet är fler betalande kunder i de SaaS-appar som redan är i produktion, och en aktuell bild av hur många användare som finns per plan. Kontrollrummet ska göra det som tjänster som HeyCatch gör (dagliga utkast för marknadsföring, granskning av landningssidor och butikssidor, trådar där målgruppen pratar), men med försäljningen i centrum: siffrorna först, sedan det steg i tratten som läcker mest. Allt körs på våra egna konton, och inget går ut utan att ägaren har godkänt det.

## Vad som redan finns

- **Konsulter:** marknadsförare, SEO, ASO, copywriter, ekonom, UX-researcher, jurist, översättare, illustratör och videoproducent (`library/consultants/`).
- **Releases:** butikssidorna, versionerna och recensionerna i App Store, Google Play och Microsoft Store.
- **Infrastruktur:** poster per projekt (`InfraItem` i `server/roles.ts`) med inloggningar, nycklar i nyckelringen, `suggest_infra` och ett valfritt `monitor` för felkollen.
- **Inkorgen och `needs-you` med `options`:** godkännanden med ett klick.
- **Felkollen** (`server/monitors.ts`): hämtar på ett schema, har "Testa" (`testMonitors`) och skapar kort med `submitTask`. Det är mönstret för både mätvärden och rutiner.

## Vad som saknas

1. Siffror om affären: registrerade användare per plan, betalande, intäkt, tratten och uppsägningar, per projekt och för alla projekt tillsammans.
2. En agent som äger försäljningen och marknadsföringen: `library/roles/growth.md`.
3. Kort som skapas på ett schema för vilken agent som helst, inte bara bug-agenten vid nya fel.
4. En sida per projekt där affärsläget, utkast, kampanjer, trådar, statistik och experiment samlas.

## Steg 1: rollen

`library/roles/growth.md`, `kind: app`, `worktree: true` (blogginlägg och e-postmallar blir PR:er), `mcp: playwright` (granska sidor och vägen fram till betalningen).

- Målet är betalande kunder som stannar, inte trafik. Den läser in sig, går igenom vägen en ny kund tar och skriver en positionering som ägaren godkänner.
- Det dagliga kortet: uppföljning av affärsläget, **dagens hävstång** (det steg i tratten som läcker mest och en konkret åtgärd), två eller tre utkast för sociala medier, trådar och en granskning (landningssida, prissida och uppgradering, butikssidor eller teknisk SEO). Det slutar med ett `needs-you` där utkasten är numrerade.
- Ett blogginlägg i veckan, inte varje dag. Det dagliga kortet ska gå att granska på några minuter.
- E-post till kunderna (välkomstbrev, onboarding, provperioden tar slut, vinna tillbaka) skrivs som utkast eller som PR i mallarna. Den skickar aldrig.
- Den läser bara sammanräknade tal, aldrig enskilda kunder, och ändrar aldrig priser eller planer.

Rollen fungerar redan nu: lägg till den i ett projekt och ge den ett kort som heter "Dagens tillväxt" för hand.

Kvar att göra:
- ~~Porträtt (`library/avatars/growth.png`) och en 3D-karaktär i `library/characters/manifest.json`.~~ Klart: porträttet (PR #63) och 3D-gubben `growth`.
- `generate_image` gäller i dag bara `lead` och `designer`. Agenten frågar illustratören i stället. Det räcker tills vidare.

## Steg 2: affärsläget

Det här kommer först, eftersom inget av det andra går att utvärdera utan siffror.

### Källor

Ett nytt fält på `InfraItem`, bredvid `monitor`:

```ts
/** Business numbers read on a schedule; aggregates only, never single customers. */
metrics?: InfraMetrics;

type InfraMetrics =
  | { type: 'stripe'; secret: string }            // restricted key, read-only, in the keychain
  | { type: 'paddle'; secret: string }
  | { type: 'revenuecat'; projectId: string; secret: string } // app subscriptions
  | { type: 'sql'; driver: 'postgres' | 'mysql' | 'sqlite' | 'mssql'; secret: string; queries: Record<string, string> }
  | { type: 'http'; url: string; secret?: string }   // the app's own stats endpoint, JSON
  | { type: 'searchConsole'; site: string }
  | { type: 'appStoreConnect' } | { type: 'googlePlay' }
  | { type: 'plausible' | 'posthog' | 'ga4'; site: string; secret: string };
```

- **Stripe, Paddle, RevenueCat:** prenumerationer per plan, MRR, nya, uppsagda och provperioder som löper ut. Nyckeln är en *restricted key* med bara läsrätt, i nyckelringen.
- **`sql`:** för appar där planen bara finns i den egna databasen. Frågorna står i posten och returnerar sammanräknade rader, till exempel `select plan, count(*) from users group by plan`. Databasanvändaren får bara läsa, helst bara en vy med sammanräknade tal. Servern vägrar frågor som inte börjar med `select` eller `with`, och kolumner som heter till exempel `email` eller `name`.
- **`http`:** det enklaste för appar vi själva äger: en skyddad endpoint i appen som returnerar `{ plans: [{ plan, users, paying }], signups7d, activated7d, mrr }`. Rekommenderas, eftersom appen själv vet vad "aktiverad" betyder.

### Hämtning och lagring

- En ny modul `server/metrics.ts`, byggd som `monitors.ts`, hämtar en gång i timmen (inställbart) och sparar en ögonblicksbild per dag och källa i `growth_metrics(team, source, metric, dimension, value, at)`, där `dimension` till exempel är planens namn.
- Trender räknas ur ögonblicksbilderna, så historiken börjar den dag källan läggs in. Stripe kan fylla i bakåt, de andra inte.
- MRR räknas som betaltjänsten gör: årsplaner delas på tolv, och valutan visas.
- Agenterna läser talen med ett nytt verktyg `get_metrics` i `server/mcp.ts` (projekt, period, mått), så att de inte själva behöver nycklarna eller databasen.
- En knapp "Testa källan" som för felkollen. Den varnar om en Stripe-nyckel kan skriva.
- Bara sammanräknade tal lämnar källan. Inga e-postadresser, namn eller kundrader sparas i kontrollrummet eller skickas till konsulter. Siffrorna ligger alltid lokalt i `~/.control-room/state.db`, aldrig i ett repo.

### Visning

- **Per projekt:** första delen på sidan Tillväxt (se steg 5) är **Affärsläget**: en tabell per plan (användare, betalande, förändring 7 och 30 dagar), MRR med kurva, tratten (besök, registrerade, aktiverade, betalande) med andel per steg, provperioder som löper ut de närmaste 7 dagarna och uppsägningar.
- **Portfölj:** en ruta överst på startsidan med en rad per projekt som har källor: betalande, MRR, förändring 30 dagar och en liten kurva, och summan. Ett klick går till projektets Affärsläget.
- **Händelser:** första betalande kunden, en ny rekordmånad eller en topp i uppsägningar blir en rad i Inkorgen, inte ett kort.

## Steg 3: rutiner (kort på schema)

En ny modul, `server/routines.ts`, byggd som `monitors.ts`.

Konfigurationen läggs i `team.local.json`:

```json
"routines": [
  {
    "id": "daily-growth",
    "role": "growth",
    "title": "Dagens tillväxt",
    "at": "08:15",
    "days": [1, 2, 3, 4, 5],
    "text": "Gör dagens tillväxtkort enligt din roll."
  }
]
```

- En timer varje minut kollar `at` och `days` mot lokal tid. `getMark("routine:" + team.id, routine.id)` och `setMark("routine:" + team.id, routine.id, datum)` gör att kortet skapas en gång per dag, även efter en omstart.
- Kortet skapas med ``submitTask(team.id, `${routine.title}\n\n${routine.text}`, routine.role)``, på samma sätt som felkollen. `submitTask` tar korttiteln från första raden i texten, så rutinens titel måste stå först.
- Hoppa över dagen om något tidigare kort från samma rutin fortfarande ligger på Behöver dig, inte bara gårdagens. Annars växer högen när ägaren är bortrest.
- Respektera kvotstoppet och gränsen för samtidiga agenter, som schemaläggaren redan gör.
- `server/project.ts` sparar och validerar `routines` i `team.local.json`, med en `cleanRoutines` byggd som `cleanMonitors`. Typen `RoutineConfig` läggs i `server/roles.ts` bredvid `MonitorConfig`.

I gränssnittet: en lista under Projektinställningar → Projektet (eller en egen flik "Rutiner") med roll, tid, dagar, text, en knapp för att köra rutinen nu och en för att pausa den.

Rutinerna är generella. Samma mekanism ger **Veckans affärsläge**: ett kort på måndagar som jämför alla SaaS-projekt och föreslår var veckans insats gör mest nytta, och kan ge ekonomen en månadsrapport eller arkitekten en veckogenomgång.

## Steg 4: fler källor

| Källa | Hur | Vad |
|---|---|---|
| Google Search Console | `gcloud` / Search Console API | klick, visningar och position per sida och sökord |
| App Store Connect | befintliga nycklar från Releases | visningar av produktsidan, nedladdningar, konvertering, recensioner |
| Google Play Console | befintliga nycklar från Releases | samma sak |
| RevenueCat | API-nyckel i nyckelringen | prenumerationer i apparna |
| Webbanalys (Plausible, GA4, PostHog) | API-nyckel i nyckelringen | besök, källor, registreringar: första steget i tratten |

Alla läggs som `metrics` på en post under Infrastruktur. Agenten läser bara. Saknas en källa föreslår den posten med `suggest_infra`.

## Steg 5: sidan Tillväxt

Ett eget ställe per projekt där allt som rör marknadsföringen samlas, så att det inte ligger utspritt på kort som stängs. Det blir en flik i toppraden bredvid Kontoret, Planer och Releases. Fliken syns när projektet har en källa med `metrics` eller en agent med rollen Tillväxt, på samma sätt som Releases syns med `hasReleases`. Första delen är Affärsläget (steg 2).

### Det som visas

| Del | Innehåll |
|---|---|
| **Affärsläget** | Användare och betalande per plan, MRR, tratten, provperioder och uppsägningar (steg 2). |
| **Översikt** | Den godkända positioneringen, målet just nu (till exempel "100 aktiva användare till mars"), några nyckeltal med trend och de närmaste sakerna som väntar på ägaren. |
| **Utkast** | Allt agenten har skrivit, per kanal (blogg, Instagram, TikTok, LinkedIn, X, Reddit, nyhetsbrev, e-post till kunder, butikstext), med status: *förslag*, *godkänt*, *publicerat* eller *kastat*. Ett godkänt utkast har en kopieringsknapp och en knapp för att markera det som publicerat, med länk till inlägget. Bilder och manus ligger med. |
| **Kampanjer** | Namn, mål, period, kanaler och budskap, de utkast som hör till och resultatet efteråt. En kampanj kan vara en lansering, en ny funktion eller en säsong. |
| **Trådar** | Diskussioner där målgruppen pratar, med länk, varför de passar och ett förslag på svar. Ägaren markerar dem som *svarat* eller *hoppa över*. |
| **Statistik** | Mätvärden per källa under Infrastruktur (Search Console, butikerna, webbanalys) över tid, och en markering när ett utkast publicerades eller en kampanj startade, så att man ser vad som gjorde skillnad. |
| **Experiment** | Hypotes, vad som mäts, slutdatum och slutsats. Ett avslutat experiment sparas som lärdom. |
| **Mediebank** | Bilder, videoklipp, skärmdumpar, loggor och ljud som går att återanvända. Se nedan. |

### Mediebanken

Ett bibliotek per projekt med material som agenten och ägaren kan använda igen, så att samma skärmdump eller klipp inte tas fram varje dag.

- **Det som hamnar där:** bilder från `generate_image` och illustratören, skärmdumpar som agenten tar med Playwright, klipp och manus från videoproducenten, projektets logga och sådant ägaren laddar upp själv (dra och släpp på sidan).
- **Varje fil har:** en titel, en beskrivning av vad den visar, taggar (till exempel *funktion: export*, *mörkt läge*, *lansering*), format och storlek, var den kommer ifrån (kort, konsult eller uppladdning), var den har använts (vilka utkast) och om den är *godkänd att använda*. Agenten använder bara godkända filer i utkast som ska ut.
- **Sök och filtrera** på taggar, typ och kampanj. En fil kan dras till ett utkast eller en kampanj på sidan.
- **Lagring:** enligt projektets val (se *Var innehållet sparas* nedan): lokalt i `~/.control-room/growth/<team>/media/`, eller i projektets repo under `marketing/media/`. Ska en bild in i själva appen eller på webbplatsen kopieras den dit i en PR, som `save_to` i `generate_image` redan gör.
- **Verktyg för agenten:** `search_media` (hitta det som finns före du tar fram nytt), `save_media` (spara en fil från kortet eller worktreen med titel och taggar) och `attach_media` (koppla en fil till ett utkast). Rollen får regeln: *sök i mediebanken först*.
- **Rättigheter:** varje fil har en rad om ursprung och licens (egen, AI-genererad med modell, köpt från en bildbank). Material med personer som går att känna igen kräver att ägaren har markerat att samtycke finns.
- **Storlek:** visa hur mycket banken tar på disken, och föreslå att stora klipp som inte har använts på länge tas bort. Det är ägaren som tar bort dem.

Längre planer, till exempel en lanseringsplan, kan bli en plan under Planer, kopplad till en kampanj, i stället för att bygga en egen planvy.

### Var innehållet sparas

Innehållet hör till projektet, inte till kontrollrummet. Därför väljer man per projekt, under Projektinställningar → Tillväxt, var det ska ligga:

- **Lokalt:** i `~/.control-room/growth/<team>/` på den här datorn. Inget hamnar i git. Det är förvalet för projekt vars repo är publikt, och för den som bara vill prova.
- **I projektets repo:** i en mapp i projektets eget repo (förval `marketing/`, går att ändra), versionerat och pushat som allt annat. Då följer innehållet med repot, andra i projektet ser det och historiken finns kvar.

Valet sparas i `team.local.json` (`"growthStorage": { "mode": "repo", "dir": "marketing" }`). Inget innehåll hamnar någonsin i kontrollrummets eget repo, bara i projektets.

**Filerna i repot** är vanliga textfiler, så att de går att läsa och ändra även utan kontrollrummet:

```
marketing/
  positioning.md
  campaigns/<slug>.md          kampanj: front matter (mål, period, kanaler, status) + budskap och resultat
  drafts/<datum>-<kanal>-<slug>.md   utkast: front matter (kanal, status, kampanj, media, publicerad-länk) + texten
  experiments/<slug>.md
  media/                       bilder och klipp
  media/index.json             titel, beskrivning, taggar, ursprung, licens, godkänd, använd i
```

- **Trådar och mätvärden ligger alltid lokalt.** Trådar handlar om andra människors inlägg och blir inaktuella fort. Mätvärden kan hämtas igen från källan när som helst.
- **Kastade utkast** tas bort från repot i nästa commit, så att mappen inte fylls med skräp. De finns kvar i git-historiken.
- **Stora filer:** klipp över en gräns (förval 20 MB) läggs med Git LFS om repot använder det. Annars sparas de lokalt och `media/index.json` pekar på dem med en markering om att filen bara finns på den här datorn.
- **Hur det kommer in i repot:** det dagliga kortet arbetar redan i en worktree och öppnar en PR. Nya utkast, media och kampanjfiler följer med i den. Det du ändrar på sidan (godkänner, kastar, markerar som publicerat) skrivs till samma filer och samlas i en egen branch, `growth/content`, med en stående PR som du mergar när du vill. Så hamnar inget direkt på basbranchen utan granskning.
- **Varning för publika repon:** om projektets repo är publikt och man väljer *I projektets repo*, visar inställningen en tydlig varning om att utkast, planer och kampanjer blir synliga för alla innan de är publicerade.
- **Byta läge** går att göra i efterhand: kontrollrummet flyttar innehållet åt rätt håll, i en PR när det går till repot.

### Data i kontrollrummet

- SQLite (`server/db.ts`) är ett index för sidan, så att sökning, filter och statistik går snabbt. I läget *I projektets repo* är filerna källan, och indexet byggs om från dem när de ändras (till exempel efter en merge eller en pull).
- Nya tabeller: `growth_drafts`, `growth_campaigns`, `growth_threads`, `growth_metrics`, `growth_experiments` och `growth_media`, alla med `team`.
- En ny modul `server/growth.ts` och routes i `server/main.ts` under `/api/teams/<id>/growth`, på samma sätt som `/releases`. Ändringar går ut över `/api/live`, så att sidan uppdateras medan agenten arbetar.
- En ny vy `web/src/growth.tsx` och vyn `growth` i routern i `App.tsx`.

### Verktyg för agenten

Agenten skriver till sidan med nya verktyg i `server/mcp.ts`, som bara rollen Tillväxt får:
- `save_draft`: kanal, text, bilder, kampanj och kort.
- `save_thread`: länk, sammanfattning och förslag på svar.
- `record_metric`: källa, nyckeltal, värde och period.
- `save_campaign` och `save_experiment`.

Det dagliga kortet sparar då utkasten på sidan och slutar med ett kort `needs-you` som pekar dit ("5 nya utkast och 3 trådar väntar under Tillväxt"), i stället för att räkna upp allt i frågan. Agenten ändrar aldrig status till *publicerat*. Det gör bara ägaren.

### I Inkorgen

Inkorgen visar en rad per projekt med det som väntar under Tillväxt (antal utkast att granska och trådar att svara i), med länk till sidan. Det ersätter vyn "Att publicera".

Publicering direkt till plattformarna ingår inte. Automatiska inlägg och svar på Reddit, X och liknande bryter ofta mot deras regler och skadar förtroendet. Om det någon gång läggs till, ska det bara gälla projektets egna konton och egna inlägg (till exempel en schemalagd post via plattformens officiella API), aldrig svar i andras trådar.

## Före projektet: idégranskning

Under Nytt projekt finns "Bara en idé än?". Idén granskas i ett eget samtal (`kind: 'idea'`, mapp under `~/.control-room/ideas/<id>`) med prompten i `library/idea-review.md`: brief, fyra vinklar, bevis från recensioner och omvägar folk redan tar, måtten (hur ont det gör, möjlighetspoäng, värdet för kunden, om marknaden räcker, affärens storlek), antagandena, antagonisten och beslutet döda, vrid eller bygg vidare med det minsta testet före kod. Håller idén skapas repot med granskningen som `docs/idea.md`, och rollen Tillväxt läser den i sin startanalys.

## Mer för försäljningen

- **Prissidan och uppgraderingen** granskas i rotationen, med Playwright fram till betalningen (utan att betala, och i testmiljön när den finns).
- **Uppsägningsskäl och recensioner:** agenten sammanfattar butiksrecensioner (från Releases) och svaren i appens uppsägningsformulär, om ett sådant finns, som teman med antal. Det blir underlag för dagens hävstång.
- **Kataloger och lanseringar:** en engångsrutin per projekt med en checklista (Product Hunt, AlternativeTo, G2, Capterra, branschkataloger, sidor av typen "alternativ till X") som utkast som ägaren skickar in.
- **Kalla utskick till företag** ingår inte. Listor med kontaktpersoner är personuppgifter, så det kräver ett eget beslut och juristens underlag först.

## Kostnad

- Ett dagligt kort på Sonnet, med några frågor till konsulter, och ett veckokort. Varje konsultfråga kostar API-pengar hos leverantören. Ge rutinen en egen dagsgräns för konsulter, som Copilot-gränsen per kort och dag.
- Hämtningen av mätvärden kostar inget utöver API-anropen mot källorna.
- Börja med text och stillbilder. Video är dyrt och kräver mest av ägaren att granska.

## Risker

- **Personuppgifter in i kontrollrummet:** en felskriven SQL-fråga kan hämta kundrader. Skyddet i `metrics.ts`, en databasanvändare som bara får läsa en vy med sammanräknade tal, och `http` före rå `sql`.
- **Nycklar med för mycket rätt:** Stripe-nyckeln ska vara restricted med läsrätt, och "Testa källan" varnar annars.
- **Siffror som inte stämmer med betaltjänsten** (tidszoner, valutor, årsplaner).
- **Granskningstid:** högst tre utkast om dagen, ett blogginlägg i veckan, och rutinen hoppar över dagen så länge något tidigare kort från den ligger på Behöver dig.
- **Plattformsregler och marknadsföringslagen:** inga svar som låtsas vara neutrala, inga kalla utskick, e-post bara till dem som har samtyckt. Fråga juristen innan e-post till kunder byggs.

## Ordning

1. Rollen (klar). Prova den för hand på ett projekt i en vecka.
2. Affärsläget: `InfraMetrics`, `server/metrics.ts` med `stripe`, `http` och `sql`, `get_metrics`, delen Affärsläget på sidan Tillväxt och portföljrutan på startsidan. Skissas av designern först.
3. Utkast och trådar på sidan Tillväxt, med `save_draft` och `save_thread`, inklusive e-post till kunder.
4. Rutinerna (`server/routines.ts`, `project.ts`, inställningsvyn), med det dagliga kortet och Veckans affärsläge.
5. Fler källor: Search Console, butikerna, RevenueCat och webbanalys.
6. Mediebanken, med uppladdning, taggar och `search_media`, `save_media` och `attach_media`.
7. Kampanjer och experiment på sidan.

## Verifiering

- Rollen läses med `parseRole` utan fel, och `npm run check:public` är rent.
- Affärsläget: mot Stripes testläge och en lokal databas med påhittade användare i tre planer ger `/api/teams/<id>/metrics` rätt antal per plan och rätt MRR. En `sql`-fråga med `email` eller `update` nekas. En omstart hämtar inte två gånger samma dag.
- Rutiner: en rutin med `at` en minut fram skapar exakt ett kort, även efter en omstart, med rutinens titel, och inget så länge något tidigare kort från rutinen ligger på Behöver dig, inte heller ett som är äldre än gårdagens.
- Till sist: ägaren ser registrerade användare och betalande per plan för varje SaaS-app i produktion på startsidan.
