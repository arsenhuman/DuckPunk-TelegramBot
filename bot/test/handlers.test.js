const { test, describe, mock } = require('node:test');
const assert = require('node:assert/strict');
const { src, loadWithStubs, fakeCtx, fakeBot } = require('./helpers');

const HOUR = 3_600_000;

/**
 * Loads handlers.js with every collaborator stubbed. `overrides` lets a test
 * tweak individual stub functions. Returns { handlers, stubs }.
 */
function loadHandlers(overrides = {}) {
    const calls = [];
    const record = (name, impl = async () => {}) => async (...args) => {
        calls.push({ name, args });
        return impl(...args);
    };

    const stubs = {
        db: {
            upsertChat: record('upsertChat'),
            saveMessage: record('saveMessage'),
            getMessagesSince: record('getMessagesSince', async () => [{ id: 1 }, { id: 2 }]),
            saveSummary: record('saveSummary'),
            getLastSummaryTime: record('getLastSummaryTime', async () => null),
            ...overrides.db,
        },
        featureGate: {
            isFeatureEnabled: async (chatId, f) => (overrides.enabled ?? { summary: true, bully: true, jokes: true, memes: true })[f] ?? false,
            getFeatureConfig: async () => overrides.cigaretteConfig ?? { enabled: false },
            checkUsageLimit: async () => overrides.usage ?? { allowed: true, limit: null },
        },
        resolveTenant: { resolveTenant: record('resolveTenant', async () => ({})) },
        summary: {
            generateSummary: record('generateSummary', async (rows) => ({
                summaryText: 'digest', modelUsed: 'gpt-test', messagesUsed: rows.length,
            })),
        },
        bully: {
            shouldRandomBully: () => overrides.randomBully ?? false,
            randomBully: record('randomBully'),
            handleReply: record('handleReply'),
            handleRoast: record('handleRoast'),
        },
        cigarette: {
            requestCigarette: record('requestCigarette'),
            registerCigaretteHandlers: record('registerCigaretteHandlers'),
        },
    };

    const handlers = loadWithStubs(src('handlers.js'), {
        [src('core/db.js')]: stubs.db,
        [src('core/featureGate.js')]: stubs.featureGate,
        [src('core/resolveTenant.js')]: stubs.resolveTenant,
        [src('features/summary.js')]: stubs.summary,
        [src('features/bully.js')]: stubs.bully,
        [src('features/cigarette.js')]: stubs.cigarette,
    });

    return { handlers, calls, names: () => calls.map((c) => c.name) };
}

describe('parsePeriodArg', () => {
    const { handlers } = loadHandlers();
    const { parsePeriodArg } = handlers;

    test('parses minutes, hours and days', () => {
        assert.equal(parsePeriodArg('30m'), 30 * 60_000);
        assert.equal(parsePeriodArg('6h'), 6 * HOUR);
        assert.equal(parsePeriodArg('3d'), 3 * 24 * HOUR);
    });

    test('is case-insensitive and trims whitespace', () => {
        assert.equal(parsePeriodArg(' 6H '), 6 * HOUR);
    });

    test('returns null for unrecognised input', () => {
        for (const bad of ['abc', '6x', '-6h', 'h6', '', '6.5h']) {
            assert.equal(parsePeriodArg(bad), null, `input ${JSON.stringify(bad)}`);
        }
    });

    test('a bare number is treated as hours (as advertised in /start)', { todo: 'BUG: "6" currently yields NaN' }, () => {
        assert.equal(parsePeriodArg('6'), 6 * HOUR);
    });
});

describe('resolvePeriodStart', () => {
    test('explicit window does not move the checkpoint', async () => {
        const { handlers, names } = loadHandlers();
        const before = Date.now();
        const { periodStart, isCheckpoint } = await handlers.resolvePeriodStart(-1, '6h');
        assert.equal(isCheckpoint, false);
        assert.ok(Math.abs(periodStart.getTime() - (before - 6 * HOUR)) < 1000);
        assert.ok(!names().includes('getLastSummaryTime'), 'should not query the checkpoint');
    });

    test('no argument continues from the last checkpoint', async () => {
        const last = new Date('2026-07-01T12:00:00Z');
        const { handlers } = loadHandlers({ db: { getLastSummaryTime: async () => last } });
        const result = await handlers.resolvePeriodStart(-1, undefined);
        assert.deepEqual(result, { periodStart: last, isCheckpoint: true });
    });

    test('no argument and no previous checkpoint falls back to the last 24h', async () => {
        const { handlers } = loadHandlers();
        const before = Date.now();
        const { periodStart, isCheckpoint } = await handlers.resolvePeriodStart(-1, undefined);
        assert.equal(isCheckpoint, true);
        assert.ok(Math.abs(periodStart.getTime() - (before - 24 * HOUR)) < 1000);
    });

    test('"/summary 6" is a one-off window and must not move the checkpoint', { todo: 'BUG: falls through to a checkpoint summary' }, async () => {
        const { handlers } = loadHandlers();
        const { isCheckpoint } = await handlers.resolvePeriodStart(-1, '6');
        assert.equal(isCheckpoint, false);
    });
});

