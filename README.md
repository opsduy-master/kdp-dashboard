# KDP Dashboard

Ein privates Dashboard für deine Bücher auf **amazon.de**, **amazon.com**, **amazon.co.uk**, **amazon.es** und **amazon.fr**: Preis, Bewertung, Anzahl der Rezensionen,
BSR (Haupt- und Unterkategorien) und Verkäufe, Tantiemen und KENP auf einer Seite, ohne Amazon oder KDP öffnen zu müssen.

- **Amazon-Daten** (Preis, Bewertung, Rezensionen, BSR) werden automatisch abgerufen: Alle 15 Minuten läuft ein Job,
  der die fälligen Bücher aktualisiert (jedes Buch standardmäßig etwa alle 3 Stunden). Der Verlauf wird gespeichert (BSR-Chart, Rezensionen-Chart, Veränderungen 24 h / 7 Tage).
- **Verkäufe** kommen aus deinen KDP-Berichten (XLSX), die du per Drag & Drop hochlädst. KDP hat keine offizielle API.
  Mehrfaches Hochladen desselben Zeitraums überschreibt die Werte und zählt nichts doppelt.
- Läuft vollständig auf **Netlify** (Static Site + Functions + Scheduled Function + Netlify Blobs als Speicher). Keine Datenbank, kein Server.

## Einrichtung auf Netlify

1. Dieses Repo bei Netlify verbinden: **Add new site → Import an existing project → GitHub → kdp-dashboard**.
   Die Build-Einstellungen kommen aus der `netlify.toml`, du musst nichts eintragen.
2. Unter **Site configuration → Environment variables** anlegen:
   | Variable | Wert |
   |---|---|
   | `DASHBOARD_PASSWORD` | ein langes Passwort für das Dashboard (**Pflicht**) |
   | `SCRAPERAPI_KEY` o. Ä. | *optional*, siehe „Wenn Amazon blockiert“ |
3. Neu deployen (**Deploys → Trigger deploy**).
4. Seite öffnen, mit dem Passwort anmelden, **+ Buch** klicken und die ASIN eintragen (steht in der Amazon-URL nach `/dp/`).
   Bei „Weitere IDs“ kannst du eBook-ASIN und Taschenbuch-ISBN ergänzen, damit Verkäufe aller Ausgaben zum Buch gezählt werden.
5. In KDP unter **Berichte** den Tantiemen- oder Bestellbericht als XLSX herunterladen und über **⇪ KDP-Report** hochladen.
   IDs aus dem Report, die keinem Buch zugeordnet sind, zeigt das Dashboard unter der Tabelle an. Dort kannst du sie mit einem Klick zuordnen.

## KDP-Berichte automatisch aus Google Drive

Statt den Bericht jedes Mal hochzuladen, kann das Dashboard die **neueste `KDP_Dashboard-*.xlsx`** aus einem Google-Drive-Ordner
selbst holen: bei jedem Klick auf **„Jetzt aktualisieren“** und stündlich im Hintergrund. Heruntergeladen wird nur, wenn sich die Datei
geändert hat. Da sich Zeiträume überschneiden dürfen, werden bereits importierte Tage einfach aktualisiert.

Der Zugriff läuft über ein kleines Google Apps Script unter deinem Konto, ohne Google-Cloud-Projekt:

