/**
 * SubSense Configuration Page Logic
 */

const MAX_LANGUAGES = 5;
const STORAGE_KEY = 'subsense_selected_languages';
const MAX_SUBTITLES_STORAGE_KEY = 'subsense_max_subtitles';
const KEEP_ASS_STORAGE_KEY = 'subsense_keep_ass';
const DEFAULT_MAX_SUBTITLES = 10;

let LANGUAGES = [
    { code: 'eng', name: 'English' },
    { code: 'fre', name: 'French' },
    { code: 'spa', name: 'Spanish' },
    { code: 'ger', name: 'German' },
    { code: 'ita', name: 'Italian' }
];

let selectedLanguages = [];
let selectedMaxSubtitles = DEFAULT_MAX_SUBTITLES;
let keepAss = false;
let highlightIndex = -1;
let subsourceApiKey = '';
let subsourceApiKeyValid = false;
let subdlApiKey = '';
let subdlApiKeyValid = false;
let wyzieApiKey = '';
let wyzieApiKeyValid = false;
let aiTranslateMode = 'fallback';
let bilingualDefault = false;
let geminiApiKey = '';
let geminiApiKeyValid = false;
let torboxApiKey = '';
let torboxApiKeyValid = false;
let autoSync = true;
let cleanSdh = true;
let hideExternalAi = false;
let aiDialect = 'fusha';
let biStyle = 'gold';
let arabicDigits = 'western';
let openrouterApiKey = '';
let openrouterApiKeyValid = false;
let uiLang = 'en';
const AUTO_SYNC_STORAGE_KEY = 'subsense_auto_sync';
const CLEAN_SDH_STORAGE_KEY = 'subsense_clean_sdh';
const BILINGUAL_STORAGE_KEY = 'subsense_bilingual_default';
const UI_LANG_STORAGE_KEY = 'subsense_ui_lang';

const container = document.getElementById('multiselectContainer');
const inputWrapper = document.getElementById('inputWrapper');
const input = document.getElementById('languageInput');
const dropdown = document.getElementById('dropdownList');
const optionsList = document.getElementById('optionsList');
const dropdownStatus = document.getElementById('dropdownStatus');

const installBtn = document.getElementById('installBtn');
const installDropdownToggle = document.getElementById('installDropdownToggle');
const installDropdownMenu = document.getElementById('installDropdownMenu');
const installDirectly = document.getElementById('installDirectly');
const copyUrlBtn = document.getElementById('copyUrl');
const copyUrlDirectBtn = document.getElementById('copyUrlDirectBtn');
const versionBadge = document.getElementById('versionBadge');
const toast = document.getElementById('toast');

const maxSubtitlesWrapper = document.getElementById('maxSubtitlesWrapper');
const maxSubtitlesTrigger = document.getElementById('maxSubtitlesTrigger');
const maxSubtitlesOptions = document.getElementById('maxSubtitlesOptions');
const maxSubtitlesText = document.getElementById('maxSubtitlesText');
const maxSubtitlesSelect = document.getElementById('maxSubtitlesSelect');

// SubSource API Key elements
const subsourceApiKeyInput = document.getElementById('subsourceApiKey');
const toggleApiKeyVisibility = document.getElementById('toggleApiKeyVisibility');
const testSubsourceKeyBtn = document.getElementById('testSubsourceKey');
const subsourceApiStatus = document.getElementById('subsourceApiStatus');
const subsourceSourceItem = document.getElementById('subsourceSourceItem');

// SubDL API Key elements
const subdlApiKeyInput = document.getElementById('subdlApiKey');
const toggleSubdlKeyVisibility = document.getElementById('toggleSubdlKeyVisibility');
const testSubdlKeyBtn = document.getElementById('testSubdlKey');
const subdlApiStatus = document.getElementById('subdlApiStatus');

// Wyzie API Key elements
const wyzieApiKeyInput = document.getElementById('wyzieApiKey');
const toggleWyzieKeyVisibility = document.getElementById('toggleWyzieKeyVisibility');
const testWyzieKeyBtn = document.getElementById('testWyzieKey');
const wyzieApiStatus = document.getElementById('wyzieApiStatus');

// Optional Sources expandable section
const optionalSourcesSection = document.getElementById('optionalSourcesSection');
const optionalSourcesToggle = document.getElementById('optionalSourcesToggle');

// Active Sources Summary
const activeSourcesGrid = document.getElementById('activeSourcesGrid');

// Source definitions for the dynamic summary
const DEFAULT_SOURCES = [
    { name: 'OpenSubtitles + V3', icon: '/providers/opensubtitles.ico' },
    { name: 'TheSubtitleDB', icon: '/logo.png' },
    { name: 'AnimeTosho', icon: '/providers/animetosho.ico' },
    { name: 'YIFY', icon: '/providers/yify.ico' },
    { name: 'Gestdown', icon: '/providers/gestdown.png' },
    { name: 'BetaSeries', icon: '/providers/betaseries.ico' },
    { name: 'TVsubtitles', icon: '/providers/tvsubtitles.ico' }
];

const API_KEY_SOURCES = {
    subdl: { name: 'SubDL', icon: '/providers/subdl.png' },
    subsource: { name: 'SubSource', icon: '/providers/subsource.png' },
    wyzie: [
        { name: 'Subf2m', icon: '/providers/subf2m.png' },
        { name: 'Kitsunekko', icon: '/providers/kitsunekko.png' }
    ]
};

function renderActiveSourcesSummary() {
    if (!activeSourcesGrid) return;
    const chips = [];

    // Always-on sources
    for (const src of DEFAULT_SOURCES) {
        chips.push(createSourceChip(src.name, src.icon, false));
    }

    // Conditional: Wyzie user key unlocks pro sources
    if (wyzieApiKeyValid) {
        for (const src of API_KEY_SOURCES.wyzie) {
            chips.push(createSourceChip(src.name, src.icon, true));
        }
    }

    // Conditional: SubDL
    if (subdlApiKeyValid) {
        chips.push(createSourceChip(API_KEY_SOURCES.subdl.name, API_KEY_SOURCES.subdl.icon, true));
    }

    // Conditional: SubSource
    if (subsourceApiKeyValid) {
        chips.push(createSourceChip(API_KEY_SOURCES.subsource.name, API_KEY_SOURCES.subsource.icon, true));
    }

    if (torboxApiKey) {
        chips.push(createSourceChip('TorBox MKV Sync', '/logo.png', true));
    }

    if (geminiApiKey && aiTranslateMode !== 'off') {
        chips.push(createSourceChip('Gemini AI', '/logo.png', true));
    }

    if (openrouterApiKey && aiTranslateMode !== 'off') {
        chips.push(createSourceChip('OpenRouter AI', '/logo.png', true));
    }

    activeSourcesGrid.innerHTML = '';
    chips.forEach(chip => activeSourcesGrid.appendChild(chip));
}

function createSourceChip(name, icon, isApiSource) {
    const chip = document.createElement('span');
    chip.className = 'source-chip' + (isApiSource ? ' api-source' : '');
    chip.innerHTML = `<img src="${icon}" alt="${name}"><span>${name}</span>`;
    return chip;
}

async function fetchLanguages() {
    try {
        const response = await fetch('/api/languages');
        if (response.ok) {
            const languages = await response.json();
            if (Array.isArray(languages) && languages.length > 0) {
                LANGUAGES = languages;
                console.log(`Loaded ${languages.length} languages from API`);
            }
        }
    } catch (error) {
        console.warn('Failed to fetch languages from API, using defaults:', error);
    }
}

async function loadConfigFromUrl() {
    const path = window.location.pathname;
    const match = path.match(/^\/([a-z0-9]{8})-(.+)\/configure$/i);
    if (!match) return null;

    const configString = match[2];
    let config = null;

    try {
        config = JSON.parse(decodeURIComponent(configString));
    } catch (_) {}

    if (!config) {
        try {
            const decoded = atob(configString);
            if (decoded && decoded[0] === '{') {
                config = JSON.parse(decoded);
            }
        } catch (_) {}
    }

    if (!config) {
        try {
            const res = await fetch('/api/config/decode', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ configString })
            });
            if (res.ok) {
                const data = await res.json();
                config = data.config;
            }
        } catch (_) {}
    }

    return config;
}

