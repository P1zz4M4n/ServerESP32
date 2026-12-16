'use strict';

// Run with: node --test test/
//
// Starts the real server on a temporary folder and database, with a fake
// clock and a fake Telegram server. Nothing real is contacted or modified.

require('./preload');

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const Database = require('better-sqlite3');
const { interpretaMessaggio, estraiCodice, interpretaComandoAdmin, applicaCorrezione } = require('../telegram-bot');

const RADICE = path.join(__dirname, '..');
const PRELOAD = path.join(__dirname, 'preload.js');
const TOKEN = '123:SEGRETO';
const pausa = ms => new Promise(r => setTimeout(r, ms));
const daPulire = [];

console.log(`SQLite: ${globalThis.SQLITE_SOSTITUTIVO ? 'integrato in Node (sostitutivo)' : 'better-sqlite3'}`);

after(() => {
    for (const f of daPulire) {
        f();
    }
});

async function finoA(condizione, descrizione, ms = 15000) {
    const limite = performance.now() + ms;
    while (performance.now() < limite) {
        const valore = await condizione();
        if (valore) return valore;
        await pausa(20);
    }
    assert.fail(`tempo scaduto: ${descrizione}`);
}

// FAKE TELEGRAM: same getUpdates/offset rules as the real service.
async function telegram() {
    const t = { coda: [], inviati: [], metodi: [], prossimoId: 1000, guasti: [], guastiInvio: [] };
    const server = http.createServer(async (req, res) => {
        let testo = '';
        for await (const pezzo of req) testo += pezzo;
        const p = JSON.parse(testo || '{}');
        const metodo = req.url.split('/').pop();
        t.metodi.push(metodo);
        const ok = result => res.end(JSON.stringify({ ok: true, result }));
        const errore = e => {
            res.statusCode = e.error_code;
            res.end(JSON.stringify({ ok: false, ...e }));
        };
        if (req.url.split('/')[1] !== `bot${TOKEN}`) {
            return errore({ error_code: 401, description: 'Unauthorized' });
        }
        if (metodo === 'sendMessage') {
            if (t.guastiInvio.length) return errore(t.guastiInvio.shift());
            t.inviati.push(p);
            return ok({});
        }
        if (t.guasti.length) return errore(t.guasti.shift());
        t.ultimoOffset = p.offset;
        if (p.offset !== undefined) t.coda = t.coda.filter(u => u.update_id >= p.offset);
        const limite = performance.now() + Math.min(p.timeout * 1000, 300);
        while (!t.coda.length && performance.now() < limite && !req.destroyed) await pausa(10);
        ok(t.coda.slice(0, p.limit || 100));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    daPulire.push(() => { server.closeAllConnections(); server.close(); });
    t.url = `http://127.0.0.1:${server.address().port}`;
    t.accoda = (da, text, quando, extra = {}) => t.coda.push({
        update_id: t.prossimoId++,
        message: {
            from: { id: da, is_bot: false },
            chat: { id: da, type: 'private' },
            date: new Date(quando).getTime() / 1000,
            text,
            ...extra
        }
    });
    // Sends a message and returns the reply.
    t.scrivi = async (da, text, quando, extra) => {
        const n = t.inviati.length;
        t.accoda(da, text, quando, extra);
        await finoA(() => t.inviati.length > n, `risposta a "${text}"`);
        return t.inviati[n].text;
    };
    return t;
}

let porta = 4300 + Math.floor(Math.random() * 1000);

async function ambiente() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'presenze-'));
    const a = { base, nas: path.join(base, 'nas'), db: path.join(base, 'd.db'), clock: path.join(base, 'clock'), log: '' };
    daPulire.push(() => { a.c?.kill('SIGKILL'); fs.rmSync(base, { recursive: true, force: true }); });
    fs.mkdirSync(a.nas);
    const db = new Database(a.db);
    db.exec("CREATE TABLE dipendenti(uid TEXT PRIMARY KEY, nome TEXT); INSERT INTO dipendenti VALUES ('AA','Anna'),('BB','Bruno')");
    db.close();
    a.file = path.join(a.nas, '2026', 'Presenze_Settembre_2026.xlsx');
    a.ora = t => { fs.writeFileSync(`${a.clock}.n`, `${t}+02:00`); fs.renameSync(`${a.clock}.n`, a.clock); };
    a.ora('2026-09-01T08:00:00');
    a.avvia = async (env = {}) => {
        a.porta = ++porta;
        a.log = '';
        a.env = { ...process.env, TZ: 'Europe/Rome', PORT: a.porta, DB_PATH: a.db, NAS_BASE_PATH: a.nas, CLOCK: a.clock, ...env };
        a.c = spawn(process.execPath, ['-r', PRELOAD, 'server.js'], { cwd: RADICE, env: a.env });
        a.c.stdout.on('data', x => { a.log += x; });
        a.c.stderr.on('data', x => { a.log += x; });
        a.uscita = new Promise(r => a.c.on('exit', r));
        await finoA(() => a.log.includes('Server started') || a.c.exitCode !== null, 'avvio');
    };
    a.arresta = () => { a.c.kill('SIGTERM'); return a.uscita; };
    a.post = (url, corpo, h = {}) => fetch(`http://127.0.0.1:${a.porta}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...h },
        body: typeof corpo === 'string' ? corpo : JSON.stringify(corpo)
    });
    a.nfc = async (uid, t) => { a.ora(t); return (await a.post('/api/nfc', { uid })).json(); };
    a.admin = (...args) => new Promise(r => execFile(
        process.execPath, ['-r', PRELOAD, 'telegram-admin.js', ...args], { cwd: RADICE, env: a.env },
        (errore, out, err) => r({ codice: errore ? errore.code : 0, testo: out + err })
    ));
    a.foglio = async (nome, modifica) => {
        const w = new ExcelJS.Workbook();
        await w.xlsx.readFile(a.file);
        const s = w.getWorksheet(nome);
        if (modifica) { modifica(s); await w.xlsx.writeFile(a.file); }
        const righe = [];
        s.eachRow(r => righe.push(Array.from({ length: 9 }, (_, i) => r.getCell(i + 1).value ?? '')));
        return righe;
    };
    a.totali = async () => {
        const r = await a.foglio('Presenze');
        assert.equal(r.filter(x => x[0] === 'TOTALI MENSILI').length, 1);
        assert.equal(r.at(-1)[0], 'TOTALI MENSILI');
        return r.at(-1).slice(7);
    };
    a.riga = async (uid, data) => (await a.foglio('Presenze')).find(r => r[1] === uid && r[2] === data);
    return a;
}

async function conBot(extra = {}) {
    const t = await telegram();
    const a = await ambiente();
    const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_URL: t.url, ...extra };
    await a.avvia(env);
    a.riavvia = () => a.avvia(env);
    a.collega = async (id, uid) => {
        const codice = (await a.admin('codice', uid)).testo.match(/\/collega (\w+)/)[1];
        return t.scrivi(id, `/collega ${codice}`, '2026-09-01T07:00:00+02:00');
    };
    return { t, a };
}

const il = (g, h) => `2026-09-${g}T${h}+02:00`;

test('interpretazione dei messaggi', () => {
    const casi = {
        '🟢 Entrata': 'entrata', 'ENTRATA!': 'entrata', ' inizio ': 'inizio', 'Inizio turno': 'entrata',
        '☕ Pausa': 'pausa', 'inizio pausa': 'pausa', 'fine pausa': 'rientro', '🔄 Rientro': 'rientro',
        '🔴 Uscita': 'uscita', 'fine turno': 'uscita', 'fine': 'fine', '/stato@mio_bot': 'stato', '/start': 'aiuto',
        'entrata 8:30': null, 'uscita?': null, 'non ho fatto la pausa': null, 'entrata uscita': null,
        '': null, '🙂': null, 'constructor': null, 'è uscita': null
    };
    for (const [testo, atteso] of Object.entries(casi)) assert.equal(interpretaMessaggio(testo), atteso, testo);
    assert.equal(estraiCodice('/collega ab12'), 'AB12');
    assert.equal(estraiCodice('/start ab12'), 'AB12');
    assert.equal(estraiCodice('/start'), null);
});

test('NFC, straordinari, riepilogo e API', async () => {
    const a = await ambiente();
    await a.avvia();
    assert.ok(!a.log.includes('Telegram'));
    assert.deepEqual(await a.nfc('aa', '2026-09-01T08:00:00'), { status: 'success', dipendente: 'Anna', receivedUid: 'AA' });
    assert.deepEqual(await a.nfc('AA', '2026-09-01T08:00:30'), {
        status: 'duplicate_ignored', dipendente: 'Anna', receivedUid: 'AA', message: 'Timbratura ravvicinata ignorata'
    });
    await a.nfc('AA', '2026-09-01T18:00:00');
    assert.deepEqual(await a.totali(), ['10:00:00', '00:00:00']);
    for (const h of ['08', '12', '13', '20']) await a.nfc('AA', `2026-09-02T${h}:00:00`);
    assert.deepEqual(await a.totali(), ['21:00:00', '00:00:00']);
    assert.equal((await a.nfc('AA', '2026-09-02T21:00:00')).status, 'limit_reached');
    await a.nfc('BB', '2026-09-02T08:00:00');
    await a.nfc('BB', '2026-09-02T17:00:00');
    assert.deepEqual(await a.totali(), ['30:00:00', '00:00:00']);
    const r = await a.foglio('Riepilogo');
    assert.deepEqual(r[1].slice(0, 8), ['Anna', 'AA', '21:00:00', '16:00:00', '05:00:00', '05:00:00', '00:00:00', '155:00:00']);
    assert.deepEqual(r[2].slice(0, 8), ['Bruno', 'BB', '09:00:00', '08:00:00', '01:00:00', '01:00:00', '00:00:00', '167:00:00']);
    a.ora('2026-09-04T08:00:00');
    await Promise.all(Array.from({ length: 10 }, (_, i) => a.post('/api/nfc', { uid: `U${i}` })));
    assert.equal((await a.foglio('Presenze')).filter(x => x[2] === '04/09/2026').length, 10);
    assert.equal((await a.post('/api/nfc', '{rotto')).status, 400);
    assert.equal((await a.post('/api/nfc', {})).status, 400);
    assert.equal((await fetch(`http://127.0.0.1:${a.porta}/health`)).status, 200);
    assert.equal(await a.arresta(), 0);
});

