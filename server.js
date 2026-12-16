'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');
const ExcelJS = require('exceljs');
const Database = require('better-sqlite3');
const { creaArchivio, creaBot } = require('./telegram-bot');

const app = express();

const PORT = Number(process.env.PORT || 3000);

// CONFIGURATION
// IMPORTANT: the NAS must be mounted in the Docker container.
function leggiPercorsoObbligatorio(nome) {
    const valore = process.env[nome];

    if (!valore) {
        throw new Error(
            `ERRORE CONFIGURAZIONE: ${nome} non è impostato. ` +
            'Il server non verrà avviato.'
        );
    }

    if (!path.isAbsolute(valore)) {
        throw new Error(
            `ERRORE CONFIGURAZIONE: ${nome} deve essere un percorso assoluto: ${valore}`
        );
    }

    return valore;
}

const DB_PATH = leggiPercorsoObbligatorio('DB_PATH');
const NAS_BASE_PATH = leggiPercorsoObbligatorio('NAS_BASE_PATH');

// Set in Docker: TZ=Europe/Rome
const TIMEZONE = process.env.TZ || 'Europe/Rome';

const SOGLIA_8_ORE = 8 * 3600;

// Italian national holidays (MM-DD); 4 October is one again from 2026.
// shortcut: the local patron saint's day is not included; add it here if needed.
const FESTIVITA = [
    '01-01', '01-06', '04-25', '05-01', '06-02', '08-15',
    '10-04', '11-01', '12-08', '12-25', '12-26'
];