function applyUrlConfig(config) {
    if (!config) return;

    if (Array.isArray(config.languages) && config.languages.length > 0) {
        selectedLanguages = [];
        document.querySelectorAll('.multi-select-chip').forEach(c => c.remove());

        for (const lang of config.languages) {
            const found = LANGUAGES.find(l => l.code === lang)
                || LANGUAGES.find(l => l.code === lang.substring(0, 2));
            if (found && !selectedLanguages.includes(found.code)) {
                selectedLanguages.push(found.code);
                addChip(found.code);
            }
        }
        saveLanguagesToStorage();
    }

    const maxSubs = typeof config.maxSubtitles === 'number' ? config.maxSubtitles : 0;
    selectedMaxSubtitles = maxSubs;
    updateMaxSubtitlesUI(maxSubs);
    saveMaxSubtitlesToStorage();

    if (config.keepAss) {
        keepAss = true;
        const el = document.getElementById('keepAssToggle');
        if (el) el.checked = true;
        try { localStorage.setItem(KEEP_ASS_STORAGE_KEY, 'true'); } catch (_) {}
    }

    if (config.subsourceApiKey) {
        const input = document.getElementById('subsourceApiKey');
        if (input) {
            input.value = config.subsourceApiKey;
            validateSubsourceApiKey(config.subsourceApiKey, true);
        }
    }
    if (config.subdlApiKey) {
        const input = document.getElementById('subdlApiKey');
        if (input) {
            input.value = config.subdlApiKey;
            validateSubdlApiKey(config.subdlApiKey, true);
        }
    }
    if (config.wyzieApiKey) {
        const input = document.getElementById('wyzieApiKey');
        if (input) {
            input.value = config.wyzieApiKey;
            validateWyzieApiKey(config.wyzieApiKey, true);
        }
    }
    if (config.aiTranslateMode) {
        setAiTranslateMode(config.aiTranslateMode);
    }
    if (config.bilingualDefault) {
        bilingualDefault = true;
        const el = document.getElementById('bilingualDefaultToggle');
        if (el) el.checked = true;
    }
    if (config.geminiApiKey) {
        geminiApiKey = config.geminiApiKey;
        const el = document.getElementById('geminiApiKeyInput');
        if (el) {
            el.value = config.geminiApiKey;
            validateGeminiApiKey(config.geminiApiKey, true);
        }
    }
    if (config.torboxApiKey) {
        torboxApiKey = config.torboxApiKey;
        const el = document.getElementById('torboxApiKeyInput');
        if (el) {
            el.value = config.torboxApiKey;
            validateTorboxApiKey(config.torboxApiKey, true);
        }
    }
    if (config.autoSync === false) {
        autoSync = false;
        const el = document.getElementById('autoSyncToggle');
        if (el) el.checked = false;
    }
    if (config.cleanSdh === false) {
        cleanSdh = false;
        const el = document.getElementById('cleanSdhToggle');
        if (el) el.checked = false;
    }
    if (config.hideExternalAi) {
        hideExternalAi = true;
        const el = document.getElementById('hideExternalAiToggle');
        if (el) el.checked = true;
    }
    if (config.aiDialect) {
        aiDialect = config.aiDialect;
        const el = document.getElementById('aiDialectSelect');
        if (el) el.value = config.aiDialect;
    }
    if (config.biStyle) {
        biStyle = config.biStyle;
        const el = document.getElementById('biStyleSelect');
        if (el) el.value = config.biStyle;
    }
    if (config.arabicDigits === 'eastern') {
        arabicDigits = 'eastern';
        const el = document.getElementById('arabicDigitsSelect');
        if (el) el.value = 'eastern';
    }
    if (config.openrouterApiKey) {
        openrouterApiKey = config.openrouterApiKey;
        const el = document.getElementById('openrouterApiKeyInput');
        if (el) {
            el.value = config.openrouterApiKey;
            validateOpenrouterApiKey(config.openrouterApiKey, true);
        }
    }
    if (config.subsourceApiKey || config.subdlApiKey || config.wyzieApiKey) {
        if (optionalSourcesSection) optionalSourcesSection.classList.add('expanded');
    }
}

document.addEventListener('DOMContentLoaded', async () => {
    await Promise.all([
        fetchLanguages(),
        fetchVersion()
    ]);

    const urlConfig = await loadConfigFromUrl();
    initUiLanguage();

    if (urlConfig) {
        applyUrlConfig(urlConfig);
    } else {
        restoreSavedLanguages();
        restoreSavedMaxSubtitles();
        restoreSavedKeepAss();
        restoreSavedSyncAndAiToggles();
    }

    initSubsourceApiKey();
    initServiceStatusCard();
    initSubdlApiKey();
    initWyzieApiKey();
    initSyncAndTorboxSection();
    initAiTranslateSection();
    renderOptions();
    setupEventListeners();
    updateInstallButtonState();
    renderActiveSourcesSummary();
});

function saveLanguagesToStorage() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(selectedLanguages));
    } catch (error) {
        console.warn('Failed to save languages to localStorage:', error);
    }
}

function saveMaxSubtitlesToStorage() {
    try {
        localStorage.setItem(MAX_SUBTITLES_STORAGE_KEY, selectedMaxSubtitles.toString());
    } catch (error) {
        console.warn('Failed to save max subtitles to localStorage:', error);
    }
}

function restoreSavedMaxSubtitles() {
    try {
        const saved = localStorage.getItem(MAX_SUBTITLES_STORAGE_KEY);
        if (saved !== null) {
            const parsed = parseInt(saved, 10);
            if (!isNaN(parsed) && parsed >= 0 && parsed <= 100) {
                selectedMaxSubtitles = parsed;
                updateMaxSubtitlesUI(parsed);
            }
        }
    } catch (error) {
        console.warn('Failed to restore max subtitles from localStorage:', error);
    }
}

function restoreSavedKeepAss() {
    try {
        keepAss = localStorage.getItem(KEEP_ASS_STORAGE_KEY) === 'true';
        const el = document.getElementById('keepAssToggle');
        if (el) el.checked = keepAss;
    } catch (error) {
        console.warn('Failed to restore keepAss from localStorage:', error);
    }
}

function updateMaxSubtitlesUI(value) {
    if (!maxSubtitlesText || !maxSubtitlesOptions || !maxSubtitlesSelect) return;
    
    maxSubtitlesText.textContent = value === 0 ? 'Unlimited' : value.toString();
    
    maxSubtitlesSelect.value = value.toString();
    
    const options = maxSubtitlesOptions.querySelectorAll('.custom-select-option');
    options.forEach(opt => {
        if (parseInt(opt.dataset.value, 10) === value) {
            opt.classList.add('selected');
        } else {
            opt.classList.remove('selected');
        }
    });
}

function restoreSavedLanguages() {
    try {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (saved !== null) {
            const parsedLanguages = JSON.parse(saved);
            const validCodes = LANGUAGES.map(l => l.code);
            const validSaved = parsedLanguages
                .filter(code => validCodes.includes(code))
                .slice(0, MAX_LANGUAGES);
            
            validSaved.forEach(code => {
                selectedLanguages.push(code);
                addChip(code);
            });
        } else {
            selectLanguage('en');
        }
    } catch (error) {
        console.warn('Failed to restore languages from localStorage:', error);
        localStorage.removeItem(STORAGE_KEY);
        selectLanguage('en');
    }
}

async function fetchVersion() {
    try {
        const response = await fetch('/api/config');
        const data = await response.json();
        versionBadge.textContent = `v${data.version}`;
        const footerBadge = document.getElementById('footerVersionBadge');
        if (footerBadge && data.version) {
            footerBadge.textContent = `SubSense+ v${data.version} · Neobrutalism Edition`;
        }
        
        if (!data.statsEnabled) {
            document.querySelectorAll('a[href="/stats"], a[href="/stats/content"]').forEach(el => {
                el.style.display = 'none';
            });
            
            const navLinks = document.querySelector('.nav-links');
            if (navLinks) {
                const visibleLinks = navLinks.querySelectorAll('a:not([style*="display: none"])');
                if (visibleLinks.length <= 1) {
                    navLinks.style.display = 'none';
                }
            }
        }

        if (data.userStats) {
            const headerMeta = document.querySelector('.header-meta');
            if (headerMeta) {
                headerMeta.innerHTML = '';
                const pill = document.createElement('span');
                pill.className = 'tag tag--white ltr-token';
                pill.style.cssText = 'padding:3px 8px;font-size:10.5px;margin-inline-start:4px;';
                pill.innerHTML = `<span style="width:7px;height:7px;border-radius:50%;background:#7FB539;border:1px solid #000;display:inline-block;"></span> ${data.userStats.activeUsers} live`;
                pill.title = `${data.userStats.activeUsers} active / ${data.userStats.totalUsers} total users`;
                headerMeta.appendChild(pill);
            }
        }
    } catch (error) {
        console.error('Failed to fetch config:', error);
        versionBadge.textContent = 'v?.?.?';
    }
}

function renderOptions(filterText = '') {
    optionsList.innerHTML = '';
    const lowerFilter = filterText.toLowerCase();
    
    const filtered = LANGUAGES.filter(lang => 
        lang.name.toLowerCase().includes(lowerFilter)
    );
    
    if (filtered.length === 0) {
        const noRes = document.createElement('div');
        noRes.className = 'option-item disabled';
        noRes.textContent = 'No languages found';
        noRes.style.cursor = 'default';
        noRes.style.color = 'var(--color-text-secondary)';
        optionsList.appendChild(noRes);
        return;
    }

    filtered.forEach(lang => {
        const isSelected = selectedLanguages.includes(lang.code);
        const item = document.createElement('div');
        item.className = `option-item ${isSelected ? 'selected' : ''}`;
        item.innerHTML = `
            <span>${lang.name}</span>
            <span class="check-mark">✓</span>
        `;
        
        if (isSelected) {
            item.addEventListener('click', (e) => {
                e.stopPropagation();
                removeLanguageWithFlash(lang.code);
            });
            item.addEventListener('mouseenter', () => {
                document.querySelectorAll('.option-item').forEach(el => el.classList.remove('highlighted'));
                item.classList.add('highlighted');
            });
        } else {
            item.addEventListener('click', (e) => {
                e.stopPropagation();
                selectLanguage(lang.code);
            });
            item.addEventListener('mouseenter', () => {
                document.querySelectorAll('.option-item').forEach(el => el.classList.remove('highlighted'));
                item.classList.add('highlighted');
            });
        }
        
        optionsList.appendChild(item);
    });

    highlightIndex = -1;
    
    if (selectedLanguages.length >= MAX_LANGUAGES) {
        dropdownStatus.style.display = 'block';
        dropdownStatus.textContent = `Maximum limit reached (${MAX_LANGUAGES})`;
        dropdownStatus.style.color = 'var(--color-text-secondary)';
    } else {
        dropdownStatus.style.display = 'none';
    }
}

