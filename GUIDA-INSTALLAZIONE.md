# Guida all'installazione: database, bot Telegram e server

Questa guida porta il server presenze alla nuova versione (minimo mensile,
foglio Riepilogo, bot Telegram) e ti fa verificare ogni pezzo prima di usarlo
con i dati veri.

Segui le fasi in ordine. Ogni fase finisce con un controllo: se il risultato
non è quello atteso, fermati e guarda la sezione [Se qualcosa va storto](#10-se-qualcosa-va-storto).

| Fase | Dove | Tempo |
| --- | --- | --- |
| 1. Copie di sicurezza | Server | 5 min |
| 2. Database | Server | 10 min |
| 3. Bot Telegram | Telefono | 5 min |
| 4. Codice | Server | 5 min |
| 5. Configurazione Docker | Server | 10 min |
| 6. Test automatici | Server | 5 min |
| 7. Prova del server con le tessere | Server + lettore | 15 min |
| 8. Prova del bot Telegram | Server + telefono | 15 min |
| 9. Messa in produzione | Server + Mac | 10 min |

Nei comandi, sostituisci le parti tra `< >` con i tuoi valori.
Esegui tutto dalla cartella del progetto sul server:

```bash
cd <cartella del progetto sul server>
```

---

## 1. Copie di sicurezza

Prima di toccare qualsiasi cosa, salva una copia del database, del file Excel
del mese corrente e della configurazione locale.

```bash
mkdir -p ~/backup-presenze
cp <percorso>/dipendenti.db ~/backup-presenze/dipendenti-$(date +%F).db
cp "<cartella NAS>/<anno>/Presenze_<Mese>_<anno>.xlsx" ~/backup-presenze/
cp docker-compose.yml .env ~/backup-presenze/
git rev-parse HEAD > ~/backup-presenze/versione-precedente.txt
```

L'ultima riga annota la versione del codice in uso, per poterci tornare.

**Controllo:** `ls -l ~/backup-presenze` mostra i quattro file, con dimensioni
diverse da zero.

---

## 2. Database

### 2.1 Cosa serve al server

Il server legge la tabella `dipendenti` e ha bisogno di due colonne:

| Colonna | Contenuto | Esempio |
| --- | --- | --- |
| `uid` | Il codice letto dalla tessera NFC, unico per ogni dipendente | `04A1B2C3` |
| `nome` | Il nome completo che compare in Excel e nel bot | `Mario Rossi` |

Colonne in più non danno fastidio. Se le due colonne mancano, oppure `uid` non
è unico, il server non parte e lo scrive nel log.

### 2.2 Guarda com'è fatta la tua tabella

Se sul server manca il programma `sqlite3`, installalo
(Debian e Ubuntu: `sudo apt install sqlite3`).

```bash
sqlite3 <percorso>/dipendenti.db ".schema"
sqlite3 -header -column <percorso>/dipendenti.db "SELECT * FROM dipendenti;"
```

Il primo comando mostra le colonne, il secondo i dati.

### 2.3 Scopri se l'ID è il codice della tessera

Confronta l'ID salvato con il codice della tessera:

- se l'ID è fatto di cifre e lettere da A a F (per esempio `04A1B2C3`), di
  solito è già il codice della tessera;
- se è un numero progressivo (`1`, `2`, `3`...), è solo un numero interno e il
  codice della tessera va letto (punto 2.5).

In caso di dubbio, passa la tessera sul lettore con il server attuale acceso,
poi cerca il codice nel log:

```bash
docker compose logs --tail 50 server | grep -i "UID"
```

Se il dipendente non è riconosciuto, il log mostra `UID non presente nel database: [04A1B2C3]`:
il codice tra parentesi quadre è quello della tessera. Quella timbratura
viene salvata in Excel come `Sconosciuto (04A1B2C3)` e puoi cancellare la riga
a mano.

### 2.4 Adatta la tabella

**Se la tabella ha già le colonne `uid` e `nome` con il nome completo, salta
questo punto.**

Altrimenti, il comando seguente rinomina la tua tabella in
`dipendenti_originale` (non cancella niente) e ne crea una nuova nel formato
richiesto, unendo nome e cognome.

Prima di eseguirlo, sostituisci `id` con il nome della colonna che contiene il
codice della tessera, come lo hai visto al punto 2.2. Se le colonne di nome e
cognome hanno altri nomi, sostituisci anche quelli.

```bash
sqlite3 <percorso>/dipendenti.db <<'SQL'
BEGIN;
ALTER TABLE dipendenti RENAME TO dipendenti_originale;
CREATE TABLE dipendenti (
    uid  TEXT PRIMARY KEY,
    nome TEXT NOT NULL
);
INSERT INTO dipendenti (uid, nome)
SELECT UPPER(TRIM(id)), TRIM(nome) || ' ' || TRIM(cognome)
FROM dipendenti_originale;
COMMIT;
SQL
```

Se qualcosa va storto a metà, `COMMIT` non viene eseguito e il database
resta com'era.

**Se l'ID è un numero interno**, crea la tabella vuota (le stesse righe, senza
`INSERT ... FROM`) e aggiungi i dipendenti al punto 2.5, dopo aver letto le
loro tessere.