// Easter Monday (MM-DD): the day after Easter, computed with the
// Meeus/Jones/Butcher algorithm.
function pasquetta(anno) {
    const a = anno % 19;
    const b = Math.floor(anno / 100);
    const c = anno % 100;
    const h = (19 * a + b - Math.floor(b / 4) -
        Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
    const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const n = h + l - 7 * m + 114;

    return new Date(Date.UTC(anno, Math.floor(n / 31) - 1, (n % 31) + 2))
        .toISOString().slice(5, 10);
}

// Minimum hours of a month for EACH employee: 8 hours for every day from
// Monday to Friday, national holidays excluded. Overtime is first used to
// reach it; only the remainder counts as overtime in the monthly totals.
function minimoMensileSec(anno, mese) {
    const festivita = [...FESTIVITA, pasquetta(anno)];
    let giorni = 0;

    for (
        const data = new Date(Date.UTC(anno, mese - 1, 1));
        data.getUTCMonth() === mese - 1;
        data.setUTCDate(data.getUTCDate() + 1)
    ) {
        const feriale = data.getUTCDay() >= 1 && data.getUTCDay() <= 5;

        if (feriale && !festivita.includes(data.toISOString().slice(5, 10))) {
            giorni++;
        }
    }

    return giorni * SOGLIA_8_ORE;
}

// Minimum interval (in seconds) between two clock-ins by the same employee on
// the same day. Prevents a card held near the reader from generating multiple
// scans. Set MIN_INTERVALLO_TIMBRATURE_SEC=0 to disable the check.
const MIN_INTERVALLO_TIMBRATURE_SEC = (() => {
    const grezzo = process.env.MIN_INTERVALLO_TIMBRATURE_SEC;

    if (grezzo === undefined || grezzo === '') {
        return 60;
    }

    const valore = Number(grezzo);

    return Number.isFinite(valore) && valore >= 0 ? valore : 60;
})();

// Optional API key. If set, all /api/* routes require the "x-api-key" header.
const API_KEY = process.env.API_KEY || null;

// Optional Telegram bot. Without a token it stays off.
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_API_URL = process.env.TELEGRAM_API_URL || 'https://api.telegram.org';
// Card UIDs (comma-separated) whose Telegram account can correct clock-ins.
const TELEGRAM_ADMIN_UID = new Set(
    (process.env.TELEGRAM_ADMIN_UID || '')
        .split(',')
        .map(uid => uid.trim().toUpperCase())
        .filter(Boolean)
);

const MESI = [
    'Gennaio', 'Febbraio', 'Marzo', 'Aprile', 'Maggio', 'Giugno',
    'Luglio', 'Agosto', 'Settembre', 'Ottobre', 'Novembre', 'Dicembre'
];

// EXCEL COLUMNS (1-based)
const COL = {
    NOME: 1,
    UID: 2,
    DATA: 3,
    P1: 4,
    P2: 5,
    P3: 6,
    P4: 7,
    TOTALE: 8,
    STRAORDINARI: 9
};

const COLONNE_TIMBRATURE = [COL.P1, COL.P2, COL.P3, COL.P4];

const ETICHETTA_TOTALI = 'TOTALI MENSILI';

const ALLINEAMENTO_CENTRATO = {
    vertical: 'middle',
    horizontal: 'center'
};

// EXPRESS
app.disable('x-powered-by');

app.use(express.json({ limit: '100kb' }));

// API AUTHENTICATION
//
// Active only if API_KEY is set, so the existing ESP32 firmware continues to
// work until it is updated to send the x-api-key header.
// /health remains public (used by Docker health checks).
const sha256 = testo => crypto.createHash('sha256').update(testo).digest();

const HASH_API_KEY = API_KEY ? sha256(API_KEY) : null;

function richiediApiKey(req, res, next) {
    if (!HASH_API_KEY) {
        return next();
    }

    const fornita = req.get('x-api-key');

    if (fornita && crypto.timingSafeEqual(sha256(fornita), HASH_API_KEY)) {
        return next();
    }

    return res.status(401).json({
        status: 'error',
        message: 'Non autorizzato'
    });
}

app.use('/api', richiediApiKey);

// SQLITE DATABASE
if (!fs.pathExistsSync(DB_PATH)) {
    throw new Error(
        `ERRORE DATABASE: file non trovato: ${DB_PATH}. ` +
        'Verificare il bind mount di dipendenti.db.'
    );
}

if (!fs.pathExistsSync(NAS_BASE_PATH)) {
    throw new Error(
        `ERRORE NAS: percorso non raggiungibile: ${NAS_BASE_PATH}. ` +
        'Verificare che il NAS sia montato sull\'host e che il bind mount Docker sia attivo.'
    );
}

const db = new Database(DB_PATH);

db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

function verificaSchemaDatabase() {
    // Empty if the table does not exist.
    const colonne = db.prepare('PRAGMA table_info(dipendenti)').all();

    if (colonne.length === 0) {
        throw new Error(
            `ERRORE DATABASE: la tabella "dipendenti" non esiste nel DB ${DB_PATH}.`
        );
    }

    const nomi = colonne.map(colonna => colonna.name);

    if (!nomi.includes('uid') || !nomi.includes('nome')) {
        throw new Error(
            'ERRORE DATABASE: la tabella "dipendenti" deve contenere le colonne "uid" e "nome". ' +
            `Colonne trovate: ${nomi.join(', ')}`
        );
    }

    // The "ON CONFLICT(uid)" UPSERT works only if uid is a PRIMARY KEY or has
    // a UNIQUE constraint/index: better to catch this at startup.
    const colonnePk = colonne.filter(colonna => colonna.pk > 0);

    const uidHaVincoloUnico =
        (colonnePk.length === 1 && colonnePk[0].name === 'uid') ||
        db.prepare('PRAGMA index_list(dipendenti)').all().some(indice => {
            // A partial index (WHERE ...) does not satisfy ON CONFLICT(uid).
            if (!indice.unique || indice.partial) {
                return false;
            }

            const colonneIndice = db
                .prepare(`PRAGMA index_info("${indice.name.replace(/"/g, '""')}")`)
                .all();

            return colonneIndice.length === 1 && colonneIndice[0].name === 'uid';
        });

    if (!uidHaVincoloUnico) {
        throw new Error(
            'ERRORE DATABASE: la colonna "uid" della tabella "dipendenti" deve essere ' +
            'PRIMARY KEY oppure avere un vincolo UNIQUE (necessario per l\'UPSERT).'
        );
    }
}

verificaSchemaDatabase();

const stmtGetDipendente = db.prepare(`
    SELECT nome
    FROM dipendenti
    WHERE uid = ?
`);

const stmtGetDipendenti = db.prepare(`
    SELECT uid, nome
    FROM dipendenti
    ORDER BY nome COLLATE NOCASE
`);

const stmtUpsertDipendente = db.prepare(`
    INSERT INTO dipendenti (uid, nome)
    VALUES (?, ?)
    ON CONFLICT(uid)
    DO UPDATE SET nome = excluded.nome
`);

function ottieniNomeDipendente(uid) {
    const dipendente = stmtGetDipendente.get(uid);

    if (dipendente) {
        return dipendente.nome;
    }

    console.warn(`UID non presente nel database: [${uid}]`);

    return `Sconosciuto (${uid})`;
}

// EXCEL WRITE LOCK
//
// Prevents two concurrent NFC requests from reading and writing the same
// Excel file at the same time.
//
// WARNING: this lock works within the same Node.js process. Multiple
// containers on the same Excel file would need a distributed lock.
let excelQueue = Promise.resolve();

function conLockExcel(fn) {
    const operazione = excelQueue.then(() => fn());

    // Keep the queue active even if an operation fails.
    excelQueue = operazione.catch(() => {});

    return operazione;
}

// DATE AND TIME
//
// hourCycle 'h23' instead of hour12:false: with the latter, some ICU versions
// return "24" at midnight.
const FORMATTATORE_DATA_ORA = new Intl.DateTimeFormat('it-IT', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
});

