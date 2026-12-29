const { getAIResponse } = require('./gemini');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');

let broadcast = null;
try { broadcast = require('./broadcast'); } catch (e) { console.log('Broadcast load error:', e.message); }

// معرّفات وروابط المستشفى المعتمدة
const ADMIN_JID = '967771422070@s.whatsapp.net';
const OFFERS_IMAGE_URL = 'https://alanharhospital.com/mener.png';

// خرائط تخزين الجلسات التفاعلية
const waitingForTestMap = new Map();
const bookingStateMap = new Map();

// تطبيع النصوص العربية والأرقام الشرقية
function normalizeArabic(text) {
    const easternDigits = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
    let res = text || '';
    for (let i = 0; i < 10; i++) {
        res = res.split(easternDigits[i]).join(i.toString());
    }
    return res
        .replace(/[\u0622\u0623\u0625\u0671]/g, '\u0627')
        .replace(/\u0649/g, '\u064A')
        .replace(/\u0629/g, '\u0647')
        .replace(/[\u064B-\u0652\u0640]/g, '')
        .trim()
        .toLowerCase();
}

function cleanCopiedPrefix(rawText) {
    return (rawText || '')
        .replace(/^\[?[^:\n]{1,50}:\s*/g, '')
        .replace(/^\]+\s*/g, '')
        .trim();
}

function stripArabicArticle(word) {
    return word.replace(/^(وال|بال|لل|فال|كال|ال)(?=.{2,})/, '');
}

function toCanonicalWordsString(text) {
    let norm = normalizeArabic(text);
    norm = norm.replace(/\b(ورحمه|رحمه|وبركاته|بركاته)\b/g, ' ');
    const cleaned = norm.replace(/[^\u0600-\u06FFa-z0-9/.-]+/g, ' ').trim();
    if (!cleaned) return '';
    const words = cleaned.split(/\s+/).map(stripArabicArticle);
    return ' ' + words.join(' ') + ' ';
}

function matchKeyword(userCanonical, rawKeyword) {
    const kwCanonical = toCanonicalWordsString(rawKeyword);
    if (!kwCanonical.trim()) return false;
    return userCanonical.includes(kwCanonical);
}

// فحص التحايا
const GREETING_WORDS = [
    'السلام', 'سلام', 'عليكم', 'وعليكم', 'ورحمه', 'رحمه', 'الله', 'وبركاته', 'بركاته',
    'صباح', 'صباحك', 'صباحكم', 'صباحو', 'مساء', 'مسائك', 'مساءك', 'مسائكم', 'مساءو',
    'الخير', 'خير', 'النور', 'نور', 'الورد', 'ورد', 'والسرور', 'والعافيه', 'اهلا', 'وسهلا',
    'مرحبا', 'مراحب', 'هلا', 'ياهلا', 'حياك', 'حياكم', 'بكم', 'بك', 'كيف', 'الحال', 'حالك',
    'حالكم', 'اخبارك', 'اخباركم', 'لو', 'سمحت', 'سمحتم', 'يا', 'اخي', 'غالي', 'دكتور'
];

function isPureGreeting(rawText) {
    const norm = normalizeArabic(rawText).replace(/[^\u0600-\u06FFa-z0-9]+/g, ' ').trim();
    if (!norm) return false;
    const words = norm.split(/\s+/);
    return words.every(w => GREETING_WORDS.includes(w));
}

function stripGreetings(text) {
    return (text || '')
        .replace(/^(السلام عليكم ورحمه الله وبركاته|السلام عليكم ورحمة الله وبركاته|وعليكم السلام ورحمه الله وبركاته|وعليكم السلام ورحمة الله وبركاته|السلام عليكم|سلام عليكم|وعليكم السلام|سلام|صباح الخير|صباح النور|صباح الورد|مساء الخير|مساء النور|مساء الورد|مرحبا|اهلا وسهلا|اهلا بك|اهلا|هلا|حياكم الله|حياك الله|كيف الحال|كيفك|لو سمحت|لو سمحتم|يا دكتور|اخي الكريم|اخي)[\s،,.-]*/gi, '')
        .trim();
}

function extractAskedItem(rawText, defaultLabel = '') {
    let cleaned = cleanCopiedPrefix(rawText);
    cleaned = stripGreetings(cleaned);
    cleaned = cleaned
        .replace(/^(هل يوجد لديكم|هل يتوفر لديكم|هل متوفر عندكم|هل يوجد عندكم|هل لديكم|هل عندكم|هل عندك|هل يوجد|هل يتوفر|هل متوفر|هل فيه|هل في|في عندكم|في عندك|فيه عندكم|فيه عندك|موجود عندكم|موجود عندك|متوفر عندكم|يتوفر لديكم|يوجد لديكم|عندكم|لديكم|تعملون|تعملو|تسوون|تسوو|تجرون|احصل عندكم|اريد|ابغي|ابغى|اشتي|ممكن)[\s،,.-]*/i, '')
        .replace(/[؟?!.]+$/g, '')
        .trim();
    if (!cleaned) cleaned = cleanCopiedPrefix(rawText).replace(/[؟?!.]+$/g, '').trim();
    if (defaultLabel && !normalizeArabic(cleaned).includes(normalizeArabic(defaultLabel))) {
        return `${defaultLabel} (${cleaned})`;
    }
    return cleaned;
}

