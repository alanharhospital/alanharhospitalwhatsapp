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

// رقم واتساب المشرف بالصيغة الدولية (اليمن 967)
const ADMIN_JID = '967771422070@s.whatsapp.net';
const OFFERS_IMAGE_URL = 'https://alanharhospital.com/mener.png';

// تخزين حالات المحادثة التفاعلية (الفحوصات + نظام الحجز)
const waitingForTestMap = new Map();
const bookingStateMap = new Map();

// تطبيع النص العربي والأرقام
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

// تنظيف الرسائل المنسوخة من واتساب
function cleanCopiedPrefix(rawText) {
    return (rawText || '')
        .replace(/^\[?[^:\n]{1,50}:\s*/g, '')
        .replace(/^\]+\s*/g, '')
        .trim();
}

// إزالة أدوات التعريف وحروف الجر الزائدة للمقارنة الدقيقة
function stripArabicArticle(word) {
    return word.replace(/^(وال|بال|لل|فال|كال|ال)(?=.{2,})/, '');
}

// تحويل الجملة إلى كلمات قياسية مفصولة لمنع التداخل الخاطئ
function toCanonicalWordsString(text) {
    let norm = normalizeArabic(text);
    norm = norm.replace(/\b(ورحمه|رحمه|وبركاته|بركاته)\b/g, ' ');
    const cleaned = norm.replace(/[^\u0600-\u06FFa-z0-9/.-]+/g, ' ').trim();
    if (!cleaned) return '';
    const words = cleaned.split(/\s+/).map(stripArabicArticle);
    return ' ' + words.join(' ') + ' ';
}

// دالة مطابقة دقيقة للكلمات الكاملة
function matchKeyword(userCanonical, rawKeyword) {
    const kwCanonical = toCanonicalWordsString(rawKeyword);
    if (!kwCanonical.trim()) return false;
    return userCanonical.includes(kwCanonical);
}

// فحص التحايا الخالصة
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
    const nonGreeting = words.filter(w => !GREETING_WORDS.includes(w));
    return nonGreeting.length === 0;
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
"🧸 *عيادة طب الأطفال وحديثي الولادة:* نمو الطفل، الحواضن، والرعاية التخصصية الشاملة.\n" +
"🧠 *عيادة جراحة المخ والأعصاب والعمود الفقري:* آلام الظهر والانزلاق الغضروفي، والجلطات.\n" +
"🦴 *عيادة جراحة العظام والمفاصل:* معالجة الكسور المعقدة، تبديل المفاصل، وعلاج الخشونة.\n" +
"🩺 *عيادة الباطنية والكلى والحميات:* متابعة الأمراض المزمنة، السكري، الضغط، وأمراض الكلى مع د. ماهر معجم ود. هيثم الشريف.\n" +
"😁 *عيادة جراحة الوجه والفكين والأسنان:* علاج كسور وتشوهات الفكين، زراعة وتركيبات الأسنان (د. محمد الخولاني ود. هنادي الخزرجي).\n" +
"✂️ *عيادة الجراحة العامة والأوعية الدموية:* باقة الجراحة 130 ألف ريال (د. منير الوصابي).\n" +
"🤰 *عيادة النساء والولادة:* متابعة الحمل بالسونار، الولادة القيصرية والطبيعية بعرض 40% (د. رشا فارع).\n" +
"✨ *عيادة الأمراض الجلدية والتناسلية:* علاج أمراض الجلد، الحساسية، حب الشباب، التصبغات، والأمراض التناسلية.\n\n" +
"🤝 *باقي العيادات والتخصصات الطبية:* لدينا تعاقد رسمي مع نخبة من كبار الاستشاريين على مستوى المحافظة تحت الاستدعاء على مدار 24 ساعة.\n\n" +
"💡 لحجز موعد، أرسل الرقم *9* أو اكتب كلمة *حجز*.";

