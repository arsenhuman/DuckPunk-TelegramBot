// bully, cigarette, jokes, memes, commandFeatureRegistry.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { src, loadWithStubs, fakeOpenAI, fakeCtx, fakeBot } = require('./helpers');
const { EDITION_PRESETS } = require('../src/core/editionPresets');

function loadBully() {
    const openai = fakeOpenAI();
    const mod = loadWithStubs(src('features/bully.js'), { openai: openai.OpenAI });
    return { ...mod, openai: openai.state };
}

describe('bully: shouldRandomBully', () => {
    function callsUntilTrue(shouldRandomBully, limit = 200) {
        for (let i = 1; i <= limit; i++) if (shouldRandomBully()) return i;
        return -1;
    }

    test('fires after 70 messages at the low end of the jitter', (t) => {
        t.mock.method(Math, 'random', () => 0);
        assert.equal(callsUntilTrue(loadBully().shouldRandomBully), 70);
    });

    test('fires after 84 messages at the high end of the jitter', (t) => {
        t.mock.method(Math, 'random', () => 0.9999);
        assert.equal(callsUntilTrue(loadBully().shouldRandomBully), 84);
    });

    test('resets the counter after firing', (t) => {
        t.mock.method(Math, 'random', () => 0);
        const { shouldRandomBully } = loadBully();
        assert.equal(callsUntilTrue(shouldRandomBully), 70);
        assert.equal(callsUntilTrue(shouldRandomBully), 70);
    });

    test.todo('counter is tracked per chat and respects tenant minInterval/jitter (currently global and hardcoded)');
});

describe('bully: randomBully', () => {
    test('replies to the message, addressing the author by name', async () => {
        const { randomBully } = loadBully();
        const ctx = fakeCtx({ text: 'hi', from: { id: 1, first_name: 'Petya' } });
        await randomBully(ctx);
        assert.match(ctx.replies[0].body, /^Petya, /);
        assert.equal(ctx.replies[0].opts.reply_to_message_id, 10);
    });

    test('uses a fallback name when the author has none', async () => {
        const { randomBully } = loadBully();
        const ctx = fakeCtx({ text: 'hi', from: { id: 1 } });
        await randomBully(ctx);
        assert.match(ctx.replies[0].body, /^чувак, /);
    });
});

describe('bully: handleRoast', () => {
    test('asks for a target when there is none, without calling the API', async () => {
        const { handleRoast, openai } = loadBully();
        const ctx = fakeCtx({ text: '/roast' });
        await handleRoast(ctx);
        assert.equal(openai.calls.length, 0);
        assert.match(ctx.replies[0].body, /на что roast/);
    });

    test('roasts the replied-to message in preference to the argument', async () => {
        const { handleRoast, openai } = loadBully();
        openai.nextContent = 'burn';
        const ctx = fakeCtx({ text: '/roast ignored', replyTo: { text: 'target text' } });
        await handleRoast(ctx);
        assert.match(openai.calls[0].messages[1].content, /target text/);
        assert.equal(ctx.replies[0].body, 'burn');
    });

    test('roasts the command argument when not replying', async () => {
        const { handleRoast, openai } = loadBully();
        const ctx = fakeCtx({ text: '/roast my lineup idea' });
        await handleRoast(ctx);
        assert.match(openai.calls[0].messages[1].content, /my lineup idea/);
    });

    test('falls back to a canned line when the model returns nothing', async () => {
        const { handleRoast, openai } = loadBully();
        openai.nextContent = '   ';
        const ctx = fakeCtx({ text: '/roast x' });
        await handleRoast(ctx);
        assert.equal(ctx.replies[0].body, 'ну такое.');
    });
});

describe('bully: handleReply', () => {
    test('ignores non-text replies', async () => {
        const { handleReply, openai } = loadBully();
        const ctx = fakeCtx({ text: undefined });
        await handleReply(ctx);
        assert.equal(openai.calls.length, 0);
        assert.equal(ctx.replies.length, 0);
    });

    test('answers with the model output, including the author name in the prompt', async () => {
        const { handleReply, openai } = loadBully();
        openai.nextContent = 'отстань';
        const ctx = fakeCtx({ text: 'ты кто', from: { id: 1, first_name: 'Masha' } });
        await handleReply(ctx);
        assert.match(openai.calls[0].messages[1].content, /^Masha пишет тебе: "ты кто"$/);
        assert.equal(ctx.replies[0].body, 'отстань');
        assert.equal(ctx.replies[0].opts.reply_to_message_id, 10);
    });
});