// نصوص القوائم
const menuOptionsOnly = "يمكنك استعراض خدماتنا بكتابة *رقم القسم* من القائمة التالية:\n\n" +
"1️⃣ - *العيادات الطبية المتخصصة*\n" +
"2️⃣ - *الوحدات الحرجة والطوارئ (24/7)*\n" +
"3️⃣ - *الفحوصات المخبرية والأشعة (والكشافة)*\n" +
"4️⃣ - *الأطباء والاستشاريين*\n" +
"5️⃣ - *الأقسام والوحدات الجراحية والرقود*\n" +
"6️⃣ - *العروض والخصومات الحصرية*\n" +
"7️⃣ - *أوقات الدوام والصيدلية*\n" +
"8️⃣ - *العنوان وأرقام التواصل*\n" +
"9️⃣ - *حجز موعد جديد / طلب تسعيرة*\n\n" +
"🌐 *موقعنا الإلكتروني:* https://alanharhospital.com/\n" +
"📘 *صفحتنا على فيسبوك:* https://www.facebook.com/profile.php?id=61565589033008";

const mainMenuText = "أهلاً وسهلاً بك في *مستشفى الأنهار التخصصي* بالحديدة 🏥\n*صحتكم مسؤوليتنا ❤️*\n\n" + menuOptionsOnly;

const clinicsText = "🏥 *العيادات الطبية المتخصصة بمستشفى الأنهار:*\n\n" +
"🧸 *عيادة طب الأطفال وحديثي الولادة:* نمو الطفل، الحواضن، والرعاية التخصصية الشاملة (د. فؤاد طاهر مشهور).\n" +
"🧠 *عيادة جراحة المخ والأعصاب والعمود الفقري:* آلام الظهر والانزلاق الغضروفي، والجلطات (د. جمال العنسي).\n" +
"🦴 *عيادة جراحة العظام والمفاصل:* معالجة الكسور المعقدة، تبديل المفاصل، وعلاج الخشونة (د. لبيب المقطري).\n" +
"🩺 *عيادة الباطنية والحميات:* السكري، الضغط، الكبد، الجهاز الهضمي، وحميات الضنك والملاريا (د. هيثم الشريف).\n" +
"🫘 *عيادة واستشارات أمراض الكلى:* الفشل الكلوي والمتابعة التخصصية (د. ماهر معجم - استدعاء 24/7).\n" +
"😁 *عيادة جراحة الوجه والفكين والأسنان:* علاج كسور وتشوهات الفكين، زراعة وتركيبات الأسنان (د. محمد الخولاني ود. هنادي الخزرجي).\n" +
"✂️ *عيادة الجراحة العامة والأوعية الدموية:* باقة الجراحة بـ 130 ألف ريال (د. منير الوصابي).\n" +
"🤰 *عيادة النساء والولادة:* متابعة الحمل بالسونار، الولادة القيصرية والطبيعية بعرض خصم 40% (د. رشا فارع).\n" +
"✨ *عيادة الأمراض الجلدية والتناسلية:* بالتعاقد مع استشاريين وأخصائيين تحت الاستدعاء على مدار 24 ساعة.\n\n" +
"🤝 *باقي العيادات:* فريق استشاري متكامل متواجد تحت الاستدعاء 24 ساعة.\n💡 لحجز موعد، أرسل الرقم *9* أو اكتب كلمة *حجز*.";

const criticalUnitsText = "🚑 *الوحدات الحرجة والطوارئ (تعمل على مدار 24 ساعة):*\n\n" +
"🚨 *الطوارئ العامة والتوليدية والإسعاف الفوري (24/7)*\n" +
"🛏️ *وحدة العناية المركزة (ICU)*\n" +
"🧸 *وحدة العناية المركزة أطفال (PICU)*\n" +
"🛡️ *وحدة العناية التنفسية وعناية العزل*\n" +
"🍼 *وحدة حديثي الولادة ورعاية الخدج (NICU)*\n\n" +
"📞 *للتواصل الإسعافي السريع:*\nالمشرف المباشر: 771422070\nاستعلامات الطوارئ: 735539107 | 03235270";

const radiologyAndLabText = "🩻 *مركز الأشعة التشخيصية والمختبر المركزي (24/7):*\n\n" +
"1️⃣ *الأشعة التشخيصية (24 ساعة):*\n" +
"- *أشعة مقطعية (CT Scan)* لكافة أجزاء الجسم.\n" +
"- *الأشعة السينية الرقمية (الكشافة - DR / X-Ray)* للكسور والعظام.\n" +
"- *الموجات فوق الصوتية (السونار) والدوبلر الملون.*\n" +
"- *تخطيط القلب (ECG) وإيكو القلب (ECHO).*\n\n" +
"2️⃣ *المختبر الطبي المركزي وبنك الدم (24/7):*\n" +
"- إجراء كافة الفحوصات الدموية، الهرمونات، المناعة، السائل المنوي، دلالات الأورام، والـ PCR.\n\n" +
"💡 لمعرفة توفر أي فحص أو تسعيرته، تفضل بكتابة اسمه مباشرة!";