const criticalUnitsText = "🚑 *الوحدات الحرجة والطوارئ (تعمل على مدار 24 ساعة):*\n\n" +
"🚨 *الطوارئ العامة والتوليدية والإسعاف الفوري (24/7)*\n" +
"🛏️ *وحدة العناية المركزة (ICU)*\n" +
"🧸 *وحدة العناية المركزة أطفال (PICU)*\n" +
"🛡️ *وحدة العناية التنفسية وعناية العزل*\n" +
"🍼 *وحدة حديثي الولادة ورعاية الخدج (NICU)*";

const radiologyAndLabText = "🩻 *مركز الأشعة التشخيصية والمختبر المركزي (نعمل 24/7):*\n\n" +
"1️⃣ *الأشعة التشخيصية (24 ساعة):*\n" +
"- *أشعة مقطعية (CT Scan)* للدماغ، الصدر، البطن، الحوض، والعمود الفقري.\n" +
"- *الأشعة الرقمية السينية (الكشافة - DR / X-Ray)* لكافة العظام والكسور.\n" +
"- *الموجات فوق الصوتية (السونار) والدوبلر الملون.*\n" +
"- *وحدة إيكو القلب (ECHO) وتخطيط القلب (ECG).*\n\n" +
"2️⃣ *المختبر الطبي المركزي وبنك الدم (24/7):*\n" +
"- إجراء كافة الفحوصات الدموية، الهرمونات، المناعة، السائل المنوي، دلالات الأورام، والـ PCR.\n\n" +
"💡 يمكنك كتابة *اسم أي فحص أو أشعة* لمعرفة توفره فوراً!";