function selectLanguage(code) {
    if (selectedLanguages.length >= MAX_LANGUAGES) {
        showToast(`Maximum ${MAX_LANGUAGES} languages allowed`, 'error');
        return;
    }
    
    if (!selectedLanguages.includes(code)) {
        selectedLanguages.push(code);
        addChip(code);
        saveLanguagesToStorage();
        updateInstallButtonState();
        input.value = '';
        input.focus();
        renderOptions();
        
        if (selectedLanguages.length >= MAX_LANGUAGES) {
            closeDropdown();
        }
    }
}

function addChip(code) {
    const lang = LANGUAGES.find(l => l.code === code);
    if (!lang) return;

    const chip = document.createElement('div');
    chip.className = 'multi-select-chip';
    chip.dataset.code = code;
    chip.innerHTML = `
        ${lang.name}
        <button class="remove-chip" onclick="removeLanguage('${code}')">×</button>
    `;
    
    inputWrapper.insertBefore(chip, input);
}

function removeLanguage(code) {
    const index = selectedLanguages.indexOf(code);
    if (index > -1) {
        selectedLanguages.splice(index, 1);
        
        const chip = inputWrapper.querySelector(`.multi-select-chip[data-code="${code}"]`);
        if (chip) chip.remove();
        
        saveLanguagesToStorage();
        updateInstallButtonState();
        renderOptions(input.value);
    }
}

function removeLanguageWithFlash(code) {
    const chip = inputWrapper.querySelector(`.multi-select-chip[data-code="${code}"]`);
    if (chip) {
        chip.classList.add('flash-remove');
        
        setTimeout(() => {
            removeLanguage(code);
        }, 300);
    } else {
        removeLanguage(code);
    }
}

function handleInputKeydown(e) {
    const items = optionsList.querySelectorAll('.option-item:not(.selected):not(.disabled)');
    
    if (e.key === 'Backspace' && input.value === '') {
        if (selectedLanguages.length > 0) {
            removeLanguage(selectedLanguages[selectedLanguages.length - 1]);
        }
        return;
    }

    if (e.key === 'ArrowDown') {
        e.preventDefault();
        openDropdown();
        if (highlightIndex < items.length - 1) {
            highlightIndex++;
            updateHighlight(items);
        }
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (highlightIndex > 0) {
            highlightIndex--;
            updateHighlight(items);
        }
    } else if (e.key === 'Enter') {
        e.preventDefault();
        if (highlightIndex >= 0 && items[highlightIndex]) {
            items[highlightIndex].click();
        } else if (items.length > 0 && input.value !== '') {
            items[0].click();
        }
    } else if (e.key === 'Escape') {
        closeDropdown();
    }
}

function updateHighlight(items) {
    items.forEach((item, index) => {
        if (index === highlightIndex) {
            item.classList.add('highlighted');
            item.scrollIntoView({ block: 'nearest' });
        } else {
            item.classList.remove('highlighted');
        }
    });
}

function setupEventListeners() {
    inputWrapper.addEventListener('click', (e) => {
        if (!e.target.closest('.remove-chip')) {
            input.focus();
            openDropdown();
        }
    });

    input.addEventListener('focus', openDropdown);
    input.addEventListener('input', (e) => {
        openDropdown();
        renderOptions(e.target.value);
    });
    input.addEventListener('keydown', handleInputKeydown);

    document.addEventListener('click', (e) => {
        if (!container.contains(e.target)) {
            closeDropdown();
        }
        
        if (!installDropdownToggle.contains(e.target) && !installDropdownMenu.contains(e.target)) {
            closeInstallDropdown();
        }
    });

    installDropdownToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        installDropdownMenu.classList.toggle('show');
        installDropdownToggle.classList.toggle('active');
    });

    if (maxSubtitlesTrigger && maxSubtitlesOptions) {
        maxSubtitlesTrigger.addEventListener('click', (e) => {
            e.stopPropagation();
            maxSubtitlesWrapper.classList.toggle('active');
            maxSubtitlesTrigger.classList.toggle('active');
            maxSubtitlesOptions.classList.toggle('show');
        });
        
        const options = maxSubtitlesOptions.querySelectorAll('.custom-select-option');
        options.forEach(opt => {
            opt.addEventListener('click', (e) => {
                e.stopPropagation();
                const value = parseInt(opt.dataset.value, 10);
                selectedMaxSubtitles = value;
                updateMaxSubtitlesUI(value);
                saveMaxSubtitlesToStorage();
                
                maxSubtitlesWrapper.classList.remove('active');
                maxSubtitlesTrigger.classList.remove('active');
                maxSubtitlesOptions.classList.remove('show');
            });
        });
        
        document.addEventListener('click', (e) => {
            if (!maxSubtitlesWrapper.contains(e.target)) {
                maxSubtitlesWrapper.classList.remove('active');
                maxSubtitlesTrigger.classList.remove('active');
                maxSubtitlesOptions.classList.remove('show');
            }
        });
    }

    installBtn.addEventListener('click', installAddon);
    if (installDirectly) installDirectly.addEventListener('click', installAddon);
    if (copyUrlBtn) copyUrlBtn.addEventListener('click', copyManifestUrl);
    if (copyUrlDirectBtn) copyUrlDirectBtn.addEventListener('click', copyManifestUrl);

    const keepAssEl = document.getElementById('keepAssToggle');
    if (keepAssEl) {
        keepAssEl.addEventListener('change', () => {
            keepAss = !!keepAssEl.checked;
            try { localStorage.setItem(KEEP_ASS_STORAGE_KEY, String(keepAss)); } catch (_) { /* ignore */ }
        });
    }
}

function openDropdown() {
    container.classList.add('active');
}

function closeDropdown() {
    container.classList.remove('active');
    highlightIndex = -1;
}

function closeInstallDropdown() {
    installDropdownMenu.classList.remove('show');
    installDropdownToggle.classList.remove('active');
}

function updateInstallButtonState() {
    const isEnabled = selectedLanguages.length > 0;
    installBtn.disabled = !isEnabled;
    if (installDropdownToggle) installDropdownToggle.disabled = !isEnabled;
    if (copyUrlDirectBtn) copyUrlDirectBtn.disabled = !isEnabled;
}

function needsAdvancedConfig() {
    return Boolean(
        subsourceApiKeyValid ||
        subdlApiKeyValid ||
        wyzieApiKeyValid ||
        geminiApiKey ||
        openrouterApiKey ||
        torboxApiKey ||
        bilingualDefault ||
        (aiTranslateMode && aiTranslateMode !== 'fallback') ||
        autoSync === false ||
        cleanSdh === false ||
        hideExternalAi ||
        aiDialect !== 'fusha' ||
        biStyle !== 'gold' ||
        arabicDigits === 'eastern'
    );
}

