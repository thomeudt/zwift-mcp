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

- Initialisierung der beiden per-user FTP-Werte beim ersten Profil- oder
  Skalierungsbedarf erfolgt über MetricCore. Die Rad-Sporteinstellung `Ride.ftp`
  aus dem MetricCore-Intervals-Proxy ist maßgeblich. Eine separate
  Indoor-FTP bleibt unverändert. Die Zonengrenzen gelten als Prozent der FTP.
- Rampen enthalten beide Endpunkte. Bei einer Sekunde zählt der Anfangswert.
  Freie Abschnitte zählen zur Dauer und mangels Zielwert mit null Leistung zur
  Schätzung. IF und TSS beziehen sich auf das ausgegebene Profil in FTP-Anteilen.
- Derselbe Inhalt am selben Kalendertag erhält pro Konto dieselbe UID. Neuplanung
  berücksichtigt nur spätere Tage mit weiterhin passender Event-ID und UID.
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
  Ausgelassene Felder bleiben erhalten. Nur `gym.volume_kg` wird vor dem PUT entfernt.
- `gym_append_sets` hängt Sätze an und setzt standardmäßig `done=true`. Jeder
  Aufruf fügt die Sätze erneut hinzu. `log_write` eignet sich für Korrekturen und
  ersetzt ausdrücklich angegebene Arrays vollständig. Schreibvorgänge desselben
  Kontos laufen innerhalb der Instanz nacheinander. Gleichzeitige Änderungen
  direkt in MetricCore zwischen GET und PUT können überschrieben werden.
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