const doctorsDB = [
    {
        role: "الاستشاري",
        nameKeywords: ['خولاني', 'محمد الخولاني'],
        specKeywords: ['فكين', 'وجه وفكين', 'كسور الوجه', 'اورام الفم', 'ذقن', 'شفه ارنبيه'],
        info: "👨‍⚕️ *د. محمد الخولاني*\n*استشاري جراحة الفم والوجه والفكين*\n- متخصص في كسور الوجه والفكين، جراحات الأورام والأكياس، الشفة الأرنبية، وتجميل وترميم الوجه والفكين."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['جمال العنسي', 'عنسي', 'العنيسي', 'دكتور جمال', 'د جمال'],
        specKeywords: ['مخ', 'اعصاب', 'عمود فقري', 'غضروف', 'فقرات', 'الم الظهر', 'الم الرقبه', 'دماغ'],
        info: "👨‍⚕️ *د. جمال العنسي*\n*استشاري جراحة المخ والأعصاب والعمود الفقري*\n- متخصص في جراحات الانزلاق الغضروفي، أورام الدماغ، تثبيت الفقرات، وآلام الرقبة والظهر."
    },
    {
        role: "كبير الاستشاريين",
        nameKeywords: ['لبيب', 'مقطري'],
        specKeywords: ['عظام', 'مفاصل', 'كسر', 'كسور', 'خشونه', 'صفائح', 'مسامير', 'عظم الحوض'],
        info: "👨‍⚕️ *د. لبيب المقطري*\n*كبير استشاريي جراحة العظام والمفاصل*\n- متخصص في علاج الكسور المعقدة، تبديل المفاصل، علاج احتكاك وخشونة الركبة، وجراحة عظام الأطفال."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['فؤاد', 'مشهور'],
        specKeywords: ['اطفال', 'حديثي الولاده', 'تغذيه الاطفال', 'نمو الطفل', 'ربو الاطفال', 'صدر اطفال', 'حضانه', 'مبتسرين'],
        info: "👨‍⚕️ *د. فؤاد طاهر مشهور*\n*استشاري طب الأطفال وحديثي الولادة*\n- حاصل على شهادة تغذية الأطفال من جامعة بوسطن الأمريكية ومدرب بورد الأطفال."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['منير', 'وصابي'],
        specKeywords: ['جراحه عامه', 'اوعيه دمويه', 'دوالي', 'قدم سكريه', 'ناسور', 'غسيل كلوي', 'بواسير', 'فتق', 'زائده'],
        info: "👨‍⚕️ *د. منير الوصابي*\n*استشاري الجراحة العامة والأوعية الدموية*\n- متخصص في جراحات المرارة، باقة الجراحة بـ 130 ألف (الزائدة، الفتق، البواسير، الشرخ)، دوالي الساقين، والقدم السكرية."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['ماهر', 'معجم'],
        specKeywords: ['فشل كلوي', 'مرضي الكلي', 'باطنيه كلي', 'امراض الكلي', 'دكتور كلي', 'طبيب كلي', 'عياده الكلي', 'كلي'],
        isInpatientOnly: true,
        info: "👨‍⚕️ *د. ماهر معجم*\n*استشاري أمراض الباطنية والكلى*\n- للمتابعة اليومية لمرضى الرقود والفشل الكلوي، ومتواجد تحت الاستدعاء 24 ساعة للحالات الطارئة والعيادة."
    },
    {
        role: "الأخصائي",
        nameKeywords: ['هيثم', 'شريف'],
        specKeywords: ['باطنيه', 'حميات', 'مرض السكري', 'ضغط الدم', 'قرحه المعده', 'قولون', 'امراض الكبد', 'غدد صماء', 'ملاريا', 'ضنك'],
        info: "👨‍⚕️ *د. هيثم الشريف*\n*أخصائي الأمراض الباطنية والحميات*\n- متخصص في تشخيص ومتابعة الأمراض المزمنة، السكري، ضغط الدم، الجهاز الهضمي، الكبد، وحميات الضنك والملاريا."
    },
    {
        role: "الأخصائية",
        nameKeywords: ['رشا', 'رشاء', 'فارع'],
        specKeywords: ['عياده النساء', 'دكتوره نساء', 'طبيبه نساء', 'امراض النساء', 'متابعه الحمل', 'حوامل', 'تاخر انجاب', 'ولاده', 'قيصريه'],
        info: "👩‍⚕️ *د. رشا فارع*\n*أخصائية أمراض النساء والولادة*\n- متخصصة في متابعة الحمل بالدوبلر، علاج تأخر الإنجاب، والولادة الطبيعية والقيصرية مع عرض الخصم 40%."
    },
    {
        role: "الأخصائية",
        nameKeywords: ['هنادي', 'خزرجي'],
        specKeywords: ['اسنان', 'تقويم اسنان', 'هوليوود', 'فينير', 'سحب عصب', 'زيركون', 'تركيبات اسنان', 'ضرس'],
        info: "👩‍⚕️ *د. هنادي الخزرجي*\n*أخصائية طب وجراحة الأسنان*\n- متخصصة في تقويم الأسنان، الحشوات التجميلية، علاج العصب، التركيبات الثابتة (خصم 30% على الخدمات)."
    },
    {
        role: "العيادة التخصصية",
        nameKeywords: ['جلديه', 'جلدية', 'تناسليه', 'تناسلية'],
        specKeywords: ['جلديه', 'تناسليه', 'امراض جلديه', 'حساسيه الجلد', 'اكزيما', 'بهاق', 'صدفيه', 'حب شباب', 'تساقط شعر'],
        info: "✨ *عيادة الأمراض الجلدية والتناسلية*\n- متخصصة في علاج الأمراض الجلدية الحادة والمزمنة، الحساسية، الإكزيما، حب الشباب، تساقط الشعر، والمشاكل التناسلية والتجميل العلاجي."
    }
];

const allDoctorsText = "👨‍⚕️ *نخبة الاستشاريين والأخصائيين بمستشفى الأنهار التخصصي:*\n\n" +
    doctorsDB.map(d => d.info).join("\n\n-------------------\n\n") +
    "\n\n🤝 *علماً بأن باقي التخصصات الطبية متوفرة بتعاقدات رسمية مع كبار الاستشاريين تحت الاستدعاء 24 ساعة.*\n🕒 *دوام العيادات:* صباحاً (8 ص - 1 ظ) ومساءً (4 ع - 8 م).\n💡 لحجز موعد اكتب كلمة *حجز*.";