function generateUserId() {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let userId = '';
    for (let i = 0; i < 8; i++) {
        userId += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return userId;
}

function getManifestUrl() {
    const config = {
        languages: selectedLanguages
    };
    
    if (selectedMaxSubtitles > 0) {
        config.maxSubtitles = selectedMaxSubtitles;
    }
    if (keepAss) config.keepAss = true;
    
    const userId = generateUserId();
    const configString = encodeURIComponent(JSON.stringify(config));
    const host = window.location.host;
    const protocol = window.location.protocol === 'https:' ? 'https' : 'http';
    
    return `${protocol}://${host}/${userId}-${configString}/manifest.json`;
}

async function getManifestUrlWithApiKeys() {
    const userId = generateUserId();
    const configString = await getEncryptedConfig();
    const host = window.location.host;
    const protocol = window.location.protocol === 'https:' ? 'https' : 'http';
    
    return `${protocol}://${host}/${userId}-${configString}/manifest.json`;
}

function getStremioUrl() {
    const config = {
        languages: selectedLanguages
    };
    
    if (selectedMaxSubtitles > 0) {
        config.maxSubtitles = selectedMaxSubtitles;
    }
    if (keepAss) config.keepAss = true;
    
    const userId = generateUserId();
    const configString = encodeURIComponent(JSON.stringify(config));
    const host = window.location.host;
    
    return `stremio://${host}/${userId}-${configString}/manifest.json`;
}

async function getStremioUrlWithApiKeys() {
    const userId = generateUserId();
    const configString = await getEncryptedConfig();
    const host = window.location.host;
    
    return `stremio://${host}/${userId}-${configString}/manifest.json`;
}

async function installAddon() {
    if (selectedLanguages.length === 0) {
        showToast('Please select at least one language', 'error');
        return;
    }
    
    const originalContent = installBtn.innerHTML;
    installBtn.disabled = true;
    installBtn.innerHTML = `
        <span class="spinner"></span>
        Opening Stremio...
    `;
    installBtn.classList.add('success');
    
    installDropdownToggle.disabled = true;
    
    const stremioUrl = needsAdvancedConfig() ?
        await getStremioUrlWithApiKeys() :
        getStremioUrl();
    
    setTimeout(() => {
        window.location.href = stremioUrl;
        
        setTimeout(() => {
            installBtn.innerHTML = originalContent;
            installBtn.disabled = false;
            installBtn.classList.remove('success');
            installDropdownToggle.disabled = false;
        }, 3000);
    }, 800);
}

async function copyManifestUrl() {
    if (selectedLanguages.length === 0) {
        showToast('Please select at least one language', 'error');
        return;
    }
    
    const url = needsAdvancedConfig() ?
        await getManifestUrlWithApiKeys() :
        getManifestUrl();
    
    try {
        await navigator.clipboard.writeText(url);
        showToast('URL copied to clipboard!');
    } catch (error) {
        const textArea = document.createElement('textarea');
        textArea.value = url;
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand('copy');
        document.body.removeChild(textArea);
        showToast('URL copied to clipboard!');
    }
    
    closeInstallDropdown();
}

function showToast(message, type = 'success') {
    toast.textContent = message;
    toast.style.background = type === 'error' ? 'var(--color-error)' : 'var(--color-success)';
    toast.classList.add('show');
    
    setTimeout(() => {
        toast.classList.remove('show');
    }, 3000);
}

// ===== SubSource API Key Functions =====

const EYE_OPEN_PATH = 'M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z';
const EYE_CLOSED_PATH = 'M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46C3.08 8.3 1.78 10.02 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z';

function initSubsourceApiKey() {
    if (optionalSourcesToggle && optionalSourcesSection) {
        optionalSourcesToggle.addEventListener('click', () => {
            optionalSourcesSection.classList.toggle('expanded');
        });
    }
    
    if (toggleApiKeyVisibility) {
        toggleApiKeyVisibility.addEventListener('click', () => {
            const isPassword = subsourceApiKeyInput.type === 'password';
            subsourceApiKeyInput.type = isPassword ? 'text' : 'password';
            const eyeIcon = document.getElementById('eyeIcon');
            if (eyeIcon) {
                const pathEl = eyeIcon.querySelector('path');
                if (pathEl) {
                    pathEl.setAttribute('d', isPassword ? EYE_CLOSED_PATH : EYE_OPEN_PATH);
                }
            }
        });
    }
    
    if (testSubsourceKeyBtn) {
        testSubsourceKeyBtn.addEventListener('click', () => {
            const key = subsourceApiKeyInput.value.trim();
            if (key) {
                validateSubsourceApiKey(key, false);
            } else {
                updateSubsourceStatus('unconfigured', 'Enter an API key to enable SubSource');
            }
        });
    }
    
    if (subsourceApiKeyInput) {
        subsourceApiKeyInput.addEventListener('input', () => {
            const key = subsourceApiKeyInput.value.trim();
            if (!key) {
                subsourceApiKey = '';
                subsourceApiKeyValid = false;
                updateSubsourceStatus('unconfigured', 'Enter an API key to enable SubSource');
                setTestButtonBreathing(false);
                updateSubsourceSourceVisibility();
            } else if (!subsourceApiKeyValid || key !== subsourceApiKey) {
                subsourceApiKeyValid = false;
                updateSubsourceStatus('pending', 'Click Test to validate your API key');
                setTestButtonBreathing(true);
                updateSubsourceSourceVisibility();
            }
        });
    }
}

function setTestButtonBreathing(enabled) {
    if (!testSubsourceKeyBtn) return;
    if (enabled) {
        testSubsourceKeyBtn.classList.add('breathing');
    } else {
        testSubsourceKeyBtn.classList.remove('breathing');
    }
}

async function validateSubsourceApiKey(apiKey, silent = false) {
    if (!silent) {
        updateSubsourceStatus('testing', 'Validating API key...');
        if (testSubsourceKeyBtn) testSubsourceKeyBtn.disabled = true;
        setTestButtonBreathing(false);
    }
    
    try {
        const response = await fetch('/api/subsource/validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey })
        });
        
        const result = await response.json();
        
        if (result.valid) {
            subsourceApiKey = apiKey;
            subsourceApiKeyValid = true;
            updateSubsourceStatus('valid', 'API key is valid ✓');
            if (!silent) showToast('SubSource API key validated!');
        } else {
            subsourceApiKey = '';
            subsourceApiKeyValid = false;
            updateSubsourceStatus('invalid', result.error || 'Invalid API key');
            if (!silent) showToast('Invalid API key', 'error');
        }
    } catch (error) {
        console.error('Failed to validate SubSource API key:', error);
        updateSubsourceStatus('invalid', 'Failed to validate - check connection');
        if (!silent) showToast('Failed to validate API key', 'error');
    } finally {
        if (testSubsourceKeyBtn) testSubsourceKeyBtn.disabled = false;
        updateSubsourceSourceVisibility();
        renderActiveSourcesSummary();
    }
}

function updateSubsourceStatus(status, message) {
    if (!subsourceApiStatus) return;
    
    subsourceApiStatus.className = `api-status ${status}`;
    const statusText = subsourceApiStatus.querySelector('.status-text');
    if (statusText) {
        statusText.textContent = message;
    }
}

function updateSubsourceSourceVisibility() {
    if (subsourceSourceItem) {
        subsourceSourceItem.style.display = subsourceApiKeyValid ? 'flex' : 'none';
    }
}

async function getEncryptedConfig() {
    const config = {
        languages: selectedLanguages,
        maxSubtitles: selectedMaxSubtitles
    };
    if (keepAss) config.keepAss = true;
    
    if (subsourceApiKey && subsourceApiKeyValid) {
        config.subsourceApiKey = subsourceApiKey;
    }
    if (subdlApiKey && subdlApiKeyValid) {
        config.subdlApiKey = subdlApiKey;
    }
    if (wyzieApiKey && wyzieApiKeyValid) {
        config.wyzieApiKey = wyzieApiKey;
    }
    
    if (aiTranslateMode && aiTranslateMode !== 'fallback') {
        config.aiTranslateMode = aiTranslateMode;
    }
    if (bilingualDefault) {
        config.bilingualDefault = true;
    }
    if (geminiApiKey) {
        config.geminiApiKey = geminiApiKey;
    }
    if (torboxApiKey) {
        config.torboxApiKey = torboxApiKey;
    }
    if (autoSync === false) {
        config.autoSync = false;
    }
    if (cleanSdh === false) {
        config.cleanSdh = false;
    }
    if (hideExternalAi) config.hideExternalAi = true;
    if (aiDialect && aiDialect !== 'fusha') config.aiDialect = aiDialect;
    if (biStyle && biStyle !== 'gold') config.biStyle = biStyle;
    if (arabicDigits === 'eastern') config.arabicDigits = 'eastern';
    if (openrouterApiKey) config.openrouterApiKey = openrouterApiKey;
    if (needsAdvancedConfig()) {
        try {
            const response = await fetch('/api/config/encrypt', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ config })
            });

            if (response.ok) {
                const result = await response.json();
                return result.encrypted;
            }
        } catch (error) {
            console.error('Failed to encrypt config:', error);
        }
    }

    const safeConfig = {
        languages: selectedLanguages
    };
    if (selectedMaxSubtitles > 0) safeConfig.maxSubtitles = selectedMaxSubtitles;
    if (keepAss) safeConfig.keepAss = true;
    if (bilingualDefault) safeConfig.bilingualDefault = true;
    if (aiTranslateMode && aiTranslateMode !== 'fallback') safeConfig.aiTranslateMode = aiTranslateMode;
    if (autoSync === false) safeConfig.autoSync = false;
    if (cleanSdh === false) safeConfig.cleanSdh = false;
    return encodeURIComponent(JSON.stringify(safeConfig));
}

window.removeLanguage = removeLanguage;

// ===== SubDL API Key Functions =====

function initSubdlApiKey() {
    if (toggleSubdlKeyVisibility) {
        toggleSubdlKeyVisibility.addEventListener('click', () => {
            const isPassword = subdlApiKeyInput.type === 'password';
            subdlApiKeyInput.type = isPassword ? 'text' : 'password';
            const eyeIcon = document.getElementById('subdlEyeIcon');
            if (eyeIcon) {
                const pathEl = eyeIcon.querySelector('path');
                if (pathEl) {
                    pathEl.setAttribute('d', isPassword ? EYE_CLOSED_PATH : EYE_OPEN_PATH);
                }
            }
        });
    }

    if (testSubdlKeyBtn) {
        testSubdlKeyBtn.addEventListener('click', () => {
            const key = subdlApiKeyInput.value.trim();
            if (key) {
                validateSubdlApiKey(key, false);
            } else {
                updateSubdlStatus('unconfigured', 'Enter an API key to enable SubDL');
            }
        });
    }

    if (subdlApiKeyInput) {
        subdlApiKeyInput.addEventListener('input', () => {
            const key = subdlApiKeyInput.value.trim();
            if (!key) {
                subdlApiKey = '';
                subdlApiKeyValid = false;
                updateSubdlStatus('unconfigured', 'Enter an API key to enable SubDL');
                setSubdlTestButtonBreathing(false);
            } else if (!subdlApiKeyValid || key !== subdlApiKey) {
                subdlApiKeyValid = false;
                updateSubdlStatus('pending', 'Click Test to validate your API key');
                setSubdlTestButtonBreathing(true);
            }
        });
    }
}

async function validateSubdlApiKey(apiKey, silent = false) {
    if (!silent) {
        updateSubdlStatus('testing', 'Validating API key...');
        if (testSubdlKeyBtn) testSubdlKeyBtn.disabled = true;
        setSubdlTestButtonBreathing(false);
    }

    try {
        const response = await fetch('/api/subdl/validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey })
        });
        const result = await response.json();

        if (result.valid) {
            subdlApiKey = apiKey;
            subdlApiKeyValid = true;
            updateSubdlStatus('valid', 'API key is valid ✓');
            if (!silent) showToast('SubDL API key validated!');
        } else {
            subdlApiKey = '';
            subdlApiKeyValid = false;
            updateSubdlStatus('invalid', result.error || 'Invalid API key');
            if (!silent) showToast('Invalid API key', 'error');
        }
    } catch (error) {
        updateSubdlStatus('invalid', 'Failed to validate - check connection');
        if (!silent) showToast('Failed to validate API key', 'error');
    } finally {
        if (testSubdlKeyBtn) testSubdlKeyBtn.disabled = false;
        renderActiveSourcesSummary();
    }
}

