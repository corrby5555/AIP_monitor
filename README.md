# AIP Monitor

Monitor intern pentru serviciile AIP. Verifică servicii HTTP, TCP, DNS și SMTP, afișează starea la portul configurat și poate trimite notificări Telegram și email.

## Cerințe

- Node.js 14.21.3 sau mai nou (compatibilitate menținută pentru serverul Debian 9 existent)
- acces din serverul monitorului către țintele din `servers.json`

Node.js 14 și Debian 9 nu mai primesc actualizări de securitate. Varianta legacy trebuie expusă numai în rețeaua internă, ideal cu `MONITOR_USER` și `MONITOR_PASSWORD` configurate.

## Instalare locală

```bash
npm ci
cp .env.example .env
chmod 600 .env
npm test
npm start
```

Dashboard-ul folosește implicit portul `9001`. Endpointul propriu de sănătate este `/health`.

Butonul **Afișează graficul** deschide istoricul vizual al serviciilor. Sunt disponibile intervale de 6 ore, 24 ore, 7 zile, 30 zile și 90 zile. Jurnalul brut păstrează fiecare ciclu de verificare; pentru intervalele lungi, API-ul reduce doar rezoluția grafică și marchează cu roșu orice interval în care a existat cel puțin o cădere.

## Configurare

Țintele sunt declarate în `servers.json`. Pentru serviciile HTTP poate fi definit un obiect `expectJson`; serviciul este online numai dacă răspunsul are status HTTP 2xx/3xx și câmpurile JSON așteptate.

```json
{
  "name": "Promovare",
  "type": "http",
  "url": "http://10.0.0.245:3011/api/health",
  "expectJson": { "status": "ok" },
  "timeout": 5000
}
```

Fișierul `.env` conține secrete și nu trebuie publicat în GitHub. Folosește `.env.example` drept model. Pentru dashboard se poate activa autentificarea HTTP Basic prin `MONITOR_USER` și `MONITOR_PASSWORD`.

Notificările pot avea mai mulți destinatari, separați prin virgulă:

```dotenv
MAIL_TO=utilizator@example.com,coleg@example.com
TELEGRAM_CHAT_ID=123456789,987654321
```

Pentru Telegram se folosesc ID-urile numerice ale conversațiilor, nu numele de utilizator. Fiecare persoană trebuie să fi deschis conversația cu botul și să fi apăsat **Start** înainte ca botul să-i poată trimite mesaje.

Pentru un relay SMTP intern fără autentificare, `SMTP_USER` și `SMTP_PASS` pot rămâne goale. Dacă `SMTP_HOST` este un IP intern, iar certificatul TLS este emis pentru un nume DNS, configurează acel nume în `SMTP_TLS_SERVERNAME` pentru validarea certificatului.

## Comportament

- toate serviciile sunt verificate în paralel;
- următorul ciclu începe la `CHECK_INTERVAL` după terminarea ciclului curent;
- alerta este trimisă după `FAILS_BEFORE_ALERT` eșuări consecutive;
- notificările Telegram și email sunt independente;
- istoricul este rotit când depășește `MAX_HISTORY_BYTES`;
- ultimele evenimente sunt reîncărcate în interfață după restart.
- fiecare test este salvat zilnic în `STATUS_HISTORY_DIR`, cu retenție implicită de 90 zile;
- endpointul protejat `/api/status-history` furnizează datele pentru grafic și acceptă intervale exacte prin parametrii `from` și `to` (ISO 8601);
- graficul folosește aproape toată lățimea ferestrei și permite interval personalizat, selecție prin tragere, zoom cu rotița și detalii la trecerea cursorului.

## Deploy prin GitHub pe 10.0.0.240

Folosește un repository GitHub privat și un deploy key SSH read-only pe server.

Prima instalare:

```bash
sudo useradd --system --home /opt/aip-monitor --shell /usr/sbin/nologin aipmonitor
sudo git clone git@github.com:ORGANIZATIE/aip-monitor.git /opt/aip-monitor
cd /opt/aip-monitor
sudo npm ci --only=production
sudo cp .env.example .env
sudo chown -R aipmonitor:aipmonitor /opt/aip-monitor
sudo chmod 600 .env
```

Completează `.env` direct pe server. Nu copia peste el la actualizări.

Instalarea serviciului:

```bash
sudo cp deploy/aip-monitor.service.example /etc/systemd/system/aip-monitor.service
sudo systemctl daemon-reload
sudo systemctl enable --now aip-monitor
sudo systemctl status aip-monitor
```

Actualizare ulterioară:

```bash
cd /opt/aip-monitor
sudo -u aipmonitor git pull --ff-only
sudo -u aipmonitor npm ci --only=production
sudo systemctl restart aip-monitor
```

Ordinea recomandată pentru prima actualizare este:

1. publică și repornește Promovare și Reglementări pe `10.0.0.245`, astfel încât endpointurile `/api/health` să existe;
2. publică Web_Site_AIP cu `/api/health`;
3. actualizează AIP Monitor pe `10.0.0.240`.

## Verificare

```bash
npm run check
npm test
curl http://127.0.0.1:9001/health
```