// dataKey (YYYY-MM-DD) is the identifier used to compare days;
// data (DD/MM/YYYY) is only the format displayed in Excel.
function getDataOraItalia(istante = new Date()) {
    const v = {};

    for (const part of FORMATTATORE_DATA_ORA.formatToParts(istante)) {
        v[part.type] = part.value;
    }

    return {
        anno: v.year,
        mese: Number(v.month),
        dataKey: `${v.year}-${v.month}-${v.day}`,
        data: `${v.day}/${v.month}/${v.year}`,
        ora: `${v.hour}:${v.minute}:${v.second}`
    };
}

// Converts an Excel cell (text or Date) to YYYY-MM-DD, or null.
function normalizzaDataExcel(value) {
    if (!value) {
        return null;
    }

    // ExcelJS converts the Excel serial value to UTC midnight of the day
    // written in the cell: applying the timezone could shift it by one day.
    if (value instanceof Date) {
        return Number.isFinite(value.getTime())
            ? value.toISOString().slice(0, 10)
            : null;
    }

    const valore = String(value).trim();

    if (/^\d{4}-\d{2}-\d{2}$/.test(valore)) {
        return valore;
    }

    const match = valore.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);

    return match
        ? `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`
        : null;
}

// TIME UTILITIES
function timeToSeconds(value) {
    // Cells formatted as time are returned as Date objects whose UTC
    // components represent the time stored in the Excel serial value.
    if (value instanceof Date) {
        if (!Number.isFinite(value.getTime())) {
            return 0;
        }

        return value.getUTCHours() * 3600 +
            value.getUTCMinutes() * 60 +
            value.getUTCSeconds();
    }

    // Excel numeric value: fraction of a day (e.g. 0.5 = 12:00).
    if (typeof value === 'number') {
        return value >= 0 && value < 1
            ? Math.round(value * 24 * 3600)
            : 0;
    }

    if (typeof value !== 'string') {
        return 0;
    }

    const match = value.trim().match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?$/);

    if (!match) {
        return 0;
    }

    const h = Number(match[1]);
    const m = Number(match[2]);
    const s = Number(match[3] || 0);

    return m > 59 || s > 59 ? 0 : h * 3600 + m * 60 + s;
}

function secondsToTime(totalSec) {
    if (!Number.isFinite(totalSec) || totalSec <= 0) {
        return '00:00:00';
    }

    const sec = Math.floor(totalSec);

    return [
        Math.floor(sec / 3600),
        Math.floor((sec % 3600) / 60),
        sec % 60
    ].map(n => String(n).padStart(2, '0')).join(':');
}

// UID VALIDATION
function normalizzaUid(uid) {
    if (typeof uid !== 'string') {
        return null;
    }

    const valore = uid.trim().toUpperCase();

    return valore && valore.length <= 100 ? valore : null;
}

// EXCEL STRUCTURE
function creaWorksheet(workbook) {
    const worksheet = workbook.addWorksheet('Presenze');

    worksheet.columns = [
        { header: 'Dipendente', width: 25 },
        { header: 'UID Tessera', width: 16 },
        { header: 'Data', width: 14 },
        { header: '1° Passaggio (Entrata)', width: 22 },
        { header: '2° Passaggio (Uscita P.)', width: 24 },
        { header: '3° Passaggio (Rientro P.)', width: 24 },
        { header: '4° Passaggio (Uscita)', width: 22 },
        { header: 'Totale Ore Lavorate', width: 22 },
        { header: 'Ore Straordinario (>8h)', width: 24 }
    ];

    formattaIntestazione(worksheet);

    return worksheet;
}

function formattaIntestazione(worksheet) {
    const headerRow = worksheet.getRow(1);

    // Colors in ExcelJS must be expressed as 8-digit ARGB.
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FF1F4E78' }
    };
    headerRow.alignment = ALLINEAMENTO_CENTRATO;
}

async function apriWorksheet(workbook, percorsoFile) {
    if (!await fs.pathExists(percorsoFile)) {
        console.log('Excel file does not exist: creating it...');
        return creaWorksheet(workbook);
    }

    console.log('Existing Excel file: loading...');
    await workbook.xlsx.readFile(percorsoFile);

    const worksheet = workbook.getWorksheet('Presenze');

    if (worksheet) {
        return worksheet;
    }

    console.warn('Foglio "Presenze" non trovato. Creazione...');
    return creaWorksheet(workbook);
}