const surgeriesAndDepartmentsText = "🏥 *الأقسام والوحدات في مستشفى الأنهار التخصصي:*\n\n" +
"1️⃣ *الوحدات الجراحية:*\n" +
"جراحة المخ والأعصاب، جراحة العظام والمفاصل، الجراحة العامة، جراحة الأوعية الدموية، جراحة الوجه والفكين، الجراحة النسائية والولادة، وجراحة الأطفال والتجميل.\n\n" +
"2️⃣ *الوحدات الحرجة:* العناية المركزة للكبار، عناية الأطفال، عناية حديثي الولادة والخدج، وعناية العزل.\n\n" +
"3️⃣ *أقسام الرقود:* رقود عام، رقود خاص، وجناح VIP مجهز بكافة سبل الراحة.";

const offersText = "🎉 *العروض الحصرية في مستشفى الأنهار التخصصي:*\n\n" +
"👩‍⚕️ *عروض النساء والولادة (د. رشا فارع):*\n" +
"✅ المعاينة والاستشارة: مجاناً 100%\n" +
"✅ فحص السونار: خصم 50% | الفحوصات: خصم 30%\n" +
"✅ عمليات الولادة (الطبيعية والقيصرية): خصم 40%\n\n" +
"-------------------\n\n" +
"✂️ *عروض الجراحة العامة (د. منير الوصابي):*\n" +
"✅ باقة العمليات الجراحية بـ (130,000 ريال فقط!) وتشمل:\n" +
"(الزائدة | الفتق | البواسير | الشق الشرجي) شاملة العملية والرقود والفحوصات.\n\n" +
"📞 لتأكيد الحجز، اكتب كلمة *حجز* أو الرقم *9*.";

const workingHoursText = "🕒 *مواعيد العمل في مستشفى الأنهار التخصصي:*\n\n" +
"☀️ *العيادات التخصصية:*\n" +
"- الصباحية: من *8:00 صباحاً* إلى *1:00 ظهراً*.\n" +
"- المسائية: من *4:00 عصراً* إلى *8:00 مساءً*.\n\n" +
"🚨 *خدمات تعمل على مدار 24 ساعة:* الطوارئ والإسعاف، العمليات، العنايات المركزة، المختبر وبنك الدم، الأشعة، والصيدلية.";

const contactAndLocationText = "📍 *العنوان وأرقام التواصل - مستشفى الأنهار التخصصي:*\n\n" +
"🏢 *العنوان:* الحديدة - شارع صنعاء - أمام كلية الشفاء.\n" +
"☎️ *الاستعلامات (24 ساعة):* 03235270 - 03235271 - 03235272\n" +
"🔬 *مباشر المختبر:* 03226277\n" +
"📱 *الموبايل والواتساب:* 783395352 - 735539107\n" +
"💬 *واتساب المشرف:* 771422070";

const forwardToSupervisorKeywords = [
    'تفتيت', 'موجات صادمه', 'حصوات بالليزر', 'eswl', 'pcnl', 'منظار', 'مناظير', 'تنظير', 'ناظور'
];

const labDatabase = [
    {
        name: "فحوصات الهرمونات الشاملة (الغدة الدرقية، الخصوبة، هرمون الحليب، الحمل الرقمي، مخزون المبيض AMH)",
        keys: ['هرمون', 'هرمونات', 'تحليل هرمونات', 'فحص غده', 'غده درقيه', 'tsh', 'fsh', 'lh', 'prolactin', 'amh', 'فحص حمل']
    },
    {
        name: "فحص الدم العام الشامل (CBC / Hb / Platelets / ESR)",
        keys: ['فحص دم', 'تحليل دم', 'دم عام', 'دم شامل', 'صوره دم', 'سي بي سي', 'cbc']
    },
    {
        name: "فحوصات السكري والدم التراكمي (FBS / RBS / HbA1C)",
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
        name: "فحوصات الفيروسات والحميات (الملاريا، الضنك، التيفود، جرثومة المعدة، التهاب الكبد B و C)",
        keys: ['ملاريا', 'ضنك', 'حمي الضنك', 'تيفود', 'جرثومه المعده', 'جرثومه', 'التهاب الكبد', 'فيروسات']
    }
];