test('file vecchio: totali doppi, righe vuote, celle data; API key', async () => {
    const a = await ambiente();
    fs.mkdirSync(path.dirname(a.file));
    const w = new ExcelJS.Workbook();
    const s = w.addWorksheet('Presenze');
    const h = x => new Date(Date.UTC(1899, 11, 30, x));
    s.addRow(['Dipendente', 'UID Tessera', 'Data']);
    s.addRow(['Anna', 'AA', new Date(Date.UTC(2026, 8, 1)), h(8), h(18)]);
    s.addRow(['TOTALI MENSILI', '', '', '', '', '', '', '1', '1']);
    s.addRow(['Bruno', 'BB', '01/09/2026', '08:00:00', '17:00:00']);
    s.addRow(['totali mensili ', '', '', '', '', '', '', '1', '1']);
    for (let i = 0; i < 5; i++) s.addRow(['', '', '', '', '', '', '', '00:00:00', '00:00:00']);
    await w.xlsx.writeFile(a.file);
    await a.avvia({ API_KEY: 'k' });
    assert.equal((await a.post('/api/nfc', { uid: 'AA' })).status, 401);
    for (const t of ['19', '20']) {
        a.ora(`2026-09-01T${t}:00:00`);
        assert.equal((await a.post('/api/nfc', { uid: 'AA' }, { 'x-api-key': 'k' })).status, 200);
    }
    const righe = await a.foglio('Presenze');
    assert.equal(righe.length, 4);
    assert.deepEqual(righe[3].slice(7), ['20:00:00', '00:00:00']);
});