// ATOMIC SAVE
//
// An interrupted write on the final file would leave a truncated .xlsx and
// lose the whole month. Write to a temporary file in the same folder, then
// rename it: the original stays intact until the new version is complete.
async function salvaWorkbook(workbook, percorsoFile) {
    const percorsoTemp = `${percorsoFile}.${process.pid}.tmp`;

    try {
        await workbook.xlsx.writeFile(percorsoTemp);
        await fs.rename(percorsoTemp, percorsoFile);
    } catch (error) {
        await fs.remove(percorsoTemp).catch(() => {});
        throw error;
    }
}

// ROW CLASSIFICATION
function eRigaTotali(row) {
    const valore = row.getCell(COL.NOME).value;

    return typeof valore === 'string' &&
        valore.trim().toUpperCase() === ETICHETTA_TOTALI;
}

// Empty template row (possibly with 00:00:00 in the totals columns).
function eRigaSegnaposto(row) {
    const vuoto = colonna => {
        const valore = row.getCell(colonna).value;
        return valore === null || valore === undefined || valore === '';
    };

    const vuotoOZero = colonna =>
        vuoto(colonna) ||
        row.getCell(colonna).value === 0 ||
        row.getCell(colonna).value === '00:00:00';

    return [COL.NOME, COL.UID, COL.DATA, ...COLONNE_TIMBRATURE].every(vuoto) &&
        vuotoOZero(COL.TOTALE) &&
        vuotoOZero(COL.STRAORDINARI);
}

// Returns the number of the MONTHLY TOTALS row, or 0 if there is none.
//
// The row is kept in place. Only leftovers are deleted: duplicate totals rows
// (files written by older versions) and the empty rows after the last
// clock-in, which would push new days much farther down.
function individuaRigaTotali(worksheet) {
    let rigaTotali = 0;
    let soloSegnaposto = true;

    for (let n = worksheet.rowCount; n >= 2; n--) {
        const row = worksheet.getRow(n);

        if (eRigaTotali(row)) {
            if (rigaTotali === 0) {
                rigaTotali = n;
                continue;
            }
        } else if (!soloSegnaposto || !eRigaSegnaposto(row)) {
            soloSegnaposto = false;
            continue;
        }

        worksheet.spliceRows(n, 1);

        // The totals row, if already found, is below and has moved up by one.
        if (rigaTotali > 0) {
            rigaTotali--;
        }
    }

    return rigaTotali;
}

// Returns the employee's row for the given day, if any.
function trovaRigaGiorno(worksheet, uid, dataKey) {
    let trovata;

    worksheet.eachRow((row, n) => {
        if (
            n > 1 &&
            normalizzaUid(String(row.getCell(COL.UID).value || '')) === uid &&
            normalizzaDataExcel(row.getCell(COL.DATA).value) === dataKey
        ) {
            trovata = row;
        }
    });

    return trovata;
}

// CALCULATE HOURS WORKED
//
// 2 clock-ins: P2 - P1
// 4 clock-ins: (P2 - P1) + (P4 - P3)
// 1 or 3 clock-ins: the total cannot be determined yet (0).
function calcolaOreLavorate(p1, p2, p3, p4) {
    if (!p1 || !p2 || Boolean(p3) !== Boolean(p4)) {
        return 0;
    }

    const intervallo = (inizio, fine) =>
        Math.max(0, timeToSeconds(fine) - timeToSeconds(inizio));

    return intervallo(p1, p2) + (p3 ? intervallo(p3, p4) : 0);
}

// OVERTIME COMPENSATION
//
// Ordinary hours (max 8 per day) below the monthly minimum are topped up with
// overtime; only the overtime left over remains as such.
//
// Example with a 160h minimum:
// 150h ordinary + 15h overtime -> 10h used to reach 160h, 5h of overtime left
// 150h ordinary +  5h overtime -> all used (155h), 0h of overtime left
function calcolaStraordinariResidui(lavoratoSec, straordinariSec, minimoSec) {
    const ordinarieSec = lavoratoSec - straordinariSec;
    const mancantiSec = Math.max(0, minimoSec - ordinarieSec);

    return Math.max(0, straordinariSec - mancantiSec);
}

// Identifies an employee: card UID, or the name for rows without a UID.
// Works on both sheets: name and UID are in the same columns.
function chiaveDipendente(row) {
    return String(
        row.getCell(COL.UID).value || row.getCell(COL.NOME).value || ''
    ).trim().toUpperCase();
}

