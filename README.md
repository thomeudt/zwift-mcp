# Zwift MCP

Der Server verbindet Claude und ChatGPT über Streamable HTTP mit deinem Training.
Er erstellt Zwift-Workouts, plant sie über intervals.icu und verarbeitet Fahrten,
Gym-Sätze und Tagesdaten in MetricCore. Die 23 standardmäßig aktiven Tools sind
über `https://<deine-domain>/mcp` erreichbar.

## Einrichtung

1. Verwende Node.js 24 und npm. Kopiere `.env.example` nach `.env` und beschränke
   den Zugriff mit `chmod 600 .env`. Lege `PUBLIC_BASE_URL` als öffentliche HTTPS-Adresse
   ohne abschließenden Schrägstrich, Pfad oder `/mcp` fest. Diese Adresse heißt unten `<BASE>`.
2. Erzeuge mit `openssl rand -base64 32` den Wert für `TOKEN_ENC_KEY`. Bewahre ihn getrennt
   von der SQLite-Sicherung auf. Ohne ihn sind gespeicherte Google-Refresh-Tokens und der
   automatisch erzeugte Signaturschlüssel unbrauchbar. Lasse `JWT_SIGNING_KEY` für das
   persistente ES256-Schlüsselpaar leer. Alternativ unterstützt die Variable einen
   separaten zufälligen Base64-Schlüssel mit mindestens 32 Byte für HS256.
3. Ergänze im **bestehenden Google-Webclient von MetricCore** die autorisierte Redirect-URI
   `<BASE>/oauth/google/callback`. Trage dessen `GOOGLE_CLIENT_ID` und
   `GOOGLE_CLIENT_SECRET` ein. Setze `ALLOWED_EMAILS` auf deine verifizierte Google-Adresse.
   Das Konto muss auch bei MetricCore freigeschaltet sein.