const radiologyKeywords = [
    'اشعه', 'كشافه', 'سونار', 'مقطعيه', 'دوبلر', 'بانوراما', 'اكس راي', 'تلفزيون', 'ct', 'x-ray', 'ultrasound'
];

const proceduresDatabase = [
    {
        category: "جراحة المخ والأعصاب والعمود الفقري",
        triggers: ['عمليه مخ', 'عمليه اعصاب', 'عمليه عمود فقري', 'انزلاق غضروفي', 'غضروف', 'تثبيت فقرات', 'نزيف الدماغ', 'ورم الدماغ']
    },
    {
        category: "جراحة العظام والمفاصل",
        triggers: ['عمليه عظام', 'تثبيت كسر', 'تبديل مفصل', 'تغيير مفصل', 'رباط صليبي', 'صفائح', 'مسامير', 'خشونه الركبه']
    },
    {
        category: "الجراحة العامة والأوعية الدموية",
        triggers: ['عمليه جراحيه', 'مراره', 'زائده', 'فتق', 'بواسير', 'ناسور', 'دوالي الساقين', 'كيس دهني']
    },
    {
        category: "جراحة الوجه والفكين والأسنان",
        triggers: ['كسر الفك', 'شفه ارنبيه', 'زراعه اسنان', 'تقويم اسنان', 'سحب عصب', 'خلع ضرس']
    }
];

