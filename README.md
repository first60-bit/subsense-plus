# SubSense+ (v4.5.0)

<p align="center">
  <img src="https://i.imgur.com/FaDbQAp.png" width="140" alt="SubSense+ logo" />
</p>

<p align="center">
  <a href="#-العربية">العربية</a> • <a href="#-english">English</a>
</p>

> **Upstream Attribution / إسناد المشروع الأصلي**
>
> This project is an extended community edition built on top of the original open-source **[stremio-subsense](https://github.com/nepiraw/stremio-subsense)** by **NepiRaw** (licensed under the **MIT License**). All original copyrights remain with the upstream author; see [`LICENSE`](LICENSE) for full terms.
>
> هذا المشروع نسخة مطوّرة وموسّعة مبنية على المشروع مفتوح المصدر الأصلي **[stremio-subsense](https://github.com/nepiraw/stremio-subsense)** للمطور **NepiRaw** (تحت رخصة **MIT**). كافة حقوق المؤلف الأصلي محفوظة ومُثبتة في ملف [`LICENSE`](LICENSE).

---

## 🇸🇦 العربية

**SubSense+** هو إضافة ترجمة متقدمة لـ **Stremio** و **WuPlay** تجمع الترجمات من أكثر من 10 مصادر عالمية، وتضيف محركاً متكاملاً للمزامنة التلقائية، وإصلاح الترميز والاتجاه العربي، والترجمة الفورية بالذكاء الاصطناعي، والترجمة ثنائية اللغة.

### أبرز التعديلات والإضافات (حتى الإصدار `v4.5.0`)

1. **المزامنة التلقائية لمعدل الإطارات (`src/sync/timingAdjuster.js`):**
   - كشف نوع الفيديو تلقائياً من اسم الملف (`BluRay`، `HDTV`، `WEB-DL`، إلخ) وتصحيح فرق التوقيت بين `23.976` و `24` و `25` إطاراً في الثانية.
2. **مزامنة الفواصل الإعلانية والترجمة المرجعية (`src/sync/referenceSync.js`):**
   - مطابقة التوقيت مع ملف ترجمة مرجعي متوافق لضبط الفواصل الإعلانية والانحرافات الزمنية.
3. **التكامل مع TorBox واستخراج الترجمات المدمجة (`src/sync/torboxSync.js`, `src/sync/embeddedExtractor.js`):**
   - استخراج مسارات الترجمة المدمجة من ملفات الفيديو واستخدامها كمرجع زمني أو مصدر للترجمة الآلية.
4. **كشف إزاحة الصوت بالذكاء الاصطناعي (`src/sync/audioOffset.js`):**
   - تحليل مقاطع صوتية قصيرة عبر **Gemini** لمطابقة الحوار المنطوق مع التوقيت الفعلي للترجمة ومعالجة التأخير الثابت في التسجيلات التلفزيونية.
5. **تفريغ الصوت وترجمته مباشرة (`src/sync/audioTranscriber.js`):**
   - تقسيم الصوت عبر `ffmpeg` وتوليد ترجمة ومزامنة تلقائية عبر **Gemini Flash-Lite** عند غياب ملفات الترجمة النصية.
6. **الترجمة بالذكاء الاصطناعي + واجهة ترجمة مستقلة (`src/sync/aiTranslator.js`, `public/translate.html`):**
   - ترجمة دفعية سريعة لملفات الترجمة باستخدام **Gemini AI** مع خيار **OpenRouter** كبديل احتياطي، وصفحة `/translate` لرفع وترجمة الملفات مباشرة.
7. **وضع الترجمة ثنائية اللغة (`src/sync/bilingual.js`):**
   - دمج الترجمة العربية مع الإنجليزية في ملف واحد متزامن لتعلم اللغات أو متابعة الحوار الأصلي.
8. **إصلاح اللغة العربية والترميز (`src/sync/arabicFixer.js`, `src/utils/encoding.js`):**
   - معالجة انعكاس الأقواس وعلامات الترقيم في وضع `RTL` وإصلاح الترميز التالف (`Windows-1256` / `UTF-8`).
9. **تنظيف الإعلانات والترتيب الذكي (`src/sync/subtitleCleaner.js`, `src/sync/smartRanker.js`):**
   - إزالة السطور الإعلانية المزعجة وترتيب الترجمات تلقائياً حسب تطابق اسم الإصدار ومجموعة النشر والدقة.
10. **بروكسي المزامنة والتسخين المسبق (`src/routes/proxy.js`, `src/sync/prewarm.js`):**
    - مسار `/api/sync-proxy` لتطبيق التنظيف والمزامنة والترجمة مع تخزين مشترك عبر **Redis** و **SQLite**، ومحرك تسخين مسبق اختياري في الخلفية.
11. **دقة التذكير والتأنيث وسياق TMDB وضبط التشكيل (`v4.4.0` — `src/utils/tmdbContext.js`, `src/sync/aiTranslator.js`):**
    - الترقية إلى نموذج `gemini-3.5-flash` الكامل عبر `generateContent` (`thinkingBudget: 0`)، مع فصل صارم بين جنس المتحدث وجنس المخاطَب عبر حقل `to` لمنع التأنيث المفرط، وحقن ملخص القصة وأجناس الشخصيات من **TMDB**، واستخراج تلميحات المتحدثين من `SDH`، ومنع التشكيل الكامل، وضبط الدفعات (`85` سطراً / `5` عمال) لتوافق الباقة المجانية.
12. **محرك المزامنة الذكي المحدّث ومسار `⭐ AUTO` (`v4.5.0` — `src/sync/referenceSync.js`, `src/handlers/subtitles.js`, `src/routes/proxy.js`, `src/utils/filenameMatcher.js`):**
    - تمرير ترجمات OpenSubtitles عبر `/api/sync-proxy` تلقائياً مع تفضيل روابط OpenSubtitles V3 CDN الخالية من حدود الحصة، وإضافة مسار موحّد `⭐ AUTO` في الصدارة، وتمييز وسوم النسخ والمونتاج (`ITV/PBS/UK/US/Extended/Repack`)، وتوسيع مزامنة المشاهد المتقطعة إلى `-120s..+180s` مع بوابة أمان تمنع إزاحة الترجمة المتزامنة، وتسريع مرجع TorBox/MKV بالتوازي مع ترجمة الذكاء الاصطناعي، ومنع تداخل المراجع بين الإصدارات المختلفة.

### البدء السريع والتشغيل (Docker Compose)

```bash
cp .env.example .env
# عدّل ملف .env وأضف مفتاح SUBSENSE_ENCRYPTION_KEY ومفاتيح المزودين والذكاء الاصطناعي الخاصة بك
docker compose up -d --build
```

- يعمل الخادم على المنفذ `3100`، وتشمل المكدسة حاوية `subsense` و `worker` و `redis`.
- افتح `http://localhost:3100/` لإعداد الإضافة وتثبيتها في Stremio.

---

## 🇬🇧 English

**SubSense+** is an enhanced **Stremio** and **WuPlay** subtitle aggregator that combines 10+ subtitle providers with automatic timing synchronization, Arabic RTL & encoding repair, Gemini/OpenRouter AI translation, and bilingual subtitle generation.

### Key Enhancements & Modifications (up to `v4.5.0`)

1. **Automatic FPS Timing Correction (`src/sync/timingAdjuster.js`):**
   - Detects release source and frame rate (`23.976`, `24`, `25` fps) from video filenames (`BluRay`, `HDTV`, `WEB-DL`, etc.) and applies accurate timestamp scaling.
2. **Commercial-Break & Reference Subtitle Sync (`src/sync/referenceSync.js`):**
   - Aligns subtitle timing against matched reference cues to compensate for broadcast cuts and commercial breaks.
3. **TorBox & Embedded Track Extraction (`src/sync/torboxSync.js`, `src/sync/embeddedExtractor.js`):**
   - Extracts embedded text subtitle tracks from media files for direct playback, translation, or timing reference.
4. **Semantic Audio-to-Subtitle Offset Detection (`src/sync/audioOffset.js`):**
   - Uses short audio clips with **Gemini** semantic anchors to measure and correct constant audio-vs-caption lag.
5. **Direct Audio Transcription & Translation (`src/sync/audioTranscriber.js`):**
   - Uses `ffmpeg` 90-second audio segmentation + **Gemini Flash-Lite** when no usable text subtitle track exists.
6. **Batch AI Translation & Web Translator (`src/sync/aiTranslator.js`, `public/translate.html`):**
   - Concurrent batch subtitle translation powered by **Gemini AI** with optional **OpenRouter** fallback, plus a dedicated `/translate` web interface.
7. **Bilingual Subtitles (`src/sync/bilingual.js`):**
   - Pairs primary (e.g., Arabic) and secondary (English) cues into a single synchronized track.
8. **Arabic RTL & Encoding Repair (`src/sync/arabicFixer.js`, `src/utils/encoding.js`):**
   - Fixes reversed brackets/punctuation in Arabic RTL cues and repairs legacy encoding issues (`Windows-1256` / `UTF-8`).
9. **Ad/Spam Cleaner & Smart Ranking (`src/sync/subtitleCleaner.js`, `src/sync/smartRanker.js`):**
   - Strips promotional spam lines and ranks subtitles by release group, resolution, and source match.
10. **Sync Proxy & Background Pre-warm (`src/routes/proxy.js`, `src/sync/prewarm.js`):**
    - `/api/sync-proxy` endpoint backed by **Redis** L1 cache and **SQLite** L2 storage, plus an optional background pre-warm worker.
11. **Arabic Gender Accuracy, TMDB Context & Diacritics Guard (`v4.4.0` — `src/utils/tmdbContext.js`, `src/sync/aiTranslator.js`):**
    - Upgraded to full `gemini-3.5-flash` via `generateContent` (`thinkingBudget: 0`), added strict speaker-vs-addressee separation with a pre-text `to` gender commitment field to prevent over-feminization, automatic **TMDB** plot & cast gender injection, read-only `SDH` speaker hints, heavy diacritics guard, and Free-Tier friendly batching (`85` cues / `5` workers).
12. **Upgraded Smart Sync Engine & `⭐ AUTO` Track (`v4.5.0` — `src/sync/referenceSync.js`, `src/handlers/subtitles.js`, `src/routes/proxy.js`, `src/utils/filenameMatcher.js`):**
    - Routes OpenSubtitles tracks through `/api/sync-proxy` when auto-sync is enabled while preferring zero-quota OpenSubtitles V3 CDN URLs, adds a unified top `⭐ AUTO` track, introduces regional/cut profile matching (`ITV/PBS/UK/US/Extended/Repack`), widens piecewise scene-edit sync to `-120s..+180s` with alignment safety gates, parallelizes TorBox/MKV ground-truth extraction with AI translation, prevents cross-release reference poisoning, and fixes bilingual English alignment.

### Quick Start (Docker Compose)

```bash
cp .env.example .env
# Edit .env to set SUBSENSE_ENCRYPTION_KEY and your provider / AI API keys
docker compose up -d --build
```

The service listens on port `3100` (API + background worker + Redis). Open `http://localhost:3100/` to configure and install the addon.

### Privacy, Disclaimer & License

- **Technical Tool Only:** This project aggregates publicly available subtitle APIs and processes user-supplied API keys via environment variables or encrypted addon config.
- **No Secrets Included:** Never commit your `.env` file or API keys.
- **License:** Released under the **MIT License** — see [`LICENSE`](LICENSE). Original upstream project: [nepiraw/stremio-subsense](https://github.com/nepiraw/stremio-subsense).
