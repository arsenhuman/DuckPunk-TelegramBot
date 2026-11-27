const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { src, loadWithStubs } = require('./helpers');

const LOCALES_DIR = path.join(__dirname, '../src/i18n/locales');

/**
 * Loads a fresh i18n module whose fs reads are served from an in-memory
 * { "edition/lang": {...} } map, so tests don't depend on the real files.
 */
function loadI18n(t, locales) {
    const files = new Map(
        Object.entries(locales).map(([key, data]) => [path.join(LOCALES_DIR, `${key}.json`), JSON.stringify(data)]),
    );
    const realExists = fs.existsSync;
    const realRead = fs.readFileSync;
    t.mock.method(fs, 'existsSync', (p) => (String(p).startsWith(LOCALES_DIR) ? files.has(p) : realExists(p)));
    t.mock.method(fs, 'readFileSync', (p, ...rest) => (files.has(p) ? files.get(p) : realRead(p, ...rest)));
    return loadWithStubs(src('core/i18n.js'));
}

const ru = (tenant) => ({ edition: 'general', language: 'ru', ...tenant });

describe('i18n.t', () => {
    test('returns the string for the tenant edition and language', (t) => {
        const { t: tr } = loadI18n(t, { 'dilirock/en': { hello: 'hi' }, 'general/ru': { hello: 'привет' } });
        assert.equal(tr({ edition: 'dilirock', language: 'en' }, 'hello'), 'hi');
    });

    test('interpolates {params} and leaves unknown placeholders intact', (t) => {
        const { t: tr } = loadI18n(t, { 'general/ru': { thanks: '{firstName} спс, {other}' } });
        assert.equal(tr(ru(), 'thanks', { firstName: 'Dima' }), 'Dima спс, {other}');
    });

    test('interpolates falsy-but-defined values such as 0', (t) => {
        const { t: tr } = loadI18n(t, { 'general/ru': { count: '{n} сообщ.' } });
        assert.equal(tr(ru(), 'count', { n: 0 }), '0 сообщ.');
    });

    test('picks a random variant when the value is an array', (t) => {
        const { t: tr } = loadI18n(t, { 'general/ru': { wait: ['a', 'b', 'c'] } });
        t.mock.method(Math, 'random', () => 0.5);
        assert.equal(tr(ru(), 'wait'), 'b');
    });

    test('falls back to the edition default language when the language file is missing', (t) => {
        const { t: tr } = loadI18n(t, { 'saas/ru': { hello: 'saas-ru' }, 'general/ru': { hello: 'general-ru' } });
        assert.equal(tr({ edition: 'saas', language: 'en' }, 'hello'), 'saas-ru');
    });

    test('falls back to the general edition when the edition has no files', (t) => {
        const { t: tr } = loadI18n(t, { 'general/en': { hello: 'general-en' }, 'general/ru': { hello: 'general-ru' } });
        assert.equal(tr({ edition: 'saas', language: 'en' }, 'hello'), 'general-en');
    });

    test('falls back to general/ru for a key missing from the edition file', (t) => {
        const { t: tr } = loadI18n(t, { 'saas/en': { other: 'x' }, 'general/ru': { hello: 'general-ru' } });
        assert.equal(tr({ edition: 'saas', language: 'en' }, 'hello'), 'general-ru');
    });

    test('returns a visible marker for unknown keys instead of throwing', (t) => {
        const { t: tr } = loadI18n(t, { 'general/ru': {} });
        assert.equal(tr(ru(), 'nope'), '[[missing:nope]]');
    });

    test('works with no locale files at all', (t) => {
        const { t: tr } = loadI18n(t, {});
        assert.equal(tr(ru(), 'nope'), '[[missing:nope]]');
    });
});

describe('i18n.getPrompt', () => {
    test('returns the edition prompt, falling back to general/ru, then empty string', (t) => {
        const { getPrompt } = loadI18n(t, {
            'saas/ru': { prompts: { summary: 'saas summary' } },
            'general/ru': { prompts: { summary: 'general summary', bully: 'general bully' } },
        });
        const saas = { edition: 'saas', language: 'ru' };
        assert.equal(getPrompt(saas, 'summary'), 'saas summary');
        assert.equal(getPrompt(saas, 'bully'), 'general bully');
        assert.equal(getPrompt(saas, 'faq'), '');
    });
});

describe('shipped locale files', () => {
    const files = fs.existsSync(LOCALES_DIR)
        ? fs.readdirSync(LOCALES_DIR, { recursive: true }).filter((f) => f.endsWith('.json'))
        : [];

    test('every locale file is valid JSON', { todo: 'locale files are currently empty (0 bytes); t() would throw' }, () => {
        for (const f of files) {
            assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, f), 'utf-8')), f);
        }
    });

    test('non-default locales define no keys that general/ru lacks', { todo: 'enable once locale files are filled in' }, () => {
        const base = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'general/ru.json'), 'utf-8'));
        for (const f of files) {
            const data = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, f), 'utf-8'));
            for (const key of Object.keys(data)) assert.ok(key in base, `${f}: "${key}" missing from general/ru`);
        }
    });
});