1. [script.google.com](https://script.google.com) → **Neues Projekt**, Namen vergeben (z. B. „KDP Dashboard Export“).
2. Den Inhalt von [`google-apps-script/KDP_Dashboard_Export.gs`](google-apps-script/KDP_Dashboard_Export.gs) einfügen.
   `FOLDER_ID` ist bereits dein Ordner. `TOKEN` durch ein langes, zufälliges Geheimnis ersetzen und speichern.
3. **Bereitstellen → Neue Bereitstellung** → Zahnrad → **Web-App**, *Ausführen als*: **Ich**, *Zugriff*: **Jeder** → Bereitstellen.
   Beim ersten Mal den Zugriff auf Google Drive erlauben. (Zugriff „Jeder“ ist nötig, damit Netlify die Web-App ohne Google-Login
   aufrufen kann; ohne den richtigen Token liefert sie nichts aus.)
4. Die angezeigte **Web-App-URL** (endet auf `/exec`) und den Token in Netlify eintragen und neu deployen:

   | Variable | Wert |
   |---|---|
   | `DRIVE_SCRIPT_URL` | `https://script.google.com/macros/s/…/exec` |
   | `DRIVE_SCRIPT_TOKEN` | derselbe Token wie im Script |

5. Im Dashboard unter **⚙ → KDP-Berichte aus Google Drive → Neueste Datei jetzt importieren** testen.

**Wichtig:** Eine Web-App läuft immer mit der Code-Version, die beim Bereitstellen gespeichert wurde. Änderst du danach etwas am
Script (z. B. den `TOKEN`), musst du unter **Bereitstellen → Bereitstellungen verwalten → ✎ Bearbeiten → Version: „Neue Version“ →
Bereitstellen** eine neue Version veröffentlichen. Die URL bleibt dabei gleich.

Meldet das Dashboard „Token stimmt nicht überein“, zeigt es die Länge und das erste Zeichen beider Tokens. So erkennst du, auf welcher
Seite der falsche Wert steht, ohne dass der Token selbst angezeigt wird.

## Werbung (Amazon Ads / Sponsored Products)

Sponsored-Products-Berichte (z. B. **Targeting-Bericht** oder **Keyword-Bericht** als XLSX) werden genauso eingelesen: automatisch die
neueste `Sponsored_Products*.xlsx` aus dem Google-Drive-Ordner (dafür Apps Script **Version 3** bereitstellen) oder per **⇪ KDP-Report**.

- Die Berichte enthalten keine ASIN. Deshalb wird jede **Kampagne einem Buch zugeordnet**: unter **⚙ → Kampagnen zuordnen**. Das Dashboard
  schlägt anhand des Kampagnennamens ein Buch vor, mit **✓ Übernehmen** wird es gespeichert. Erst dann erscheinen Werbekosten, ACOS und
  TACoS in der Bücher-Tabelle. Solange Kampagnen mit Ausgaben offen sind, steht unter der Tabelle ein Hinweis.
- Die Kennzahl **„Ergebnis nach Werbung“** ist Tantiemen (EUR) minus Werbekosten im gewählten Zeitraum.

### Kennzahlen und Formeln

| Kennzahl | Formel | Wo |
|---|---|---|
| **Umsatz** | Netto verkaufte Einheiten × *Ø Angebotspreis ohne Steuer* aus dem KDP-Bericht (fehlt er: *Ø Listenpreis ohne Steuer*). KENP zählt mit seinen Tantiemen. USD → EUR zum EZB-Kurs. | Basis für TACoS und Break-even |
| **TACoS** | Werbekosten ÷ Gesamtumsatz (organisch + Werbung) | Kachel (gesamt, darunter je Marktplatz mit Werbung) und Spalte je Buch |
| **Break-even-ACOS** | Tantiemen ÷ Umsatz je verkauftem Exemplar (= Marge in %), aus allen importierten Verkäufen des Buchs | Spalte je Buch; der ACOS daneben ist grün, wenn er darunter liegt, rot, wenn darüber |
| **Ergebnis** | Tantiemen − Werbekosten (EUR) im Zeitraum | Kachel gesamt und Spalte je Buch |
| **Organischer Anteil** | (Einheiten laut KDP − Einheiten über Werbeklicks laut Amazon Ads) ÷ Einheiten | Kachel; je Buch unter „Einheiten“ |
| **7 Tage** | Einheiten der letzten 7 Tage, Pfeil ggü. den 7 Tagen davor (unabhängig vom gewählten Zeitraum) | Spalte je Buch |
| **Ø / Tag (7 T.)** | Einheiten der letzten 7 Tage ÷ 7, Pfeil ggü. dem Ø der 7 Tage davor | Spalte je Buch (ersetzt die KENP-Spalte) |

Hinweise: Werbeumsätze und Werbe-Einheiten rechnet Amazon Ads 14 Tage nach dem Klick zu, KDP nach Tantiemendatum. Organisch/Werbung
ist deshalb eine Näherung. KDP-Zeilen, die vor Einführung der Preisspalte importiert wurden, haben keinen Umsatz gespeichert. Für sie
schätzt das Dashboard den Umsatz mit dem aktuellen Amazon-Preis der Ausgabe (amazon.de ohne 7 % MwSt.) und zeigt den geschätzten Anteil
in der TACoS-Kachel an. Ein erneuter Import des Zeitraums ersetzt die Schätzung durch die echten Werte.

## Sprachen und Marktplätze

- **Ansicht „Nach Sprache“** (Standard): Die Büchertabelle ist in Deutsch, Englisch, Spanisch und Französisch gegliedert, jede Gruppe mit
  Summenzeile. Sortiert wird innerhalb der Gruppen. **„Gesamtübersicht“** zeigt alle Bücher in einer Liste mit der Spalte „Sprache“,
  sortiert wird über alle hinweg.
- Die Sprache folgt dem Hauptmarktplatz (amazon.com und amazon.co.uk = Englisch) und lässt sich im Buch-Dialog (✎) ändern.
- **Mehrere Marktplätze je Buch:** Im Dialog unter „Weitere Marktplätze“ ankreuzen, z. B. amazon.co.uk bei der englischen Ausgabe. Unter dem
  Buch erscheint dann eine Zeile „davon“ mit Preis, BSR, Bewertungen, Verkäufen und Werbung dieses Marktplatzes. Die Buchzeile enthält
  immer die Verkäufe aller Marktplätze. Jeder Marktplatz ist ein eigener Amazon-Abruf (Credits beim Scraping-Dienst).
- Der Filter **Marktplatz** gilt für Verkäufe **und** Werbung.
- **Werbeberichte aus UK, Spanien, Frankreich:** wie den deutschen Bericht in den Drive-Ordner legen, mit Länderkürzel am Ende:
  `Sponsored_Products_Targeting_Bericht_UK.csv`, `…_ES.csv`, `…_FR.csv` (XLSX geht auch). Nötig ist Apps Script ab **Version 7**.
  Je Dateiname wird nur die neueste Datei gelesen. Die Kampagnen erscheinen als „… [UK]“, „… [ES]“, „… [FR]“.

## Bücher auf amazon.com (USD)

- Beim Hinzufügen (**+ Buch**) oder Bearbeiten (✎) den **Hauptmarktplatz** wählen. Preis, Bewertungen und BSR
  werden dann von der jeweiligen Produktseite gelesen (US-Zahlenformat, Preise in USD). Bestehende Bücher bleiben auf amazon.de.
- Verkäufe von Amazon.com kommen wie gewohnt aus dem KDP-Bericht (Spalte *Marketplace*/*Währung*; fehlt die Währung, wird sie aus dem
  Marktplatz abgeleitet).
- **Umrechnung in EUR:** Tantiemen, Werbekosten und „Ergebnis nach Werbung“ werden zum aktuellen **EZB-Referenzkurs** in EUR summiert
  (abgerufen höchstens alle 12 Stunden, angezeigt unter **⚙ → Wechselkurs**). Der Originalbetrag in USD steht jeweils darunter.
  Einen festen Kurs kannst du per Umgebungsvariable setzen, z. B. `FX_USD=1.08` (USD pro 1 EUR).
- **US-Werbebericht aus Google Drive:** Den Sponsored-Products-Bericht der US-Konsole mit `_US` am Ende oder `US_` am Anfang
  des Namens ablegen, als XLSX oder CSV (z. B. `Sponsored_Products_Targeting_Bericht_US.csv`), und das Apps Script in **Version 5**
  bereitstellen. Hochladen über **⇪ KDP-Report** geht auch ohne.
  US-Kampagnen erscheinen als „… [US]“ (aus der Spalte „Land der Kampagne“) und werden nur US-Büchern vorgeschlagen.
- Mit einem Scraping-Dienst laufen amazon.com-Abrufe automatisch über US-IPs.
- **Mehrere KDP-Konten:** Liegen pro Tag mehrere `KDP_Dashboard-*.xlsx` im Ordner (z. B. ein Bericht je KDP-Konto), liest das
  Dashboard ab Apps Script **Version 7** alle Berichte der letzten 7 Tage (erst die Liste, dann jede Datei einzeln) und führt sie zusammen. Mit älteren Versionen wird nur die
  zuletzt abgelegte Datei gelesen, der andere Bericht fehlt dann.

## Link zum Amazon-Tantiemen-Dashboard

**Amazon Tantiemen ↗** (neben den Filtern) öffnet das Dashboard von KDP Reports in einem neuen Tab, die Anmeldung läuft dort bei Amazon.
Daneben steht, von wann der letzte KDP-Bericht aus Google Drive ist und bis zu welchem Tag Verkäufe vorliegen. Ist der Bericht älter als
2 Tage oder gab es beim Import einen Fehler, wird die Zeile farbig hervorgehoben.

## Wenn Amazon blockiert (HTTP 503 / Captcha)

Die Daten werden von den öffentlichen Produktseiten gelesen. Amazon weist Anfragen aus Rechenzentren (also auch von Netlify/AWS)
häufig mit **HTTP 503** oder einem Captcha ab. Das Dashboard tut, was ohne Fremddienst möglich ist: Es sendet die Header eines echten
Chrome-Browsers, baut über die Startseite eine Cookie-Sitzung auf und versucht es bei Ablehnung einmal mit frischer Sitzung.
Fehlgeschlagene Bücher werden mit wachsendem Abstand erneut versucht (30 min, 1 h, 2 h …), die zuletzt erfolgreichen Werte bleiben stehen.

Ob es klappt, siehst du unter **⚙ → Abruf testen**: Dort wird jeder Schritt mit HTTP-Status angezeigt.

Wenn weiterhin 503 kommt, ist ein **Scraping-Dienst** die zuverlässige Lösung (Anfragen laufen über Privat-IPs in Deutschland).
Es reicht, **eine** dieser Variablen in Netlify zu setzen (Site configuration → Environment variables) und neu zu deployen:

| Variable | Dienst |
|---|---|
| `SCRAPERAPI_KEY` | [ScraperAPI](https://www.scraperapi.com) |
| `SCRAPINGBEE_KEY` | [ScrapingBee](https://www.scrapingbee.com) (nutzt Premium-Proxys) |
| `SCRAPEDO_TOKEN` | [Scrape.do](https://scrape.do) |
| `SCRAPER_URL_TEMPLATE` | beliebiger anderer Dienst, `{url}` wird durch die Amazon-URL ersetzt |

Weitere optionale Variablen:

| Variable | Wirkung |
|---|---|
| `SCRAPER_MODE` | `proxy` (Standard, sobald ein Dienst gesetzt ist): immer über den Dienst. `fallback`: erst direkt, nur bei Ablehnung über den Dienst (spart Credits). `direct`: Dienst ignorieren. |
| `REFRESH_INTERVAL_HOURS` | wie oft jedes Buch abgefragt wird (Standard `3`). Mit einem Gratis-Kontingent lieber `6`–`12` wählen. |

**Credits abschätzen:** Bücher × (24 / Intervall) × 30 Tage, also z. B. 5 Bücher alle 6 Stunden ≈ 600 Abrufe pro Monat.
Manche Dienste berechnen für Amazon mehrere Credits pro Abruf, das steht in deren Preisliste.

Hinweis: Automatisiertes Auslesen von Amazon-Seiten ist laut Amazons Nutzungsbedingungen nicht vorgesehen. Das Dashboard fragt nur
deine eigenen Bücher in sehr geringer Frequenz ab, die Nutzung erfolgt aber auf eigenes Risiko.

## Lokal entwickeln

```bash
npm install
npm test                       # Parser-Tests (Amazon-Seite & KDP-Report)
echo "DASHBOARD_PASSWORD=test" > .env
npx netlify-cli dev            # http://localhost:8888
```

## Aufbau

| Pfad | Zweck |
|---|---|
| `public/` | Dashboard (HTML/CSS/JS, Chart.js, SheetJS zum Lesen der XLSX im Browser) |
| `public/kdp-parser.js` | erkennt KDP-Berichte (englische & deutsche Spalten, eBook/Taschenbuch/Hardcover/KENP) |
| `netlify/lib/drive-import.mjs` | holt die neueste `KDP_Dashboard-*.xlsx` über das Apps Script und importiert sie |
| `google-apps-script/KDP_Dashboard_Export.gs` | Apps Script (Web-App), das die Datei aus Google Drive ausliefert |
| `netlify/functions/api.mjs` | API unter `/api/*` (Daten, Bücher, manueller Abruf, Verkaufsimport), passwortgeschützt |
| `netlify/functions/scheduled-refresh.mjs` | Job alle 15 Minuten, ruft fällige Bücher ab |
| `netlify/lib/fetch-amazon.mjs` | Abruf: Browser-Header, Cookie-Sitzung, Wiederholung, Scraping-Dienste |
| `netlify/lib/scrape.mjs` | Auswertung der Amazon-Produktseite (de, com, co.uk, es, fr) |
| `public/markets.js` | Marktplätze, Sprachen und ihre Zuordnung (Browser und Functions) |
| `netlify/lib/store.mjs` | Speicherung in Netlify Blobs |

Wenn Amazon das Seitenlayout ändert und Werte fehlen, liegen die Selektoren gesammelt in `netlify/lib/scrape.mjs`.

## Testleser (familydoku.com)

Die Karte „Testleser“ zeigt die Anmeldungen aus MailerLite (Gruppe „Testleser Zusage“) mit Plätzen je Buch und ob eine Rückmeldung kam.
Der Scheduled-Job prüft alle 15 Minuten auf neue Anmeldungen/Rückmeldungen und schickt dann eine E-Mail an das Google-Konto, dem das Apps Script gehört.

Einrichtung:
1. In Netlify (Site des Dashboards) `MAILERLITE_TOKEN` setzen (derselbe Token wie bei familydoku.com) und neu deployen.
2. Apps Script auf **Version 8** bringen (Code aus `google-apps-script/KDP_Dashboard_Export.gs` einfügen, bestehende Bereitstellung bearbeiten → „Neue Version“). Beim Speichern einmal die neue Berechtigung „E-Mails in Ihrem Namen senden“ erlauben.

Beim ersten Lauf merkt sich das Dashboard nur den Stand, E-Mails kommen erst für spätere Anmeldungen.