### 2.5 Aggiungere un dipendente

Con il server nuovo avviato (fase 7) puoi usare l'API:

```bash
curl -X POST http://localhost:3000/api/dipendenti \
  -H "Content-Type: application/json" \
  -d '{"uid":"04A1B2C3","nome":"Mario Rossi"}'
```

Se hai impostato `API_KEY`, aggiungi `-H "x-api-key: <API_KEY>"`.

In alternativa, direttamente sul database:

```bash
sqlite3 <percorso>/dipendenti.db \
  "INSERT INTO dipendenti (uid, nome) VALUES ('04A1B2C3', 'Mario Rossi');"
```

Scrivi il codice in maiuscolo: il server converte in maiuscolo quello che
arriva dal lettore e confronta il codice esattamente.

**Controllo:**

```bash
sqlite3 -header -column <percorso>/dipendenti.db "SELECT uid, nome FROM dipendenti;"
```

Ogni dipendente compare con il codice della tessera e il nome completo.

---

## 3. Bot Telegram

Da fare sul telefono, con il tuo account Telegram.

1. Cerca **@BotFather** (ha la spunta blu) e avvia la chat.
2. Invia `/newbot`.
3. Scegli il nome visibile, per esempio `Presenze Azienda`.
4. Scegli lo username: deve finire con `bot`, per esempio `presenze_azienda_bot`.
5. BotFather risponde con il **token**, una riga simile a
   `123456789:AAH...`. Copialo e tienilo da parte.

Impostazioni consigliate, sempre da BotFather:

| Comando | Cosa fare | Perché |
| --- | --- | --- |
| `/setjoingroups` | Scegli il bot e poi `Disable` | Il bot non può essere aggiunto ai gruppi |
| `/setdescription` | Per esempio: "Timbrature presenze. Chiedi il codice al responsabile." | Compare prima della prima chat |
| `/setcommands` | Invia la riga `stato - Timbrature di oggi` | Mostra il comando nel menu |

**Il token è una password:** chi lo possiede controlla il bot. Non scriverlo in
chat, email o file del progetto: va solo nel file `.env` sul server. Se finisce
nel posto sbagliato, in BotFather usa `/revoke` e generane uno nuovo.

---

## 4. Codice

Sul server, porta il codice alla nuova versione, che si trova nel ramo
`feat/telegram-bot-files`:

```bash
git status
git fetch
git switch feat/telegram-bot-files
git log --oneline -1
```

`git status` non deve mostrare file modificati, a parte quelli ignorati da Git
come `docker-compose.yml` e `.env`.

**Controllo:** l'ultimo comando mostra
`Add Telegram bot files, tests and ExcelJS 4 upgrade`, e nella cartella ci
sono `telegram-bot.js` e `telegram-admin.js`.

**Non scaricare il ramo `main` finché non hai finito la fase 9:** la versione
attuale di `main` non si avvia, perché le manca `telegram-bot.js`.

---

## 5. Configurazione Docker

Il tuo `docker-compose.yml` locale non viene aggiornato da Git: va modificato
a mano. Servono tre modifiche.

### 5.1 Database scrivibile

