'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const toolbox = require('../public/js/subtitle-toolbox-core');

test('detectFormat and parseSubtitles handle SRT, VTT, and ASS', () => {
    const srt = '1\n00:00:01,000 --> 00:00:03,500\nHello world\n\n2\n00:00:04,000 --> 00:00:06,000\nSecond line\n';
    assert.equal(toolbox.detectFormat(srt), 'srt');
    const parsedSrt = toolbox.parseSubtitles(srt);
    assert.equal(parsedSrt.cues.length, 2);
    assert.equal(parsedSrt.cues[0].startMs, 1000);

    const vtt = 'WEBVTT\n\n00:01.000 --> 00:03.500\nWebVTT cue\n';
    assert.equal(toolbox.detectFormat(vtt), 'vtt');
    assert.equal(toolbox.parseSubtitles(vtt).cues[0].startMs, 1000);

    const ass = [
        '[Script Info]',
        'Title: Demo',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        'Dialogue: 0,0:00:02.00,0:00:05.00,Default,,0,0,0,,{\\i1}Styled\\NLine{\\i0}',
        'Dialogue: 0,0:00:06.00,0:00:07.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10'
    ].join('\n');
    assert.equal(toolbox.detectFormat(ass), 'ass');
    const parsedAss = toolbox.parseSubtitles(ass);
    assert.equal(parsedAss.cues.length, 1);
    assert.equal(parsedAss.cues[0].text, '<i>Styled\nLine</i>');
});

test('decodeBytesAuto and repairMojibakeText recover Arabic text', () => {
    const utf8Bytes = new TextEncoder().encode('1\n00:00:01,000 --> 00:00:03,000\nمرحباً بالعالم\n');
    const decUtf8 = toolbox.decodeBytesAuto(utf8Bytes, 'auto');
    assert.equal(decUtf8.encoding, 'utf-8');
    assert.match(decUtf8.text, /مرحباً بالعالم/);

    const win1256Sample = new Uint8Array([0xE3, 0xD1, 0xCD, 0xC8, 0xC7]); // مرحبا in Windows-1256
    const dec1256 = toolbox.decodeBytesAuto(win1256Sample, 'auto');
    assert.equal(dec1256.encoding, 'windows-1256');
    assert.equal(dec1256.text, 'مرحبا');

    const mojibake = Array.from(new TextEncoder().encode('مرحبا بالعالم'), (b) => String.fromCharCode(b)).join('');
    assert.equal(toolbox.repairMojibakeText(mojibake), 'مرحبا بالعالم');
});

test('fixArabicRtl cleans corrupted BiDi question marks and wraps RTL lines', () => {
    const dirty = '1\n00:00:01,000 --> 00:00:04,000\n?انظر كيف حالك؟\n';
    const fixed = toolbox.fixArabicRtl(dirty);
    assert.ok(fixed.includes('\u202b'));
    assert.ok(!fixed.includes('?انظر'));
    assert.ok(fixed.includes('؟'));
});

test('retimeCues, cleanCues, and processSubtitle scale FPS, fix overlaps, and strip ads/SDH', () => {
    const raw = [
        '1',
        '00:00:10,000 --> 00:00:15,000',
        '[music playing]',
        '[ON SCREEN: LONDON, 1994]',
        '',
        '2',
        '00:00:13,000 --> 00:00:16,000',
        'SARAH: Hello there (sighs)',
        '',
        '3',
        '00:00:20,000 --> 00:00:22,000',
        'Downloaded from OpenSubtitles.org'
    ].join('\n');

    const res = toolbox.processSubtitle(raw, {
        offsetMs: 1000,
        fromFps: 23.976,
        toFps: 25,
        targetFormat: 'vtt',
        removeAds: true,
        removeSdh: true,
        fixOverlaps: true
    });

    assert.equal(res.format, 'vtt');
    assert.equal(res.statsAfter.overlaps, 0);
    assert.equal(res.statsAfter.adsDetected, 0);
    assert.equal(res.cues.length, 2);
    assert.equal(res.cues[0].text, 'LONDON, 1994');
    assert.equal(res.cues[1].text, 'Hello there');
    assert.ok(res.cues[0].startMs < 11000);
});
