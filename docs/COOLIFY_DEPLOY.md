# Coolify: komplettes MLP Battle Cards + PostgreSQL

Der Git-Branch `deploy/coolify-postgres` enthält **das vollständige Spiel** und eine PostgreSQL-Datenbank in einem Docker-Compose-Projekt:

| Container | Inhalt | Netzwerk |
| --- | --- | --- |
| `game` | Node.js 20, Express, Socket.IO, **gesamtes Frontend aus `public/`** einschließlich HTML/CSS/JavaScript, Karten, Animationen, Musik und Sounds | Über Coolify-Domain auf Port 3000 |
| `db` | PostgreSQL 17, Profile, Accounts, Sessions, Freischaltungen | Nur intern (kein öffentliches DB-Portmapping) |

`Dockerfile` kopiert das **gesamte Git-Repository** in das Game-Image. Der vorhandene `server.js` liefert `public/` per `express.static` aus. Es ist **kein separates Nginx-Frontend** nötig, denn HTTP, Socket.IO und alle statischen Assets bleiben unter derselben Domain. Neue Assets erscheinen nach einem Rebuild.

## Neues System starten

1. In Coolify über **+ New → Git Repository** `https://github.com/LittleGem1/mlp-battle-cards` wählen.
2. **Branch** `deploy/coolify-postgres`, **Build strategy** `Docker Compose`, **Base directory** `/`, **Docker Compose Location** `/docker-compose.yml`.
3. Das Compose-Projekt liest die Magic-Variablen `SERVICE_USER_POSTGRES` und `SERVICE_PASSWORD_64_POSTGRES`. Coolify erzeugt die Werte und verwendet sie in `db` und `game`.
4. Unter **Domains** die öffentliche HTTPS-Domain dem Service **`game` auf internem Port 3000** zuordnen. Kein öffentliches Portmapping für PostgreSQL. `SERVICE_URL_GAME_3000` kann alternativ die automatische Zuordnung verwenden.
5. Deployen. Erst wird die DB bereit, danach führt der Game-Container die ausstehenden Migrationen aus und startet den Webserver.
6. Website und `https://DEINE-DOMAIN/healthz` testen. Danach ein Testprofil registrieren, Item auswählen, abmelden und erneut anmelden.

Wichtig: **Git-basierte Docker-Compose-Anwendung** verwenden, nicht „Docker Compose Empty“ ohne Git-Verknüpfung. **Raw Compose** deaktiviert lassen, damit Coolify die Proxy-Konfiguration verwaltet.

### Beispiel für lokalen Test (ohne Coolify)

```bash
cp .env.example .env
# In .env ein langes, alphanumerisches Passwort einsetzen
docker compose up --build -d
docker compose logs -f game
docker compose exec game npm run db:status
```

Die Compose-Datei veröffentlicht absichtlich keine Ports auf dem Host. Für einen **rein lokalen** Browsertest eine gitignorierte `compose.override.yaml` anlegen:

```yaml
services:
  game:
    ports:
      - "127.0.0.1:3000:3000"
```

Dann ist das Frontend unter `http://localhost:3000` und der WebSocket unter derselben Adresse verfügbar. Dieses Override **nicht** für das öffentliche Coolify-Deployment verwenden.

## Datenbankmigrationen: Was wird angelegt?

Der Postgres-Container erstellt die leere Datenbank `mlp_battle_cards`. Das Game-Image startet mit `npm run db:migrate && node server.js`.

Der neue, nummerierte Migrationsmechanismus führt jede noch nicht vermerkte SQL-Datei **nur einmal**, sortiert nach Dateinamen, mit Transaktion und Advisory Lock aus. Die Ausführungen werden in `mlp_schema_migrations` gespeichert.

- `migrations/001_initial_schema.sql`: `mlp_player_profiles`, `mlp_player_accounts`, `mlp_player_sessions`, `mlp_cosmetic_wins`, `mlp_password_recovery` sowie Index.
- `migrations/002_tester_gift_columns.sql`: `tester_gift_key`, `selected_title`, `tester_gift_version`.

**Dies ist eine neu rekonstruierte Baseline** aus dem vorhandenen Code `player_profiles.js`, **nicht** die historische Render-Migrationsliste: Bisher wurden Tabellen mit `CREATE TABLE IF NOT EXISTS` und einzelne Felder mit `ALTER TABLE IF NOT EXISTS` **direkt bei der ersten Verwendung** angelegt. Diese alte Logik bleibt vorübergehend als kompatible Absicherung bestehen.

