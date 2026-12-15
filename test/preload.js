'use strict';

// Loaded before server.js by the tests only:
// - the clock is read from the file in CLOCK, if set;
// - without better-sqlite3, the SQLite built into Node.js 22.13+ replaces it.

const fs = require('fs');
const Module = require('module');

if (process.env.CLOCK) {
    const DataReale = Date;
    const adesso = () =>
        new DataReale(fs.readFileSync(process.env.CLOCK, 'utf8').trim()).getTime();

    globalThis.Date = class extends DataReale {
        constructor(...args) {
            super(...(args.length ? args : [adesso()]));
        }

        static now() {
            return adesso();
        }
    };
}

try {
    require('better-sqlite3');
} catch (_) {
    const { DatabaseSync } = require('node:sqlite');

    class Database extends DatabaseSync {
        constructor(file) {
            super(file);
        }

        pragma(testo) {
            this.exec(`PRAGMA ${testo}`);
        }

        transaction(fn) {
            return (...args) => {
                this.exec('BEGIN');
                try {
                    const esito = fn(...args);
                    this.exec('COMMIT');
                    return esito;
                } catch (error) {
                    this.exec('ROLLBACK');
                    throw error;
                }
            };
        }
    }

    const caricaOriginale = Module._load;

    Module._load = function (nome, ...resto) {
        return nome === 'better-sqlite3'
            ? Database
            : caricaOriginale.call(this, nome, ...resto);
    };

    globalThis.SQLITE_SOSTITUTIVO = true;
}
