// Shared test helpers. Uses only node:test / node:assert — no extra deps.

const path = require('path');

// Several modules build an OpenAI client at require time, which throws without
// a key. Tests stub `openai` anyway, but set a dummy key as a safety net.
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-key';

const SRC = path.join(__dirname, '..', 'src');
const src = (rel) => path.join(SRC, rel);

/**
 * Requires `modulePath` fresh (bypassing the module cache), with selected
 * dependencies replaced by stub exports. `stubs` maps absolute module paths
 * (or package names) to the object that `require()` should return.
 * The cache is restored afterwards, so stubs don't leak between tests.
 */
function loadWithStubs(modulePath, stubs = {}) {
    const target = require.resolve(modulePath);
    const touched = [target];
    const saved = new Map();

    for (const [request, exports] of Object.entries(stubs)) {
        const resolved = require.resolve(request);
        saved.set(resolved, require.cache[resolved]);
        require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports, children: [] };
        touched.push(resolved);
    }

    saved.set(target, require.cache[target]);
    delete require.cache[target];

    try {
        return require(target);
    } finally {
        for (const key of touched) {
            if (saved.get(key)) require.cache[key] = saved.get(key);
            else delete require.cache[key];
        }
    }
}

/** Fake `openai` package: records every create() call, returns queued content. */
function fakeOpenAI() {
    const state = { calls: [], nextContent: 'fake model output' };
    class OpenAI {
        constructor() {
            this.chat = {
                completions: {
                    create: async (params) => {
                        state.calls.push(params);
                        if (state.nextError) throw state.nextError;
                        return { choices: [{ message: { content: state.nextContent } }] };
                    },
                },
            };
        }
    }
    return { OpenAI, state };
}

/** Minimal Telegraf ctx for message updates. Records replies. */
function fakeCtx({ text, chatId = -100, from = { id: 1, first_name: 'Vasya' }, replyTo, messageId = 10, botId = 999, extra = {} } = {}) {
    const replies = [];
    const ctx = {
        botInfo: { id: botId },
        chat: { id: chatId, type: 'supergroup', title: 'Test chat' },
        from,
        message: {
            message_id: messageId,
            date: 1_700_000_000,
            from,
            text,
            reply_to_message: replyTo,
            ...extra,
        },
        replies,
        reply: async (body, opts) => {
            replies.push({ body, opts });
            return { message_id: 5000 + replies.length };
        },
        replyWithPhoto: async (photo, opts) => {
            replies.push({ photo, opts });
        },
    };
    return ctx;
}

/** Fake Telegraf bot that captures registered handlers. */
function fakeBot() {
    const bot = { onHandlers: {}, commands: {}, actions: {} };
    bot.on = (event, fn) => { bot.onHandlers[event] = fn; };
    bot.command = (name, fn) => { bot.commands[name] = fn; };
    bot.action = (name, fn) => { bot.actions[name] = fn; };
    return bot;
}

module.exports = { src, loadWithStubs, fakeOpenAI, fakeCtx, fakeBot };