// PER-EMPLOYEE SUMMARY ("Riepilogo" sheet)
//
// Existing rows are updated in place; a row is added for a new employee and
// deleted only if the employee no longer appears in the "Presenze" sheet.
function aggiornaRiepilogo(workbook, perDipendente, minimoSec) {
    let worksheet = workbook.getWorksheet('Riepilogo');

    if (!worksheet) {
        worksheet = workbook.addWorksheet('Riepilogo');
        worksheet.columns = [
            { header: 'Dipendente', width: 25 },
            { header: 'UID Tessera', width: 16 },
            { header: 'Totale Ore Lavorate', width: 22 },
            { header: 'Ore Ordinarie (max 8h/giorno)', width: 30 },
            { header: 'Straordinari Effettuati', width: 24 },
            { header: 'Straordinari Usati per il Minimo', width: 32 },
            { header: 'Straordinari Residui', width: 22 },
            { header: 'Ore Mancanti al Minimo', width: 24 }
        ];
        formattaIntestazione(worksheet);
    }

    const righe = new Map();

    for (let n = worksheet.rowCount; n >= 2; n--) {
        const chiave = chiaveDipendente(worksheet.getRow(n));

        if (!perDipendente.has(chiave)) {
            worksheet.spliceRows(n, 1);
        }
    }

    worksheet.eachRow((row, n) => {
        if (n > 1) {
            righe.set(chiaveDipendente(row), row);
        }
    });

    for (const [chiave, d] of perDipendente) {
        const row = righe.get(chiave) || worksheet.addRow([]);
        const residui = calcolaStraordinariResidui(d.lavorato, d.straordinari, minimoSec);

        [
            d.nome,
            d.uid,
            secondsToTime(d.lavorato),
            secondsToTime(d.lavorato - d.straordinari),
            secondsToTime(d.straordinari),
            secondsToTime(d.straordinari - residui),
            secondsToTime(residui),
            secondsToTime(minimoSec - d.lavorato)
        ].forEach((valore, i) => {
            row.getCell(i + 1).value = valore;
        });

        row.alignment = ALLINEAMENTO_CENTRATO;
    }
}

// UPDATE DAILY HOURS AND MONTHLY TOTALS
//
// Recalculates each day from the raw clock-ins, then writes the totals into
// the existing MONTHLY TOTALS row (created only if the sheet has none).
// Returns the hours of each employee.
function aggiornaTotali(worksheet, rigaTotali, minimoSec) {
    // The minimum applies to each employee: compensating on the sum of all
    // employees would let one person's overtime cover another's missing hours.
    const perDipendente = new Map();

    worksheet.eachRow((row, n) => {
        if (n === 1 || n === rigaTotali) {
            return;
        }

        const lavorato = calcolaOreLavorate(
            ...COLONNE_TIMBRATURE.map(colonna => row.getCell(colonna).value)
        );
        const straordinari = Math.max(0, lavorato - SOGLIA_8_ORE);

        row.getCell(COL.TOTALE).value = secondsToTime(lavorato);
        row.getCell(COL.STRAORDINARI).value = secondsToTime(straordinari);

        const chiave = chiaveDipendente(row);

        // Row without an employee.
        if (!chiave) {
            return;
        }

        const somma = perDipendente.get(chiave) || { lavorato: 0, straordinari: 0 };

        // The most recent row wins, in case the employee was renamed.
        somma.nome = row.getCell(COL.NOME).value;
        somma.uid = row.getCell(COL.UID).value;
        somma.lavorato += lavorato;
        somma.straordinari += straordinari;
        perDipendente.set(chiave, somma);
    });

    let totaleLavorato = 0;
    let totaleStraordinari = 0;

    for (const { lavorato, straordinari } of perDipendente.values()) {
        totaleLavorato += lavorato;
        totaleStraordinari += calcolaStraordinariResidui(lavorato, straordinari, minimoSec);
    }

    let row;

    if (rigaTotali) {
        row = worksheet.getRow(rigaTotali);
    } else {
        row = worksheet.addRow([ETICHETTA_TOTALI, '', '', '', '', '', '']);
        row.font = { bold: true };
        row.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFD9E1F2' }
        };
        row.alignment = ALLINEAMENTO_CENTRATO;
    }

    row.getCell(COL.TOTALE).value = secondsToTime(totaleLavorato);
    row.getCell(COL.STRAORDINARI).value = secondsToTime(totaleStraordinari);

    return perDipendente;
}

// Clock-ins and total of a day's row (undefined if the employee has none).
function leggiRiga(row) {
    if (!row) {
        return { timbrature: [], totale: '00:00:00' };
    }

    const valori = COLONNE_TIMBRATURE.map(colonna => row.getCell(colonna).value);

    return {
        timbrature: valori
            .filter(Boolean)
            .map(valore => secondsToTime(timeToSeconds(valore))),
        totale: secondsToTime(calcolaOreLavorate(...valori))
    };
}