test('minimo mensile dai giorni lavorativi, festività escluse', async () => {
    const a = await ambiente();
    await a.avvia();
    const riepilogo = async file => {
        const w = new ExcelJS.Workbook();
        await w.xlsx.readFile(path.join(a.nas, '2026', file));
        return w.getWorksheet('Riepilogo').getRow(2).values.slice(3, 9);
    };
    // One 8-hour day, two clock-ins: the minimum shows in "Ore Mancanti".
    // September 2026: 22 days = 176h. April 2026: 22 days minus Easter Monday = 168h.
    for (const [mese, file, attese] of [['09', 'Presenze_Settembre_2026.xlsx', '168:00:00'], ['04', 'Presenze_Aprile_2026.xlsx', '160:00:00']]) {
        await a.nfc('AA', `2026-${mese}-01T08:00:00`);
        await a.nfc('AA', `2026-${mese}-01T16:00:00`);
        assert.equal((await riepilogo(file))[5], attese, file);
    }
    // December 2026: 23 days minus 8 and 25 December = 168h.
    // 20 days of 9h = 160h ordinary + 20h overtime: 8h fill the minimum, 12h remain.
    for (let g = 1; g <= 20; g++) {
        const giorno = String(g).padStart(2, '0');
        await a.nfc('AA', `2026-12-${giorno}T08:00:00`);
        await a.nfc('AA', `2026-12-${giorno}T17:00:00`);
    }
    assert.deepEqual(await riepilogo('Presenze_Dicembre_2026.xlsx'), ['180:00:00', '160:00:00', '20:00:00', '08:00:00', '12:00:00', '00:00:00']);
});

