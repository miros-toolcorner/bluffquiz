# Bluffquiz einrichten

## 1. GitHub
1. ZIP entpacken.
2. Auf github.com ein neues Repository mit dem Namen `bluffquiz` erstellen (privat ist ok).
3. «uploading an existing file» anklicken und alle Dateien aus dem Ordner hineinziehen (die Dateien, nicht den Ordner).
4. «Commit changes» anklicken.

## 2. Cloudflare
1. dash.cloudflare.com → Workers & Pages → Create application → Import a repository.
2. `bluffquiz` auswählen. Der Projektname muss genau `bluffquiz` heissen.
3. Fehlt das Repository in der Liste, zuerst bei GitHub den Zugriff für Cloudflare auf `bluffquiz` erweitern.
4. Nichts ändern und «Deploy» anklicken.

## 3. Passwort
1. Worker `bluffquiz` → Settings → Variables and Secrets → Add.
2. Type: Secret, Name: `HOST_PASSWORD`, Value: dein Passwort → Deploy.

## 4. Spielen
- Host (Laptop): `/host`
- Vorschau (Beamer, zweiter Monitor): `/vorschau`
- Tablets: QR-Code auf der Vorschau scannen oder die Adresse ohne Zusatz öffnen

## Eigene Startfragen
In `fragen.js` eine Zeile nach dem gleichen Muster ergänzen: `["Frage", "Richtige Antwort"],`

QR-Code-Bibliothek: qrcode-generator (MIT). Schrift: Familjen Grotesk (SIL Open Font License).