function percorsoFileMese(adesso) {
    return path.join(
        NAS_BASE_PATH,
        adesso.anno,
        `Presenze_${MESI[adesso.mese - 1]}_${adesso.anno}.xlsx`
    );
}

// Read-only: never creates or changes the file.
function leggiGiornata(uid, adesso) {
    return conLockExcel(async () => {
        await fs.access(NAS_BASE_PATH);

        const file = percorsoFileMese(adesso);

        if (!await fs.pathExists(file)) {
            return leggiRiga();
        }

        const worksheet = await apriWorksheet(new ExcelJS.Workbook(), file);

        return leggiRiga(trovaRigaGiorno(worksheet, uid, adesso.dataKey));
    });
}

// Actions accepted after 0, 1, 2 and 3 clock-ins. A second break is refused:
// the sheet has no column for it, and it would be saved as the final exit.
const AZIONI_AMMESSE = [
    ['entrata', 'inizio'],
    ['pausa', 'uscita', 'fine'],
    ['rientro', 'inizio'],
    ['uscita', 'fine']
];

// ATTENDANCE MANAGEMENT
//
// "azione" is the meaning of a Telegram message and must match the next
// expected clock-in. NFC cards have none: they fill the first free column.
//
// "adesso" is fixed when the request ARRIVES, not when the lock queue releases
// it: with a slow NAS, pending clock-ins would otherwise get a later time.
function gestisciPresenze(uid, nomeDipendente, adesso, azione = null) {
    return conLockExcel(async () => {
        await fs.access(NAS_BASE_PATH);

        const file = percorsoFileMese(adesso);
        await fs.ensureDir(path.dirname(file));

        console.log(`Date: ${adesso.data}`);
        console.log(`File: ${file}`);

        const workbook = new ExcelJS.Workbook();
        const worksheet = await apriWorksheet(workbook, file);

        let rigaTotali = individuaRigaTotali(worksheet);
        let row = trovaRigaGiorno(worksheet, uid, adesso.dataKey);
        const giornata = leggiRiga(row);

        // Used for every outcome that changes and saves nothing.
        const nonRegistrata = stato => ({ stato, ...giornata });

        const azioneAmmessa =
            !azione ||
            AZIONI_AMMESSE[giornata.timbrature.length]?.includes(azione);

        if (!row) {
            if (!azioneAmmessa) {
                return nonRegistrata('sequenza_errata');
            }

            [row, rigaTotali] = nuovaRiga(
                worksheet,
                rigaTotali,
                [nomeDipendente, uid, adesso.data, adesso.ora, '', '', '']
            );
        } else {
            // EXISTING DAY
            const ultimaTimbraturaSec = Math.max(
                ...COLONNE_TIMBRATURE.map(
                    colonna => timeToSeconds(row.getCell(colonna).value)
                )
            );
            const differenzaSec = timeToSeconds(adesso.ora) - ultimaTimbraturaSec;

            // Too close to the previous scan. The difference can be slightly
            // negative: Telegram's clock and this server's are not identical.
            if (Math.abs(differenzaSec) < MIN_INTERVALLO_TIMBRATURE_SEC) {
                console.warn(
                    `Timbratura ravvicinata ignorata per ${nomeDipendente} ` +
                    `(${uid}): ${differenzaSec}s dall'ultimo passaggio`
                );

                return nonRegistrata('duplicate_ignored');
            }

            // A message delivered late, after a more recent clock-in.
            if (azione && differenzaSec < 0) {
                return nonRegistrata('fuori_ordine');
            }

            const colonnaLibera = COLONNE_TIMBRATURE.find(
                colonna => !row.getCell(colonna).value
            );

            if (!colonnaLibera) {
                console.warn(
                    `Limite di 4 timbrature raggiunto per ${nomeDipendente} (${uid})`
                );

                return nonRegistrata('limit_reached');
            }

            // Row edited by hand, with a gap between the clock-ins: the meaning
            // of the message cannot be matched to a column.
            if (
                azione &&
                colonnaLibera - COL.P1 !== giornata.timbrature.length
            ) {
                return nonRegistrata('riga_irregolare');
            }

            if (!azioneAmmessa) {
                return nonRegistrata('sequenza_errata');
            }

            row.getCell(colonnaLibera).value = adesso.ora;

            console.log(
                `Updated row ${row.number}: scan ${colonnaLibera - COL.P1 + 1} recorded.`
            );
        }

        await salvaGiornata(workbook, worksheet, rigaTotali, row, adesso, file);

        return { stato: 'success', ...leggiRiga(row) };
    });
}