function updateSubdlStatus(status, message) {
    if (!subdlApiStatus) return;
    subdlApiStatus.className = `api-status ${status}`;
    const statusText = subdlApiStatus.querySelector('.status-text');
    if (statusText) statusText.textContent = message;
}

function setSubdlTestButtonBreathing(enabled) {
    if (!testSubdlKeyBtn) return;
    testSubdlKeyBtn.classList.toggle('breathing', enabled);
}

// ===== Wyzie API Key Functions =====

function initWyzieApiKey() {
    if (toggleWyzieKeyVisibility) {
        toggleWyzieKeyVisibility.addEventListener('click', () => {
            const isPassword = wyzieApiKeyInput.type === 'password';
            wyzieApiKeyInput.type = isPassword ? 'text' : 'password';
            const eyeIcon = document.getElementById('wyzieEyeIcon');
            if (eyeIcon) {
                const pathEl = eyeIcon.querySelector('path');
                if (pathEl) {
                    pathEl.setAttribute('d', isPassword ? EYE_CLOSED_PATH : EYE_OPEN_PATH);
                }
            }
        });
    }

    if (testWyzieKeyBtn) {
        testWyzieKeyBtn.addEventListener('click', () => {
            const key = wyzieApiKeyInput.value.trim();
            if (key) {
                validateWyzieApiKey(key, false);
            } else {
                updateWyzieStatus('unconfigured', 'Enter an API key to enable Wyzie');
            }
        });
    }

    if (wyzieApiKeyInput) {
        wyzieApiKeyInput.addEventListener('input', () => {
            const key = wyzieApiKeyInput.value.trim();
            if (!key) {
                wyzieApiKey = '';
                wyzieApiKeyValid = false;
                updateWyzieStatus('unconfigured', 'Enter an API key to enable Wyzie');
                setWyzieTestButtonBreathing(false);
            } else if (!wyzieApiKeyValid || key !== wyzieApiKey) {
                wyzieApiKeyValid = false;
                updateWyzieStatus('pending', 'Click Test to validate your API key');
                setWyzieTestButtonBreathing(true);
            }
        });
    }
}

async function validateWyzieApiKey(apiKey, silent = false) {
    if (!silent) {
        updateWyzieStatus('testing', 'Validating API key...');
        if (testWyzieKeyBtn) testWyzieKeyBtn.disabled = true;
        setWyzieTestButtonBreathing(false);
    }

    try {
        const response = await fetch('/api/wyzie/validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey })
        });
        const result = await response.json();

        if (result.valid) {
            wyzieApiKey = apiKey;
            wyzieApiKeyValid = true;
            const info = result.remaining !== undefined ? ` (${result.remaining}${result.limit ? '/' + result.limit : ''} remaining)` : '';
            updateWyzieStatus('valid', `Valid ${result.keyType} key${info}`);
            if (!silent) showToast('Wyzie API key validated!');
        } else {
            wyzieApiKey = '';
            wyzieApiKeyValid = false;
            updateWyzieStatus('invalid', result.error || 'Invalid API key');
            if (!silent) showToast(result.error || 'Invalid API key', 'error');
        }
    } catch (error) {
        wyzieApiKey = '';
        wyzieApiKeyValid = false;
        updateWyzieStatus('invalid', 'Unable to reach validation service');
        if (!silent) showToast('Unable to reach validation service', 'error');
    } finally {
        if (testWyzieKeyBtn) testWyzieKeyBtn.disabled = false;
        renderActiveSourcesSummary();
    }
}

function updateWyzieStatus(status, message) {
    if (!wyzieApiStatus) return;
    wyzieApiStatus.className = `api-status ${status}`;
    const statusText = wyzieApiStatus.querySelector('.status-text');
    if (statusText) statusText.textContent = message;
}

function setWyzieTestButtonBreathing(enabled) {
    if (!testWyzieKeyBtn) return;
    testWyzieKeyBtn.classList.toggle('breathing', enabled);
}

// ===== AI Translation Section =====

