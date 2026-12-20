# Annahmen und Grenzen

## Betrieb und Authentifizierung

- Eine Instanz mit SQLite und einem vorgeschalteten vertrauenswürdigen Proxy.
  Der MCP-Transport ist zustandslos. OAuth-Codes, Registrierungen, verschlüsselte
  Google-Refresh-Tokens, FTP und Workouts bleiben in SQLite. Google-ID-Tokens liegen
  nur im Speicher. Die übrigen Trainingsdaten in SQLite sind nicht separat verschlüsselt.
- Ein intervals.icu-Schlüssel repräsentiert genau einen Athleten. Die erste zugelassene
  Google-Identität, die darauf zugreift, erhält die Bindung. Für weitere Athleten
  braucht es eine eigene Zuordnung von Zugangsdaten. MetricCore erhält jeweils das
  verifizierte ID-Token der anfragenden Person.
- CIMD verwendet öffentliche HTTPS-Ziele am Standardport mit Dokumentpfad, ohne
  Weiterleitungen. Die Adressprüfung erfolgt beim Verbindungsaufbau. Der Cache gilt
  fünf Minuten. Der Server unterstützt öffentliche Clients und statische Clients mit
  `client_secret_post`. Die Google-Anmeldung setzt ein Secure-Cookie voraus.
- Die Antwort von `/authorize` übernimmt den Client-State. Ein eigener Google-State
  mit Browserbindung läuft nach zehn Minuten ab. OAuth-Codes gelten 60 Sekunden.
  Die Token-Anfrage darf den bereits gebundenen Ressourcenwert weglassen.
- [Google dokumentiert eine Ausnahme](https://developers.google.com/identity/protocols/oauth2#expiration)
  von der Sieben-Tage-Regel für die hier verwendeten Basis-Scopes.

## Workouts und Fahrten

- Initialisierung der beiden FTP-Werte beim ersten Profil- oder Skalierungsbedarf
  pro Konto. Die Rad-Sporteinstellung `Ride.ftp` ist maßgeblich. Eine separate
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
  Es gibt keine Versionshistorie. Die bestehende Generierung über
  `/api/coach/day-plan` bleibt davon unabhängig.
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