// NEW DAY: the row goes above the totals, which shift down by one.
function nuovaRiga(worksheet, rigaTotali, valori) {
    const row = rigaTotali
        ? worksheet.insertRow(rigaTotali, valori)
        : worksheet.addRow(valori);

    console.log(`New row created: ${row.number}`);

    return [row, rigaTotali ? rigaTotali + 1 : 0];
}

// Recalculates totals and Riepilogo, then saves.
async function salvaGiornata(workbook, worksheet, rigaTotali, row, adesso, file) {
    row.alignment = ALLINEAMENTO_CENTRATO;

    const minimoSec = minimoMensileSec(Number(adesso.anno), adesso.mese);

    aggiornaRiepilogo(
        workbook,
        aggiornaTotali(worksheet, rigaTotali, minimoSec),
        minimoSec
    );

    console.log(
        `Total: ${row.getCell(COL.TOTALE).value} - ` +
        `Overtime: ${row.getCell(COL.STRAORDINARI).value}`
    );

    await salvaWorkbook(workbook, file);
}

// ADMIN CORRECTIONS (Telegram)
//
// "correggi" receives the day's clock-ins (HH:MM:SS, in order) and returns
// the new list, or a text explaining why nothing can be changed.
function correggiGiornata(uid, nomeDipendente, giorno, correggi) {
    return conLockExcel(async () => {
        await fs.access(NAS_BASE_PATH);

        const file = percorsoFileMese(giorno);
        await fs.ensureDir(path.dirname(file));

        const workbook = new ExcelJS.Workbook();
        const worksheet = await apriWorksheet(workbook, file);

        let rigaTotali = individuaRigaTotali(worksheet);
        let row = trovaRigaGiorno(worksheet, uid, giorno.dataKey);
        const giornata = leggiRiga(row);
        const nuove = correggi(giornata.timbrature);

        if (typeof nuove === 'string') {
            return { errore: nuove, ...giornata };
        }

        if (!row) {
            [row, rigaTotali] = nuovaRiga(
                worksheet, rigaTotali, [nomeDipendente, uid, giorno.data]
            );
        }

        // Rewritten in full: a gap left by a manual edit is closed too.
        COLONNE_TIMBRATURE.forEach((colonna, i) => {
            row.getCell(colonna).value = nuove[i] || null;
        });

        await salvaGiornata(workbook, worksheet, rigaTotali, row, giorno, file);

        return leggiRiga(row);
    });
}

// NFC API
const MESSAGGI_ESITO = {
    duplicate_ignored: 'Timbratura ravvicinata ignorata',
    limit_reached: 'Limite massimo di 4 timbrature giornaliere raggiunto'
};

app.post('/api/nfc', async (req, res, next) => {
    try {
        const adesso = getDataOraItalia();
        const uid = normalizzaUid(req.body?.uid);

        if (!uid) {
            return res.status(400).json({
                status: 'error',
                message: 'UID mancante o non valido'
            });
        }

        const dipendente = ottieniNomeDipendente(uid);

        console.log('=================================');
        console.log(`[${adesso.ora}] CLOCK-IN RECEIVED: ${dipendente} (${uid})`);

        const { stato } = await gestisciPresenze(uid, dipendente, adesso);

        console.log(`ESP32 response: ${stato}`);

        // "message" is undefined, and therefore omitted, on success.
        return res.status(200).json({
            status: stato,
            dipendente,
            receivedUid: uid,
            message: MESSAGGI_ESITO[stato]
        });
    } catch (error) {
        return next(error);
    }
});

// EMPLOYEE API - ADD / UPDATE
app.post('/api/dipendenti', (req, res) => {
    try {
        const uid = normalizzaUid(req.body?.uid);
        const nome = typeof req.body?.nome === 'string'
            ? req.body.nome.trim()
            : '';

        if (!uid || !nome) {
            return res.status(400).json({
                status: 'error',
                message: 'Parametri UID e Nome richiesti'
            });
        }

        if (nome.length > 150) {
            return res.status(400).json({
                status: 'error',
                message: 'Nome troppo lungo'
            });
        }

        stmtUpsertDipendente.run(uid, nome);

        console.log(`Employee registered: [${uid}] -> ${nome}`);

        return res.status(200).json({
            status: 'success',
            message: `UID ${uid} associato a ${nome}`
        });
    } catch (error) {
        console.error('Errore registrazione dipendente:', error);

        return res.status(500).json({
            status: 'error',
            message: 'Errore durante la registrazione del dipendente'
        });
    }
});