const I18N = {
    en: {
        navConfigure: 'Configure',
        navCustomSub: 'Custom Sub',
        navTools: 'Tools',
        navStats: 'Stats',
        heroBadge1: 'STREMIO + WUPLAY READY',
        heroBadge2: 'SMART MKV & REF SYNC',
        heroBadge3: 'GEMINI AI + TORBOX',
        heroTitlePre: 'Build your',
        heroTitleHi: 'SubSense+',
        heroTitlePost: 'addon',
        heroSub: 'Frame-accurate subtitle synchronization, 12 global subtitle sources, direct TorBox MKV cue probing, and context-aware Gemini AI Arabic & bilingual translation.',
        step1Title: 'Languages & Subtitle Limits',
        step1Tag: 'REQUIRED',
        selectLangLabel: 'Select Languages',
        selectLangHint: '(up to 5)',
        selectLangHelp: 'Type to search. Arabic subtitles automatically appear first in Stremio and WuPlay.',
        maxSubsLabel: 'Maximum Subtitles per Language',
        maxSubsHelp: 'Limits how many ranked subtitles are returned per language.',
        keepAssLabel: 'Keep original ASS/SSA styled subtitles',
        keepAssSub: 'Recommended only for players with full libass support; clean VTT/SRT is always provided.',
        step2Title: 'Smart Sync, Cleanup & TorBox',
        step2Tag: 'NEW IN V4.0',
        autoSyncLabel: 'Automatic Multi-Segment & FPS Synchronization',
        autoSyncSub: 'Aligns drifted or TV-cut subtitles against matching BluRay/WEB-DL references and embedded MKV tracks.',
        cleanSdhLabel: 'Clean SDH Hearing-Impaired Cues, Ads & Fix Arabic RTL',
        cleanSdhSub: 'Removes [music]/(sighs), uploader ads, stray {\an8} tags, and fixes Windows-1256 & Arabic punctuation.',
        torboxTitle: 'TorBox API Key (Direct MKV Embedded Sync)',
        torboxHelp: 'If you stream via TorBox, adding your key lets SubSense+ probe embedded MKV subtitle timings directly from your own TorBox stream for 100% exact sync. Encrypted in your URL — get yours at',
        step3Title: 'Gemini AI Translation & Bilingual Subtitles',
        aiModeLabel: 'Arabic AI Translation Mode',
        aiModeOff: 'Off — show only human subtitles',
        aiModeAuto: 'Auto — offer AI translation + pre-translate next episode',
        aiModeAlways: 'Always — prioritize Gemini AI translation on every title',
        bilingualLabel: 'Enable Dual Bilingual Track (Arabic + English)',
        bilingualSub: 'Adds a combined Arabic + English subtitle option (works even if only Arabic is selected above).',
        geminiKeyTitle: 'Your Gemini API Key',
        geminiHelp: 'Required for personal AI translation when sharing this addon with friends. Encrypted in your URL — get a free key at',
        step4Title: 'Extra Provider Keys & Install',
        step4Tag: 'ENCRYPTED URL',
        optProvidersBtn: 'Optional Subtitle Provider Keys (SubSource · SubDL · Wyzie)',
        activeSourcesLabel: 'Active Subtitle Sources in Your Manifest',
        btnInstall: 'Install in Stremio',
        btnCopyUrl: 'Copy Manifest URL',
        btnTest: 'Test',
        statusOptional: 'Optional',
        statusNotConf: 'Not configured',
        providersCardTitle: 'Supported Subtitle Engines',
        providersCardSub: 'Aggregates, cleans, repairs Arabic encoding, and frame-syncs subtitles across 13 sources:',
        statusCardTitle: 'Live Service & Providers Status',
        statusRefresh: 'Refresh',
        statusOnline: 'Server Online',
        statusOffline: 'Server Unreachable',
        statusRedisOk: 'Redis Connected',
        statusRedisDown: 'Redis Offline',
        statusIds: 'IDs: IMDb · TMDB · TVDB · Kitsu',
        coreSourcesBadge: 'Built-in & Keyed Engines',
        wyzieSourcesBadge: 'Powered by Wyzie Subs',
        hideExtAiLabel: 'Hide External Machine / AI Subtitles',
        hideExtAiSub: 'Filters out low-quality auto-translated uploads from public sites (keeps your own Gemini/OpenRouter AI).',
        digitsLabel: 'Numerals Style in Arabic Subtitles',
        digitsSub: 'Choose Western (1234) or Eastern Arabic numerals (١٢٣٤) inside dialogue lines.',
        digitsWest: '1234',
        digitsEast: '١٢٣٤',
        dialectLabel: 'Arabic AI Translation Dialect',
        dlFusha: 'Modern Standard Arabic (فصحى)',
        dlSaudi: '🇸🇦 Saudi Dialect (سعودي)',
        dlGulf: '🇰🇼 Gulf Dialect (خليجي)',
        dlEgyptian: '🇪🇬 Egyptian Dialect (مصري)',
        dlLevantine: '🇸🇾 Levantine Dialect (شامي)',
        biStyleLabel: 'Bilingual Second-Line Style',
        bsGold: '✨ Warm Gold + Italic (Recommended)',
        bsGray: 'Subtle Gray + Italic',
        bsItalic: 'White Italic',
        bsTop: 'Top of Screen + Bottom Arabic',
        openrouterTitle: 'OpenRouter API Key (Backup / Alternative AI)',
        openrouterHelp: 'Acts as automatic failover if Gemini is busy, or as your main AI key. Get a key at',
        searchPlaceholder: 'Search languages...',
        guidesCardTitle: 'Troubleshooting & Quick Guides',
        guidesCardTag: 'GUIDES',
        guide1Title: 'Subtitles not showing in Stremio or WuPlay?',
        guide1Body: 'Ensure at least one language is selected above, re-install the updated manifest URL in Stremio, and check the live status card below. If a release is missing Arabic subtitles, enable Gemini AI Auto mode and pick the ⭐ AUTO track.',
        guide2Title: 'Languages, RTL repair & Browser Subtitle Toolbox',
        guide2Body: 'SubSense+ repairs Windows-1256 encoding and Arabic RTL punctuation automatically. For offline files, use our browser-only Subtitle Toolbox to convert ASS/VTT/SRT, shift FPS, or audit quality locally without uploading.',
        guideToolsCta: 'Open Subtitle Toolbox',
        guide3Title: 'Anime, Kitsu IDs & Styled ASS Subtitles',
        guide3Body: 'Anime titles are matched via IMDb, Kitsu, and AnimeTosho. Enable "Keep original ASS/SSA styled subtitles" in Step 1 only if your player supports libass; otherwise clean VTT/SRT with on-screen signs is served automatically.',
        guide4Title: 'AIOStreams & TorBox Best Sync Setup',
        guide4Body: 'When wrapping SubSense+ inside AIOStreams, keep video filename forwarding enabled so smart release matching works. Adding your TorBox API key lets SubSense+ probe embedded MKV tracks and forced signs directly from your stream.'
    },
    ar: {
        navConfigure: 'الإعدادات',
        navCustomSub: 'ترجمة خاصة',
        navTools: 'الأدوات',
        navStats: 'الإحصائيات',
        heroBadge1: 'متوافق مع ستريميو و وو بلاي',
        heroBadge2: 'مزامنة ذكية متعددة المقاطع',
        heroBadge3: 'ترجمة ذكاء اصطناعي + توربوكس',
        heroTitlePre: 'خصّص إضافتك في',
        heroTitleHi: 'SubSense+',
        heroTitlePost: 'بسهولة',
        heroSub: 'مزامنة دقيقة على مستوى الإطار مع ملفات الفيديو، تجميع من ١٢ مصدراً عالمياً، قراءة توقيت ملفات التوربوكس مباشرة، وترجمة عربية وثنائية بالذكاء الاصطناعي.',
        step1Title: 'اللغات وعدد الترجمات',
        step1Tag: 'أساسي',
        selectLangLabel: 'اختر اللغات المفضلة',
        selectLangHint: '(حتى ٥ لغات)',
        selectLangHelp: 'اكتب للبحث عن اللغة. تظهر الترجمات العربية دائماً في الصدارة تلقائياً.',
        maxSubsLabel: 'الحد الأقصى للترجمات لكل لغة',
        maxSubsHelp: 'يحدد عدد أفضل الترجمات المرتبة التي تظهر لكل لغة مختارة.',
        keepAssLabel: 'الإبقاء على تنسيق الترجمة الملونة الأصلي للأنمي',
        keepAssSub: 'فعّله فقط إذا كان المشغل يدعم تنسيق الأنمي المتقدم، علماً أن النسخة القياسية متوفرة دائماً.',
        step2Title: 'المزامنة الذكية والتنظيف وحساب توربوكس',
        step2Tag: 'جديد في ٤.٠',
        autoSyncLabel: 'المزامنة التلقائية متعددة المقاطع وتصحيح الإطارات',
        autoSyncSub: 'يطابق الترجمات المتأخرة أو المقطوعة مع توقيت النسخة المرجعية والترجمة المدمجة داخل الفيديو.',
        cleanSdhLabel: 'تنظيف المؤثرات الصوتية والإعلانات وإصلاح العربية',
        cleanSdhSub: 'يحذف أوصاف الأصوات المزعجة وإعلانات المواقع والرموز الزائدة ويصلح ترميز الحروف وعلامات الترقيم.',
        torboxTitle: 'مفتاح حساب توربوكس (مزامنة مباشرة مع الفيديو)',
        torboxHelp: 'إذا كنت تشاهد عبر توربوكس، أضف مفتاحك ليقرأ التطبيق توقيت الترجمة المدمجة من ملفك مباشرة لمزامنة مطابقة تماماً. يشفر داخل رابطك الشخصي فقط — احصل عليه من',
        step3Title: 'ترجمة الذكاء الاصطناعي والترجمة الثنائية',
        aiModeLabel: 'وضع الترجمة الفورية بالذكاء الاصطناعي',
        aiModeOff: 'إيقاف — عرض الترجمات البشرية المتوفرة فقط',
        aiModeAuto: 'تلقائي — توفير ترجمة ذكية مع تجهيز الحلقة القادمة مسبقاً',
        aiModeAlways: 'دائماً — إظهار ترجمة الذكاء الاصطناعي في مقدمة كل عمل',
        bilingualLabel: 'تفعيل الترجمة المزدوجة (عربي + إنجليزي معاً)',
        bilingualSub: 'يضيف مسار ترجمة يعرض السطر العربي وتحته الإنجليزي (يعمل حتى لو اخترت العربية وحدها بالأعلى).',
        geminiKeyTitle: 'مفتاح الذكاء الاصطناعي الخاص بك',
        geminiHelp: 'مطلوب لتشغيل الترجمة الذكية بحسابك المستقل عند مشاركة الإضافة. يُشفر داخل رابطك ولا يُحفظ على الخادم — احصل عليه مجاناً من',
        step4Title: 'مفاتيح المصادر الإضافية والتثبيت',
        step4Tag: 'رابط مشفّر آمن',
        optProvidersBtn: 'مفاتيح مصادر الترجمة الاختيارية لنتائج أكثر',
        activeSourcesLabel: 'المصادر والمزايا النشطة في رابطك الحالي',
        btnInstall: 'تثبيت مباشر في ستريميو',
        btnCopyUrl: 'نسخ رابط الإضافة',
        btnTest: 'فحص',
        statusOptional: 'اختياري',
        statusNotConf: 'غير مضاف',
        providersCardTitle: 'محركات ومصادر الترجمة المدعومة',
        providersCardSub: 'يجمع وينظف ويصلح الترميز العربي ويزامن الترجمات تلقائياً من ١٣ مصدراً:',
        statusCardTitle: 'حالة الخادم ومزوّدي الترجمة المباشرة',
        statusRefresh: 'تحديث',
        statusOnline: 'الخادم متصل',
        statusOffline: 'تعذر الاتصال بالخادم',
        statusRedisOk: 'ذاكرة Redis متصلة',
        statusRedisDown: 'ذاكرة Redis متوقفة',
        statusIds: 'المعرّفات: IMDb · TMDB · TVDB · Kitsu',
        coreSourcesBadge: 'المصادر الأساسية والمفعّلة بالمفاتيح',
        wyzieSourcesBadge: 'مصادر إضافية عبر وايزي',
        hideExtAiLabel: 'إخفاء الترجمات الآلية الرديئة من المواقع الخارجية',
        hideExtAiSub: 'يستبعد الملفات المعلّمة كترجمة آلية من المواقع العامة ويبقي على ترجمتك الذكية والبشرية فقط.',
        digitsLabel: 'شكل الأرقام داخل الترجمة العربية',
        digitsSub: 'اختر عرض الأرقام داخل الحوار العربي بالشكل الغربي (1234) أو المشرقي (١٢٣٤).',
        digitsWest: '1234',
        digitsEast: '١٢٣٤',
        dialectLabel: 'أسلوب ولهجة الترجمة بالذكاء الاصطناعي',
        dlFusha: 'الفصحى السينمائية (الافتراضي)',
        dlSaudi: '🇸🇦 اللهجة السعودية البيضاء',
        dlGulf: '🇰🇼 اللهجة الخليجية',
        dlEgyptian: '🇪🇬 اللهجة المصرية',
        dlLevantine: '🇸🇾 اللهجة الشامية',
        biStyleLabel: 'مظهر السطر الإنجليزي في الترجمة المزدوجة',
        bsGold: '✨ ذهبي هادئ ومائل (موصى به)',
        bsGray: 'رمادي ناعم ومائل',
        bsItalic: 'أبيض مائل',
        bsTop: 'الإنجليزي أعلى الشاشة والعربي بالأسفل',
        openrouterTitle: 'مفتاح OpenRouter (بديل واحتياطي ذكي للترجمة)',
        openrouterHelp: 'يعمل كبديل تلقائي عند ضغط خوادم Gemini أو كمزود رئيسي. احصل على مفتاح من',
        searchPlaceholder: 'ابحث عن اللغة...',
        guidesCardTitle: 'أدلة سريعة وحلول الأعطال',
        guidesCardTag: 'إرشادات',
        guide1Title: 'الترجمة لا تظهر في ستريميو أو وو بلاي؟',
        guide1Body: 'تأكد من اختيار لغة واحدة على الأقل بالأعلى، ثم أعد تثبيت رابط الإضافة المحدّث في ستريميو وتحقق من بطاقة الحالة بالأسفل. إذا غابت الترجمة العربية لإصدار معيّن، فعّل الترجمة الذكية التلقائية واختر مسار ⭐ AUTO.',
        guide2Title: 'اللغات وإصلاح العربية وأدوات المتصفح المحلية',
        guide2Body: 'يُصلح SubSense+ ترميز Windows-1256 واتجاه العربية تلقائياً. وللملفات الموجودة على جهازك، استخدم صندوق أدوات الترجمة داخل المتصفح للتحويل وتعديل FPS وفحص الجودة محلياً دون رفع أي ملف.',
        guideToolsCta: 'فتح صندوق أدوات الترجمة',
        guide3Title: 'الأنمي ومعرّفات Kitsu وترجمات ASS الملونة',
        guide3Body: 'يتم مطابقة الأنمي عبر IMDb وKitsu وAnimeTosho. فعّل خيار الإبقاء على تنسيق ASS في الخطوة ١ فقط إذا كان المشغّل يدعم libass، وإلا فستصلك نسخة VTT/SRT نظيفة مع نصوص الشاشة تلقائياً.',
        guide4Title: 'أفضل إعداد للمزامنة مع AIOStreams وTorBox',
        guide4Body: 'عند استخدام الإضافة داخل AIOStreams، أبقِ خيار تمرير اسم ملف الفيديو مفعّلاً لضمان تطابق النسخة. وإضافة مفتاح TorBox تتيح فحص المسارات المدمجة واللافتات الإجبارية مباشرة من البث.'
    }
};