const doctorsDB = [
    {
        role: "الاستشاري",
        nameKeywords: ['خولاني', 'محمد الخولاني'],
        specKeywords: ['فكين', 'وجه وفكين', 'كسور الوجه', 'اورام الفم', 'ذقن', 'شفه ارنبيه'],
        info: "👨‍⚕️ *د. محمد الخولاني*\n*استشاري جراحة الفم والوجه والفكين*\n- متخصص في جراحات كسور الوجه والفكين، الأورام والأكياس، الشفة الأرنبية، والترميم والتجميل."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['جمال العنسي', 'عنسي', 'العنيسي', 'دكتور جمال'],
        specKeywords: ['مخ واعصاب', 'جراحه مخ', 'عمود فقري', 'انزلاق غضروفي'],
        info: "👨‍⚕️ *د. جمال العنسي*\n*استشاري جراحة المخ والأعصاب والعمود الفقري*\n- متخصص في عمليات الانزلاق الغضروفي، أورام الدماغ، تثبيت الفقرات، والجلطات الدماغية."
    },
    {
        role: "كبير الاستشاريين",
        nameKeywords: ['لبيب', 'مقطري'],
        specKeywords: ['عظام', 'مفاصل', 'تبديل مفصل', 'خشونه الركبه', 'تثبيت كسر'],
        info: "👨‍⚕️ *د. لبيب المقطري*\n*كبير استشاريي جراحة العظام والمفاصل*\n- معالجة الكسور المعقدة، تبديل المفاصل الصناعية، وعلاج الخشونة المتقدمة."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['فؤاد', 'مشهور'],
        specKeywords: ['اطفال', 'حديثي الولاده', 'تغذيه الاطفال', 'خدج', 'حواضن'],
        info: "👨‍⚕️ *د. فؤاد طاهر مشهور*\n*استشاري طب الأطفال وحديثي الولادة*\n- دبلوم تغذية الأطفال من جامعة بوسطن الأمريكية ومدرب بورد الأطفال."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['منير', 'وصابي'],
        specKeywords: ['جراحه عامه', 'اوعيه دمويه', 'دوالي', 'قدم سكريه', 'بواسير', 'فتق', 'زائده', 'شرخ'],
        info: "👨‍⚕️ *د. منير الوصابي*\n*استشاري الجراحة العامة والأوعية الدموية*\n- باقة العمليات الشائعة (130 ألف ريال)، جراحات المرارة، الدوالي، والقدم السكرية."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['ماهر', 'معجم'],
        specKeywords: ['فشل كلوي', 'مرضي الكلي', 'غسيل كلوي', 'امراض الكلي', 'دكتور كلي', 'طبيب كلي', 'عياده الكلي', 'كلي'],
        isInpatientOnly: true,
        info: "👨‍⚕️ *د. ماهر معجم*\n*استشاري أمراض الباطنية والكلى*\n- متخصص في متابعة وعلاج أمراض الكلى والفشل الكلوي، ومتابعة الحالات المرقدة وتحت الاستدعاء 24 ساعة."
    },
    {
        role: "الأخصائي",
        nameKeywords: ['هيثم', 'شريف'],
        specKeywords: ['باطنيه', 'حميات', 'مرض السكري', 'ضغط الدم', 'قرحه المعده', 'قولون', 'امراض الكبد', 'ملاريا', 'ضنك'],
        info: "👨‍⚕️ *د. هيثم الشريف*\n*أخصائي الأمراض الباطنية والحميات*\n- متخصص في متابعة السكري، الضغط، الكبد، الجهاز الهضمي، وحميات الضنك والملاريا."
    },
    {
        role: "الأخصائية",
        nameKeywords: ['رشا', 'رشاء', 'فارع'],
        specKeywords: ['عياده النساء', 'دكتوره نساء', 'طبيبه نساء', 'متابعه الحمل', 'تاخر انجاب'],
        info: "👩‍⚕️ *د. رشا فارع*\n*أخصائية أمراض النساء والولادة*\n- متابعة الحمل، علاج تأخر الإنجاب، وعمليات الولادة الطبيعية والقيصرية بخصم 40%."
    },
    {
        role: "الأخصائية",
        nameKeywords: ['هنادي', 'خزرجي'],
        specKeywords: ['دكتوره اسنان', 'طبيبه اسنان', 'عياده الاسنان', 'تقويم اسنان', 'تركيبات اسنان'],
        info: "👩‍⚕️ *د. هنادي الخزرجي*\n*أخصائية طب وجراحة الأسنان*\n- علاج العصب، الحشوات التجميلية، التركيبات الثابتة (عرض خصم 30% على الخدمات و50% على الكشف)."
    },
    {
        role: "العيادة التخصصية",
        nameKeywords: ['جلديه', 'تناسليه'],
        specKeywords: ['عياده الجلديه', 'امراض جلديه', 'دكتور جلديه', 'طبيب جلديه'],
        info: "✨ *عيادة الأمراض الجلدية والتناسلية*\n- علاج الأمراض الجلدية والتناسلية والحساسية مع نخبة من الاستشاريين المعتمدين تحت الاستدعاء 24 ساعة."
    }
];

const allDoctorsText = "👨‍⚕️ *نخبة الأطباء والاستشاريين بمستشفى الأنهار التخصصي:*\n\n" +
    doctorsDB.map(d => d.info).join("\n\n-------------------\n\n") +
    "\n\n🤝 *باقي التخصصات الطبية متوفرة بتعاقدات رسمية تحت الاستدعاء 24 ساعة.*\n🕒 *العيادات:* صباحاً (8 ص - 1 ظ) ومساءً (4 ع - 8 م).\n💡 للحجز اكتب كلمة *حجز*.";