Oggi il database è montato **in sola lettura**. Con il bot attivo il server
deve scriverci (crea due tabelle e salva i collegamenti con Telegram): con la
sola lettura non parte e scrive `attempt to write a readonly database`.

Conviene montare la **cartella** che contiene il database, non il solo file:
mentre scrive, SQLite crea un file temporaneo accanto al database.

Nel `docker-compose.yml`, sostituisci il blocco del database:

```yaml
      # Database host montato in sola lettura.
      - type: bind
        source: "${DB_FILE:-./data/dipendenti.db}"
        target: /data/dipendenti.db
        read_only: true
```

con questo:

```yaml
      # Cartella del database, scrivibile.
      - type: bind
        source: "${DB_DIR:-./data}"
        target: /data
```

Nel file `.env` aggiungi la cartella che contiene `dipendenti.db`:

```dotenv
DB_DIR=<cartella che contiene dipendenti.db>
```

Il file deve chiamarsi `dipendenti.db`, perché il server lo cerca in
`/data/dipendenti.db`.

Nel container il server gira con l'utente `node`, che ha il numero 1000. Dai a
quell'utente il permesso di scrivere sulla cartella e sul file:

```bash
sudo chown 1000:1000 <cartella del database> <cartella del database>/dipendenti.db
```

### 5.2 Token del bot

Nel `docker-compose.yml`, nella sezione `environment`, aggiungi:

```yaml
      TELEGRAM_BOT_TOKEN: "${TELEGRAM_BOT_TOKEN:-}"
```

Nel file `.env` aggiungi la riga, **per ora vuota**: il bot si attiva nella
fase 8, dopo aver verificato le tessere.

```dotenv
TELEGRAM_BOT_TOKEN=
```

Proteggi il file, che conterrà il token:

```bash
chmod 600 .env
```

### 5.3 Arresto senza interruzioni

Allo stop il server aspetta che il salvataggio in corso finisca, fino a 15
secondi. Docker ne concede solo 10, quindi aggiungi allo stesso livello di
`restart:`:

```yaml
    stop_grace_period: 20s
```

### 5.4 Cartella di prova

Le prove della fase 7 scrivono timbrature finte. Per non sporcare il file vero,
usa per ora una cartella di prova sul NAS:

```bash
mkdir "<percorso del NAS sull'host>/<cartella presenze>/PROVA"
```

Nel `.env`, salva il valore attuale di `NAS_BASE_PATH` (ti servirà nella fase
9) e aggiungi `/PROVA` alla fine:

```dotenv
NAS_BASE_PATH="/NAS/Cartella dipendenti/tabella presenze/Lettura NFC/PROVA"
```

**Controllo:**

```bash
docker compose config -q && echo OK
```

Deve stampare `OK`. Se compare un errore, di solito è l'indentazione del file
YAML: usa solo spazi, allineati alle righe vicine.

---

## 6. Test automatici

Questi test provano il server vero su cartelle temporanee, con un orologio
finto e un finto Telegram: non toccano il database, il NAS né Telegram.
Girano in un container Node, quindi non serve installare Node sul server.

```bash
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$PWD":/app -w /app node:22 sh -c "npm ci && npm test"
```

La prima volta scarica l'immagine `node:22` e compila `better-sqlite3`: può
servire qualche minuto.

**Controllo:** alla fine compare `ℹ pass 15` e `ℹ fail 0`. La prima riga dei
test deve dire `SQLite: better-sqlite3`.

Il comando crea la cartella `node_modules`, che Git ignora. Puoi cancellarla
dopo: `rm -rf node_modules`.

---

## 7. Prova del server con le tessere

### 7.1 Avvio

```bash
docker compose up -d --build
docker compose logs --tail 30 server
```

**Controllo:** nel log ci sono `SERVER CONFIGURATION OK` e
`Server started on port 3000`, e non c'è `Telegram bot enabled` (il token è
ancora vuoto).

Se compare `SERVER NON AVVIATO`, la riga sotto dice il motivo: per esempio
database non trovato, colonne mancanti, NAS non scrivibile o porta occupata.

### 7.2 Stato del server

```bash
curl http://localhost:3000/health
```

