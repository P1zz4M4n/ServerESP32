'use strict';

// TELEGRAM BOT
//
// Receives clock-ins as Telegram messages through long polling: the connection
// always starts from this server, so no public address is needed.
// Only ONE process may use the same bot token at a time.
//
// Requires Node.js 18.17+ (global fetch and AbortSignal.any).

const crypto = require('crypto');
const { setTimeout: pausa } = require('timers/promises');

const ORE_24_MS = 24 * 60 * 60 * 1000;
// Telegram deletes unconfirmed messages after 24 hours: give up one hour
// earlier, while the employee can still be told.
const RINUNCIA_MS = 23 * 60 * 60 * 1000;
const ATTESA_POLLING_SEC = 50;
const ATTESA_MASSIMA_MS = 60 * 1000;

// LINKS BETWEEN TELEGRAM ACCOUNTS AND EMPLOYEES
//
// Only the numeric Telegram id identifies a person: name and username can be
// changed freely by the user.
function creaArchivio(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS telegram_utenti (
            telegram_id INTEGER PRIMARY KEY,
            uid TEXT NOT NULL UNIQUE
        );
        CREATE TABLE IF NOT EXISTS telegram_codici (
            uid TEXT PRIMARY KEY,
            codice TEXT NOT NULL UNIQUE,
            scadenza INTEGER NOT NULL
        );
    `);

    const stmt = {
        dipendente: db.prepare('SELECT uid, nome FROM dipendenti WHERE uid = ?'),
        utente: db.prepare(`
            SELECT d.uid, d.nome
            FROM telegram_utenti t
            JOIN dipendenti d ON d.uid = t.uid
            WHERE t.telegram_id = ?
        `),
        lista: db.prepare(`
            SELECT t.uid, d.nome, t.telegram_id
            FROM telegram_utenti t
            LEFT JOIN dipendenti d ON d.uid = t.uid
            ORDER BY d.nome COLLATE NOCASE
        `),
        salvaCodice: db.prepare(`
            INSERT INTO telegram_codici (uid, codice, scadenza)
            VALUES (?, ?, ?)
            ON CONFLICT(uid)
            DO UPDATE SET codice = excluded.codice, scadenza = excluded.scadenza
        `),
        // Deleting the code while reading it makes it single-use.
        usaCodice: db.prepare(`
            DELETE FROM telegram_codici
            WHERE codice = ? AND scadenza > ?
            RETURNING uid
        `),
        // Replaces the previous account of the employee (e.g. new phone
        // number): the administrator authorized it by issuing a new code.
        collega: db.prepare(`
            INSERT OR REPLACE INTO telegram_utenti (telegram_id, uid)
            VALUES (?, ?)
        `),
        scollega: db.prepare('DELETE FROM telegram_utenti WHERE uid = ?'),
        eliminaCodice: db.prepare('DELETE FROM telegram_codici WHERE uid = ?')
    };

    const collega = db.transaction((telegramId, codice) => {
        const trovato = stmt.usaCodice.get(codice, Date.now());
        const dipendente = trovato && stmt.dipendente.get(trovato.uid);

        if (!dipendente) {
            return null;
        }

        stmt.collega.run(telegramId, dipendente.uid);

        return dipendente;
    });

    return {
        dipendente: uid => stmt.dipendente.get(uid),
        utente: telegramId => stmt.utente.get(telegramId),
        lista: () => stmt.lista.all(),
        collega,

        // Returns { nome, codice }, or null if the employee does not exist.
        creaCodice(uid) {
            const dipendente = stmt.dipendente.get(uid);

            if (!dipendente) {
                return null;
            }

            // 48 random bits: anyone can write to a bot, so the code must not
            // be guessable by trial and error.
            const codice = crypto.randomBytes(6).toString('hex').toUpperCase();

            stmt.salvaCodice.run(uid, codice, Date.now() + ORE_24_MS);

            return { nome: dipendente.nome, codice };
        },

        rimuovi(uid) {
            stmt.eliminaCodice.run(uid);
            return stmt.scollega.run(uid).changes > 0;
        }
    };
}

// MESSAGE CONTENT
//
// Only whole, known phrases are accepted. Searching for single words would
// misread messages such as "fine pausa" (which means coming back) or
// "entrata 8:30" (the time is always the one of the message).
const FRASI = {
    entrata: ['entrata', 'entro', 'inizio turno', 'inizio lavoro'],
    inizio: ['inizio'],
    pausa: ['pausa', 'in pausa', 'inizio pausa', 'uscita pausa'],
    rientro: ['rientro', 'fine pausa', 'rientro pausa'],
    uscita: ['uscita', 'esco', 'fine turno', 'fine lavoro'],
    fine: ['fine'],
    stato: ['stato'],
    aiuto: ['start', 'aiuto', 'help']
};

const AZIONE_DA_FRASE = new Map(
    Object.entries(FRASI).flatMap(
        ([azione, frasi]) => frasi.map(frase => [frase, azione])
    )
);

function interpretaMessaggio(testo) {
    const frase = testo
        .toLowerCase()
        // "/stato@nome_bot" -> "/stato"
        .replace(/^(\/\w+)@\w+/, '$1')
        // "?" is kept on purpose: "uscita?" is a question, not a clock-in.
        .replace(/[^a-z0-9à-ü?]+/g, ' ')
        .trim();

    return AZIONE_DA_FRASE.get(frase) || null;
}

// "/collega CODICE", or "/start CODICE" sent by a t.me/bot?start=CODICE link.
function estraiCodice(testo) {
    const match = testo.trim().match(/^\/(?:collega|start)(?:@\w+)?\s+(\S+)$/i);

    return match ? match[1].toUpperCase() : null;
}

// ADMIN COMMANDS
//
// "/modifica AA 01/09/2026 2 12:30" -> { comando, uid, giorno, n, ora }
// A wrong command returns { errore }; any other text returns null.
const USO_ADMIN =
    'Comandi amministratore (N = numero della timbratura, da 1 a 4):\n' +
    '/vedi UID GG/MM/AAAA\n' +
    '/aggiungi UID GG/MM/AAAA HH:MM\n' +
    '/modifica UID GG/MM/AAAA N HH:MM\n' +
    '/rimuovi UID GG/MM/AAAA N';

const COMANDI_ADMIN = {
    vedi: ['uid', 'giorno'],
    aggiungi: ['uid', 'giorno', 'ora'],
    modifica: ['uid', 'giorno', 'n', 'ora'],
    rimuovi: ['uid', 'giorno', 'n']
};

const LETTORI = {
    uid: testo => testo.toUpperCase(),

    // Same shape as getDataOra(), so the day's monthly file can be found.
    giorno(testo) {
        const m = testo.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        const data = m && new Date(Date.UTC(m[3], m[2] - 1, m[1]));

        // Rejects 31/02 and the like, which Date would move to March.
        if (!data || data.toISOString().slice(0, 10) !==
            `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`) {
            return null;
        }

        const [anno, mese, giorno] = data.toISOString().slice(0, 10).split('-');

        return {
            anno,
            mese: Number(mese),
            dataKey: `${anno}-${mese}-${giorno}`,
            data: `${giorno}/${mese}/${anno}`
        };
    },

    n: testo => /^[1-4]$/.test(testo) ? Number(testo) : null,

    ora(testo) {
        const m = testo.match(/^(\d{1,2})[:.](\d{2})(?::(\d{2}))?$/);

        if (!m || m[1] > 23 || m[2] > 59 || (m[3] || 0) > 59) {
            return null;
        }

        return [m[1], m[2], m[3] || '00'].map(x => x.padStart(2, '0')).join(':');
    }
};

function interpretaComandoAdmin(testo) {
    const [primo, ...argomenti] = testo.trim().split(/\s+/);
    const comando = primo.toLowerCase().match(/^\/(\w+?)(?:@\w+)?$/)?.[1];
    const campi = Object.hasOwn(COMANDI_ADMIN, comando) && COMANDI_ADMIN[comando];

    if (!campi) {
        return null;
    }

    if (argomenti.length !== campi.length) {
        return { errore: `⚠️ Comando incompleto.\n${USO_ADMIN}` };
    }

    const esito = { comando };

    for (const [i, campo] of campi.entries()) {
        esito[campo] = LETTORI[campo](argomenti[i]);

        if (esito[campo] === null) {
            return { errore: `⚠️ Valore non valido: ${argomenti[i]}\n${USO_ADMIN}` };
        }
    }

    return esito;
}

// Returns the new clock-ins, or the reason why the change is refused.
function applicaCorrezione({ comando, n, ora }, timbrature) {
    const nuove = [...timbrature];

    if (comando === 'aggiungi') {
        if (nuove.length === 4) {
            return 'Ci sono già 4 timbrature: usa /modifica o /rimuovi.';
        }

        // HH:MM:SS strings sort like times.
        nuove.push(ora);
        nuove.sort();
    } else if (n > nuove.length) {
        return `La timbratura ${n} non esiste: in quel giorno ce ne sono ${nuove.length}.`;
    } else if (comando === 'rimuovi') {
        nuove.splice(n - 1, 1);
    } else {
        nuove[n - 1] = ora;
    }

    if (nuove.some((t, i) => i > 0 && t <= nuove[i - 1])) {
        return 'Gli orari devono essere in ordine crescente e diversi tra loro.';
    }

    return nuove;
}

// REPLIES
const TASTIERA = {
    keyboard: [
        [{ text: '🟢 Entrata' }, { text: '☕ Pausa' }],
        [{ text: '🔄 Rientro' }, { text: '🔴 Uscita' }],
        [{ text: '📋 Stato' }]
    ],
    resize_keyboard: true,
    is_persistent: true
};

const TESTO_AIUTO =
    'Usa i pulsanti oppure scrivi: entrata, pausa, rientro, uscita, stato.\n' +
    'Viene registrata l\'ora in cui invii il messaggio: non puoi indicarne un\'altra.';

const TESTO_NON_COLLEGATO =
    'Questo account non è collegato a nessun dipendente.\n' +
    'Chiedi un codice al responsabile e invia: /collega CODICE';

const TESTO_IN_ATTESA =
    '⏳ Messaggio ricevuto, ma l\'archivio presenze non è raggiungibile. ' +
    'Riprovo da solo mantenendo l\'ora di invio: non serve riscrivere.';

const NOMI_PASSAGGI = ['Entrata', 'Pausa/Uscita', 'Rientro', 'Uscita'];

// Index: number of clock-ins already recorded for the day.
const SITUAZIONE = [
    'Oggi non hai ancora segnato l\'entrata.',
    'Risulti al lavoro: puoi segnare pausa o uscita.',
    'Risulti in pausa o uscito: puoi segnare solo il rientro.',
    'Risulti rientrato dalla pausa: puoi segnare solo l\'uscita.',
    'Hai già registrato tutte e 4 le timbrature di oggi.'
];

function testoEsito(esito, adesso) {
    const quando = `alle ${adesso.ora} del ${adesso.data}`;
    const fatte = esito.timbrature.length;

    switch (esito.stato) {
    case 'success':
        return `✅ Registrato: ${NOMI_PASSAGGI[fatte - 1]} ${quando}.` +
            (fatte % 2 === 0 ? `\nOre del giorno: ${esito.totale}` : '');
    case 'duplicate_ignored':
        return '⚠️ Hai già timbrato pochi istanti fa: nessuna nuova timbratura registrata.';
    case 'fuori_ordine':
        return `⚠️ Messaggio delle ${adesso.ora} non registrato: ` +
            'esiste già una timbratura successiva. Avvisa il responsabile.';
    case 'riga_irregolare':
        return '⚠️ Nessuna timbratura registrata: nel foglio di oggi ne manca una. ' +
            'Avvisa il responsabile.';
    default:
        return `⚠️ Nessuna timbratura registrata. ${SITUAZIONE[fatte]}`;
    }
}

function testoStato(nome, adesso, { timbrature, totale }) {
    return [
        `${nome}, ${adesso.data}`,
        ...timbrature.map((ora, i) => `${NOMI_PASSAGGI[i]}: ${ora}`),
        // After 3 clock-ins the total is not known yet (0).
        ...([2, 4].includes(timbrature.length) ? [`Ore del giorno: ${totale}`] : []),
        SITUAZIONE[timbrature.length]
    ].join('\n');
}

// Numbered, so the admin knows which N to use.
function testoGiornata(nome, uid, data, { timbrature, totale }) {
    return [
        `${nome} (${uid}), ${data}`,
        ...timbrature.map((ora, i) => `${i + 1}. ${NOMI_PASSAGGI[i]}: ${ora}`),
        timbrature.length ? `Ore del giorno: ${totale}` : 'Nessuna timbratura.'
    ].join('\n');
}

// BOT
//
// getDataOra(date)                      -> { data, ora, ... }
// registraTimbratura(uid, nome, adesso, azione) -> { stato, timbrature, totale }
// leggiGiornata(uid, adesso)            -> { timbrature, totale }
// correggiGiornata(uid, nome, giorno, correggi) -> { errore?, timbrature, totale }
// amministratori: Set of card UIDs allowed to use the admin commands
function creaBot({
    token,
    apiUrl,
    archivio,
    getDataOra,
    registraTimbratura,
    leggiGiornata,
    correggiGiornata,
    amministratori = new Set()
}) {
    const arresto = new AbortController();
    let ciclo = Promise.resolve();

    // Resolves early when the bot is stopped.
    const attendi = ms =>
        pausa(ms, undefined, { signal: arresto.signal }).catch(() => {});

    // The token is part of the URL: never log the URL.
    async function chiamaApi(metodo, parametri, signal) {
        const risposta = await fetch(`${apiUrl}/bot${token}/${metodo}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(parametri),
            signal
        });
        const corpo = await risposta.json().catch(() => ({}));

        if (!corpo.ok) {
            const errore = new Error(
                `${metodo}: ${corpo.description || `HTTP ${risposta.status}`}`
            );

            errore.codice = corpo.error_code || risposta.status;
            errore.attesaSec = corpo.parameters?.retry_after;
            throw errore;
        }

        return corpo.result;
    }

    // Never throws: a lost reply must not make a saved clock-in be repeated.
    async function rispondi(chatId, testo) {
        for (let tentativo = 1; ; tentativo++) {
            try {
                await chiamaApi('sendMessage', {
                    chat_id: chatId,
                    text: testo,
                    reply_markup: TASTIERA
                }, AbortSignal.timeout(5000));
                return;
            } catch (error) {
                // 4xx other than 429 (e.g. bot blocked by the user) is final.
                const definitivo =
                    error.codice >= 400 && error.codice < 500 && error.codice !== 429;

                if (definitivo || tentativo === 3 || arresto.signal.aborted) {
                    console.error('Telegram: risposta non inviata:', error.message);
                    return;
                }

                await attendi(Math.min((error.attesaSec || 1) * 1000, 10000));
            }
        }
    }

    async function gestisciMessaggio(messaggio) {
        const chatId = messaggio.chat.id;
        const telegramId = messaggio.from.id;
        const utente = archivio.utente(telegramId);
        const codice = estraiCodice(messaggio.text);

        if (codice) {
            if (utente) {
                return rispondi(chatId, `Sei già collegato come ${utente.nome}.`);
            }

            const collegato = archivio.collega(telegramId, codice);

            if (!collegato) {
                return rispondi(chatId, '⚠️ Codice non valido o scaduto.');
            }

            console.log(`Telegram: account collegato a ${collegato.nome} (${collegato.uid})`);

            return rispondi(
                chatId,
                `✅ Collegato come ${collegato.nome}.\n${TESTO_AIUTO}`
            );
        }

        if (!utente) {
            return rispondi(chatId, TESTO_NON_COLLEGATO);
        }

        const admin = amministratori.has(utente.uid);
        const comando = admin && interpretaComandoAdmin(messaggio.text);

        if (comando) {
            return gestisciComandoAdmin(chatId, utente, comando, messaggio.text);
        }

        const azione = interpretaMessaggio(messaggio.text);

        if (!azione || azione === 'aiuto') {
            return rispondi(
                chatId,
                (azione ? '' : '⚠️ Messaggio non riconosciuto: nessuna timbratura registrata.\n') +
                TESTO_AIUTO +
                (admin ? `\n\n${USO_ADMIN}` : '')
            );
        }

        // Time at which Telegram received the message, so that messages sent
        // while this server was down keep the right time.
        const adesso = getDataOra(new Date(messaggio.date * 1000));

        if (azione === 'stato') {
            const giornata = await leggiGiornata(utente.uid, adesso);
            return rispondi(chatId, testoStato(utente.nome, adesso, giornata));
        }

        const esito = await registraTimbratura(
            utente.uid,
            utente.nome,
            adesso,
            azione
        );

        console.log(
            `Telegram: ${azione} di ${utente.nome} (${utente.uid}) ` +
            `${adesso.data} ${adesso.ora}: ${esito.stato}`
        );

        return rispondi(chatId, testoEsito(esito, adesso));
    }

    async function gestisciComandoAdmin(chatId, admin, comando, testo) {
        if (comando.errore) {
            return rispondi(chatId, comando.errore);
        }

        const { uid, giorno } = comando;
        const dipendente = archivio.dipendente(uid);

        if (!dipendente) {
            return rispondi(chatId, `⚠️ Nessun dipendente con UID ${uid}.`);
        }

        if (comando.comando === 'vedi') {
            const giornata = await leggiGiornata(uid, giorno);
            return rispondi(chatId, testoGiornata(dipendente.nome, uid, giorno.data, giornata));
        }

        const esito = await correggiGiornata(
            uid,
            dipendente.nome,
            giorno,
            timbrature => applicaCorrezione(comando, timbrature)
        );
        const giornata = testoGiornata(dipendente.nome, uid, giorno.data, esito);

        if (esito.errore) {
            return rispondi(chatId, `⚠️ Nessuna modifica: ${esito.errore}\n\n${giornata}`);
        }

        // Audit trail: who changed what.
        console.log(
            `Telegram ADMIN ${admin.nome} (${admin.uid}): "${testo}" -> ` +
            `${dipendente.nome} ${giorno.data} [${esito.timbrature.join(', ')}]`
        );

        return rispondi(chatId, `✅ Modificato.\n\n${giornata}`);
    }

    // Groups, channels, other bots, edited messages and non-text messages
    // are ignored.
    function messaggioValido(aggiornamento) {
        const m = aggiornamento.message;

        return m?.chat?.type === 'private' &&
            m.from && !m.from.is_bot &&
            typeof m.text === 'string'
            ? m
            : null;
    }

    // RECEIVING LOOP
    //
    // An update is confirmed to Telegram (offset) only after it has been
    // handled. If the NAS is unreachable the update is left unconfirmed and
    // Telegram keeps it for up to 24 hours. Receiving the same message twice
    // is harmless: the sequence check rejects the second one.
    //
    // shortcut: one message that cannot be saved holds back all the others for
    // up to 23 hours; store pending messages in SQLite if that happens.
    async function esegui() {
        // Sent only when there is something to confirm: after a week without
        // messages Telegram may restart the numbering from a lower value, and
        // an old offset would hide the new messages.
        let offset;
        let erroriConsecutivi = 0;
        const avvisati = new Set();

        const pausaDopoErrore = () => attendi(
            Math.min(1000 * 2 ** erroriConsecutivi++, ATTESA_MASSIMA_MS)
        );

        while (!arresto.signal.aborted) {
            let aggiornamenti;

            try {
                aggiornamenti = await chiamaApi(
                    'getUpdates',
                    {
                        offset,
                        timeout: ATTESA_POLLING_SEC,
                        allowed_updates: ['message']
                    },
                    AbortSignal.any([
                        arresto.signal,
                        AbortSignal.timeout((ATTESA_POLLING_SEC + 10) * 1000)
                    ])
                );
            } catch (error) {
                if (arresto.signal.aborted) {
                    break;
                }

                // 401/404 = wrong token, 409 = another process is using it.
                // Always retried: a proxy can return the same codes briefly.
                console.error(
                    'Telegram: ricezione non riuscita:',
                    error.cause?.code || error.message
                );
                await pausaDopoErrore();
                continue;
            }

            offset = undefined;

            let bloccato = false;

            for (const aggiornamento of aggiornamenti) {
                if (arresto.signal.aborted) {
                    break;
                }

                const id = aggiornamento.update_id;
                const messaggio = messaggioValido(aggiornamento);

                if (messaggio && !bloccato) {
                    try {
                        await gestisciMessaggio(messaggio);
                    } catch (error) {
                        console.error('Telegram: messaggio non elaborato:', error);

                        if (Date.now() - messaggio.date * 1000 < RINUNCIA_MS) {
                            bloccato = true;
                        } else {
                            await rispondi(
                                messaggio.chat.id,
                                '❌ Non è stato possibile elaborare il messaggio ' +
                                `"${messaggio.text.slice(0, 50)}". Avvisa il responsabile.`
                            );
                        }
                    }
                }

                if (!bloccato) {
                    avvisati.delete(id);
                    offset = id + 1;
                } else if (messaggio && !avvisati.has(id)) {
                    // Later messages wait too, to keep the clock-ins in order.
                    avvisati.add(id);
                    await rispondi(messaggio.chat.id, TESTO_IN_ATTESA);
                }
            }

            if (bloccato) {
                await pausaDopoErrore();
            } else {
                erroriConsecutivi = 0;
            }
        }

        // Confirm what was already handled, so it is not received again.
        if (offset !== undefined) {
            await chiamaApi(
                'getUpdates',
                { offset, timeout: 0, limit: 1 },
                AbortSignal.timeout(3000)
            ).catch(() => {});
        }
    }

    return {
        avvia() {
            ciclo = esegui().catch(error => {
                console.error('Telegram: bot interrotto:', error);
            });
        },

        // Resolves when the message being handled is complete.
        ferma() {
            arresto.abort();
            return ciclo;
        }
    };
}

module.exports = {
    creaArchivio,
    creaBot,
    interpretaMessaggio,
    estraiCodice,
    interpretaComandoAdmin,
    applicaCorrezione
};