const surgeriesAndDepartmentsText = "🏥 *الأقسام الجراحية والرقود في مستشفى الأنهار:*\n\n" +
"1️⃣ *العمليات الجراحية:* جراحة المخ والأعصاب، العظام، الجراحة العامة، الأوعية الدموية، الوجه والفكين، والنساء والولادة.\n" +
"2️⃣ *أجنحة الرقود:* رقود عام، رقود خاص، وأجنحة VIP مجهزة بالكامل.\n" +
"3️⃣ *الوحدات الحرجة 24/7:* عنايات الكبار، الأطفال، وحديثي الولادة.";

const offersText = "🎉 *العروض الحصرية بمستشفى الأنهار التخصصي:*\n\n" +
"👩‍⚕️ *عروض النساء والولادة (د. رشا فارع):*\n" +
"✅ المعاينة والاستشارة: مجاناً 100%\n" +
"✅ فحص السونار: خصم 50% | الفحوصات: خصم 30%\n" +
"✅ عمليات الولادة (طبيعية وقيصرية): خصم 40%\n\n" +
"-------------------\n\n" +
"✂️ *عروض الجراحة العامة (د. منير الوصابي):*\n" +
"✅ باقة الجراحة بـ (130,000 ريال فقط) وتشمل: (الزائدة | الفتق | البواسير | الشرخ) شاملة العملية والرقود والفحوصات.\n\n" +
"🦷 *عروض الأسنان (د. هنادي الخزرجي):*\n" +
"✅ خصم 50% على المعاينة و30% على كافة الخدمات.\n\n" +
"📞 لتأكيد الحجز، اكتب كلمة *حجز* أو الرقم *9*.";

const workingHoursText = "🕒 *مواعيد العمل بمستشفى الأنهار التخصصي:*\n\n" +
"☀️ *العيادات التخصصية:*\n- الفترة الصباحية: 8:00 صباحاً - 1:00 ظهراً.\n- الفترة المسائية: 4:00 عصراً - 8:00 مساءً.\n\n" +
"🚨 *أقسام تعمل 24 ساعة:* الطوارئ، العمليات، العنايات المركزة، المختبر وبنك الدم، الأشعة، والصيدلية.";

const contactAndLocationText = "📍 *العنوان وأرقام التواصل - مستشفى الأنهار التخصصي:*\n\n" +
"🏢 *العنوان:* الحديدة - شارع صنعاء - أمام كلية الشفاء.\n" +
"☎️ *الاستعلامات (24 ساعة):* 03235270 - 03235271 - 03235272\n" +
"🔬 *مباشر المختبر:* 03226277\n" +
"📱 *الموبايل والواتساب:* 783395352 - 735539107\n" +
"💬 *واتساب المشرف الإداري المباشر:* https://wa.me/967771422070";

const forwardToSupervisorKeywords = [
    'تفتيت', 'موجات صادمه', 'حصوات بالليزر', 'eswl', 'pcnl', 'منظار', 'مناظير', 'تنظير', 'ناظور'
];

const labDatabase = [
    {
        name: "فحوصات الهرمونات الشاملة (الغدة الدرقية، الخصوبة، هرمون الحليب، الحمل الرقمي، مخزون المبيض)",
        keys: ['هرمون', 'هرمونات', 'تحليل هرمونات', 'فحص غده', 'غده درقيه', 'tsh', 'fsh', 'lh', 'prolactin', 'amh', 'فحص حمل']
    },
    {
        name: "فحص الدم العام الشامل (CBC / Hb / Platelets / ESR)",
        keys: ['فحص دم', 'تحليل دم', 'دم عام', 'دم شامل', 'صوره دم', 'سي بي سي', 'cbc']
    },
    {
        name: "فحوصات السكري والتراكمي (FBS / RBS / HbA1C)",
        keys: ['فحص سكر', 'تحليل سكر', 'تراكمي', 'سكر تراكمي', 'hba1c']
    },
    {
        name: "وظائف الكلى والأملاح والنقرس (KFT / Creatinine / Urea / Uric Acid)",
        keys: ['وظائف الكلي', 'وظائف كلي', 'كرياتينين', 'يوريا', 'نقرس', 'kft']
    },
    {
        name: "وظائف وإنزيمات الكبد والصفراء (LFT / GOT / GPT / Bilirubin)",
        keys: ['وظائف الكبد', 'انزيمات الكبد', 'صفراء', 'بيليروبين', 'lft']
    },
    {
        name: "فحوصات السيولة والتجلط (PT / INR / D-Dimer)",
        keys: ['سيوله', 'فحص السيوله', 'دي دايمر', 'pt', 'inr', 'd-dimer']
    },
    {
        name: "فحوصات الحميات والفيروسات (الملاريا، الضنك، التيفود، جرثومة المعدة)",
        keys: ['ملاريا', 'ضنك', 'حمي الضنك', 'تيفود', 'جرثومه المعده', 'جرثومه']
    }
];

const radiologyKeywords = [
    'اشعه', 'كشافه', 'سونار', 'مقطعيه', 'دوبلر', 'اكس راي', 'تلفزيون', 'ct', 'x-ray', 'ultrasound'
];

const proceduresDatabase = [
    {
        category: "جراحة المخ والأعصاب والعمود الفقري",
        triggers: ['عمليه مخ', 'عمليه اعصاب', 'عمليه عمود فقري', 'تثبيت فقرات', 'نزيف الدماغ']
    },
    {
        category: "جراحة العظام والمفاصل",
        triggers: ['عمليه عظام', 'تثبيت كسر', 'تبديل مفصل', 'رباط صليبي']
    },
    {
        category: "الجراحة العامة والأوعية الدموية",
        triggers: ['عمليه جراحيه', 'مراره', 'كيس دهني']
    }
];