**Controllo:** risponde `{"status":"ok","timezone":"Europe/Rome"}`.

### 7.3 Timbrature di prova

Passa sul lettore la tessera di un dipendente registrato:

1. prima passata: entrata;
2. passa di nuovo la tessera entro un minuto: il lettore segnala la
   timbratura ravvicinata (2 tic) e non viene registrato niente;
3. dopo almeno un minuto, passala ancora: uscita.

Puoi simulare il lettore anche con `curl`, usando il codice di una tessera
registrata:

```bash
curl -X POST http://localhost:3000/api/nfc \
  -H "Content-Type: application/json" \
  -d '{"uid":"04A1B2C3"}'
```

**Controllo nel log:**

```bash
docker compose logs --tail 30 server
```

Ci sono `CLOCK-IN RECEIVED` con il nome del dipendente, e
`ESP32 response: success`.

### 7.4 Controllo del file Excel

Apri una **copia** del file nella cartella `PROVA`: aprire l'originale in
Excel mentre il server scrive può far fallire le timbrature.

Nel foglio **Presenze**:

- la riga del giorno ha nome completo, codice, data, entrata e uscita;
- la colonna del totale vale uscita meno entrata;
- la riga **TOTALI MENSILI** è l'ultima, e ce n'è una sola.

Nel foglio **Riepilogo**:

- c'è una riga per il dipendente;
- **Ore Mancanti al Minimo** vale il minimo del mese meno le ore lavorate. Per
  dicembre 2026 il minimo è 168 ore: dopo una giornata di 8 ore mancano
  160:00:00.

---

## 8. Prova del bot Telegram

### 8.1 Attivazione

Nel `.env`, inserisci il token preso da BotFather:

```dotenv
TELEGRAM_BOT_TOKEN=123456789:AAH...
```

Poi riavvia:

```bash
docker compose up -d
docker compose logs --tail 30 server
```

**Controllo:** nel log c'è `✓ Telegram bot enabled`, e nei minuti seguenti non
compare `Telegram: ricezione non riuscita`.

### 8.2 Verifica del token e della rete

Questo comando chiede a Telegram chi è il bot, dall'interno del container, senza
scrivere il token nella cronologia della shell:

```bash
docker compose exec server node -e "fetch('https://api.telegram.org/bot'+process.env.TELEGRAM_BOT_TOKEN+'/getMe').then(r=>r.json()).then(j=>console.log(j.ok?'OK: @'+j.result.username:j))"
```

**Controllo:** stampa `OK: @` seguito dallo username del bot.

| Se vedi | Significa |
| --- | --- |
| `Unauthorized` | Token sbagliato: ricopialo da BotFather |
| `fetch failed`, `ENOTFOUND`, `ETIMEDOUT` | Il server non raggiunge Internet: firewall o proxy devono permettere `api.telegram.org`, porta 443 |

### 8.3 Collegare il primo dipendente

Prova prima con te stesso: registrati come dipendente con la tua tessera (punto
2.5) e collega il tuo account.

```bash
docker compose exec server node telegram-admin.js codice <UID della tessera>
```

Il comando stampa una riga come `/collega 3F9A12BC7D40`. Dal telefono, apri il
bot (cerca il suo username) e invia quella riga.

**Controllo:** il bot risponde `✅ Collegato come <nome>` e mostra cinque
pulsanti.

```bash
docker compose exec server node telegram-admin.js lista
```

Il dipendente compare nell'elenco.

### 8.4 Prove dal telefono

| Invia | Risposta attesa |
| --- | --- |
| 📋 Stato | Nessuna timbratura oggi |
| 🟢 Entrata | `✅ Registrato: Entrata alle ...` |
| 🔴 Uscita, entro un minuto | `Hai già timbrato pochi istanti fa` |
| 🟢 Entrata, dopo un minuto | Rifiutata: risulti già al lavoro |
| ☕ Pausa | `✅ Registrato: Pausa/Uscita ...` con le ore del giorno |
| `entrata 8:30` | Messaggio non riconosciuto: l'ora non si può indicare |
| 🔄 Rientro | `✅ Registrato: Rientro ...` |
| 🔴 Uscita | `✅ Registrato: Uscita ...` con le ore del giorno |
| 📋 Stato | Le quattro timbrature e il totale |

