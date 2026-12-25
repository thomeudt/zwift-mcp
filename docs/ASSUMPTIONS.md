# Annahmen und Grenzen

## Betrieb und Authentifizierung

- Eine Instanz mit SQLite und einem vorgeschalteten vertrauenswürdigen Proxy.
  Der MCP-Transport ist zustandslos. OAuth-Codes, Registrierungen und
  verschlüsselte OIDC-Refresh-Tokens bleiben in SQLite. OIDC-Access-Tokens liegen
  nur bis zum Ablauf im Prozessspeicher. ID-Tokens werden ausschließlich zur
  Identitätsprüfung genutzt und nie an MetricCore als API-Bearer gesendet.
- Nutzer werden beim MCP anhand des OIDC-Ausstellers und Subjects getrennt.
  MetricCore erhält den nutzerdelegierten Access-Token für seine registrierte
  Resource-URI und muss (iss, sub), Audience, Ablaufzeit und Scopes selbst
  validieren sowie den signierten Gruppen-Claim gegen seine Invite-Allowlist
  prüfen. MCP verwendet in OIDC-Mode keine E-Mail-Allowlist; E-Mail ist optional
  und dient nicht zur Autorisierung. MCP sendet keine User-ID-Header.
- MetricCore ist System of Record für Intervals-Verbindung, Planner-FTP,
  Workout-Dokumente und Schedule-Metadaten. Intervals-Schlüssel verbleiben im
  per-user Secret Store des Backends. MCP hat weder globale Intervals-Zugangsdaten
  noch einen globalen Fallback. Bestehende Planner-Datensätze in einer älteren
  lokalen SQLite-Datei werden nicht importiert, geändert oder gelöscht; es wurde
  keine persistente Datenbankmigration ausgeführt.
- Upstream-OIDC-Metadaten werden vom konfigurierten HTTPS-Issuer geladen und
  Issuer/Endpunkte/JWKS streng validiert. Der Authorization-Code-Flow verwendet
  PKCE S256, state, nonce, einen Secure-Browser-Cookie, ID-Token-Prüfung und
  eine Account-Allowlist. Der Access-Token wird mit `resource` und konfigurierten
  API-Scopes angefordert und ausschließlich an MetricCore gesendet.
- Google bleibt vorübergehend als `AUTH_PROVIDER=google` auswählbar. Google kann
  keinen MetricCore-Resource-Token ausstellen; MetricCore-Aufrufe werden deshalb
  geschlossen abgewiesen. Die Aktivierung von Google erzeugt keinen unsignierten
  oder globalen Delegations-Fallback.
- CIMD verwendet öffentliche HTTPS-Ziele am Standardport mit Dokumentpfad, ohne
  Weiterleitungen. Die Adressprüfung erfolgt beim Verbindungsaufbau. Der Cache gilt
  fünf Minuten. Der Server unterstützt öffentliche Clients und statische Clients mit
  `client_secret_post`. `/authorize` gibt den Client-State unverändert zurück.
  MCP-interne State/Nonce-Werte und Browserbindung laufen nach zehn Minuten ab;
  OAuth-Codes gelten 60 Sekunden. Token-Anfragen dürfen die bereits gebundene
  Resource-URI weglassen.

## Workouts und Fahrten

- Profil und Zonen lesen gespeicherte FTP-Werte ohne Schreibzugriff. Fehlende
  Werte werden nur für die Antwort aus `Ride.ftp` abgeleitet; sie können sich
  ändern, bis ein schreibender Vorgang sie in MetricCore initialisiert. Eine
  separate Indoor-FTP bleibt unverändert. Die Zonengrenzen gelten als Prozent
  der Working FTP.
- Workout-Eingaben sind Anteile der Working FTP. Bei `rescale=true` multipliziert
  MCP sie mit `working_ftp / reference_ftp` und rundet auf drei Nachkommastellen:
  Die ZWO-Zielwerte beziehen sich damit auf die Reference FTP in Zwift. Bei
  `rescale=false` bleiben die Anteile unverändert; die aufrufende Person muss
  selbst sicherstellen, dass Zielgerät und Eingabebasis zusammenpassen.
- IF und TSS sind Schätzungen anhand der geplanten Zielwerte, keine gemessenen
  Fahrtdaten. Rampen enthalten beide Endpunkte; bei einer Sekunde zählt der
  Anfangswert. Über sämtliche Schritte hinweg werden sekündliche Zielwerte in
  vollständigen gleitenden 30-Sekunden-Fenstern gemittelt. Die vierte Wurzel
  des mittleren Wertes der vierten Potenzen dieser Mittel ergibt den geschätzten
  IF. TSS ist `Dauer_in_Stunden * IF² * 100`. Bei Skalierung werden die
  gerundeten ZWO-Zielwerte zur Berechnung wieder auf die Working FTP bezogen;
  ohne Skalierung gelten die Eingabeanteile als Berechnungsbasis. Die Näherung
  garantiert keine Übereinstimmung mit einem bestimmten Anbieter.
- Freie Abschnitte zählen zur Dauer, ihre Leistung ist aber unbekannt. Sobald
  ein Workout freie Abschnitte enthält oder kürzer als 30 Sekunden ist, sind
  `IF` und `TSS` ausdrücklich `null` statt Zahlen. Das ist eine bewilligte
  Änderung des bisherigen Ausgabeformats; Clients müssen `null` behandeln.
- Derselbe Inhalt am selben Kalendertag erhält pro Konto dieselbe UID. Automatische
  FTP-Neuplanung ist deaktiviert; ein erneuter Upload mit gleicher UID kann manuelle
  Änderungen am vorhandenen Intervals-Event überschreiben.
  Ein geänderter Name erzeugt ein eigenes Workout. „Heute“ verwendet `TZ`,
  die Woche beginnt montags. intervals.icu erhält lokale Mitternacht.