function searchMedicalCatalog(userCanonical, rawText) {
    for (const item of labDatabase) {
        if (item.keys.some(k => matchKeyword(userCanonical, k))) {
            const askedTest = extractAskedItem(rawText, 'فحص');
            return {
                found: true,
                reply: `نعم عزيزي المراجع، يتوفر لدينا *${askedTest}* بالمختبر المركزي وبنك الدم بمستشفى الأنهار (24/7) ✅:\n\n🔬 *الفحص:* ${item.name}\n\n💡 لمعرفة السعر اكتب *تسعيرة*، أو لحجز موعد اكتب *حجز*، أو اتصل بالمختبر: *03226277*.`
            };
        }
    }
    for (const proc of proceduresDatabase) {
        if (proc.triggers.some(t => matchKeyword(userCanonical, t))) {
            const askedProc = extractAskedItem(rawText);
            return {
                found: true,
                reply: `نعم عزيزي المراجع، يتوفر لدينا إجراء *${askedProc}* بمستشفى الأنهار التخصصي بأحدث غرف العمليات ✅:\n\n🏥 *الوحدة:* ${proc.category}\n\n💡 لمعرفة التسعيرة اكتب *تسعيرة*، أو لحجز موعد مباشر اكتب *حجز*.`
            };
        }
    }
    if (radiologyKeywords.some(k => matchKeyword(userCanonical, k))) {
        const askedRad = extractAskedItem(rawText);
        return {
            found: true,
            reply: `نعم عزيزي المراجع، يتوفر لدينا *${askedRad}* في مركز الأشعة التشخيصية بمستشفى الأنهار التخصصي (24/7) ✅\n\n💡 لمعرفة التسعيرة اكتب *تسعيرة*، أو لحجز موعدك اكتب *حجز*.`
        };
    }
    return { found: false };
}

async function sendOffers(sock, jid, customCaption = offersText) {
    try {
        await sock.sendMessage(jid, { image: { url: OFFERS_IMAGE_URL }, caption: customCaption });
    } catch (err) {
        await sock.sendMessage(jid, { text: customCaption });
    }
}

// الكلمات التي تدل على ألم أو شكوى مرضية (يجب أن تذهب للذكاء الاصطناعي بدلاً من الكتالوج الجاف)
const symptomKeywords = [
    'الم', 'وجع', 'تولمني', 'تؤلمني', 'يوجعني', 'اشعر', 'احس', 'اعاني', 'تعبان', 'مريض',
    'علاج', 'حراره', 'صداع', 'مغص', 'دوخه', 'استشاره', 'ينزل', 'ظهري', 'رجلي', 'بطني', 'اسناني'
];