test('associazione degli account', async () => {
    const { t, a } = await conBot();
    const ora = il('01', '08:00:00');
    assert.match(await t.scrivi(1, 'entrata', ora), /non è collegato/);
    assert.ok(!fs.existsSync(a.file));
    assert.equal((await a.admin('codice', 'ZZ')).codice, 1);
    assert.equal((await a.admin()).codice, 1);
    const codice = (await a.admin('codice', 'aa')).testo.match(/\/collega (\w+)/)[1];
    assert.match(await t.scrivi(1, '/collega SBAGLIATO', ora), /non valido/);
    assert.match(await t.scrivi(1, `/collega ${codice.toLowerCase()}`, ora), /Collegato come Anna/);
    assert.match(await t.scrivi(2, `/collega ${codice}`, ora), /non valido/, 'monouso');
    assert.match(await a.collega(1, 'BB'), /già collegato come Anna/, 'un account, un dipendente');
    // Expired code.
    const scaduto = (await a.admin('codice', 'BB')).testo.match(/\/collega (\w+)/)[1];
    a.ora('2026-09-02T08:00:01');
    assert.match(await t.scrivi(2, `/collega ${scaduto}`, ora), /scaduto/);
    // New account for the same employee: the old one loses access.
    assert.match(await a.collega(5000000000, 'AA'), /Collegato come Anna/);
    assert.match(await t.scrivi(1, 'stato', ora), /non è collegato/);
    assert.match((await a.admin('lista')).testo, /AA\tAnna\t5000000000\n/);
    assert.match((await a.admin('rimuovi', 'AA')).testo, /scollegato/);
    assert.match(await t.scrivi(5000000000, 'entrata', ora), /non è collegato/);
    assert.ok(!a.log.includes('SEGRETO'), 'token nei log');
});

