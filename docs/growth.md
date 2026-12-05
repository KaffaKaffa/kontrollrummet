# Tillväxt i kontrollrummet: plan

Målet är att kontrollrummet ska göra det som tjänster som HeyCatch gör: ta fram dagliga utkast för marknadsföring, granska landningssidor och butikssidor, och hitta var målgruppen pratar. Skillnaden är att det körs på våra egna konton och att inget går ut utan att ägaren har godkänt det.

## Vad som redan finns

- **Konsulter:** marknadsförare, SEO, ASO, copywriter, illustratör och videoproducent (`library/consultants/`).
- **Releases:** butikssidorna och versionerna i App Store, Google Play och Microsoft Store.
- **Infrastruktur:** en lista med källor per projekt, med inloggningar och `suggest_infra`.
- **Inkorgen och `needs-you` med `options`:** godkännanden med ett klick.
- **Felkollen** (`server/monitors.ts`): ett schema som skapar kort med `submitTask`. Det är mönstret som rutinerna ska följa.

## Vad som saknas

1. En agent som äger marknadsföringen: `library/roles/growth.md` (utkast finns).
2. Kort som skapas på ett schema för vilken agent som helst, inte bara bug-agenten vid nya fel.
3. Mätvärden för marknadsföring som agenten kan läsa.
4. En sida per projekt där utkast, kampanjer, trådar, statistik och experiment samlas.

## Steg 1: rollen

`library/roles/growth.md`, `kind: app`, `worktree: true` (blogginlägg blir PR:er), `mcp: playwright` (granska sidor).

- Den läser in sig och skriver en positionering som ägaren godkänner och som sparas med `save_note`.
- Det dagliga kortet består av uppföljning, ett blogginlägg, två eller tre utkast för sociala medier, trådar där målgruppen pratar och en granskning. Det slutar med ett `needs-you` där utkasten är numrerade.
- Den publicerar, postar och svarar aldrig själv.

Rollen fungerar redan nu: lägg till den i ett projekt och ge den ett kort som heter "Dagens tillväxt" för hand.

Kvar att göra:
- Porträtt (`library/avatars/growth.png`, ritas från `look`) och en 3D-karaktär i `library/characters/manifest.json`.
- `generate_image` gäller i dag bara `lead` och `designer`. Agenten frågar illustratören i stället. Det räcker tills vidare.

## Steg 2: rutiner (kort på schema)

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

- En timer varje minut kollar `at` och `days` mot lokal tid. `setMark("routine:<team>:<id>", "<datum>")` gör att kortet skapas en gång per dag, även efter en omstart.
- Kortet skapas med `submitTask(team.id, text, role)`, på samma sätt som felkollen.
- Hoppa över dagen om förra dagens kort från samma rutin fortfarande ligger på Behöver dig. Annars växer högen när ägaren är bortrest.
- Respektera kvotstoppet och gränsen för samtidiga agenter, som schemaläggaren redan gör.
- `server/project.ts` behöver spara och validera `routines` i `team.local.json`, med en `cleanRoutines` byggd som `cleanMonitors`. Typen läggs i `server/roles.ts` bredvid `MonitorConfig`.

I gränssnittet: en lista under Projektinställningar → Projektet (eller en egen flik "Rutiner") med roll, tid, dagar, text, en knapp för att köra rutinen nu och en för att pausa den.

Rutinerna är generella. Samma mekanism kan ge ekonomen en månadsrapport eller arkitekten en veckogenomgång.

## Steg 3: mätvärden

Lägg till typer av poster under Infrastruktur som agenten kan läsa med de verktyg som redan är inloggade:

| Källa | Hur | Vad |
|---|---|---|
| Google Search Console | `gcloud` / Search Console API | klick, visningar och position per sida och sökord |
| App Store Connect | befintliga nycklar från Releases | visningar av produktsidan, nedladdningar, konvertering |
| Google Play Console | befintliga nycklar från Releases | samma sak |
| Webbanalys (Plausible, GA4, PostHog) | API-nyckel i nyckelringen | besök, källor, registreringar |

Agenten läser bara och skriver ingenting. Saknas en källa föreslår den posten med `suggest_infra`.

## Steg 4: sidan Tillväxt

Ett eget ställe per projekt där allt som rör marknadsföringen samlas, så att det inte ligger utspritt på kort som stängs. Det blir en flik i toppraden bredvid Kontoret, Planer och Releases. Fliken syns när projektet har en agent med rollen Tillväxt, på samma sätt som Releases syns med `hasReleases`.

### Det som visas

| Del | Innehåll |
|---|---|
| **Översikt** | Den godkända positioneringen, målet just nu (till exempel "100 aktiva användare till mars"), några nyckeltal med trend och de närmaste sakerna som väntar på ägaren. |
| **Utkast** | Allt agenten har skrivit, per kanal (blogg, Instagram, TikTok, LinkedIn, X, Reddit, nyhetsbrev, butikstext), med status: *förslag*, *godkänt*, *publicerat* eller *kastat*. Ett godkänt utkast har en kopieringsknapp och en knapp för att markera det som publicerat, med länk till inlägget. Bilder och manus ligger med. |
| **Kampanjer** | Namn, mål, period, kanaler och budskap, de utkast som hör till och resultatet efteråt. En kampanj kan vara en lansering, en ny funktion eller en säsong. |
| **Trådar** | Diskussioner där målgruppen pratar, med länk, varför de passar och ett förslag på svar. Ägaren markerar dem som *svarat* eller *hoppa över*. |
| **Statistik** | Mätvärden per källa under Infrastruktur (Search Console, butikerna, webbanalys) över tid, och en markering när ett utkast publicerades eller en kampanj startade, så att man ser vad som gjorde skillnad. |
| **Experiment** | Hypotes, vad som mäts, slutdatum och slutsats. Ett avslutat experiment sparas som lärdom. |

Längre planer, till exempel en lanseringsplan, kan bli en plan under Planer, kopplad till en kampanj, i stället för att bygga en egen planvy.

### Data

- Allt sparas lokalt i kontrollrummets SQLite (`server/db.ts`) per projekt, aldrig i repot. Utkast och kampanjer gäller ett visst projekt, och repot är publikt.
- Nya tabeller: `growth_drafts`, `growth_campaigns`, `growth_threads`, `growth_metrics` och `growth_experiments`, alla med `team`.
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

## Kostnad

- Ett dagligt kort på Sonnet, med några frågor till konsulter. Varje konsultfråga kostar API-pengar hos leverantören. Ge rutinen en egen dagsgräns för konsulter, som Copilot-gränsen per kort och dag.
- Börja med text och stillbilder. Video är dyrt och kräver mest av ägaren att granska.

## Ordning

1. Rollen (klar som utkast). Prova den för hand på ett projekt i en vecka.
2. Sidan Tillväxt med utkast och trådar, och verktygen `save_draft` och `save_thread`. Det ger mest nytta direkt, även utan schema.
3. Rutinerna (`server/routines.ts`, `project.ts`, inställningsvyn).
4. Kampanjer och experiment på sidan.
5. Search Console och butiksstatistik som källor, och statistiken på sidan.