function applyUiLanguage(lang) {
    uiLang = lang === 'ar' ? 'ar' : 'en';
    document.documentElement.lang = uiLang;
    document.documentElement.dir = uiLang === 'ar' ? 'rtl' : 'ltr';
    const dict = I18N[uiLang];
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const key = el.getAttribute('data-i18n');
        if (dict[key]) el.textContent = dict[key];
    });
    if (input) input.placeholder = dict.searchPlaceholder;
    const toggleBtn = document.getElementById('uiLangToggle');
    if (toggleBtn) toggleBtn.textContent = uiLang === 'ar' ? 'EN' : 'عربي';
    setAiTranslateMode(aiTranslateMode);
    if (typeof loadServiceStatus === 'function') loadServiceStatus();
    try { localStorage.setItem(UI_LANG_STORAGE_KEY, uiLang); } catch (_) {}
}

function initUiLanguage() {
    let initial = 'en';
    try {
        const saved = localStorage.getItem(UI_LANG_STORAGE_KEY);
        if (saved === 'ar' || saved === 'en') {
            initial = saved;
        } else if (navigator.language && navigator.language.toLowerCase().startsWith('ar')) {
            initial = 'ar';
        }
    } catch (_) {}
    applyUiLanguage(initial);
    const toggleBtn = document.getElementById('uiLangToggle');
    if (toggleBtn) {
        toggleBtn.addEventListener('click', () => {
            applyUiLanguage(uiLang === 'ar' ? 'en' : 'ar');
        });
    }
}

function restoreSavedSyncAndAiToggles() {
    try {
        const savedAuto = localStorage.getItem(AUTO_SYNC_STORAGE_KEY);
        if (savedAuto !== null) {
            autoSync = savedAuto !== 'false';
            const el = document.getElementById('autoSyncToggle');
            if (el) el.checked = autoSync;
        }
        const savedSdh = localStorage.getItem(CLEAN_SDH_STORAGE_KEY);
        if (savedSdh !== null) {
            cleanSdh = savedSdh !== 'false';
            const el = document.getElementById('cleanSdhToggle');
            if (el) el.checked = cleanSdh;
        }
        const savedBi = localStorage.getItem(BILINGUAL_STORAGE_KEY);
        if (savedBi === 'true') {
            bilingualDefault = true;
            const el = document.getElementById('bilingualDefaultToggle');
            if (el) el.checked = true;
        }
    } catch (_) {}
}

function initSyncAndTorboxSection() {
    const autoSyncEl = document.getElementById('autoSyncToggle');
    if (autoSyncEl) {
        autoSyncEl.addEventListener('change', () => {
            autoSync = !!autoSyncEl.checked;
            try { localStorage.setItem(AUTO_SYNC_STORAGE_KEY, String(autoSync)); } catch (_) {}
        });
    }

    const cleanSdhEl = document.getElementById('cleanSdhToggle');
    if (cleanSdhEl) {
        cleanSdhEl.addEventListener('change', () => {
            cleanSdh = !!cleanSdhEl.checked;
            try { localStorage.setItem(CLEAN_SDH_STORAGE_KEY, String(cleanSdh)); } catch (_) {}
        });
    }

    const hideExtAiEl = document.getElementById('hideExternalAiToggle');
    if (hideExtAiEl) {
        hideExtAiEl.addEventListener('change', () => {
            hideExternalAi = !!hideExtAiEl.checked;
        });
    }

    const digitsEl = document.getElementById('arabicDigitsSelect');
    if (digitsEl) {
        digitsEl.addEventListener('change', () => {
            arabicDigits = digitsEl.value === 'eastern' ? 'eastern' : 'western';
        });
    }

    const dialectEl = document.getElementById('aiDialectSelect');
    if (dialectEl) {
        dialectEl.addEventListener('change', () => {
            aiDialect = dialectEl.value || 'fusha';
        });
    }

    const biStyleEl = document.getElementById('biStyleSelect');
    if (biStyleEl) {
        biStyleEl.addEventListener('change', () => {
            biStyle = biStyleEl.value || 'gold';
        });
    }

    const torboxInput = document.getElementById('torboxApiKeyInput');
    const toggleTorbox = document.getElementById('toggleTorboxKeyVisibility');
    const testTorboxBtn = document.getElementById('testTorboxKey');

    if (toggleTorbox && torboxInput) {
        toggleTorbox.addEventListener('click', () => {
            const isPass = torboxInput.type === 'password';
            torboxInput.type = isPass ? 'text' : 'password';
            const pathEl = document.querySelector('#torboxEyeIcon path');
            if (pathEl) pathEl.setAttribute('d', isPass ? EYE_CLOSED_PATH : EYE_OPEN_PATH);
        });
    }

    if (torboxInput) {
        torboxInput.addEventListener('input', () => {
            torboxApiKey = torboxInput.value.trim();
            torboxApiKeyValid = false;
            if (!torboxApiKey) {
                updateTorboxStatus('unconfigured', I18N[uiLang].statusOptional);
            } else {
                updateTorboxStatus('pending', uiLang === 'ar' ? 'اضغط فحص للتحقق' : 'Click Test to verify');
            }
            renderActiveSourcesSummary();
        });
    }

    if (testTorboxBtn && torboxInput) {
        testTorboxBtn.addEventListener('click', () => {
            const key = torboxInput.value.trim();
            if (key) {
                validateTorboxApiKey(key, false);
            } else {
                updateTorboxStatus('unconfigured', I18N[uiLang].statusOptional);
            }
        });
    }
}

function updateTorboxStatus(status, message) {
    const el = document.getElementById('torboxApiStatus');
    if (!el) return;
    el.className = `api-status ${status}`;
    const txt = el.querySelector('.status-text');
    if (txt) txt.textContent = message;
}

async function validateTorboxApiKey(apiKey, silent = false) {
    const btn = document.getElementById('testTorboxKey');
    if (!silent) {
        updateTorboxStatus('testing', uiLang === 'ar' ? 'جاري الفحص...' : 'Testing...');
        if (btn) btn.disabled = true;
    }
    try {
        const res = await fetch('/api/torbox/validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey })
        });
        const result = await res.json();
        if (result.valid) {
            torboxApiKey = apiKey;
            torboxApiKeyValid = true;
            const planLabel = result.email ? `✓ ${result.email}` : '✓ TorBox Ready';
            updateTorboxStatus('valid', planLabel);
            if (!silent) showToast(uiLang === 'ar' ? 'تم التحقق من مفتاح توربوكس بنجاح!' : 'TorBox API key verified!');
        } else {
            torboxApiKeyValid = false;
            updateTorboxStatus('invalid', result.error || 'Invalid key');
            if (!silent) showToast(result.error || 'Invalid TorBox API key', 'error');
        }
    } catch (_) {
        updateTorboxStatus('invalid', 'Connection error');
        if (!silent) showToast('Failed to validate TorBox key', 'error');
    } finally {
        if (btn) btn.disabled = false;
        renderActiveSourcesSummary();
    }
}

function updateGeminiStatus(status, message) {
    const el = document.getElementById('geminiApiStatus');
    if (!el) return;
    el.className = `api-status ${status}`;
    const txt = el.querySelector('.status-text');
    if (txt) txt.textContent = message;
}

async function validateGeminiApiKey(apiKey, silent = false) {
    const btn = document.getElementById('testGeminiKey');
    if (!silent) {
        updateGeminiStatus('testing', uiLang === 'ar' ? 'جاري الفحص...' : 'Testing...');
        if (btn) btn.disabled = true;
    }
    try {
        const res = await fetch('/api/gemini/validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey })
        });
        const result = await res.json();
        if (result.valid) {
            geminiApiKey = apiKey;
            geminiApiKeyValid = true;
            const kCount = result.keyCount && result.keyCount > 1 ? ` (${result.keyCount} keys)` : '';
            updateGeminiStatus('valid', `✓ Gemini Ready${kCount}`);
            if (!silent) showToast(uiLang === 'ar' ? `تم التحقق من مفتاح Gemini بنجاح${kCount}!` : `Gemini API key verified${kCount}!`);
        } else {
            geminiApiKeyValid = false;
            updateGeminiStatus('invalid', result.error || 'Invalid key');
            if (!silent) showToast(result.error || 'Invalid Gemini API key', 'error');
        }
    } catch (_) {
        updateGeminiStatus('invalid', 'Connection error');
        if (!silent) showToast('Failed to validate Gemini key', 'error');
    } finally {
        if (btn) btn.disabled = false;
        renderActiveSourcesSummary();
    }
}

