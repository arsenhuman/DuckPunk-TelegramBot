// resolveTenant, featureGate and editionPresets.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { src, loadWithStubs } = require('./helpers');
const { EDITION_PRESETS, DEFAULT_EDITION } = require('../src/core/editionPresets');

function loadResolveTenant(rows = {}, { insertReturnsNull = false } = {}) {
    const calls = { get: 0, insert: [] };
    const tenantSettings = {
        getTenantRow: async (chatId) => { calls.get++; return rows[chatId] ?? null; },
        insertTenantDefaults: async (args) => {
            calls.insert.push(args);
            const row = { chat_id: args.chatId, edition: args.edition, plan: 'free', language: args.language, features: args.features, usage_limits: args.usageLimits };
            if (insertReturnsNull) { rows[args.chatId] = row; return null; }
            rows[args.chatId] = row;
            return row;
        },
        updateTenantSettings: async () => null,
    };
    const mod = loadWithStubs(src('core/resolveTenant.js'), { [src('core/tenantSettings.js')]: tenantSettings });
    return { ...mod, calls };
}

const tenantRow = (over = {}) => ({ chat_id: -1, edition: 'dilirock', plan: 'free', language: 'ru', features: {}, usage_limits: {}, ...over });

describe('editionPresets', () => {
    test('the default edition exists', () => {
        assert.ok(EDITION_PRESETS[DEFAULT_EDITION]);
    });

    test('every edition defines the same feature keys and a language', () => {
        const keys = Object.keys(EDITION_PRESETS.general.features).sort();
        for (const [name, preset] of Object.entries(EDITION_PRESETS)) {
            assert.deepEqual(Object.keys(preset.features).sort(), keys, name);
            assert.equal(typeof preset.language, 'string', name);
            assert.ok('summaryCallsPerDay' in preset.usageLimits, name);
        }
    });

    test('saas has personality features off and a summary limit', () => {
        const { features, usageLimits } = EDITION_PRESETS.saas;
        assert.equal(features.cigarette.enabled, false);
        assert.equal(features.bully.enabled, false);
        assert.equal(features.summary.enabled, true);
        assert.equal(typeof usageLimits.summaryCallsPerDay, 'number');
    });
});

describe('mergeFeatures', () => {
    const { mergeFeatures } = loadResolveTenant();

    test('per-chat overrides win over the preset, per key', () => {
        const merged = mergeFeatures(
            { bully: { enabled: true, minInterval: 70 }, jokes: { enabled: true } },
            { bully: { enabled: false } },
        );
        assert.deepEqual(merged, { bully: { enabled: false, minInterval: 70 }, jokes: { enabled: true } });
    });

    test('overrides can introduce a feature the preset lacks', () => {
        assert.deepEqual(mergeFeatures({}, { beta: { enabled: true } }), { beta: { enabled: true } });
    });

    test('tolerates null / undefined overrides', () => {
        const preset = { jokes: { enabled: true } };
        assert.deepEqual(mergeFeatures(preset, null), preset);
        assert.deepEqual(mergeFeatures(preset, undefined), preset);
    });

    test('does not mutate the preset', () => {
        const preset = { bully: { enabled: true } };
        mergeFeatures(preset, { bully: { enabled: false } });
        assert.equal(preset.bully.enabled, true);
    });
});

