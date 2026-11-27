const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { src, loadWithStubs, fakeOpenAI } = require('./helpers');

function loadSummary() {
    const openai = fakeOpenAI();
    const mod = loadWithStubs(src('features/summary.js'), { openai: openai.OpenAI });
    return { ...mod, openai: openai.state };
}

const row = (over = {}) => ({
    telegram_msg_id: 1,
    user_id: 42,
    username: 'vasya_p',
    first_name: 'Vasya',
    message_type: 'text',
    text_content: 'привет',
    sent_at: new Date('2026-07-01T10:00:00Z'),
    replied_to_author: null,
    replied_to_text: null,
    ...over,
});

describe('truncate', () => {
    const { truncate } = loadSummary();
    test('leaves short strings alone', () => assert.equal(truncate('abc', 5), 'abc'));
    test('cuts long strings and adds an ellipsis', () => assert.equal(truncate('abcdef', 3), 'abc…'));
    test('handles empty / null', () => {
        assert.equal(truncate(null, 3), '');
        assert.equal(truncate('', 3), '');
    });
});

describe('formatMessage', () => {
    const { formatMessage } = loadSummary();

    test('formats a text message as "[time] author: text"', () => {
        assert.match(formatMessage(row()), /^\[\d{2}\.\d{2}, \d{2}:\d{2}\] Vasya: привет$/);
    });

    test('falls back to username, then user<ID>, for the author', () => {
        assert.match(formatMessage(row({ first_name: null })), /\] vasya_p: /);
        assert.match(formatMessage(row({ first_name: null, username: null })), /\] user42: /);
    });

    test('prefixes media with its type, with or without caption', () => {
        assert.match(formatMessage(row({ message_type: 'photo', text_content: 'stage' })), /: \[photo\] stage$/);
        assert.match(formatMessage(row({ message_type: 'sticker', text_content: null })), /: \[sticker\]$/);
    });

    test('adds reply context, truncated to 60 chars', () => {
        const long = 'x'.repeat(100);
        const line = formatMessage(row({ replied_to_author: 'Petya', replied_to_text: long }));
        assert.ok(line.endsWith(`(в ответ Petya: "${'x'.repeat(60)}…")`), line);
    });

    test('uses "?" when the replied-to author is unknown', () => {
        assert.match(formatMessage(row({ replied_to_text: 'ok' })), /\(в ответ \?: "ok"\)$/);
    });
});

describe('generateSummary', () => {
    test('short-circuits on an empty period without calling the API', async () => {
        const { generateSummary, openai } = loadSummary();
        const result = await generateSummary([]);
        assert.equal(openai.calls.length, 0);
        assert.equal(result.messagesUsed, 0);
        assert.equal(result.modelUsed, null);
    });

    test('sends the chat log with the system prompt and returns the model output', async () => {
        const { generateSummary, openai } = loadSummary();
        openai.nextContent = '  🔥 *Ключевые темы*  ';
        const result = await generateSummary([row(), row({ telegram_msg_id: 2, text_content: 'пока' })]);

        assert.equal(openai.calls.length, 1);
        const [system, user] = openai.calls[0].messages;
        assert.equal(system.role, 'system');
        assert.match(system.content, /PunkDuck/);
        assert.equal(user.content.split('\n').length, 2);
        assert.match(user.content, /привет[\s\S]*пока/);
        assert.equal(openai.calls[0].temperature, 0.3);

        assert.equal(result.summaryText, '🔥 *Ключевые темы*');
        assert.equal(result.messagesUsed, 2);
        assert.ok(result.modelUsed);
    });

    test('keeps only the most recent MAX_MESSAGES and says so in the prompt', async () => {
        const { generateSummary, openai, MAX_MESSAGES } = loadSummary();
        const rows = Array.from({ length: MAX_MESSAGES + 50 }, (_, i) => row({ telegram_msg_id: i, text_content: `m${i}` }));
        const result = await generateSummary(rows);

        const userContent = openai.calls[0].messages[1].content;
        assert.match(userContent, new RegExp(`последние ${MAX_MESSAGES} из ${MAX_MESSAGES + 50}`));
        assert.ok(!userContent.includes(': m49\n'), 'oldest messages dropped');
        assert.ok(userContent.includes(`: m${MAX_MESSAGES + 49}`), 'newest message kept');
        assert.equal(result.messagesUsed, MAX_MESSAGES);
    });

    test('falls back to a placeholder when the model returns nothing', async () => {
        const { generateSummary, openai } = loadSummary();
        openai.nextContent = '';
        const { summaryText } = await generateSummary([row()]);
        assert.match(summaryText, /Не удалось/);
    });

    test('propagates API errors to the caller', async () => {
        const { generateSummary, openai } = loadSummary();
        openai.nextError = new Error('429');
        await assert.rejects(generateSummary([row()]), /429/);
    });
});