describe('extractContent', () => {
    const { extractContent } = loadHandlers().handlers;

    test('classifies message types and picks the right text', () => {
        const cases = [
            [{ text: 'hi' }, { messageType: 'text', textContent: 'hi' }],
            [{ photo: [{}], caption: 'pic' }, { messageType: 'photo', textContent: 'pic' }],
            [{ photo: [{}] }, { messageType: 'photo', textContent: null }],
            [{ video: {} }, { messageType: 'video', textContent: null }],
            [{ voice: {} }, { messageType: 'voice', textContent: null }],
            [{ audio: {}, caption: 'song' }, { messageType: 'audio', textContent: 'song' }],
            [{ document: { file_name: 'plan.pdf' } }, { messageType: 'document', textContent: 'plan.pdf' }],
            [{ document: { file_name: 'plan.pdf' }, caption: 'see' }, { messageType: 'document', textContent: 'see' }],
            [{ sticker: { emoji: '🦆' } }, { messageType: 'sticker', textContent: '🦆' }],
            [{ poll: { question: 'when?' } }, { messageType: 'poll', textContent: 'when?' }],
            [{ location: {} }, { messageType: 'location', textContent: null }],
            [{ video_note: {} }, { messageType: 'video_note', textContent: null }],
            [{ dice: {} }, { messageType: 'other', textContent: null }],
        ];
        for (const [msg, expected] of cases) {
            assert.deepEqual(extractContent(msg), expected, JSON.stringify(msg));
        }
    });
});

describe('formatPeriodLabel', () => {
    test('renders "с <start> по <end>"', () => {
        const { formatPeriodLabel } = loadHandlers().handlers;
        const label = formatPeriodLabel(new Date('2026-07-01T10:00:00Z'), new Date('2026-07-02T10:00:00Z'));
        assert.match(label, /^с \d{2}\.\d{2}, \d{2}:\d{2} по \d{2}\.\d{2}, \d{2}:\d{2}$/);
    });
});

describe('message pipeline (registerHandlers)', () => {
    function setup(overrides) {
        const loaded = loadHandlers(overrides);
        const bot = fakeBot();
        loaded.handlers.registerHandlers(bot);
        return { ...loaded, bot };
    }
    const next = async () => {};

    test('registers the expected commands and the cigarette action handlers', () => {
        const { bot, names } = setup();
        assert.deepEqual(Object.keys(bot.commands).sort(), ['joke', 'roast', 'someshit', 'start', 'summary']);
        assert.ok(names().includes('registerCigaretteHandlers'));
    });

    test('plain messages are logged to the database', async () => {
        const { bot, calls } = setup();
        await bot.onHandlers.message(fakeCtx({ text: 'hello' }), next);
        const saved = calls.find((c) => c.name === 'saveMessage').args[0];
        assert.equal(saved.textContent, 'hello');
        assert.equal(saved.messageType, 'text');
        assert.equal(saved.chatId, -100);
        assert.ok(saved.sentAt instanceof Date);
    });

    test('commands are not logged as chat messages', async () => {
        const { bot, names } = setup();
        await bot.onHandlers.message(fakeCtx({ text: '/summary' }), next);
        assert.ok(!names().includes('saveMessage'));
    });

    test('a failing DB write does not stop the pipeline', async (t) => {
        t.mock.method(console, 'error', () => {});
        const { bot } = setup({ db: { upsertChat: async () => { throw new Error('db down'); } } });
        let nextCalled = false;
        await bot.onHandlers.message(fakeCtx({ text: 'hello' }), async () => { nextCalled = true; });
        assert.ok(nextCalled);
    });

    test('a reply to the bot goes to handleReply when bully is enabled', async () => {
        const { bot, names } = setup();
        await bot.onHandlers.message(fakeCtx({ text: 'shut up', replyTo: { from: { id: 999 } } }), next);
        assert.ok(names().includes('handleReply'));
        assert.ok(!names().includes('randomBully'));
    });

    test('a reply to the bot is ignored when bully is disabled', async () => {
        const { bot, names } = setup({ enabled: { bully: false } });
        await bot.onHandlers.message(fakeCtx({ text: 'shut up', replyTo: { from: { id: 999 } } }), next);
        assert.ok(!names().includes('handleReply'));
    });

    test('random bully and cigarette are mutually exclusive', async (t) => {
        t.mock.method(Math, 'random', () => 0);
        const { bot, names } = setup({ randomBully: true, cigaretteConfig: { enabled: true, chance: 1 } });
        await bot.onHandlers.message(fakeCtx({ text: 'hi' }), next);
        assert.ok(names().includes('randomBully'));
        assert.ok(!names().includes('requestCigarette'));
    });

    test('cigarette fires according to the tenant chance', async (t) => {
        t.mock.method(Math, 'random', () => 0.001);
        const { bot, names } = setup({ cigaretteConfig: { enabled: true, chance: 0.01 } });
        await bot.onHandlers.message(fakeCtx({ text: 'hi' }), next);
        assert.ok(names().includes('requestCigarette'));
    });

    test('cigarette does not fire when disabled', async (t) => {
        t.mock.method(Math, 'random', () => 0);
        const { bot, names } = setup({ cigaretteConfig: { enabled: false, chance: 1 } });
        await bot.onHandlers.message(fakeCtx({ text: 'hi' }), next);
        assert.ok(!names().includes('requestCigarette'));
    });

    test('gated commands do nothing when their feature is disabled', async () => {
        const { bot } = setup({ enabled: { jokes: false } });
        const ctx = fakeCtx({ text: '/joke' });
        await bot.commands.joke(ctx);
        assert.equal(ctx.replies.length, 0);
    });

    test('a first command in a brand-new chat registers the chat before tenant lookup', { todo: 'BUG: commands skip upsertChat, so chat_settings FK insert fails' }, async () => {
        const { bot, names } = setup();
        await bot.commands.joke(fakeCtx({ text: '/joke' }));
        assert.ok(names().includes('upsertChat'));
    });
});