test('giornata completa, sequenza errata e uso misto con NFC', async () => {
    const { t, a } = await conBot();
    await a.collega(1, 'AA');
    const s = (testo, h) => t.scrivi(1, testo, il('01', h));
    assert.match(await s('📋 Stato', '07:30:00'), /non hai ancora segnato/);
    assert.ok(!fs.existsSync(a.file), 'stato non crea il file');
    for (const x of ['🔴 Uscita', '☕ Pausa', '🔄 Rientro', 'fine']) assert.match(await s(x, '07:40:00'), /Nessuna timbratura/);
    assert.ok(!fs.existsSync(a.file));
    assert.match(await s('🟢 Entrata', '08:00:00'), /^✅ Registrato: Entrata alle 08:00:00 del 01\/09\/2026\.$/);
    assert.match(await s('🔴 Uscita', '08:00:20'), /pochi istanti fa/);
    assert.match(await s('🟢 Entrata', '09:00:00'), /Risulti al lavoro/);
    assert.match(await s('entrata 8:30', '09:00:00'), /non riconosciuto/);
    assert.match(await s('☕ Pausa', '12:00:00'), /Ore del giorno: 04:00:00/);
    assert.match(await s('🔴 Uscita', '12:30:00'), /solo il rientro/);
    // Break end with the NFC card.
    assert.equal((await a.nfc('AA', '2026-09-01T13:00:00')).status, 'success');
    assert.doesNotMatch(await s('stato', '14:00:00'), /Ore del giorno/, 'totale non ancora noto');
    assert.match(await s('☕ Pausa', '15:00:00'), /solo l'uscita/, 'seconda pausa rifiutata');
    assert.match(await s('fine', '12:45:00'), /timbratura successiva/, 'messaggio in ritardo');
    assert.match(await s('fine', '18:00:00'), /^✅ Registrato: Uscita .*\nOre del giorno: 09:00:00/);
    assert.match(await s('🟢 Entrata', '19:00:00'), /tutte e 4/);
    assert.match(await s('stato', '19:00:00'), /Rientro: 13:00:00\nUscita: 18:00:00\nOre del giorno: 09:00:00/);
    assert.deepEqual((await a.riga('AA', '01/09/2026')).slice(3), ['08:00:00', '12:00:00', '13:00:00', '18:00:00', '09:00:00', '01:00:00']);
    // "inizio"/"fine" follow the state.
    for (const [x, h] of [['inizio', '08'], ['fine', '12'], ['inizio', '13'], ['fine', '17']]) {
        assert.match(await t.scrivi(1, x, il('02', `${h}:00:00`)), /^✅/);
    }
    assert.equal((await a.riga('AA', '02/09/2026'))[7], '08:00:00');
    assert.equal((await a.foglio('Riepilogo'))[1][2], '17:00:00');
    // NFC a few seconds "before" the Telegram clock-in (clocks not aligned).
    await t.scrivi(1, 'entrata', il('03', '08:00:05'));
    assert.equal((await a.nfc('AA', '2026-09-03T08:00:00')).status, 'duplicate_ignored');
    // Row with a gap made by hand.
    await a.foglio('Presenze', f => f.eachRow(r => {
        if (r.getCell(3).value === '03/09/2026') r.getCell(6).value = '13:00:00';
    }));
    assert.match(await t.scrivi(1, 'fine', il('03', '17:00:00')), /ne manca una/);
});

test('messaggi da ignorare', async () => {
    const { t, a } = await conBot();
    await a.collega(1, 'AA');
    const ora = il('01', '08:00:00');
    const n = t.inviati.length;
    t.accoda(1, 'entrata', ora, { chat: { id: -5, type: 'group' } });
    t.accoda(1, 'entrata', ora, { from: { id: 1, is_bot: true } });
    t.accoda(1, undefined, ora);
    t.coda.push({ update_id: t.prossimoId++, edited_message: { text: 'entrata' } });
    await finoA(() => t.coda.length === 0, 'coda svuotata');
    assert.equal(t.inviati.length, n);
    assert.ok(!fs.existsSync(a.file));
});

test('NAS irraggiungibile: attesa, ordine e ora di invio conservati', async () => {
    const { t, a } = await conBot();
    await a.collega(1, 'AA');
    await a.collega(2, 'BB');
    fs.renameSync(a.nas, `${a.nas}-via`);
    const n = t.inviati.length;
    t.accoda(1, 'entrata', il('01', '08:00:00'));
    t.accoda(2, 'entrata', il('01', '08:01:00'));
    t.accoda(1, 'uscita', il('01', '08:05:00'));
    await finoA(() => t.inviati.length >= n + 3, 'avvisi');
    await pausa(3500);
    assert.equal(t.inviati.length, n + 3, 'un solo avviso per messaggio');
    assert.ok(t.inviati.slice(n).every(m => m.text.startsWith('⏳')));
    fs.renameSync(`${a.nas}-via`, a.nas);
    a.ora('2026-09-01T11:00:00');
    await finoA(() => t.inviati.length === n + 6, 'recupero', 20000);
    assert.ok(t.inviati.slice(n + 3).every(m => m.text.startsWith('✅')));
    assert.deepEqual((await a.riga('AA', '01/09/2026')).slice(3, 5), ['08:00:00', '08:05:00']);
    assert.equal((await a.riga('BB', '01/09/2026'))[3], '08:01:00');
});

test('NAS irraggiungibile troppo a lungo: il dipendente viene avvisato', async () => {
    const { t, a } = await conBot();
    await a.collega(1, 'AA');
    fs.renameSync(a.nas, `${a.nas}-via`);
    const n = t.inviati.length;
    t.accoda(1, 'uscita', il('01', '18:00:00'));
    await finoA(() => t.inviati.length > n, 'attesa');
    a.ora('2026-09-02T16:59:00');
    await pausa(2500);
    assert.equal(t.inviati.length, n + 1, 'prima di 23 ore riprova');
    a.ora('2026-09-02T17:00:00');
    await finoA(() => t.inviati.length > n + 1, 'rinuncia');
    assert.match(t.inviati[n + 1].text, /^❌ .*uscita/);
    await finoA(() => t.coda.length === 0, 'coda sbloccata');
});

test('porta occupata: il server si chiude', async () => {
    const t = await telegram();
    const a = await ambiente();
    const occupante = http.createServer();
    await new Promise(r => occupante.listen(0, '0.0.0.0', r));
    daPulire.push(() => occupante.close());
    await a.avvia({ PORT: occupante.address().port, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_URL: t.url });
    assert.equal(await a.uscita, 1);
    assert.ok(!a.log.includes('Server started'));
});

test('server spento: recupero al riavvio, anche dal giorno prima', async () => {
    const { t, a } = await conBot();
    await a.collega(1, 'AA');
    await t.scrivi(1, 'entrata', il('01', '08:00:00'));
    assert.equal(await a.arresta(), 0);
    assert.equal(t.coda.length, 0, 'messaggi gestiti confermati all\'arresto');
    t.accoda(1, 'uscita', il('01', '17:00:00'));
    const n = t.inviati.length;
    a.ora('2026-09-02T07:30:00');
    await a.riavvia();
    await finoA(() => t.inviati.length > n, 'recupero');
    assert.match(t.inviati[n].text, /17:00:00 del 01\/09\/2026/);
    assert.equal((await a.riga('AA', '01/09/2026'))[4], '17:00:00');
});

test('interruzione brutale: un messaggio ripetuto non crea doppioni', async () => {
    const { t, a } = await conBot();
    await a.collega(1, 'AA');
    await finoA(() => t.coda.length === 0, 'conferma');
    t.accoda(1, 'inizio', il('01', '08:00:00'));
    const copia = t.coda[0];
    await finoA(() => fs.existsSync(a.file), 'salvataggio');
    a.c.kill('SIGKILL');
    await a.uscita;
    t.coda = [copia];
    const n = t.inviati.length;
    await a.riavvia();
    await finoA(() => t.inviati.length > n, 'ripetizione');
    assert.match(t.inviati.at(-1).text, /pochi istanti fa/);
    assert.deepEqual((await a.riga('AA', '01/09/2026')).slice(3, 7), ['08:00:00', '', '', '']);
});

test('errori di Telegram', async () => {
    const { t, a } = await conBot();
    await a.collega(1, 'AA');
    t.guasti.push({ error_code: 404, description: 'Not Found' }, { error_code: 409, description: 'Conflict' }, { error_code: 502, description: 'Bad Gateway' });
    t.guastiInvio.push({ error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 1 } });
    assert.match(await t.scrivi(1, 'entrata', il('01', '08:00:00')), /^✅/);
    assert.match(a.log, /Conflict/);
    // Reply refused for good: the clock-in stays saved and is not repeated.
    const invii = () => t.metodi.filter(m => m === 'sendMessage').length;
    const prima = invii();
    t.guastiInvio.push({ error_code: 403, description: 'bot was blocked by the user' });
    t.accoda(1, 'uscita', il('01', '17:00:00'));
    await finoA(() => a.log.includes('blocked by the user'), 'invio rifiutato');
    assert.equal(invii(), prima + 1);
    assert.equal((await a.riga('AA', '01/09/2026'))[4], '17:00:00');
    // Numbering restarted from a lower value.
    await finoA(() => t.coda.length === 0 && t.ultimoOffset === undefined, 'offset azzerato');
    t.prossimoId = 5;
    assert.match(await t.scrivi(1, 'stato', il('01', '18:00:00')), /Anna/);
    assert.ok(!a.log.includes('SEGRETO'), 'token nei log');
});