- Die [intervals.icu-API](https://intervals.icu/api-docs.html) liefert gewichtete
  Leistung, Durchschnittspuls und Entkopplung. Der Vergleich nutzt Watt pro bpm.
  Fehlende Kennzahlen bleiben leer. `stride` wählt jede n-te Probe ohne Mittelung.
  Importierte Minuten sind gerundete Bewegungszeit, ersatzweise verstrichene Zeit.
- Die MCP-seitigen Abhängigkeiten für delegierte Authentifizierung, per-user
  Intervals-Proxy und Planner-Datensätze stehen in
  [MetricCore delegation requirements](metriccore-delegation-contract.md).
  Diese Backend-Routen und Scope-Namen sind vorgeschlagene Vertragsabhängigkeiten,
  keine Behauptung, dass ein Backend-Deployment sie bereits unterstützt.

## MetricCore und Gym

- Die [lokale OpenAPI-Datei](metriccore-openapi.yaml) entspricht der bereitgestellten
  Backend-Spezifikation. Die Basis-URL kommt aus der Konfiguration.
  Die Spezifikation nennt `HF_drift_pct`, der Auftrag `HR_drift_pct`. Da der Server
  Zusatzfelder speichert, schreibt der Fahrtimport beide mit dem Wert `decoupling`.
  Die Entkopplung ist ein Näherungswert für die Pulsdrift.
- Ein Trainingstag pro Datum. `offset` zählt Einträge vor der Datumsfilterung.
  Bei einer Fahrt haben explizite Änderungen Vorrang vor importierten Werten.
  Ausgelassene Felder bleiben erhalten. `gym.volume_kg` kann bei atomaren
  serverseitigen Teilupdates nicht direkt gesetzt werden.
- `gym_append_sets` hängt Sätze an und setzt standardmäßig `done=true`. Jeder
  Aufruf fügt die Sätze erneut hinzu. `log_write` eignet sich für Korrekturen und
  ersetzt ausdrücklich angegebene Arrays vollständig. Schreibvorgänge desselben
  Kontos laufen innerhalb der Instanz nacheinander. MCP verwendet für Actuals
  atomare serverseitige Teilupdates; andere Clients ohne Versionsprüfung können
  weiterhin neuere Änderungen überschreiben.
- MetricCore validiert neu geschriebene bekannte Mengen als nichtnegativ,
  Schlaf als 0–24 Stunden und RPE als 0–10. Fehlende Werte und leere Teilsätze
  bleiben möglich; unveränderte historische Werte und Backup-Restores bleiben
  erhalten. MCP zeigt unterstützte feldbezogene Validierungsfehler an. Die
  gemeinsame Schnittstellenprüfung läuft in MetricCore-CI gegen den aktuellen
  MCP-`main` mit isolierter SQLite-Datenbank und synthetischen Konten.
- Masterplan-Lesezugriffe und das Dashboard können beim ersten Zugriff einen
  initialen Snapshot in MetricCore anlegen. Die entsprechenden MCP-Tools sind
  deshalb nicht als `readOnly` annotiert, ändern aber keine Planinhalte.
- Die HTTP-Tests verwenden synthetische Antworten anhand der Spezifikationen.
  Es wurden keine privaten Trainingsdaten aufgezeichnet. Live-Anmeldung,
  Geräte-Synchronisation und produktive Schreibvorgänge erfordern konfigurierte Konten.
- Strava und die inoffizielle Zwift-API sind deaktiviert. `STRAVA_ENABLED=true`
  bzw. `ZWIFT_UNOFFICIAL=true` registriert ausschließlich die Platzhalter
  `strava_search` bzw. `events_search` mit dem Fehler `NotImplemented`.

## Tagesplan

- MetricCore speichert pro Nutzer und Datum den zuletzt geschriebenen vollständigen Plan.
  Die API nutzt `PUT /api/daily-plans/{date}` und `GET` für Datum oder Zeitraum.
  Es gibt keine Versionshistorie. Die Revision steht außerhalb des Plans.
  MCP-Schreibvorgänge benötigen die gelesene Revision; 0 bedeutet ausdrücklich,
  dass kein Plan existiert. Bei 409 wird nicht automatisch überschrieben.
  Verschieben und Tauschen nutzen beide Revisionen und ändern keine Workouts
  bei Intervals.icu oder Zwift. Tagespläne können auch in MetricCore erstellt werden.
  Jeder `gym.targets`-Eintrag beschreibt einen Satztyp; Top- und Backoff-Sätze
  werden getrennt gespeichert.
- Beim Vergleich zählen Übungen mit gleichem Namen nach Entfernen äußerer
  Leerzeichen und Vereinheitlichen der Großschreibung zusammen. Eindeutige
  Satzangaben wie `4` oder `3x8–10` ergeben eine Zielanzahl. Freitext bleibt
  als Vorgabe erhalten. Wiederholungen, Last, Tempo und RIR stehen im Plan
  und in den Ist-Sätzen für die qualitative Auswertung bereit.
- Die Antwort enthält die Planwerte und die entsprechenden Ist-Bereiche.
  Bei ungeplanter Fahrt entfällt die Berechnung von Abweichungen für die Fahrt.
  Für die Pulsdrift hat `HR_drift_pct` Vorrang vor `HF_drift_pct`.
  Die Ist-Kadenz wird nur bei vorhandenem `ride.cadence_rpm` verglichen.
  Neue Fahrtimporte übernehmen dafür die mittlere Kadenz aus `average_cadence`, sofern vorhanden.