describe('cigarette', () => {
    function loadCigarette({ won = true } = {}) {
        const calls = [];
        const db = {
            createCigaretteRequest: async (args) => { calls.push(['create', args]); },
            tryGiveCigarette: async (args) => { calls.push(['give', args]); return won; },
        };
        const mod = loadWithStubs(src('features/cigarette.js'), { [src('core/db.js')]: db });
        return { ...mod, calls };
    }

    function callbackCtx(from = { id: 7, first_name: 'Dima' }) {
        const ctx = { chat: { id: -100 }, from, callbackQuery: { message: { message_id: 321 } }, answers: [], edits: [] };
        ctx.answerCbQuery = async (text) => { ctx.answers.push(text); };
        ctx.editMessageText = async (text) => { ctx.edits.push(text); };
        return ctx;
    }

    test('requestCigarette sends a message with a button and records the event', async () => {
        const { requestCigarette, calls } = loadCigarette();
        const ctx = fakeCtx({ text: 'hi' });
        await requestCigarette(ctx);

        const { body, opts } = ctx.replies[0];
        assert.match(body, /сигаретку/);
        const button = opts.reply_markup.inline_keyboard[0][0];
        assert.equal(button.callback_data, 'give_cigarette');
        assert.deepEqual(calls, [['create', { chatId: -100, botMsgId: 5001 }]]);
    });

    test('the first presser wins: thanks them by name and removes the button', async () => {
        const { registerCigaretteHandlers, calls } = loadCigarette({ won: true });
        const bot = fakeBot();
        registerCigaretteHandlers(bot);
        const ctx = callbackCtx();
        await bot.actions.give_cigarette(ctx);

        assert.deepEqual(calls[0], ['give', { chatId: -100, botMsgId: 321, userId: 7, firstName: 'Dima' }]);
        assert.deepEqual(ctx.answers, [undefined]);
        assert.match(ctx.edits[0], /^Dima спс/);
    });

    test('later pressers get a popup and the message is left alone', async () => {
        const { registerCigaretteHandlers } = loadCigarette({ won: false });
        const bot = fakeBot();
        registerCigaretteHandlers(bot);
        const ctx = callbackCtx();
        await bot.actions.give_cigarette(ctx);
        assert.match(ctx.answers[0], /уже дали/);
        assert.equal(ctx.edits.length, 0);
    });

    test('falls back to username, then "Someone", for the giver name', async () => {
        const { registerCigaretteHandlers, calls } = loadCigarette();
        const bot = fakeBot();
        registerCigaretteHandlers(bot);
        await bot.actions.give_cigarette(callbackCtx({ id: 1, username: 'dimon' }));
        await bot.actions.give_cigarette(callbackCtx({ id: 2 }));
        assert.equal(calls[0][1].firstName, 'dimon');
        assert.equal(calls[1][1].firstName, 'Someone');
    });

    test('errors in the callback are logged, not thrown', async (t) => {
        t.mock.method(console, 'error', () => {});
        const { registerCigaretteHandlers } = loadCigarette();
        const bot = fakeBot();
        registerCigaretteHandlers(bot);
        const ctx = callbackCtx();
        ctx.editMessageText = async () => { throw new Error('message is not modified'); };
        await assert.doesNotReject(bot.actions.give_cigarette(ctx));
    });
});

describe('jokes', () => {
    const jokes = JSON.parse(fs.readFileSync(path.join(__dirname, '../content/jokes.json'), 'utf-8'));

    test('jokes.json entries have unique ids and non-empty text', () => {
        assert.ok(jokes.length > 0);
        assert.equal(new Set(jokes.map((j) => j.id)).size, jokes.length);
        for (const j of jokes) assert.ok(typeof j.text === 'string' && j.text.trim().length > 0, `joke ${j.id}`);
    });

    test('getRandomJoke returns one of the jokes', () => {
        const { getRandomJoke } = require('../src/features/jokes');
        const texts = new Set(jokes.map((j) => j.text));
        for (let i = 0; i < 20; i++) assert.ok(texts.has(getRandomJoke()));
    });
});

describe('memes', () => {
    test('getRandomMeme returns an existing image file from media/memes', () => {
        const { getRandomMeme } = require('../src/features/memes');
        const meme = getRandomMeme();
        assert.ok(meme, 'expected at least one meme in bot/media/memes');
        assert.match(meme, /\.(jpg|jpeg|png|gif|webp)$/i);
        assert.ok(fs.existsSync(meme));
    });
});

describe('commandFeatureRegistry', () => {
    const { COMMAND_FEATURES } = loadWithStubs(src('commandFeatureRegistry.js'), {
        [src('features/bully.js')]: { handleRoast: async () => {} },
    });

    test('commands are unique and map to features every edition defines', () => {
        const commands = COMMAND_FEATURES.map((c) => c.command);
        assert.equal(new Set(commands).size, commands.length);
        for (const { command, feature, handler } of COMMAND_FEATURES) {
            assert.equal(typeof handler, 'function', command);
            for (const [edition, preset] of Object.entries(EDITION_PRESETS)) {
                assert.ok(feature in preset.features, `/${command} -> "${feature}" missing from ${edition}`);
            }
        }
    });

    test('commands do not collide with the ones handlers.js registers itself', () => {
        for (const reserved of ['summary', 'start']) {
            assert.ok(!COMMAND_FEATURES.some((c) => c.command === reserved), reserved);
        }
    });

    test('/joke replies with a joke', async () => {
        const ctx = fakeCtx({ text: '/joke' });
        await COMMAND_FEATURES.find((c) => c.command === 'joke').handler(ctx);
        assert.equal(typeof ctx.replies[0].body, 'string');
    });

    test('/someshit sends a photo', async () => {
        const ctx = fakeCtx({ text: '/someshit' });
        await COMMAND_FEATURES.find((c) => c.command === 'someshit').handler(ctx);
        assert.ok(ctx.replies[0].photo.source);
    });
});
