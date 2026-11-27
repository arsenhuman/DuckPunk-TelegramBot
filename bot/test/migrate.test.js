const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { src, loadWithStubs } = require('./helpers');

const MIGRATIONS_DIR = path.join(__dirname, '../migrations');
const migrationFiles = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();

/** Fake pg pool: records every query; `failOn` makes a migration's SQL throw. */
function fakePool({ applied = [], failOn } = {}) {
    const log = [];
    const query = async (sql, params) => {
        log.push({ sql: sql.trim(), params });
        if (/SELECT filename FROM schema_migrations/.test(sql)) return { rows: applied.map((filename) => ({ filename })) };
        if (failOn && sql.includes(failOn)) throw new Error('syntax error');
        return { rows: [] };
    };
    const pool = {
        query,
        connect: async () => ({ query, release: () => log.push({ sql: 'RELEASE' }) }),
    };
    return { pool, log };
}

function loadMigrate(poolOpts) {
    const { pool, log } = fakePool(poolOpts);
    const mod = loadWithStubs(src('core/migrate.js'), {
        [src('core/db.js')]: { pool, closePool: async () => {} },
    });
    return { ...mod, log };
}

describe('migration files', () => {
    test('use unique, zero-padded numeric prefixes with no gaps', () => {
        const numbers = migrationFiles.map((f) => {
            const m = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(f);
            assert.ok(m, `bad migration filename: ${f}`);
            return Number(m[1]);
        });
        assert.deepEqual(numbers, numbers.map((_, i) => i + 1));
    });

    test('are idempotent-safe (CREATE/ALTER use IF NOT EXISTS)', () => {
        for (const f of migrationFiles) {
            const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf-8');
            const statements = sql.match(/\b(CREATE TABLE|CREATE INDEX|ADD COLUMN)\b(?! IF NOT EXISTS)/g);
            assert.equal(statements, null, `${f} has a statement without IF NOT EXISTS`);
        }
    });
});

describe('runMigrations', (t) => {
    test('applies every pending file in order, each in its own transaction', async (t) => {
        t.mock.method(console, 'log', () => {});
        const { runMigrations, log } = loadMigrate();
        await runMigrations();

        const inserted = log.filter((q) => /INSERT INTO schema_migrations/.test(q.sql)).map((q) => q.params[0]);
        assert.deepEqual(inserted, migrationFiles);
        assert.equal(log.filter((q) => q.sql === 'BEGIN').length, migrationFiles.length);
        assert.equal(log.filter((q) => q.sql === 'COMMIT').length, migrationFiles.length);
        assert.equal(log.filter((q) => q.sql === 'RELEASE').length, migrationFiles.length);
    });

    test('skips files already recorded in schema_migrations', async (t) => {
        t.mock.method(console, 'log', () => {});
        const { runMigrations, log } = loadMigrate({ applied: migrationFiles.slice(0, -1) });
        await runMigrations();
        const inserted = log.filter((q) => /INSERT INTO schema_migrations/.test(q.sql)).map((q) => q.params[0]);
        assert.deepEqual(inserted, migrationFiles.slice(-1));
    });

    test('does nothing when everything is applied', async (t) => {
        t.mock.method(console, 'log', () => {});
        const { runMigrations, log } = loadMigrate({ applied: migrationFiles });
        await runMigrations();
        assert.ok(!log.some((q) => q.sql === 'BEGIN'));
    });

    test('rolls back, releases the client and stops at the first failing file', async (t) => {
        t.mock.method(console, 'log', () => {});
        const failing = migrationFiles[1];
        const marker = fs.readFileSync(path.join(MIGRATIONS_DIR, failing), 'utf-8').trim().split('\n').find((l) => /CREATE TABLE/.test(l));
        const { runMigrations, log } = loadMigrate({ failOn: marker });

        await assert.rejects(runMigrations(), new RegExp(`Migration ${failing} failed`));
        const inserted = log.filter((q) => /INSERT INTO schema_migrations/.test(q.sql)).map((q) => q.params[0]);
        assert.deepEqual(inserted, [migrationFiles[0]]);
        assert.equal(log.filter((q) => q.sql === 'ROLLBACK').length, 1);
        assert.equal(log.filter((q) => q.sql === 'RELEASE').length, 2);
    });
});