Prova anche:

- **tessera e Telegram insieme:** entrata con la tessera, uscita dal bot.
  Finiscono sulla stessa riga;
- **un account non collegato:** da un altro telefono scrivi al bot. Deve
  rispondere che l'account non è collegato;
- **codice usato due volte:** il secondo tentativo risponde `Codice non valido o scaduto`.

**Controllo:** nel file della cartella `PROVA` le timbrature fatte dal bot
compaiono con gli stessi orari ricevuti nelle conferme.

### 8.5 Prova di un guasto (facoltativa)

1. Ferma il server: `docker compose stop`.
2. Dal telefono invia 🟢 Entrata. Il bot non risponde: è normale.
3. Dopo qualche minuto riavvia: `docker compose up -d`.

**Controllo:** subito dopo l'avvio arriva la conferma, con l'**ora in cui avevi
inviato il messaggio**, non quella del riavvio.

### 8.6 Comandi amministratore (facoltativo)

Chi è indicato come amministratore può vedere e correggere da Telegram le
timbrature di qualsiasi dipendente. L'amministratore si riconosce dall'**UID
della sua tessera**, scritto nella configurazione del server: il nome non
conta, e da Telegram nessuno può diventarlo.

1. Nel `docker-compose.yml`, nella sezione `environment`, sotto la riga del
   token aggiungi:

   ```yaml
         TELEGRAM_ADMIN_UID: "${TELEGRAM_ADMIN_UID:-}"
   ```

2. Nel `.env` scrivi l'UID dell'amministratore (più UID separati da virgola):

   ```dotenv
   TELEGRAM_ADMIN_UID=04A1B2C3
   ```

   L'UID deve esistere nella tabella `dipendenti` e il suo account Telegram va
   collegato come per gli altri (fase 8.3).

3. Ricrea il container: `docker compose up -d --force-recreate`.

**Controllo:** nel log compare `✓ Telegram bot enabled (admin: 04A1B2C3)`, e
scrivendo `aiuto` al bot l'amministratore vede anche l'elenco dei comandi.

| Comando | Effetto |
|---------|---------|
| `/vedi UID GG/MM/AAAA` | Mostra le timbrature del giorno, numerate, e il totale |
| `/aggiungi UID GG/MM/AAAA HH:MM` | Aggiunge una timbratura dimenticata, in ordine di orario |
| `/modifica UID GG/MM/AAAA N HH:MM` | Cambia la timbratura numero N (da 1 a 4) |
| `/rimuovi UID GG/MM/AAAA N` | Cancella la timbratura N; le successive salgono di un posto |

Esempio: `/modifica 04D5E6F7 01/12/2026 4 17:30` cambia l'uscita del primo
dicembre in 17:30.

Gli orari devono restare in ordine crescente e al massimo 4: altrimenti il bot
spiega il motivo e non modifica nulla. Dopo ogni modifica totali, riga TOTALI
MENSILI e foglio Riepilogo vengono ricalcolati, e il log registra chi ha
cambiato cosa (righe `Telegram ADMIN ...`).

**Prova:** nella cartella `PROVA`, usa `/vedi` su un giorno con timbrature,
poi `/modifica` su una di esse, e controlla che il file Excel e il totale
cambino. Chi ha il telefono dell'amministratore può riscrivere le presenze: se
lo perde, scollegalo subito con `telegram-admin.js rimuovi <UID>`.

---

## 9. Messa in produzione

### 9.1 Pulizia delle prove

1. Nel `.env`, rimetti `NAS_BASE_PATH` com'era, senza `/PROVA`.
2. Applica la modifica:

   ```bash
   docker compose up -d
   docker compose logs --tail 20 server
   ```

3. Cancella la cartella `PROVA` dal NAS.
4. Se hai collegato account di prova, scollegali:

   ```bash
   docker compose exec server node telegram-admin.js rimuovi <UID>
   ```

### 9.2 Ricalcolo del mese corrente