test('token errato: NFC funziona comunque', async () => {
    const t = await telegram();
    const a = await ambiente();
    await a.avvia({ TELEGRAM_BOT_TOKEN: 'sbagliato', TELEGRAM_API_URL: t.url });
    await finoA(() => a.log.includes('Unauthorized'), 'avviso');
    assert.equal((await a.nfc('AA', '2026-09-01T08:00:00')).status, 'success');
    assert.equal(await a.arresta(), 0);
});

test('timbrature simultanee da NFC e Telegram', async () => {
    const { t, a } = await conBot();
    await a.collega(1, 'AA');
    const n = t.inviati.length;
    t.accoda(1, 'entrata', il('01', '08:00:00'));
    await Promise.all(Array.from({ length: 15 }, (_, i) => a.post('/api/nfc', { uid: `U${i}` })));
    await finoA(() => t.inviati.length > n, 'risposta');
    assert.equal((await a.foglio('Presenze')).length, 18);
    await a.totali();
});

test('comandi admin: lettura e correzioni', () => {
    assert.equal(interpretaComandoAdmin('entrata'), null);
    assert.equal(interpretaComandoAdmin('/stato'), null);
    assert.equal(interpretaComandoAdmin('/constructor a 01/09/2026'), null);
    assert.deepEqual(interpretaComandoAdmin('/modifica@mio_bot aa 1/9/2026 2 8.05'), {
        comando: 'modifica', uid: 'AA', n: 2, ora: '08:05:00',
        giorno: { anno: '2026', mese: 9, dataKey: '2026-09-01', data: '01/09/2026' }
    });
    for (const sbagliato of ['/vedi AA', '/vedi AA 31/02/2026', '/vedi AA 1/9/26', '/rimuovi AA 01/09/2026 5',
        '/aggiungi AA 01/09/2026 24:00', '/aggiungi AA 01/09/2026 8:60', '/vedi AA 01/09/0099']) {
        assert.ok(interpretaComandoAdmin(sbagliato).errore, sbagliato);
    }
    const g = ['08:00:00', '12:00:00', '13:00:00'];
    assert.deepEqual(applicaCorrezione({ comando: 'aggiungi', ora: '17:00:00' }, g), [...g, '17:00:00']);
    assert.deepEqual(applicaCorrezione({ comando: 'aggiungi', ora: '07:00:00' }, g), ['07:00:00', ...g]);
    assert.deepEqual(applicaCorrezione({ comando: 'rimuovi', n: 2 }, g), ['08:00:00', '13:00:00']);
    assert.deepEqual(applicaCorrezione({ comando: 'modifica', n: 3, ora: '13:30:00' }, g), ['08:00:00', '12:00:00', '13:30:00']);
    assert.match(applicaCorrezione({ comando: 'modifica', n: 1, ora: '12:30:00' }, g), /ordine crescente/);
    assert.match(applicaCorrezione({ comando: 'aggiungi', ora: '12:00:00' }, g), /diversi/);
    assert.match(applicaCorrezione({ comando: 'rimuovi', n: 4 }, g), /non esiste/);
    assert.match(applicaCorrezione({ comando: 'aggiungi', ora: '18:00:00' }, [...g, '17:00:00']), /già 4/);
});

