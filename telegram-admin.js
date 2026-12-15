'use strict';

// Manages the links between Telegram accounts and employees.
//
// It is a command and not an HTTP route on purpose: /api/* is public when
// API_KEY is not set, and anyone on the network could otherwise link their
// own Telegram account to another employee.

const Database = require('better-sqlite3');
const { creaArchivio } = require('./telegram-bot');

const USO = `Uso:
  node telegram-admin.js codice <UID>    crea un codice monouso (valido 24 ore)
  node telegram-admin.js lista           mostra gli account collegati
  node telegram-admin.js rimuovi <UID>   scollega il dipendente`;

function termina(messaggio) {
    console.error(messaggio);
    process.exit(1);
}

const [comando, uidGrezzo] = process.argv.slice(2);
const uid = (uidGrezzo || '').trim().toUpperCase();

if (!['codice', 'lista', 'rimuovi'].includes(comando) || (comando !== 'lista' && !uid)) {
    termina(USO);
}

if (!process.env.DB_PATH) {
    termina('DB_PATH non è impostato.');
}

const db = new Database(process.env.DB_PATH, { fileMustExist: true });
db.pragma('busy_timeout = 5000');

const archivio = creaArchivio(db);

if (comando === 'codice') {
    const esito = archivio.creaCodice(uid);

    if (!esito) {
        termina(`Nessun dipendente con UID ${uid}. Registralo prima con /api/dipendenti.`);
    }

    console.log(`Codice per ${esito.nome}, valido 24 ore e utilizzabile una sola volta.`);
    console.log('Il dipendente deve scrivere al bot:');
    console.log(`/collega ${esito.codice}`);
} else if (comando === 'lista') {
    const utenti = archivio.lista();

    for (const utente of utenti) {
        console.log(`${utente.uid}\t${utente.nome || '(dipendente eliminato)'}\t${utente.telegram_id}`);
    }

    console.log(`Account collegati: ${utenti.length}`);
} else if (archivio.rimuovi(uid)) {
    console.log(`UID ${uid} scollegato da Telegram.`);
} else {
    console.log(`UID ${uid} non era collegato. Eventuali codici in sospeso sono stati annullati.`);
}

db.close();