describe('resolveTenant', () => {
    test('merges the edition preset with stored overrides', async () => {
        const { resolveTenant } = loadResolveTenant({
            [-1]: tenantRow({ features: { bully: { enabled: false } }, usage_limits: { summaryCallsPerDay: 3 } }),
        });
        const t = await resolveTenant(-1);
        assert.equal(t.edition, 'dilirock');
        assert.equal(t.features.bully.enabled, false);
        assert.equal(t.features.bully.minInterval, EDITION_PRESETS.dilirock.features.bully.minInterval);
        assert.equal(t.features.jokes.enabled, true);
        assert.equal(t.usageLimits.summaryCallsPerDay, 3);
    });

    test('creates a row with the default edition on first contact', async () => {
        const { resolveTenant, calls } = loadResolveTenant();
        const t = await resolveTenant(-2);
        assert.equal(calls.insert.length, 1);
        assert.equal(calls.insert[0].edition, DEFAULT_EDITION);
        assert.equal(t.edition, DEFAULT_EDITION);
    });

    test('re-reads the row when a concurrent insert won the race', async () => {
        const { resolveTenant, calls } = loadResolveTenant({}, { insertReturnsNull: true });
        const t = await resolveTenant(-3);
        assert.equal(calls.get, 2);
        assert.equal(t.chatId, -3);
    });

    test('an unknown edition falls back to the default preset', async () => {
        const { resolveTenant } = loadResolveTenant({ [-4]: tenantRow({ chat_id: -4, edition: 'nonexistent' }) });
        const t = await resolveTenant(-4);
        assert.deepEqual(Object.keys(t.features).sort(), Object.keys(EDITION_PRESETS[DEFAULT_EDITION].features).sort());
    });

    test('caches results and invalidateTenantCache forces a re-read', async () => {
        const { resolveTenant, invalidateTenantCache, calls } = loadResolveTenant({ [-5]: tenantRow({ chat_id: -5 }) });
        await resolveTenant(-5);
        await resolveTenant(-5);
        assert.equal(calls.get, 1);
        invalidateTenantCache(-5);
        await resolveTenant(-5);
        assert.equal(calls.get, 2);
    });

    test('cache expires after the TTL', async (t) => {
        t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
        const { resolveTenant, calls } = loadResolveTenant({ [-6]: tenantRow({ chat_id: -6 }) });
        await resolveTenant(-6);
        t.mock.timers.tick(61_000);
        await resolveTenant(-6);
        assert.equal(calls.get, 2);
    });

    test('new chats store empty overrides so later preset/edition changes apply', { todo: 'BUG: the full preset is frozen into chat_settings.features' }, async () => {
        const { resolveTenant, calls } = loadResolveTenant();
        await resolveTenant(-7);
        assert.deepEqual(calls.insert[0].features, {});
    });
});

describe('featureGate', () => {
    function loadGate(tenant) {
        return loadWithStubs(src('core/featureGate.js'), {
            [src('core/resolveTenant.js')]: { resolveTenant: async () => tenant },
        });
    }
    const tenant = {
        features: { jokes: { enabled: true }, bully: { enabled: false }, cigarette: { enabled: true, chance: 0.5 } },
        usageLimits: { summaryCallsPerDay: 5, unlimited: null },
    };

    test('isFeatureEnabled reflects the resolved config', async () => {
        const gate = loadGate(tenant);
        assert.equal(await gate.isFeatureEnabled(1, 'jokes'), true);
        assert.equal(await gate.isFeatureEnabled(1, 'bully'), false);
        assert.equal(await gate.isFeatureEnabled(1, 'missing'), false);
    });

    test('getFeatureConfig returns params, or disabled for unknown features', async () => {
        const gate = loadGate(tenant);
        assert.deepEqual(await gate.getFeatureConfig(1, 'cigarette'), { enabled: true, chance: 0.5 });
        assert.deepEqual(await gate.getFeatureConfig(1, 'missing'), { enabled: false });
    });

    test('checkUsageLimit allows when no limit is configured', async () => {
        const gate = loadGate(tenant);
        assert.deepEqual(await gate.checkUsageLimit(1, 'unlimited'), { allowed: true, limit: null });
        assert.deepEqual(await gate.checkUsageLimit(1, 'notConfigured'), { allowed: true, limit: null });
    });

    test('checkUsageLimit reports the configured limit', async () => {
        const gate = loadGate(tenant);
        assert.equal((await gate.checkUsageLimit(1, 'summaryCallsPerDay')).limit, 5);
    });

    test.todo('checkUsageLimit denies once today\'s usage reaches the limit (not implemented yet)');
});