// EMPLOYEE API - LIST
app.get('/api/dipendenti', (req, res) => {
    try {
        return res.status(200).json(stmtGetDipendenti.all());
    } catch (error) {
        console.error('Errore lettura dipendenti:', error);

        return res.status(500).json({
            status: 'error',
            message: 'Errore durante la lettura dei dipendenti'
        });
    }
});

// The NAS must be writable, not just reachable: a read-only mount would
// otherwise fail on every clock-in.
async function verificaRisorse() {
    await fs.access(NAS_BASE_PATH, fs.constants.R_OK | fs.constants.W_OK);
    db.prepare('SELECT 1').get();
}

// HEALTH CHECK
// Public endpoint: it must not expose the internal database and NAS paths.
app.get('/health', async (req, res) => {
    try {
        await verificaRisorse();

        return res.status(200).json({
            status: 'ok',
            timezone: TIMEZONE
        });
    } catch (error) {
        console.error('Health check fallito:', error);

        return res.status(503).json({
            status: 'error',
            message: 'NAS o database non disponibili'
        });
    }
});

// ERROR HANDLER
app.use((error, req, res, next) => {
    console.error('Errore non gestito:', error);

    if (res.headersSent) {
        return next(error);
    }

    // Client errors (malformed JSON, oversized payloads) must return 4xx.
    const erroreClient =
        Number.isInteger(error.status) &&
        error.status >= 400 &&
        error.status < 500;

    return res.status(erroreClient ? error.status : 500).json({
        status: 'error',
        message: erroreClient
            ? 'Richiesta non valida'
            : 'Errore interno del server'
    });
});

// TELEGRAM BOT
const bot = TELEGRAM_BOT_TOKEN
    ? creaBot({
        token: TELEGRAM_BOT_TOKEN,
        apiUrl: TELEGRAM_API_URL,
        archivio: creaArchivio(db),
        getDataOra: getDataOraItalia,
        registraTimbratura: gestisciPresenze,
        leggiGiornata,
        correggiGiornata,
        amministratori: TELEGRAM_ADMIN_UID
    })
    : null;

// GRACEFUL SHUTDOWN
//
// Docker sends SIGTERM when stopping the container. Stop accepting requests,
// wait for the Excel queue to finish, then close the database.
let server = null;
let arrestoInCorso = false;

async function arrestoGraduale(segnale) {
    if (arrestoInCorso) {
        return;
    }

    arrestoInCorso = true;

    console.log(`Segnale ${segnale} ricevuto: arresto in corso...`);

    // Force exit if shutdown does not finish within 15 seconds.
    setTimeout(() => {
        console.error('Arresto forzato per timeout.');
        process.exit(1);
    }, 15000).unref();

    if (server) {
        const chiuso = new Promise(resolve => server.close(resolve));
        server.closeIdleConnections?.();
        await chiuso;
    }

    await bot?.ferma();

    // Never rejects: errors are already handled by the requests.
    await excelQueue;

    try {
        db.close();
    } catch (_) {
        // Ignored: the process is shutting down.
    }

    console.log('Server stopped.');
    process.exit(0);
}

process.on('SIGTERM', () => arrestoGraduale('SIGTERM'));
process.on('SIGINT', () => arrestoGraduale('SIGINT'));

// SERVER STARTUP
async function avviaServer() {
    try {
        await verificaRisorse();

        console.log('==============================================');
        console.log('        SERVER CONFIGURATION OK');
        console.log('==============================================');
        console.log(`Database: ${DB_PATH}`);
        console.log(`NAS: ${NAS_BASE_PATH}`);
        console.log(`Timezone: ${TIMEZONE}`);
        console.log(`Port: ${PORT}`);
        console.log(
            `Minimum interval between clock-ins: ${MIN_INTERVALLO_TIMBRATURE_SEC}s`
        );

        if (API_KEY) {
            console.log('✓ API authentication enabled (x-api-key)');
        } else {
            console.warn('API_KEY non impostata: le rotte /api/* sono PUBBLICHE.');
        }

        console.log('==============================================');

        server = app.listen(PORT, '0.0.0.0', error => {
            // Express 5 reports errors (e.g. port in use) here; Express 4 throws.
            if (error) {
                console.error('SERVER NON AVVIATO:', error.message);
                process.exit(1);
            }

            console.log(`Server started on port ${PORT}`);

            if (bot) {
                bot.avvia();
                console.log(
                    `✓ Telegram bot enabled (admin: ${[...TELEGRAM_ADMIN_UID].join(', ') || 'nessuno'})`
                );
            }
        });
    } catch (error) {
        console.error('==============================================');
        console.error('        SERVER NON AVVIATO');
        console.error('==============================================');
        console.error(error.message);

        process.exit(1);
    }
}

avviaServer();
