'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSdhCue, mergeOnScreenSignsIntoArabic } = require('../src/sync/aiTranslator');

test('extractSdhCue preserves explicit on-screen signs while stripping normal SDH', () => {
    const signRes = extractSdhCue('[ON SCREEN: LONDON, 1994]\n[music playing]');
    assert.equal(signRes.text, 'LONDON, 1994');

    const signRes2 = extractSdhCue('(SIGN: EXIT) (sighs)\nSARAH: Let us go');
    assert.equal(signRes2.text, 'EXIT\nLet us go');
    assert.equal(signRes2.speaker, 'SARAH');
});

test('mergeOnScreenSignsIntoArabic merges Arabic forced signs chronologically and deduplicates', async () => {
    const mainArabic = [
        '1',
        '00:00:05,000 --> 00:00:07,000',
        'مرحباً بكم في لندن',
        '',
        '2',
        '00:00:15,000 --> 00:00:18,000',
        'لندن، ١٩٩٤'
    ].join('\n');

    const forcedArabicSigns = [
        '1',
        '00:00:02,000 --> 00:00:04,000',
        'ممنوع الدخول',
        '',
        '2',
        '00:00:15,500 --> 00:00:17,000',
        'لندن، ١٩٩٤'
    ].join('\n');

    const merged = await mergeOnScreenSignsIntoArabic({
        arabicContent: mainArabic,
        signsSrt: forcedArabicSigns,
        signsLang: 'ara',
        format: 'srt'
    });

    assert.equal(merged.addedCount, 1);
    assert.match(merged.content, /ممنوع الدخول/);
    assert.ok(merged.content.indexOf('ممنوع الدخول') < merged.content.indexOf('مرحباً بكم في لندن'));
    assert.equal((merged.content.match(/لندن، ١٩٩٤/g) || []).length, 1);
});