function setAiTranslateMode(mode) {
    aiTranslateMode = mode;
    const dict = I18N[uiLang] || I18N.en;
    const modeText = document.getElementById('aiTranslateModeText');
    const modeOptions = document.querySelectorAll('#aiTranslateModeOptions .custom-select-option');
    const labels = {
        'off': dict.aiModeOff,
        'fallback': dict.aiModeAuto,
        'always': dict.aiModeAlways
    };
    if (modeText) modeText.textContent = labels[mode] || labels['fallback'];
    modeOptions.forEach(opt => {
        opt.classList.toggle('selected', opt.dataset.value === mode);
    });
    const badge = document.getElementById('aiTranslateBadge');
    if (badge) {
        const badgeLabels = { 'off': 'Off', 'fallback': 'Auto', 'always': 'Always' };
        badge.textContent = badgeLabels[mode] || 'Auto';
    }
    renderActiveSourcesSummary();
}

function initAiTranslateSection() {
    const modeWrapper = document.getElementById('aiTranslateModeWrapper');
    const modeTrigger = document.getElementById('aiTranslateModeTrigger');
    const modeOptions = document.getElementById('aiTranslateModeOptions');
    if (modeWrapper && modeTrigger && modeOptions) {
        modeTrigger.addEventListener('click', (e) => {
            e.stopPropagation();
            modeWrapper.classList.toggle('active');
            modeTrigger.classList.toggle('active');
            modeOptions.classList.toggle('show');
        });
        modeOptions.querySelectorAll('.custom-select-option').forEach(opt => {
            opt.addEventListener('click', (e) => {
                e.stopPropagation();
                setAiTranslateMode(opt.dataset.value);
                modeWrapper.classList.remove('active');
                modeTrigger.classList.remove('active');
                modeOptions.classList.remove('show');
            });
        });
        document.addEventListener('click', (e) => {
            if (!modeWrapper.contains(e.target)) {
                modeWrapper.classList.remove('active');
                modeTrigger.classList.remove('active');
                modeOptions.classList.remove('show');
            }
        });
    }

    const bilingualToggle = document.getElementById('bilingualDefaultToggle');
    if (bilingualToggle) {
        bilingualToggle.addEventListener('change', () => {
            bilingualDefault = bilingualToggle.checked;
            try { localStorage.setItem(BILINGUAL_STORAGE_KEY, String(bilingualDefault)); } catch (_) {}
        });
    }

    const toggleGemini = document.getElementById('toggleGeminiKeyVisibility');
    const geminiInput = document.getElementById('geminiApiKeyInput');
    const testGeminiBtn = document.getElementById('testGeminiKey');

    if (toggleGemini && geminiInput) {
        toggleGemini.addEventListener('click', () => {
            const isPass = geminiInput.type === 'password';
            geminiInput.type = isPass ? 'text' : 'password';
            const pathEl = document.querySelector('#geminiEyeIcon path');
            if (pathEl) pathEl.setAttribute('d', isPass ? EYE_CLOSED_PATH : EYE_OPEN_PATH);
        });
        geminiInput.addEventListener('input', () => {
            geminiApiKey = geminiInput.value.trim();
            geminiApiKeyValid = false;
            if (!geminiApiKey) {
                updateGeminiStatus('unconfigured', I18N[uiLang].statusOptional);
            } else {
                updateGeminiStatus('pending', uiLang === 'ar' ? 'اضغط فحص للتحقق' : 'Click Test to verify');
            }
            renderActiveSourcesSummary();
        });
    }

    if (testGeminiBtn && geminiInput) {
        testGeminiBtn.addEventListener('click', () => {
            const key = geminiInput.value.trim();
            if (key) {
                validateGeminiApiKey(key, false);
            } else {
                updateGeminiStatus('unconfigured', I18N[uiLang].statusOptional);
            }
        });
    }

    const orInput = document.getElementById('openrouterApiKeyInput');
    const toggleOr = document.getElementById('toggleOpenrouterKeyVisibility');
    const testOrBtn = document.getElementById('testOpenrouterKey');
    if (toggleOr && orInput) {
        toggleOr.addEventListener('click', () => {
            const isPass = orInput.type === 'password';
            orInput.type = isPass ? 'text' : 'password';
            const pathEl = document.querySelector('#openrouterEyeIcon path');
            if (pathEl) pathEl.setAttribute('d', isPass ? EYE_CLOSED_PATH : EYE_OPEN_PATH);
        });
    }
    if (orInput) {
        orInput.addEventListener('input', () => {
            openrouterApiKey = orInput.value.trim();
            openrouterApiKeyValid = false;
            if (!openrouterApiKey) {
                updateOpenrouterStatus('unconfigured', I18N[uiLang].statusOptional);
            } else {
                updateOpenrouterStatus('pending', uiLang === 'ar' ? 'اضغط فحص للتحقق' : 'Click Test to verify');
            }
            renderActiveSourcesSummary();
        });
    }
    if (testOrBtn && orInput) {
        testOrBtn.addEventListener('click', () => {
            const key = orInput.value.trim();
            if (key) validateOpenrouterApiKey(key, false);
            else updateOpenrouterStatus('unconfigured', I18N[uiLang].statusOptional);
        });
    }
}

function updateOpenrouterStatus(status, message) {
    const el = document.getElementById('openrouterApiStatus');
    if (!el) return;
    el.className = `api-status ${status}`;
    const txt = el.querySelector('.status-text');
    if (txt) txt.textContent = message;
}

async function validateOpenrouterApiKey(apiKey, silent = false) {
    const btn = document.getElementById('testOpenrouterKey');
    if (!silent) {
        updateOpenrouterStatus('testing', uiLang === 'ar' ? 'جاري الفحص...' : 'Testing...');
        if (btn) btn.disabled = true;
    }
    try {
        const res = await fetch('/api/openrouter/validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey })
        });
        const result = await res.json();
        if (result.valid) {
            openrouterApiKey = apiKey;
            openrouterApiKeyValid = true;
            updateOpenrouterStatus('valid', `✓ ${result.label || 'OpenRouter Ready'}`);
            if (!silent) showToast(uiLang === 'ar' ? 'تم التحقق من مفتاح OpenRouter بنجاح!' : 'OpenRouter API key verified!');
        } else {
            openrouterApiKeyValid = false;
            updateOpenrouterStatus('invalid', result.error || 'Invalid key');
            if (!silent) showToast(result.error || 'Invalid OpenRouter key', 'error');
        }
    } catch (_) {
        updateOpenrouterStatus('invalid', 'Connection error');
        if (!silent) showToast('Failed to validate OpenRouter key', 'error');
    } finally {
        if (btn) btn.disabled = false;
        renderActiveSourcesSummary();
    }
}

// === Live Service & Providers Status (v4.6.1) ===
async function loadServiceStatus() {
    const summaryEl = document.getElementById('serviceSummaryPills');
    const gridEl = document.getElementById('providerStatusGrid');
    if (!summaryEl || !gridEl) return;

    const dict = (typeof I18N !== 'undefined' && I18N[uiLang]) ? I18N[uiLang] : {};
    try {
        const [hRes, pRes] = await Promise.all([
            fetch('/health', { cache: 'no-store' }),
            fetch('/health/providers', { cache: 'no-store' })
        ]);
        if (!hRes.ok) throw new Error('Health HTTP ' + hRes.status);
        const health = await hRes.json();
        const provStats = pRes.ok ? await pRes.json() : {};

        const upMin = Math.max(1, Math.round((health.uptimeSeconds || 0) / 60));
        const upLabel = upMin >= 60 ? `${Math.floor(upMin / 60)}h ${upMin % 60}m` : `${upMin}m`;
        summaryEl.innerHTML = `
            <span class="tag tag--green">● ${dict.statusOnline || 'Server Online'} (<span class="ltr-token">${upLabel}</span>)</span>
            <span class="tag ${health.redis ? 'tag--green' : 'tag--red'}">${health.redis ? (dict.statusRedisOk || 'Redis Connected') : (dict.statusRedisDown || 'Redis Offline')}</span>
            <span class="tag tag--white ltr-token">${dict.statusIds || 'IMDb · TMDB · TVDB · Kitsu'}</span>
        `;

        const names = Array.isArray(health.providers) ? health.providers : Object.keys(provStats);
        gridEl.innerHTML = names.map((name) => {
            const st = provStats[name] || {};
            const reqs = st.requests || 0;
            const errs = st.failedRequests || st.errors || 0;
            const ok = reqs === 0 || errs < reqs;
            return `<span class="tag ${ok ? 'tag--white' : 'tag--red'} ltr-token" style="font-size:12px;">${ok ? '✓' : '!'} ${name}${reqs > 0 ? ` (${reqs})` : ''}</span>`;
        }).join('');
    } catch (_) {
        summaryEl.innerHTML = `<span class="tag tag--red">${dict.statusOffline || 'Server Unreachable'}</span>`;
    }
}

function initServiceStatusCard() {
    const btn = document.getElementById('refreshStatusBtn');
    if (btn) btn.addEventListener('click', loadServiceStatus);
    loadServiceStatus();
}