function searchMedicalCatalog(userCanonical, rawText) {
    for (const item of labDatabase) {
        if (item.keys.some(k => matchKeyword(userCanonical, k))) {
            const askedTest = extractAskedItem(rawText, 'فحص');
            return {
                found: true,
                reply: `نعم عزيزي المراجع، يتوفر لدينا *${askedTest}* في المختبر الطبي المركزي وبنك الدم بمستشفى الأنهار التخصصي (24/7) ✅:\n\n🔬 *الفحص المتوفر:* ${item.name}\n\n💡 لمعرفة السعر اكتب *تسعيرة*، أو لحجز موعد اكتب *حجز*، أو تواصل مع المختبر: *03226277*.`
            };
        }
    }
    for (const proc of proceduresDatabase) {
        if (proc.triggers.some(t => matchKeyword(userCanonical, t))) {
            const askedProc = extractAskedItem(rawText);
            return {
                found: true,
                reply: `نعم عزيزي المراجع، يتوفر لدينا إجراء *${askedProc}* في مستشفى الأنهار التخصصي بأحدث غرف العمليات والتجهيزات الطبية ✅:\n\n🏥 *الوحدة المختصة:* ${proc.category}\n\n💡 لمعرفة التسعيرة اكتب *تسعيرة*، أو لحجز موعد مباشر اكتب *حجز*.`
            };
        }
    }
    if (radiologyKeywords.some(k => matchKeyword(userCanonical, k))) {
        const askedRad = extractAskedItem(rawText);
        return {
            found: true,
            reply: `نعم عزيزي المراجع، يتوفر لدينا *${askedRad}* في مركز الأشعة التشخيصية بمستشفى الأنهار التخصصي على مدار 24 ساعة ✅\n\n💡 لمعرفة التسعيرة اكتب *تسعيرة*، أو لحجز موعدك اكتب *حجز*.`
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

async function processBotReply(sock, sender, originalRawText, pushName, patientPhone) {
    const rawText = cleanCopiedPrefix(originalRawText);
    const normText = normalizeArabic(rawText);

    // ==========================================
    // معالجة إلغاء الحجز أو العودة للقائمة
    // ==========================================
    if (normText === '0' || normText === 'قائمه' || normText === 'القائمه' || normText === 'رجوع' || normText === 'الغاء' || normText === 'خروج') {
        waitingForTestMap.delete(sender);
        const wasBooking = bookingStateMap.has(sender);
        bookingStateMap.delete(sender);
        if (wasBooking) {
            await sock.sendMessage(sender, { text: "❌ تم إلغاء عملية الحجز بنجاح والعودة للقائمة الرئيسية.\n\n" + mainMenuText });
        } else {
            await sock.sendMessage(sender, { text: mainMenuText });
        }
        return;
    }

    // ==========================================
    // 2. نظام الحجز التفاعلي المحمي من الأخطاء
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
            await sock.sendMessage(sender, { text: "2️⃣ تفضل بكتابة *عمر المريض* (بالسنوات):" });
            return;
        }

        // الخطوة 2: عمر المريض
        if (bState.step === 2) {
            bState.age = rawText.trim();
            bState.step = 3;
            await sock.sendMessage(sender, { text: "3️⃣ ما هي *العيادة المطلوبة* (أو اسم الطبيب / الفحص)؟" });
            return;
        }

        // الخطوة 3: العيادة أو الخدمة
        if (bState.step === 3) {
            bState.clinic = rawText.trim();
            bState.step = 4;
            await sock.sendMessage(sender, { text: "4️⃣ ما هي *الفترة المطلوبة* للزيارة؟\n(يرجى كتابة: *صباحية* أو *مسائية*)" });
            return;
        }

        // الخطوة 4: الفترة (حماية: يمنع الاستمرار إذا أدخل كلمة غير متوافقة)
        if (bState.step === 4) {
            const shiftText = normalizeArabic(rawText);
            if (!shiftText.includes('صباح') && !shiftText.includes('مساء')) {
                await sock.sendMessage(sender, { text: "⚠️ يرجى تحديد الفترة بوضوح:\nاكتب كلمة *(صباحية)* للفترة من 8ص - 1ظ، أو *(مسائية)* من 4ع - 8م:" });
                return; // يمنع تقدم الحجز
            }
            bState.shift = shiftText.includes('صباح') ? 'صباحية (8:00 ص - 1:00 ظ)' : 'مسائية (4:00 ع - 8:00 م)';
            bState.step = 5;
            await sock.sendMessage(sender, { text: "5️⃣ يرجى كتابة *رقم الهاتف للتواصل* وتأكيد الموعد (أرقام فقط):" });
            return;
        }

        // الخطوة 5: رقم الهاتف (حماية: التحقق من وجود أرقام حقيقية)
        if (bState.step === 5) {
            const digitsOnly = rawText.replace(/[^0-9]/g, '');
            if (digitsOnly.length < 7) {
                await sock.sendMessage(sender, { text: "⚠️ عذراً، يجب إدخال رقم هاتف صحيح للتواصل والتأكيد (مثال: 771234567):\nيرجى إعادة كتابة الرقم:" });
                return; // يمنع تقدم الحجز
            }
            bState.phone = digitsOnly;
            bState.step = 6;
            await sock.sendMessage(sender, { text: "6️⃣ أخيراً، يرجى كتابة *عنوان المريض* (المديرية / الحي):" });
            return;
        }

        // الخطوة 6: العنوان وإتمام الحجز
        if (bState.step === 6) {
            bState.address = rawText.trim();
            bookingStateMap.delete(sender);

            await sock.sendMessage(sender, {
                text: `✅ *تم تسجيل طلب الحجز بنجاح في مستشفى الأنهار التخصصي!*\n\n📋 *بيانات الحجز المسجلة:*\n- *الاسم:* ${bState.name}\n- *العمر:* ${bState.age}\n- *العيادة/الخدمة:* ${bState.clinic}\n- *الفترة:* ${bState.shift}\n- *رقم الهاتف:* ${bState.phone}\n- *العنوان:* ${bState.address}\n\n🩺 تم تحويل بياناتك لمشرف الحجوزات لتأكيد الموعد هاتفياً.\n📞 للاستفسار المباشر: *771422070*\nنتمنى لكم دوام الصحة والعافية ❤️`
            });

            await sock.sendMessage(ADMIN_JID, {
                text: `📅 *طلب حجز موعد جديد*\n\n` +
                      `👤 *اسم المريض:* ${bState.name}\n` +
                      `🎂 *العمر:* ${bState.age}\n` +
                      `🏥 *العيادة / الخدمة:* ${bState.clinic}\n` +
                      `🕒 *الفترة:* ${bState.shift}\n` +
                      `📱 *رقم الهاتف المدخل:* ${bState.phone}\n` +
                      `📍 *العنوان:* ${bState.address}\n` +
                      `-------------------\n` +
                      `💬 *حساب الواتساب المرسل:* ${pushName || 'مراجع'}\n` +
                      `🔗 *للمراسلة المباشرة:* wa.me/${patientPhone}`
            });
            return;
        }
    }

    // 3. اختيارات القائمة الرئيسية
    if (normText === '1') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: clinicsText }); return; }
    if (normText === '2') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: criticalUnitsText }); return; }
    if (normText === '3') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: radiologyAndLabText }); return; }
    if (normText === '4') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: allDoctorsText }); return; }
    if (normText === '5') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: surgeriesAndDepartmentsText }); return; }
    if (normText === '6') { waitingForTestMap.delete(sender); await sendOffers(sock, sender); return; }
    if (normText === '7') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: workingHoursText }); return; }
    if (normText === '8') { waitingForTestMap.delete(sender); await sock.sendMessage(sender, { text: contactAndLocationText }); return; }

    // 4. التحايا الخالصة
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

    // 5. الاعتذار الصريح عن الرنين والقسطرة (فقط عند السؤال الصريح عنهما)
    if (cleanNorm.includes('رنين') || matchKeyword(userCanonical, 'mri')) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: "نعتذر منك عزيزي المراجع، أشعة *الرنين المغناطيسي (MRI)* غير متوفرة حالياً في مستشفى الأنهار التخصصي.\n\n✅ ولكن يتوفر لدينا مركز متكامل للأشعة يعمل *24 ساعة* ويشمل: الأشعة المقطعية المتطورة (CT Scan)، الأشعة السينية، والسونار والدوبلر.\n\nنتمنى لكم الشفاء العاجل ❤️"
        });
        return;
    }
    if (matchKeyword(userCanonical, 'قسطره قلب') || matchKeyword(userCanonical, 'قسطره قلبيه')) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: "نعتذر منك عزيزي المراجع، خدمة *القسطرة القلبية* غير متوفرة حالياً بمستشفى الأنهار التخصصي.\n\n✅ ويتوفر لدينا إيكو القلب (ECHO)، تخطيط القلب (ECG)، عيادة أمراض القلب والباطنية، وعمليات الأوعية الدموية.\n\nنتمنى لكم دوام الصحة والعافية ❤️"
        });
        return;
    }

    // 6. القيصرية والولادة
    if (['قيصريه', 'ولاده قيصريه', 'ولاده طبيعيه', 'ولاده'].some(k => matchKeyword(userCanonical, k) || cleanNorm.includes('قيصري'))) {
        waitingForTestMap.delete(sender);
        const askedBirth = extractAskedItem(textWithoutGreeting);
        await sock.sendMessage(sender, {
            text: `نعم عزيزي المراجع، تتوفر لدينا *${askedBirth}* بإشراف كادر نسائي متخصص (*د. رشا فارع*) مع عرض الخصم الحالي *40%* على عمليات الولادة القيصرية والطبيعية مع فحص سونار مجاني/مخفض ✅\n\n📞 لتأكيد الحجز، اكتب كلمة *حجز* أو الرقم *9*.`
        });
        return;
    }

    // 7. عروض الجراحة
    if (['فتق', 'فتاق', 'بواسير', 'زائده', 'مراره', 'شق شرجي', 'شرخ'].some(k => matchKeyword(userCanonical, k))) {
        waitingForTestMap.delete(sender);
        const askedSurg = extractAskedItem(textWithoutGreeting, 'عملية');
        await sendOffers(sock, sender, `نعم عزيزي المراجع، يتوفر لدينا إجراء *${askedSurg}* مع الاستشاري *د. منير الوصابي* ضمن باقة العمليات المخفضة (130,000 ريال فقط) شاملة العملية والرقود والفحوصات ✅\n\n📞 للحجز اكتب كلمة *حجز* أو تواصل مع المشرف: *771422070*.`);
        return;
    }

    // 8. بدء الحجز المباشر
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
            text: "عزيزي المراجع، لمعرفة التسعيرة الدقيقة تم تحويل طلبك لمشرف الاستعلامات وسيقوم بالرد عليك مباشرة 🩺\n\n📞 للتواصل المباشر: *771422070* أو *03235270*.\n💡 *(لحجز موعد مباشرة اكتب: حجز)*."
        });
        await sock.sendMessage(ADMIN_JID, {
            text: `🚨 *استفسار عن تسعيرة جديدة*\n\n👤 *المراجع:* ${pushName || 'غير مسجل'}\n📱 *الرقم:* wa.me/${patientPhone}\n💬 *الرسالة:* "${rawText}"`
        });
        return;
    }

    // 10. تفتيت الحصوات والمناظير
    if (forwardToSupervisorKeywords.some(k => matchKeyword(userCanonical, k))) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: `عزيزي المراجع، بخصوص استفسارك عن "${rawText}"، تم تحويل طلبك للمشرف المختص لموافاتك بالتفاصيل فوراً 🩺\n\n📞 مباشر المشرف: *771422070*.`
        });
        await sock.sendMessage(ADMIN_JID, {
            text: `🏥 *استفسار مناظير/تفتيت محول*\n\n👤 *المراجع:* ${pushName || 'غير مسجل'}\n📱 *الرقم:* wa.me/${patientPhone}\n💬 *الطلب:* "${rawText}"`
        });
        return;
    }

    // 11. البحث في الفحوصات والعمليات
    const catalogMatch = searchMedicalCatalog(userCanonical, textWithoutGreeting);
    if (catalogMatch.found) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, { text: catalogMatch.reply });
        return;
    }

    // 12. البحث عن طبيب أو تخصص
    const matchedDocs = doctorsDB.filter(doc => 
        doc.nameKeywords.some(kw => matchKeyword(userCanonical, kw)) ||
        doc.specKeywords.some(kw => matchKeyword(userCanonical, kw))
    );

    if (matchedDocs.length > 0) {
        waitingForTestMap.delete(sender);
        const doc = matchedDocs[0];
        const footer = doc.isInpatientOnly
            ? "\n\n🩺 متواجد للمتابعة اليومية لرقود مرضى الكلى، وتحت الاستدعاء 24 ساعة للحالات والعيادة.\n📞 للحجز والاستفسار: *771422070*."
            : "\n\n🕒 *دوام العيادات:* صباحاً (8 ص - 1 ظ) ومساءً (4 ع - 8 م) وتحت الاستدعاء.\n💡 لحجز موعد اكتب كلمة *حجز*.";
        await sock.sendMessage(sender, {
            text: `نعم عزيزي المراجع، يتوفر لدينا في *مستشفى الأنهار التخصصي* ✅:\n\n` +
                  matchedDocs.map(d => d.info).join("\n\n") + footer
        });
        return;
    }

    // =========================================================================
    // 13. الرد الطبي الذكي التلقائي عبر الذكاء الاصطناعي (Gemini)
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

    // في حال عدم التعرف والتعذر الاحتياطي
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
            console.log('\n✅ تم تشغيل بوت مستشفى الأنهار بنجاح والذكاء الاصطناعي جاهز 24/7!\n');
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