Für neue DB-Strukturänderungen künftig `003_...`, `004_...` hinzufügen; **nicht** eine alte, bereits ausgeführte Migration verändern.

### Keine Datenbankmigrationen für Gameplay-Assets

**Nicht** in PostgreSQL gespeichert: Kartenwerte (`cards.js`), Spezialeffekt-Regeln (`server.js`), HTML/CSS, Bilder, Rahmen-Designs, Items-Designs, Arena-Animationen und Sounddateien. All diese Dateien werden mit dem **Frontend/Backend-Image** geliefert. Die Datenbank enthält dagegen Benutzerkonten, Passwort-Hashes, Sessions, Gewinne, ausgerüstete Gegenstände und Freischaltungs-/Tester-Geschenk-Status. Neue Spieler erhalten die Starter-Freischaltungen über den Account-Code.

Laufende Partien, Räume, Kartenhände, aktuelle Artefakte der Partie und Würfelzustände liegen weiterhin nur im **RAM des einen Game-Containers**. Nach einem Neustart sind aktive Partien verloren. **Keine zweite Game-Replik ohne gemeinsamen Room-State/Socket.IO-Adapter** starten.

## Alte Render-PostgreSQL-Daten übernehmen

Wenn ein Render-Workspace „suspended“ ist, ist damit **nicht automatisch bewiesen**, dass die separate Datenbank und Backups gelöscht wurden. Prüfe Datenbankstatus, Reaktivierungs- und Exportmöglichkeiten.

Vorsicht: **Nicht zuerst** echte neue Accounts auf Coolify erstellen und danach unkontrolliert einen alten Dump zurückspielen. Erst einen Restore in eine leere DB durchführen.

An einem Rechner mit passenden PostgreSQL-Clienttools und sicher gesetzter `RENDER_DATABASE_URL`:

```bash
pg_dump --format=custom --no-owner --no-acl \
  --dbname="$RENDER_DATABASE_URL" --file=mlp-render.dump
```

Der Dump enthält personenbezogene Account- und Passwort-Hash-Daten. **Nicht in Git hochladen oder hier posten.** Den Dump sicher auf den Docker-/Coolify-Host übertragen.

Auf dem Zielhost vor dem ersten Spielstart (oder in einer **separaten leeren** Testinstanz):

```bash
docker compose up -d db
cat mlp-render.dump | docker compose exec -T db sh -c \
  'exec pg_restore --no-owner --no-acl --exit-on-error -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
docker compose up -d --build game
docker compose exec game npm run db:status
```

Eine importierte Render-Datenbank ohne `mlp_schema_migrations` wird beim Start von den idempotenten Baseline-SQL-Dateien erkannt und ergänzt. Bei unterschiedlichen PostgreSQL-Versionen bitte Dump-/Restore-Kompatibilität vorab prüfen.

**Ohne ein Render-Backup/Dump** lassen sich persönliche Accounts, bisherige Passwörter, individuelle Freischaltungen und bereits beanspruchte Geschenkversionen **nicht aus dem Git-Repo oder Chat rekonstruieren**. Wir können das Spiel trotzdem komplett frisch starten. Spieler müssen dann neue Accounts anlegen; die im Code definierten namenbasierten Tester-Geschenke können erneut vergeben werden.

## Backup der neuen Coolify-Datenbank

```bash
mkdir -p backups
docker compose exec -T db sh -c \
  'exec pg_dump --format=custom --no-owner --no-acl -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  > "backups/mlp-$(date +%Y%m%d-%H%M%S).dump"
```

Backups **außerhalb** des Coolify-Hosts sicher lagern und Restore testen. Der persistente Volume `postgres_data` schützt gegen normalen Container-Austausch, **nicht** gegen Hostausfall oder versehentliches Löschen.

## Überprüfung

```bash
docker compose ps
docker compose logs -f db
docker compose logs -f game
docker compose exec game npm run db:status
```

Der End-to-End-Test in einem echten Coolify-Host und ein echter Restore sind noch auszuführen. Die Codebasis wurde nur für die neue Deployment-Umgebung vorbereitet; das laufende Render-Projekt bzw. `main` wurden nicht geändert.