test('comandi admin via Telegram', async () => {
    const { t, a } = await conBot({ TELEGRAM_ADMIN_UID: ' bb ,XX' });
    await a.collega(1, 'AA');
    await a.collega(2, 'BB');
    const ora = il('05', '09:00:00');
    const admin = testo => t.scrivi(2, testo, ora);
    // Not an admin: the command is just an unknown message.
    assert.match(await t.scrivi(1, '/aggiungi AA 01/09/2026 08:00', ora), /non riconosciuto/);
    assert.ok(!fs.existsSync(a.file));
    assert.match(await admin('aiuto'), /\/modifica UID/);
    assert.match(await admin('/vedi AA 01/09/2026'), /Nessuna timbratura/);
    assert.ok(!fs.existsSync(a.file), 'vedi non crea il file');
    assert.match(await admin('/vedi ZZ 01/09/2026'), /Nessun dipendente/);
    assert.match(await admin('/modifica AA 01/09/2026 1 08:00'), /Nessuna modifica: La timbratura 1 non esiste/);
    // Forgotten day, written in the past, above the totals.
    await a.nfc('AA', '2026-09-03T08:00:00');
    assert.match(await admin('/aggiungi AA 01/09/2026 17:00'), /✅ Modificato[^]*1\. Entrata: 17:00:00/);
    assert.match(await admin('/aggiungi aa 1/9/2026 8:00'), /1\. Entrata: 08:00:00\n2\. Pausa\/Uscita: 17:00:00\nOre del giorno: 09:00:00/);
    assert.deepEqual((await a.riga('AA', '01/09/2026')).slice(3), ['08:00:00', '17:00:00', '', '', '09:00:00', '01:00:00']);
    assert.deepEqual(await a.totali(), ['09:00:00', '00:00:00']);
    assert.equal((await a.foglio('Riepilogo'))[1][2], '09:00:00');
    assert.match(await admin('/modifica AA 01/09/2026 2 16:00'), /Ore del giorno: 08:00:00/);
    assert.match(await admin('/modifica AA 01/09/2026 2 07:00'), /ordine crescente/);
    assert.match(await admin('/rimuovi AA 01/09/2026 1'), /1\. Entrata: 16:00:00/);
    assert.deepEqual(await a.totali(), ['00:00:00', '00:00:00']);
    assert.match(a.log, /Telegram ADMIN Bruno \(BB\): "\/rimuovi AA 01\/09\/2026 1" -> Anna 01\/09\/2026 \[16:00:00\]/);
    // A row with a manual gap is compacted.
    await a.foglio('Presenze', f => f.eachRow(r => {
        if (r.getCell(3).value === '03/09/2026') r.getCell(6).value = '13:00:00';
    }));
    assert.match(await admin('/aggiungi AA 03/09/2026 12:00'), /2\. Pausa\/Uscita: 12:00:00\n3\. Rientro: 13:00:00/);
    assert.deepEqual((await a.riga('AA', '03/09/2026')).slice(3, 7), ['08:00:00', '12:00:00', '13:00:00', '']);
    // Another month: its own file.
    assert.match(await admin('/aggiungi AA 30/10/2026 08:00'), /✅/);
    assert.ok(fs.existsSync(path.join(a.nas, '2026', 'Presenze_Ottobre_2026.xlsx')));
    // The admin still clocks in normally.
    assert.match(await admin('entrata'), /^✅ Registrato: Entrata/);
});