Alla prima timbratura vera, il file del mese viene ricalcolato con le nuove
regole: compare il foglio **Riepilogo**, e la riga **TOTALI MENSILI** conta gli
straordinari residui dopo il minimo di ogni dipendente.

**Controllo:** dopo la prima timbratura della giornata, apri una copia del
file e confronta i totali con il backup della fase 1. Le ore lavorate devono
coincidere. Gli straordinari dei totali possono essere più bassi, perché ora
vengono usati prima per coprire il minimo mensile.

### 9.3 Collegare i dipendenti

Per ogni dipendente:

```bash
docker compose exec server node telegram-admin.js codice <UID>
```

Consegna il codice a voce o di persona, non in un gruppo: chi lo usa per primo
si collega come quel dipendente. Vale 24 ore e una sola volta.

Il dipendente:

1. cerca il bot su Telegram con lo username;
2. preme **Avvia**;
3. invia `/collega <CODICE>`.

Informa i dipendenti che:

- vale l'ora di invio del messaggio, che non si può modificare;
- è prevista una sola pausa al giorno;
- per i turni dopo la mezzanotte devono avvisare il responsabile.

### 9.4 Unire il ramo a `main`

Quando tutto funziona, dal Mac:

```bash
git switch main
git pull --ff-only
git merge --ff-only feat/telegram-bot-files
git push
```

Poi, sul server, torna sul ramo principale:

```bash
git switch main
git pull --ff-only
docker compose up -d --build
```

---

## 10. Se qualcosa va storto

### Messaggi nel log

```bash
docker compose logs --tail 200 server
```

| Nel log | Causa | Cosa fare |
| --- | --- | --- |
| `la tabella "dipendenti" deve contenere le colonne "uid" e "nome"` | Tabella non adattata | Fase 2.4 |
| `deve essere PRIMARY KEY oppure avere un vincolo UNIQUE` | `uid` non è unico | Fase 2.4 |
| `attempt to write a readonly database` | Database in sola lettura con il bot attivo | Fase 5.1 |
| `unable to open database file` | Permessi sulla cartella del database | `chown` della fase 5.1 |
| `NAS: percorso non raggiungibile` | NAS non montato o percorso sbagliato | `findmnt` e `NAS_BASE_PATH` |
| `SERVER NON AVVIATO: listen EADDRINUSE` | Porta già usata | Un'altra istanza è accesa: `docker ps` |
| `Telegram: ricezione non riuscita: getUpdates: Unauthorized` | Token sbagliato o revocato | Fase 8.2 |
| `Telegram: ricezione non riuscita: getUpdates: Conflict` | Due server usano lo stesso token | Lasciane acceso uno solo |
| `Telegram: ricezione non riuscita: ENOTFOUND` o `ETIMEDOUT` | Niente accesso a Internet | Firewall, proxy, DNS |
| `Telegram: messaggio non elaborato` | NAS non raggiungibile o file Excel bloccato | Il bot riprova da solo; chiudi il file se è aperto in Excel |

### Tornare alla versione precedente

```bash
docker compose down
git switch --detach $(cat ~/backup-presenze/versione-precedente.txt)
cp ~/backup-presenze/docker-compose.yml ~/backup-presenze/.env .
docker compose up -d --build
```

Se il database è stato modificato, rimettilo com'era copiando il backup della
fase 1 al posto di `dipendenti.db`, a container fermo.

### Spegnere solo il bot

Svuota `TELEGRAM_BOT_TOKEN` nel `.env` ed esegui `docker compose up -d`. Le
tessere continuano a funzionare.

---

## Manutenzione

| Operazione | Comando |
| --- | --- |
| Nuovo dipendente | `POST /api/dipendenti` (punto 2.5), poi `telegram-admin.js codice <UID>` |
| Cambio di telefono | Nuovo codice con `telegram-admin.js codice <UID>`: il vecchio account viene scollegato |
| Dipendente che lascia l'azienda | `telegram-admin.js rimuovi <UID>` |
| Elenco degli account collegati | `telegram-admin.js lista` |
| Festa del patrono | Aggiungi la data (`MM-GG`) alla lista `FESTIVITA` in `server.js` e ricostruisci l'immagine |

Ogni comando `telegram-admin.js` va preceduto da `docker compose exec server node`.