4. Stelle das Google-Projekt für den Dauerbetrieb auf **In production**.
   Google nennt für externe Projekte im Testmodus sieben Tage Refresh-Token-Laufzeit,
   nimmt reine Basis-Scopes wie die hier verwendeten `openid email profile` aber aus.
   Für diese Scopes ist keine Prüfung sensibler Berechtigungen nötig.
   Siehe [Google zur Lebensdauer](https://developers.google.com/identity/protocols/oauth2#expiration)
   und [Google zur Prüfung](https://support.google.com/cloud/answer/13464323).
5. Erzeuge in den Einstellungen von intervals.icu unter „Developer Settings“ einen
   API-Key. Setze `INTERVALS_API_KEY` und deine Athleten-ID `INTERVALS_ATHLETE_ID`
   (z. B. `i12345`). Verbinde Zwift in intervals.icu und aktiviere die Übertragung
   geplanter Workouts und den Import von Aktivitäten. Gleiche die Rad-FTP in Zwift
   und intervals.icu ab. Standard für `INTERVALS_WORKOUT_TYPE` ist `VirtualRide`.
6. Verwende zunächst genau eine E-Mail-Adresse. Der erste Zugriff auf intervals.icu
   bindet den konfigurierten Athleten an dieses Google-Konto. Die übrigen Daten sind
   ebenfalls nach Google-`sub` getrennt. Details stehen in [den Annahmen](docs/ASSUMPTIONS.md).

## Lokaler Betrieb

```sh
npm ci
npm run check
npm run build
npm start
```

`npm run dev` startet den TypeScript-Watcher. `npm run check` führt ESLint ohne
erlaubte Warnungen, Prettier, Typecheck und Vitest aus. Für den Integrationstest
muss ein temporärer Loopback-Port verfügbar sein. `npm run lint:fix` und
`npm run format` korrigieren automatisch behebbare Probleme.

## Proxmox mit Docker Compose

Verwende eine Linux-VM mit Docker und Compose. Als Startgröße für einen Nutzer
sind 2 vCPU, 2 GiB RAM und 16 GiB Speicher vorgesehen. Der Build läuft auf der
VM, damit das native SQLite-Modul zur Architektur des Gasts passt.

Übertrage das Projekt ohne lokale Geheimnisse aus dem Projektordner auf die VM.
Ersetze das SSH-Ziel durch das Konto mit Docker-Zugriff.

```sh
TARGET=benutzer@vm
ssh "$TARGET" 'mkdir -p ~/zwift-mcp'
tar -cf - .dockerignore .npmrc .env.example Dockerfile compose.yaml package.json package-lock.json tsconfig*.json src |
  ssh "$TARGET" 'tar -xf - -C ~/zwift-mcp'
```

Lege auf der VM in `~/zwift-mcp` die oben beschriebene `.env` an.
Der folgende Befehl erzeugt die Datei nur beim ersten Aufruf.

```sh
cd ~/zwift-mcp
umask 077
test -e .env || cp .env.example .env
```

Der Standard `BIND_ADDRESS=127.0.0.1` passt zu einem HTTPS-Proxy oder Tunnel,
der direkt auf der VM läuft. Bei einem separaten Proxy setze in `.env`
`BIND_ADDRESS` auf die feste LAN-IP der VM. Erlaube in der Proxmox-Firewall
den Zugriff auf `HOST_PORT` (Standard 8080) nur von der Proxy-IP. Veröffentliche
den HTTP-Port nicht im Internet. Compose setzt intern Port 8080 und speichert
SQLite in einem benannten Volume unter `/app/data`.

Starte nach dem Ausfüllen der Konfiguration den Dienst. Dieselben Befehle
aktualisieren ihn nach einer erneuten Übertragung des Projekts.

```sh
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps
docker compose logs --tail 30
```

Der Healthcheck prüft die OAuth-Challenge von `/mcp`. Für Backups sichere
das Volume und die Schlüssel getrennt. `docker compose down` behält das Volume.
Die Option `--volumes` würde auch die gespeicherten Daten löschen.

## Docker und HTTPS

```sh
docker build -t zwift-mcp:local .
docker run -d --name zwift-mcp --restart unless-stopped \
  --env-file .env -p 127.0.0.1:8080:8080 \
  -v zwift-mcp-data:/app/data zwift-mcp:local
```

Die Befehle verwenden den Standardport und `DB_PATH=./data/zwift-mcp.sqlite`.
Der Container läuft als Benutzer `node`. Bei einem Bind-Mount braucht er
Schreibrechte im Datenverzeichnis. Sichere die Datenbank inklusive WAL konsistent
und schütze die Sicherungen wie Gesundheitsdaten.

Betreibe genau eine Instanz hinter einem TLS-Reverse-Proxy. Leite **alle Pfade**
einschließlich `/.well-known/`, `/register`, `/authorize`, `/oauth/google/callback`
und `/token` weiter. Der Proxy muss eingehende Forwarding-Header überschreiben
und `Authorization`, `Origin` und Cookies durchreichen. Vermeide Zugriffslogs mit
Query-Strings, Headern oder Bodies. Beispiel für ein Caddyfile auf dem Docker-Host

```caddyfile
zwift-mcp.example.de {
    reverse_proxy 127.0.0.1:8080
}
```

Prüfe mit `curl -i https://zwift-mcp.example.de/mcp` die Antwort `401` samt
`WWW-Authenticate`. Unter `/.well-known/oauth-authorization-server` muss der
öffentliche HTTPS-Issuer stehen. Anfragen mit gültigem Token verwenden POST.
Der zustandslose Transport bietet keinen separaten SSE-Kanal über GET.

## Claude und ChatGPT verbinden

- **[Claude](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)**.
  Öffne Einstellungen → Connectors → Custom Connector. Trage `<BASE>/mcp` ein,
  wähle OAuth und Claudes OAuth-Client (CIMD) oder automatische Registrierung (DCR).
  Verbinde den Connector und melde dich mit dem freigegebenen Google-Konto an.
- **[ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)**.
  Aktiviere bei Bedarf den Entwicklermodus oder lasse ihn im Workspace freischalten.
  Erstelle unter Apps bzw. Connectors eine eigene App mit `<BASE>/mcp` und OAuth.
  Verwende [CIMD oder DCR](https://developers.openai.com/plugins/build/auth),
  schließe die Google-Anmeldung ab und aktiviere die App im Chat.
  Schreibzugriffe hängen von Tarif, Workspace und Freigaben ab. Die Lesetools
  lassen sich unabhängig davon nutzen.

Bei manueller Registrierung hinterlege in `STATIC_CLIENTS` ein JSON-Array
und gib dieselbe ID und dasselbe Secret im Client ein. Verwende für ChatGPT exakt
die angezeigte Redirect-URI. Beispiel für Claude mit Platzhalter

```json
[
  {
    "client_id": "claude-private",
    "client_secret": "REPLACE_WITH_RANDOM_SECRET",
    "redirect_uris": ["https://claude.ai/api/mcp/auth_callback"]
  }
]
```

Die Standardliste `ALLOWED_REDIRECT_HOSTS=claude.ai,chatgpt.com` gilt für alle
Registrierungsarten. Ergänze `localhost` nur für lokale Tests. Die Anmeldung nutzt
PKCE S256. Access-Tokens gelten eine Stunde. Refresh-Tokens rotieren mit 30 Tagen
Laufzeit. Wiederverwendung sperrt die zugehörige Token-Familie. Bei widerrufener
Google-Freigabe den Connector neu verbinden.

## Erste Schritte im Chat

- „Zeige mein Athletenprofil und die letzten sieben Tage mit VirtualRide.“
- „Erstelle 60 Minuten Zone 2 mit Warm-up und Cooldown. Zeige mir IF und TSS.
  Plane die Einheit nach meiner Bestätigung für morgen ein.“
- „Lies mein Gym-Training von heute. Ergänze einen Satz Kniebeugen mit 8 Wiederholungen
  und 60 kg.“ Prüfe vor einem erneuten Versuch mit `gym_get`, ob der Satz gespeichert wurde.
- „Übernimm die letzte Zwift-Fahrt in den heutigen Trainingstag und zeige die Änderungen.“
- „Vergleiche mein FTP-Ziel im Coach-Dashboard mit der Arbeits-FTP.“

| Bereich       | Tools                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------- |
| Workouts      | `workout_build`, `workout_schedule`, `workout_list`, `workout_delete`                    |
| Fahrten       | `activity_list`, `activity_get`, `activity_streams`, `activity_compare`, `training_load` |
| Profil        | `athlete_profile`, `athlete_set_ftp`                                                     |
| Tagesplanung  | `save_daily_plan`, `get_daily_plan`, `list_daily_plans`, `compare_daily_plan`            |
| Trainingstage | `log_list`, `log_write`, `gym_get`, `gym_append_sets`                                    |
| MetricCore    | `weight_series`, `nutrition_summary`, `body_measurements`, `coach_dashboard`             |

`workout_build` erhält `name`, optional `description` und `steps`. Für 70 % FTP
verwende z. B. `{"type":"steady","sec":600,"power":0.7,"cadence":90}`.
Übergebe die erhaltene `workout_id` an `workout_schedule` oder sende ein
Inline-Workout als `workout`. Für den manuellen Export mit `target=local`
lies die zurückgegebene XML-Ressource und speichere sie als `.zwo` in
`Dokumente/Zwift/Workouts/<ID>`. Mit `rescale=false` geht das ohne Profilabruf.

`athlete_set_ftp` mit `kind=work` ändert die lokale Arbeits-FTP. Nach einem Test
setzt `kind=reference` die Referenz auch in intervals.icu. Stelle danach denselben
Wert in Zwift ein. Prüfe bei `reschedule_future=true` die Listen `updated`,
`skipped` und `failed`.

`log_write` führt Objekte tief zusammen. Explizit übergebene Arrays ersetzen
die jeweilige Liste. Zum Anhängen von Sätzen nutze `gym_append_sets`.
Der Parameter `ride_from_activity_id` übernimmt Fahrtdaten ins angegebene Datum.

Clients mit Unterstützung für Ressourcen können `zwift://athlete/zones`,
`zwift://workouts/{id}.zwo` und `zwift://plan/week` lesen. Die Prompts heißen
`z2_session`, `post_ride` und `weekly_review`.

## Tagespläne und Soll-Ist-Vergleich

Aktualisiere zuerst das MetricCore-Backend, installiere seine Abhängigkeiten
mit `npm ci` und starte den Dienst neu. Es legt die Tabelle `daily_plans` beim
Start in der vorhandenen SQLite-Datenbank an. Sichere die Datenbank zuvor.
Die vorhandene Tabelle `actuals` bleibt unverändert. Aktualisiere danach den
MCP-Container wie oben beschrieben und lade die Tools im Connector neu.

- `save_daily_plan` erwartet unter `plan` ein vollständiges
  [DAY_PLAN-v1-Objekt](test/fixtures/day-plan.json). Pro Konto und Datum
  existiert ein Plan. Der Aufruf ersetzt ihn vollständig. Lies vor einer
  Änderung den gespeicherten Stand und verwende für die Änderung `status: "updated"`.
- `get_daily_plan` und `compare_daily_plan` verwenden ohne `date` den heutigen Tag.
  Ohne Plan ist `plan` gleich `null`. Fehlt eine der beiden Seiten, liefert
  der Vergleich die vorhandene Seite und `comparison: null`.
- `list_daily_plans` erwartet `from` und `to` als ISO-Datum und liefert die
  gespeicherten Pläne für bis zu 366 Tage inklusive beider Grenzen.
- `compare_daily_plan` berechnet IST minus SOLL für Satzanzahl, Fahrtdaten
  und Makros. Ein positiver Wert bei der Pulsdrift bedeutet eine Überschreitung
  des Grenzwerts in Prozentpunkten. Fehlende Messwerte bleiben `null`.

Beispiel für den Chat

> Lies zuerst meinen Plan für morgen. Übernimm die besprochenen Änderungen
> und speichere den vollständigen Tagesplan nach meiner Bestätigung.
> Vergleiche außerdem das heutige Training mit den heutigen Vorgaben.

Das Speichern eines Tagesplans löst weder einen Kalender-Upload noch eine
Änderung der Ist-Daten oder der FTP aus. Nutze dafür getrennt
`workout_schedule`, `log_write` oder `athlete_set_ftp`.