describe('/summary command', () => {
    function setup(overrides) {
        const loaded = loadHandlers(overrides);
        const bot = fakeBot();
        loaded.handlers.registerHandlers(bot);
        return { ...loaded, bot };
    }

    test('happy path: generates, saves as checkpoint, replies with Markdown', async () => {
        const { bot, calls } = setup();
        const ctx = fakeCtx({ text: '/summary' });
        await bot.commands.summary(ctx);

        const saved = calls.find((c) => c.name === 'saveSummary').args[0];
        assert.equal(saved.isCheckpoint, true);
        assert.equal(saved.summaryText, 'digest');
        assert.equal(saved.messageCount, 2);
        assert.equal(saved.requestedBy, 1);

        assert.equal(ctx.replies.length, 2, 'progress message + result');
        const result = ctx.replies[1];
        assert.match(result.body, /digest/);
        assert.match(result.body, /\(2 сообщ\.\)/);
        assert.equal(result.opts.parse_mode, 'Markdown');
        assert.equal(result.opts.reply_to_message_id, 10);
    });

    test('explicit window is saved as a non-checkpoint summary', async () => {
        const { bot, calls } = setup();
        await bot.commands.summary(fakeCtx({ text: '/summary 6h' }));
        assert.equal(calls.find((c) => c.name === 'saveSummary').args[0].isCheckpoint, false);
    });

    test('does nothing when the summary feature is disabled', async () => {
        const { bot, names } = setup({ enabled: { summary: false } });
        const ctx = fakeCtx({ text: '/summary' });
        await bot.commands.summary(ctx);
        assert.equal(ctx.replies.length, 0);
        assert.ok(!names().includes('generateSummary'));
    });

    test('refuses when the usage limit is exhausted', async () => {
        const { bot, names } = setup({ usage: { allowed: false, limit: 5 } });
        const ctx = fakeCtx({ text: '/summary' });
        await bot.commands.summary(ctx);
        assert.equal(ctx.replies.length, 1);
        assert.match(ctx.replies[0].body, /лимит/);
        assert.ok(!names().includes('generateSummary'));
    });

    test('reports an error when generation fails, without saving', async (t) => {
        t.mock.method(console, 'error', () => {});
        const { bot, names } = setup({ db: { getMessagesSince: async () => { throw new Error('boom'); } } });
        const ctx = fakeCtx({ text: '/summary' });
        await bot.commands.summary(ctx);
        assert.match(ctx.replies.at(-1).body, /сломалось/);
        assert.ok(!names().includes('saveSummary'));
    });

    test('checkpoint is not advanced if Telegram rejects the result message', { todo: 'BUG: saveSummary runs before the reply, so a Markdown/length error loses the period' }, async (t) => {
        t.mock.method(console, 'error', () => {});
        const { bot, names } = setup();
        const ctx = fakeCtx({ text: '/summary' });
        const originalReply = ctx.reply;
        ctx.reply = async (body, opts) => {
            if (opts?.parse_mode) throw new Error("400: Bad Request: can't parse entities");
            return originalReply(body, opts);
        };
        await bot.commands.summary(ctx);
        assert.ok(!names().includes('saveSummary'));
    });
});
