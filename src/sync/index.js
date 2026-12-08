'use strict';
const { adjustTiming, adjustTimingPiecewise, autoDetectCorrection, FPS_PROFILES } = require('./timingAdjuster');
const { rankSubtitles } = require('./smartRanker');
const { fixArabicSubtitle } = require('./arabicFixer');
const referenceSync = require('./referenceSync');
const aiTranslator = require('./aiTranslator');
const { cleanSubtitleAds, cleanHumanSdh, convertArabicDigits } = require('./subtitleCleaner');
const { buildBilingualSubtitle } = require('./bilingual');
const embeddedExtractor = require('./embeddedExtractor');

module.exports = {
    adjustTiming,
    adjustTimingPiecewise,
    autoDetectCorrection,
    FPS_PROFILES,
    rankSubtitles,
    fixArabicSubtitle,
    cleanSubtitleAds,
    cleanHumanSdh,
    convertArabicDigits,
    buildBilingualSubtitle,
    ...referenceSync,
    ...aiTranslator,
    ...embeddedExtractor
};