async function processBotReply(sock, sender, originalRawText, pushName, patientPhone) {
    const rawText = cleanCopiedPrefix(originalRawText);
    const normText = normalizeArabic(rawText);

    // ==========================================
    // 1. معالجة الإلغاء والرجوع
    // ==========================================
    if (normText === '0' || normText === 'قائمه' || normText === 'القائمه' || normText === 'رجوع' || normText === 'الغاء' || normText === 'خروج') {
        waitingForTestMap.delete(sender);
        const wasBooking = bookingStateMap.has(sender);
        bookingStateMap.delete(sender);
        if (wasBooking) {
            await sock.sendMessage(sender, { text: "❌ تم إلغاء الحجز والعودة للقائمة الرئيسية.\n\n" + mainMenuText });
        } else {
            await sock.sendMessage(sender, { text: mainMenuText });
        }
        return;
    }

    // ==========================================
    // 2. معالجة طلب المشرف أو الإدارة المباشرة
    // ==========================================
    if (['مشرف', 'اداره', 'الاداره', 'خدمه عملاء', 'تحويل', 'موظف', 'مسؤول', 'كلم مشرف'].some(k => normText.includes(k))) {
        waitingForTestMap.delete(sender);
        bookingStateMap.delete(sender);
        const adminMsg = `تم تحويل طلبك مباشرة إلى المشرف الإداري لمستشفى الأنهار التخصصي للمتابعة معك شخصياً 🩺:\n\n` +
            `📱 *واتساب المشرف المباشر:* https://wa.me/967771422070\n` +
            `📞 *هاتف الإدارة والاستعلامات:* 03-235270 | 03-235271`;
        await sock.sendMessage(sender, { text: adminMsg });
        await sock.sendMessage(ADMIN_JID, {
            text: `🔔 *تنبيه من البوت:* المراجع (${pushName || 'غير مسجل'} - wa.me/${patientPhone}) يطلب التحدث مع الإدارة/المشرف مباشرة.`
        });
        return;
    }

    // ==========================================
    // 3. معالجة الطوارئ والحالات الإسعافية
    // ==========================================
    if (['طوارئ', 'اسعاف', 'حاله حرجه', 'حاله طارئه', 'حادث', 'نزيف'].some(k => normText.includes(k))) {
        waitingForTestMap.delete(sender);
        const emergencyMsg = `🚨 *قسم الطوارئ والعنايات المركزة بمستشفى الأنهار التخصصي مفتوح 24/7.*\n\n` +
            `يرجى التوجه فوراً للمستشفى، ولأي تنسيق إسعافي عاجل:\n` +
            `📞 *مسؤول الطوارئ والواتساب:* https://wa.me/967735539107 (735539107)\n` +
            `📱 *هاتف المشرف المباشر:* https://wa.me/967771422070 (771422070)\n` +
            `☎️ *هواتف الطوارئ الأرضية:* 03-235270 | 03-235271`;
        await sock.sendMessage(sender, { text: emergencyMsg });
        return;
    }

    // ==========================================
    // 4. نظام الحجز الذكي المفلتر الصارم
    // ==========================================
    if (bookingStateMap.has(sender)) {
        const bState = bookingStateMap.get(sender);

        // الخطوة 1: اسم المريض
        if (bState.step === 1) {
            if (rawText.trim().length < 3) {
                await sock.sendMessage(sender, { text: "⚠️ يرجى كتابة اسم المريض الثلاثي بشكل صحيح للمتابعة:\n*(أو أرسل 0 لإلغاء الحجز)*" });
                return;
            }
            bState.name = rawText.trim();
            bState.step = 2;
            await sock.sendMessage(sender, { text: "2️⃣ تفضل بكتابة *عمر المريض* (مثال: 25 سنة):" });
            return;
        }

        // الخطوة 2: عمر المريض
        if (bState.step === 2) {
            if (rawText.trim().length < 1 || normalizeArabic(rawText) === normalizeArabic(bState.name)) {
                await sock.sendMessage(sender, { text: "⚠️ يرجى كتابة عمر المريض بالسنوات للمتابعة (مثال: 30):" });
                return;
            }
            bState.age = rawText.trim();
            bState.step = 3;
            await sock.sendMessage(sender, { text: "3️⃣ ما هي *العيادة المطلوبة* (أو اسم الطبيب / الفحص)؟\n(مثال: عظام، أطفال، مخ وأعصاب، باطنية، جلدية، جراحة)" });
            return;
        }

        // الخطوة 3: العيادة أو الطبيب (فحص: يمنع كتابة اسم الشخص مكرراً أو نص تافه)
        if (bState.step === 3) {
            const inputClean = normalizeArabic(rawText);
            if (inputClean.length < 3 || inputClean === normalizeArabic(bState.name)) {
                await sock.sendMessage(sender, { text: "⚠️ يرجى كتابة التخصص أو العيادة المطلوبة بوضوح (مثل: عظام، أطفال، مخ وأعصاب، جلدية، أسنان):" });
                return; // حماية: يمنع العبور
            }
            bState.clinic = rawText.trim();
            bState.step = 4;
            await sock.sendMessage(sender, { text: "4️⃣ ما هي *الفترة المطلوبة* للزيارة؟\n(يرجى كتابة كلمة: *صباحية* أو *مسائية*)" });
            return;
        }

        // الخطوة 4: الفترة (حماية صارمة ضد الكلمات العشوائية مثل "صالح")
        if (bState.step === 4) {
            const shiftInput = normalizeArabic(rawText);
            if (!shiftInput.includes('صباح') && !shiftInput.includes('مساء')) {
                await sock.sendMessage(sender, { text: "⚠️ يرجى تحديد الفترة بدقة:\nاكتب كلمة *(صباحية)* للدوام من 8ص-1ظ، أو *(مسائية)* من 4ع-8م:" });
                return; // يمنع العبور للخطوة 5 نهائياً
            }
            bState.shift = shiftInput.includes('صباح') ? 'صباحية (8:00 ص - 1:00 ظ)' : 'مسائية (4:00 ع - 8:00 م)';
            bState.step = 5;
            await sock.sendMessage(sender, { text: "5️⃣ يرجى كتابة *رقم هاتف التواصل* المكون من 9 أرقام (مثال: 771234567):" });
            return;
        }

        // الخطوة 5: رقم الهاتف (حماية: يرفض الكلمات ويلزم بوجود أرقام حقيقية)
        if (bState.step === 5) {
            const digits = rawText.replace(/[^0-9]/g, '');
            if (digits.length < 7) {
                await sock.sendMessage(sender, { text: "⚠️ عذراً، لم تقم بإدخال رقم هاتف صحيح!\nيرجى كتابة رقم الهاتف للتواصل (أرقام فقط، مثال: 771234567):" });
                return; // يمنع العبور للخطوة 6 نهائياً
            }
            bState.phone = digits;
            bState.step = 6;
            await sock.sendMessage(sender, { text: "6️⃣ أخيراً، يرجى كتابة *عنوان وسكن المريض* (المديرية / الحي):" });
            return;
        }

        // الخطوة 6: العنوان والتأكيد النهائي
        if (bState.step === 6) {
            if (rawText.trim().length < 2) {
                await sock.sendMessage(sender, { text: "⚠️ يرجى كتابة الحي أو المنطقة لتأكيد الحجز:" });
                return;
            }
            bState.address = rawText.trim();
            bookingStateMap.delete(sender);

            await sock.sendMessage(sender, {
                text: `✅ *تم تسجيل طلب الحجز بنجاح بمستشفى الأنهار التخصصي!*\n\n📋 *بيانات الحجز المعتمدة:*\n- *الاسم:* ${bState.name}\n- *العمر:* ${bState.age}\n- *العيادة:* ${bState.clinic}\n- *الفترة:* ${bState.shift}\n- *رقم الهاتف:* ${bState.phone}\n- *العنوان:* ${bState.address}\n\n🩺 تم إشعار مشرف العيادات لتأكيد الموعد هاتفياً معك.\n📞 للتواصل المباشر: *771422070*\nنتمنى لكم دوام الصحة والعافية ❤️`
            });

            await sock.sendMessage(ADMIN_JID, {
                text: `📅 *طلب حجز موعد مؤكد عبر البوت*\n\n` +
                      `👤 *المريض:* ${bState.name}\n` +
                      `🎂 *العمر:* ${bState.age}\n` +
                      `🏥 *العيادة / التخصص:* ${bState.clinic}\n` +
                      `🕒 *الفترة:* ${bState.shift}\n` +
                      `📱 *رقم الهاتف:* ${bState.phone}\n` +
                      `📍 *السكن:* ${bState.address}\n` +
                      `-------------------\n` +
                      `💬 *حساب الواتساب:* ${pushName || 'مراجع'}\n` +
                      `🔗 *محادثة مباشرة:* wa.me/${patientPhone}`
            });
            return;
        }
    }

    // 5. اختيارات القائمة الرئيسية المباشرة
    if (normText === '1') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: clinicsText }); return; }
    if (normText === '2') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: criticalUnitsText }); return; }
    if (normText === '3') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: radiologyAndLabText }); return; }
    if (normText === '4') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: allDoctorsText }); return; }
    if (normText === '5') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: surgeriesAndDepartmentsText }); return; }
    if (normText === '6') { waitingForTestMap.delete(sender); await sendOffers(sock, sender); return; }
    if (normText === '7') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: workingHoursText }); return; }
    if (normText === '8') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: contactAndLocationText }); return; }

    // 6. التحايا الصافية
    if (isPureGreeting(rawText)) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: "أهلاً وسهلاً بك في *مستشفى الأنهار التخصصي* بالحديدة 🏥🌹\n*صحتكم مسؤوليتنا ❤️*\n\n" + menuOptionsOnly
        });
        return;
    }

    const textWithoutGreeting = stripGreetings(rawText) || rawText;
    const userCanonical = toCanonicalWordsString(textWithoutGreeting);
    const cleanNorm = normalizeArabic(textWithoutGreeting);

    // 7. الاعتذار الصريح عن الرنين والقسطرة (فقط عند السؤال المباشر عنهما)
    if (cleanNorm.includes('رنين') || matchKeyword(userCanonical, 'mri')) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: "نعتذر منك عزيزي المراجع، أشعة *الرنين المغناطيسي (MRI)* غير متوفرة حالياً بمستشفى الأنهار التخصصي.\n\n✅ ويتوفر لدينا بدلاً منها: الأشعة المقطعية المتقدمة (CT Scan)، الأشعة السينية الرقمية، والسونار على مدار 24 ساعة.\nنتمنى لكم الشفاء العاجل ❤️"
        });
        return;
    }
    if (matchKeyword(userCanonical, 'قسطره قلب') || matchKeyword(userCanonical, 'قسطره قلبيه')) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: "نعتذر منك عزيزي المراجع، خدمة *القسطرة القلبية* غير متوفرة حالياً بمستشفى الأنهار التخصصي.\n\n✅ ويتوفر لدينا إيكو القلب (ECHO)، تخطيط القلب (ECG)، عيادات الباطنية، وجراحة الأوعية الدموية.\nنتمنى لكم دوام العافية ❤️"
        });
        return;
    }

    // 8. بدء الحجز
    if (normText === '9' || ['حجز', 'احجز', 'موعد'].some(k => matchKeyword(userCanonical, k))) {
        waitingForTestMap.delete(sender);
        bookingStateMap.set(sender, { step: 1 });
        await sock.sendMessage(sender, {
            text: "أهلاً بك في خدمة *الحجز الإلكتروني بمستشفى الأنهار التخصصي* 🏥📋\n\n1️⃣ تفضل بكتابة *اسم المريض الثلاثي*:\n*(أو أرسل 0 في أي وقت لإلغاء الحجز)*"
        });
        return;
    }

    // 9. طلب تسعيرة
    if (['تفاصيل', 'سعر', 'اسعار', 'تسعيره', 'بكم', 'كم سعر', 'تكلفه'].some(k => matchKeyword(userCanonical, k))) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: "عزيزي المراجع، لمعرفة التسعيرة الدقيقة تم تحويل استفسارك لمشرف الحسابات وسيتواصل معك مباشرة 🩺\n\n📞 مباشر المشرف: *771422070* | *03235270*.\n💡 *(لحجز موعد مباشرة اكتب كلمة: حجز)*."
        });
        await sock.sendMessage(ADMIN_JID, {
            text: `🚨 *طلب تسعيرة جديد*\n\n👤 *المراجع:* ${pushName || 'غير مسجل'}\n📱 *الرقم:* wa.me/${patientPhone}\n💬 *الرسالة:* "${rawText}"`
        });
        return;
    }

    // 10. تفتيت الحصوات والمناظير
    if (forwardToSupervisorKeywords.some(k => matchKeyword(userCanonical, k))) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: `عزيزي المراجع، بخصوص استفسارك عن "${rawText}"، تم تحويل طلبك لمشرف العيادات للمتابعة والتأكيد 🩺\n\n📞 مباشر المشرف: *771422070*.`
        });
        await sock.sendMessage(ADMIN_JID, {
            text: `🏥 *استفسار مناظير/تفتيت*\n\n👤 *المراجع:* ${pushName || 'غير مسجل'}\n📱 *الرقم:* wa.me/${patientPhone}\n💬 *الطلب:* "${rawText}"`
        });
        return;
    }

    // =========================================================================
    // 11. الفحص الطبي الذكي للأعراض والشكاوى (توجيهها فوراً لـ Gemini للرد بالتعاطف)
    // =========================================================================
    const hasSymptomOrPain = symptomKeywords.some(w => cleanNorm.includes(w));

    // إذا كانت الرسالة لا تحتوي على ألم/شكوى، نفحص هل هي سؤال مباشر عن فحص أو طبيب
    if (!hasSymptomOrPain) {
        // فحص كتالوج التحاليل والعمليات
        const catalogMatch = searchMedicalCatalog(userCanonical, textWithoutGreeting);
        if (catalogMatch.found) {
            waitingForTestMap.delete(sender);
            await sock.sendMessage(sender, { text: catalogMatch.reply });
            return;
        }

        // فحص قاعدة بيانات الأطباء (سؤال مباشر: من دكتور الأسنان؟ عيادة العظام؟)
        const matchedDocs = doctorsDB.filter(doc => 
            doc.nameKeywords.some(kw => matchKeyword(userCanonical, kw)) ||
            doc.specKeywords.some(kw => matchKeyword(userCanonical, kw))
        );

        if (matchedDocs.length > 0) {
            waitingForTestMap.delete(sender);
            const doc = matchedDocs[0];
            const footer = doc.isInpatientOnly
                ? "\n\n🩺 متواجد لمتابعة رقود مرضى الكلى، وتحت الاستدعاء 24 ساعة للعيادة والحالات.\n📞 للحجز: *771422070*."
                : "\n\n🕒 *الدوام:* صباحاً (8 ص - 1 ظ) ومساءً (4 ع - 8 م) وتحت الاستدعاء.\n💡 لحجز موعد اكتب كلمة *حجز*.";
            await sock.sendMessage(sender, {
                text: `نعم عزيزي المراجع، يتوفر لدينا بمستشفى الأنهار التخصصي ✅:\n\n` +
                      matchedDocs.map(d => d.info).join("\n\n") + footer
            });
            return;
        }
    }

    // =========================================================================
    // 12. تشغيل الذكاء الاصطناعي (Gemini) للاستشارات، الشكاوى المرضية، والأسئلة العامة
    // =========================================================================
    try {
        const aiReply = await getAIResponse(sender, rawText);
        if (aiReply && aiReply.trim()) {
            await sock.sendMessage(sender, { text: aiReply });
            return;
        }
    } catch (err) {
        console.error('AI Response Error:', err.message);
    }

    // في حال عدم التعرف
    await sock.sendMessage(sender, { text: mainMenuText });
}

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info');
    const { version } = await fetchLatestBaileysVersion();
    const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        logger: pino({ level: 'silent' }),
        browser: ["Windows", "Chrome", "10.0"],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 60000,
        shouldIgnoreJid: jid => !jid || jid === 'status@broadcast' || jid.endsWith('@g.us') || jid.endsWith('@newsletter')
    });

    try { if (broadcast) broadcast.init(sock); } catch (e) {}

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
            console.log('\n🔗 رابط الباركود:\nhttps://api.qrserver.com/v1/create-qr-code/?size=350x350&margin=20&data=' + encodeURIComponent(qr));
        }
        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                console.log('🔄 تم تسجيل الخروج، جاري تنظيف الجلسة...');
                try { fs.rmSync('./auth_info', { recursive: true, force: true }); } catch (e) {}
                setTimeout(startBot, 3000);
            } else {
                setTimeout(startBot, 3000);
            }
        } else if (connection === 'open') {
            console.log('\n✅ تم تشغيل بوت مستشفى الأنهار بنجاح، والذكاء الاصطناعي جاهز 24/7!\n');
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const msg of messages) {
            if (!msg.message || msg.key.fromMe) continue;
            const sender = msg.key.remoteJid;
            if (!sender || sender === 'status@broadcast' || sender.endsWith('@g.us') || sender.endsWith('@newsletter')) continue;

            try { if (broadcast && await broadcast.handle(sock, msg)) continue; } catch (e) {}

            const messageContent = 
                msg.message?.ephemeralMessage?.message || 
                msg.message?.viewOnceMessage?.message || 
                msg.message?.documentWithCaptionMessage?.message || 
                msg.message;
            const rawText =
                messageContent?.conversation ||
                messageContent?.extendedTextMessage?.text ||
                messageContent?.imageMessage?.caption ||
                messageContent?.videoMessage?.caption ||
                '';
            if (!rawText.trim()) continue;

            const patientPhone = (msg.key.participant || msg.key.remoteJidAlt || sender).split('@')[0];
            console.log(`📩 رسالة جديدة من (${patientPhone}): ${rawText.trim()}`);
            try {
                await processBotReply(sock, sender, rawText.trim(), msg.pushName, patientPhone);
            } catch (err) {
                console.error('خطأ أثناء معالجة الرسالة:', err);
            }
        }
    });
}

process.on('uncaughtException', (err) => console.error('Uncaught Exception:', err));
process.on('unhandledRejection', (err) => console.error('Unhandled Rejection:', err));

startBot();

function autoCleanStorage() {
    try {
        if (fs.existsSync('./.npm')) fs.rmSync('./.npm', { recursive: true, force: true });
        if (fs.existsSync('./.cache')) fs.rmSync('./.cache', { recursive: true, force: true });
        waitingForTestMap.clear();
        bookingStateMap.clear();
    } catch (err) {}
}
setInterval(autoCleanStorage, 2 * 60 * 60 * 1000);
