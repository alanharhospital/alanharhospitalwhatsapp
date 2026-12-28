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

// تنظيف الرسائل المنسوخة من واتساب مثل: "[مازن مشتروات تابع علاء: فحص دم"
function cleanCopiedPrefix(rawText) {
    return (rawText || '')
        .replace(/^\[?[^:\n]{1,50}:\s*/g, '')
        .replace(/^\]+\s*/g, '')
        .trim();
}

// إزالة (ال، وال، بال، لل، فال، كال) من بداية الكلمة العربية للمقارنة الدقيقة بالكلمات الكاملة
function stripArabicArticle(word) {
    return word.replace(/^(وال|بال|لل|فال|كال|ال)(?=.{2,})/, '');
}

// تحويل الجملة إلى كلمات قياسية مفصولة لمنع التداخل الخاطئ بين الكلمات
function toCanonicalWordsString(text) {
    let norm = normalizeArabic(text);
    // حذف كلمات التحية الدينية حتى لا تتداخل كلمة "ورحمة" مع "رحم" أبداً
    norm = norm.replace(/\b(ورحمه|رحمه|وبركاته|بركاته)\b/g, ' ');
    const cleaned = norm.replace(/[^\u0600-\u06FFa-z0-9/.-]+/g, ' ').trim();
    if (!cleaned) return '';
    const words = cleaned.split(/\s+/).map(stripArabicArticle);
    return ' ' + words.join(' ') + ' ';
}

// دالة مطابقة ذكية ودقيقة للكلمات الكاملة
function matchKeyword(userCanonical, rawKeyword) {
    const kwCanonical = toCanonicalWordsString(rawKeyword);
    if (!kwCanonical.trim()) return false;
    return userCanonical.includes(kwCanonical);
}

// فحص ما إذا كانت الرسالة تحية فقط (مثل: السلام عليكم ورحمة الله وبركاته)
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

// إزالة عبارات التحية من بداية الرسالة إذا جاء بعدها سؤال مباشر
function stripGreetings(text) {
    return (text || '')
        .replace(/^(السلام عليكم ورحمه الله وبركاته|السلام عليكم ورحمة الله وبركاته|وعليكم السلام ورحمه الله وبركاته|وعليكم السلام ورحمة الله وبركاته|السلام عليكم|سلام عليكم|وعليكم السلام|سلام|صباح الخير|صباح النور|صباح الورد|مساء الخير|مساء النور|مساء الورد|مرحبا|اهلا وسهلا|اهلا بك|اهلا|هلا|حياكم الله|حياك الله|كيف الحال|كيفك|لو سمحت|لو سمحتم|يا دكتور|اخي الكريم|اخي)[\s،,.-]*/gi, '')
        .trim();
}

// دالة ذكية لاستخلاص اسم الفحص أو العملية من سؤال المراجع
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
"🌐 *يمكنك زيارة موقعنا على الإنترنت للاطلاع على جديدنا:*\n" +
"https://alanharhospital.com/\n\n" +
"📘 *أو زيارة صفحتنا على الفيس بوك:*\n" +
"https://www.facebook.com/profile.php?id=61565589033008";

const mainMenuText = "أهلاً وسهلاً بك في *مستشفى الأنهار التخصصي* بالحديدة 🏥\n*صحتكم مسؤوليتنا ❤️*\n\n" + menuOptionsOnly;

const clinicsText = "🏥 *العيادات الطبية المتخصصة بمستشفى الأنهار:*\n\n" +
"🧸 *عيادة طب الأطفال وحديثي الولادة:* متابعة نمو الطفل، الفحوصات الدورية، والرعاية الشاملة.\n" +
"🧠 *عيادة جراحة المخ والأعصاب والعمود الفقري:* علاج أمراض الأعصاب، وآلام وجراحات العمود الفقري.\n" +
"🦴 *عيادة جراحة العظام والمفاصل:* معالجة الكسور، إصابات الملاعب، خشونة وتبديل المفاصل.\n" +
"🩺 *عيادة الباطنية والقلب والحميات:* متابعة الأمراض المزمنة، الضغط والسكري، القلب، الجهاز الهضمي، والكبد.\n" +
"😁 *عيادة جراحة الوجه والفكين والأسنان:* علاج كسور وتشوهات الفكين، خلع وزراعة وتقويم الأسنان، سحب العصب، والتركيبات (زيركون وفينير).\n" +
"✂️ *عيادة الجراحة العامة والأوعية الدموية:* جراحات المرارة، الغدد، الفتق، البواسير، الدوالي، والقدم السكرية.\n" +
"🤰 *عيادة النساء والولادة:* متابعة الحمل بالسونار والدوبلر، الولادة الطبيعية والقيصرية، تأخر الإنجاب، والتجميل النسائي.\n\n" +
"💡 لمعرفة أسماء الأطباء والاستشاريين اكتب الرقم *4*، ولحجز موعد اكتب كلمة *حجز* أو الرقم *9*.";

const criticalUnitsText = "🚑 *الوحدات الحرجة والطوارئ (تعمل على مدار 24 ساعة):*\n\n" +
"🚨 *الطوارئ العامة والتوليدية والإسعاف الفوري (24/7)*\n" +
"🛏️ *وحدة العناية المركزة*\n" +
"🧸 *وحدة العناية المركزة أطفال*\n" +
"🛡️ *وحدة العناية التنفسية وعناية العزل*\n" +
"🍼 *وحدة حديثي الولادة ورعاية الخدج*";

const radiologyAndLabText = "🩻 *مركز الأشعة التشخيصية والمختبر المركزي (نعمل 24/7):*\n\n" +
"1️⃣ *مركز الأشعة التشخيصية (متوفر 24 ساعة):*\n" +
"- *أشعة مقطعية (CT Scan):* للدماغ، الصدر، البطن، الحوض، العمود الفقري، المفاصل، الوجه والفكين، والبانوراما (مع أو بدون صبغة وأنجيو).\n" +
"- *الأشعة الرقمية السينية (الكشافة - DR / X-Ray):* لكافة عظام ومفاصل الجسم، الصدر، البطن، والأشعة الملونة بالصبغة.\n" +
"- *الموجات فوق الصوتية (السونار) والدوبلر الملون.*\n" +
"- *وحدة إيكو القلب (ECHO) وتخطيط القلب (ECG).*\n\n" +
"2️⃣ *المختبر الطبي المركزي وبنك الدم (24/7):*\n" +
"- إجراء كافة الفحوصات الدموية، الكيميائية، الهرمونات، دلالات الأورام، المزارع البكتيرية (C/S)، وفحوصات الـ PCR.\n\n" +
"💡 يمكنك كتابة *اسم أي فحص أو أشعة* (مثلاً: هل لديكم فحص هرمونات، فحص دم) وسأخبرك بتوفره فوراً!";

const doctorsDB = [
    {
        role: "الاستشاري",
        nameKeywords: ['خولاني', 'محمد الخولاني'],
        specKeywords: ['فكين', 'وجه وفكين', 'كسور الوجه', 'اورام الفم', 'ذقن', 'شفه ارنبيه'],
        info: "👨‍⚕️ *د. محمد الخولاني*\n*استشاري جراحة الفم والوجه والفكين*\n- متخصص في كسور الوجه والفكين، جراحات الأورام والأكياس المرضية، الشفة الأرنبية والعيوب الخلقية، وترميم وتجميل الوجه والذقن."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['جمال العنيسي', 'عنيسي', 'دكتور جمال', 'د جمال', 'العنسي'],
        specKeywords: ['مخ', 'اعصاب', 'عمود فقري', 'غضروف', 'فقرات', 'الم الظهر', 'الم الرقبه', 'دماغ'],
        info: "👨‍⚕️ *د. جمال العنسي*\n*استشاري جراحة المخ والأعصاب والعمود الفقري*\n- متخصص في تشخيص وجراحة أمراض المخ والأعصاب، أورام ونزيف الدماغ، جراحات الغضروف، وتثبيت العمود الفقري."
    },
    {
        role: "كبير الاستشاريين",
        nameKeywords: ['لبيب', 'مقطري'],
        specKeywords: ['عظام', 'مفاصل', 'كسر', 'كسور', 'خشونه', 'صفائح', 'مسامير', 'عظم الحوض'],
        info: "👨‍⚕️ *د. لبيب المقطري*\n*كبير استشاريي جراحة العظام والمفاصل بالحديدة*\n- متخصص في الكسور المعقدة، تبديل المفاصل، جراحة عظام الأطفال، والتثبيت بالصفائح والمسامير."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['فؤاد', 'مشهور'],
        specKeywords: ['اطفال', 'حديثي الولاده', 'تغذيه الاطفال', 'نمو الطفل', 'ربو الاطفال', 'صدر اطفال', 'حضانه', 'مبتسرين'],
        info: "👨‍⚕️ *د. فؤاد طاهر مشهور*\n*استشاري طب الأطفال وحديثي الولادة*\n- مدرب مساق بورد طب الأطفال وحاصل على شهادة تغذية الأطفال من جامعة بوسطن الأمريكية."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['منير', 'وصابي'],
        specKeywords: ['جراحه عامه', 'اوعيه دمويه', 'دوالي', 'قدم سكريه', 'ناسور', 'غسيل كلوي'],
        info: "👨‍⚕️ *د. منير الوصابي*\n*استشاري الجراحة العامة والأوعية الدموية*\n- متخصص في جراحات المرارة والغدد والأورام، إصلاح الفتق، الزائدة، البواسير، الشق والناسور الشرجي، دوالي الساقين، القدم السكرية، ووصلات الغسيل الكلوي."
    },
    {
        role: "الاستشاري",
        nameKeywords: ['ماهر', 'معجم'],
        specKeywords: ['فشل كلوي', 'مرضي الكلي', 'باطنيه كلي', 'امراض الكلي', 'دكتور كلي', 'طبيب كلي'],
        isInpatientOnly: true,
        info: "👨‍⚕️ *د. ماهر معجم*\n*استشاري أمراض الباطنية والكلى*\n- للمتابعة اليومية لرقود مرضى الكلى وحالات الفشل الكلوي، وتحت الاستدعاء لأي حالة طارئة."
    },
    {
        role: "الأخصائي",
        nameKeywords: ['هيثم', 'شريف'],
        specKeywords: ['باطنيه', 'حميات', 'مرض السكري', 'ضغط الدم', 'قرحه المعده', 'قولون', 'امراض الكبد', 'غدد صماء'],
        info: "👨‍⚕️ *د. هيثم الشريف*\n*أخصائي الأمراض الباطنية والحميات*\n- متخصص في تشخيص ومتابعة الأمراض المزمنة، السكري، ضغط الدم، قرحة المعدة والقولون، الكبد، والغدة الدرقية."
    },
    {
        role: "الأخصائية",
        nameKeywords: ['رشا', 'رشاء', 'فارع', 'فارغ'],
        specKeywords: ['عياده النساء', 'دكتوره نساء', 'طبيبه نساء', 'امراض النساء', 'متابعه الحمل', 'حوامل', 'تاخر انجاب', 'مبايض', 'امراض الرحم'],
        info: "👩‍⚕️ *د. رشا فارع*\n*أخصائية أمراض النساء والولادة*\n- متخصصة في رعاية الحمل ومتابعته بالدوبلر، الولادة الطبيعية والقيصرية، تأخر الإنجاب، وجراحات الرحم والمبايض والتجميل النسائي."
    },
    {
        role: "الأخصائية",
        nameKeywords: ['هنادي', 'خزرجي'],
        specKeywords: ['اسنان', 'تقويم اسنان', 'هوليوود', 'فينير', 'سحب عصب', 'زيركون', 'ايماكس', 'تركيبات اسنان', 'ضرس', 'اضراس'],
        info: "👩‍⚕️ *د. هنادي الخزرجي*\n*أخصائية طب الفم والأسنان*\n- متخصصة في تقويم الأسنان، ابتسامة هوليوود والفينير، علاج العصب، التركيبات الثابتة (زيركون وإيماكس)، وأسنان الأطفال."
    }
];

const allDoctorsText = "👨‍⚕️ *نخبة الاستشاريين والأخصائيين في مستشفى الأنهار التخصصي:*\n\n" +
    doctorsDB.map(d => d.info).join("\n\n-------------------\n\n") +
    "\n\n🕒 *دوام العيادات:* صباحاً (8 ص - 1 ظ) ومساءً (4 ع - 8 م) وتحت الاستدعاء 24 ساعة.\n💡 لحجز موعد اكتب كلمة *حجز* أو الرقم *9*.";

const surgeriesAndDepartmentsText = "🏥 *الأقسام والوحدات في مستشفى الأنهار التخصصي:*\n\n" +
"1️⃣ *الوحدات الجراحية وتشمل:*\n" +
"🧠 جراحة المخ والأعصاب وجراحة العمود الفقري\n" +
"🦴 جراحة العظام والمفاصل\n" +
"🩺 الجراحة العامة\n" +
"🩸 جراحة الأوعية الدموية\n" +
"🧸 جراحة الأطفال\n" +
"🩺 جراحة الوجه والفكين\n" +
"👶 الجراحة النسائية (مع كادر نسائي متخصص)\n" +
"🧪 جراحة الكلى والمسالك البولية\n" +
"✨ الجراحة التجميلية\n\n" +
"2️⃣ *الوحدات الحرجة:*\n" +
"🛏️ وحدة العناية المركزة\n" +
"🧸 وحدة العناية المركزة أطفال\n" +
"🛡️ وحدة العناية التنفسية وعناية العزل\n" +
"🍼 وحدة حديثي الولادة ورعاية الخدج\n\n" +
"3️⃣ *أقسام الرقود:*\n" +
"🛏️ رقود عام\n" +
"⭐ رقود خاص\n" +
"👑 رقود VIP";

const offersText = "🎉 *العروض الحصرية في مستشفى الأنهار التخصصي:*\n\n" +
"👩‍⚕️ *أولاً: عروض عيادة النساء والولادة (د. رشا فارع):*\n" +
"✅ المعاينة والاستشارة: مجاناً 100%\n" +
"✅ فحص السونار: خصم 50%\n" +
"✅ الفحوصات المخبرية: خصم 30%\n" +
"✅ صرف العلاج مجاناً: يومي الإثنين والخميس\n" +
"✅ عمليات الولادة (الطبيعية والقيصرية): خصم 40%\n\n" +
"-------------------\n\n" +
"✂️ *ثانياً: عروض الجراحة العامة لنهاية العام (د. منير الوصابي):*\n" +
"✅ المعاينة مجاناً!\n" +
"✅ باقة العمليات الجراحية بـ (130,000 ريال فقط!) وتشمل:\n" +
"(1. الزائدة | 2. الفتق | 3. البواسير | 4. الشق الشرجي).\n" +
"📦 تشمل: (العملية + رقود يومين + الفحوصات + الأشعة + تخطيط القلب + التخدير + المستلزمات) ⚠️ الأدوية غير مشمولة.\n\n" +
"📞 لتأكيد الحجز في العرض، اكتب كلمة *حجز* أو الرقم *9*.";

const workingHoursText = "🕒 *مواعيد العمل والدوام في مستشفى الأنهار التخصصي:*\n\n" +
"☀️ *الدوام الرسمي للعيادات التخصصية:*\n" +
"- الفترة الصباحية: من *8:00 صباحاً* إلى *1:00 ظهراً*.\n" +
"- الفترة المسائية: من *4:00 عصراً* إلى *8:00 ليلاً*.\n" +
"- كما أن الأطباء والاستشاريين متوفرون *تحت الاستدعاء 24 ساعة*.\n\n" +
"🚨 *الأقسام التي تعمل على مدار 24 ساعة (24/7):*\n" +
"- الطوارئ والإسعاف، الصيدلية المركزية، المختبر وبنك الدم، مركز الأشعة والكشافة، والعمليات والعناية المركزة.";

const contactAndLocationText = "📍 *العنوان وأرقام التواصل - مستشفى الأنهار التخصصي:*\n\n" +
"🏢 *العنوان:* الحديدة - شارع صنعاء - أمام كلية الشفاء.\n" +
"☎️ *الاستعلامات:* 03235270 - 03235271 - 03235272 - 03235273\n" +
"🔬 *مباشر المختبر:* 03226277\n" +
"📱 *الموبايل والواتساب:* 783395352 - 735539107\n" +
"💬 *واتساب المشرف والحجز المباشر:* 771422070\n\n" +
"🌐 *الموقع الإلكتروني:*\nhttps://alanharhospital.com/\n" +
"📘 *صفحتنا على الفيس بوك:*\nhttps://www.facebook.com/profile.php?id=61565589033008";

// الكلمات المحولة للمشرف
const forwardToSupervisorKeywords = [
    'تفتيت', 'موجات صادمه', 'موجات تصادميه', 'حصوات بالليزر', 'حصاه بالليزر', 'حصي بالليزر',
    'eswl', 'pcnl', 'urs', 'turp', 'turt', 'lithotriptor', 'dormia', 'cystolithotripsy',
    'منظار', 'مناظير', 'تنظير', 'ناظور', 'laparoscopic', 'laparascopic', 'arthroscopy', 'orthoscopy',
    'cystoscopy', 'cystoscopic', 'ureteroscopy', 'urethroscopic', 'nephroscopic', 'orchidoscopic', 'hystroscopy',
    'thoracoscopic', 'mediastenoscopy', 'endoscopy'
];

// قاموس المختبر
const labDatabase = [
    {
        name: "فحوصات الهرمونات الشاملة وتشمل:\n- *هرمونات الغدة الدرقية والجار درقية:* (TSH / Free T3 / Free T4 / Total T3 & T4 / PTH / Anti-TG / TRAB / Calcitonin)\n- *هرمونات الخصوبة والذكورة والأنوثة والحمل:* (FSH / LH / Prolactin هرمون الحليب / Testosterone هرمون الذكورة / Estradiol E2 / Progesterone / AMH مخزون المبيض / B-HCG هرمون الحمل)\n- *هرمونات الغدة الكظرية والنمو والبنكرياس:* (Cortisol / ACTH / Aldosterone / GH هرمون النمو / Insulin / C-Peptide)",
        keys: ['هرمون', 'هرمونات', 'تحليل هرمونات', 'فحص هرمونات', 'فحص غده', 'تحليل غده', 'غده درقيه', 'هرمون الغده', 'تي اس اتش', 'hormone', 'hormones', 'tsh', 'ft3', 'ft4', 't3', 't4', 'thyroid', 'thyroglobulin', 'trab', 'pth', 'calcitonin', 'fsh', 'lh', 'estradiol', 'prolactin', 'testosterone', 'progesterone', 'dhea', 'bhcg', 'hcg', 'pregnancy', 'cortisol', 'c-peptide', 'insulin', 'growth hormone', 'acth', 'aldosterone', 'amh', 'mullerian', 'برولاكتين', 'تستوستيرون', 'مخزون المبيض', 'كورتيزول', 'انسولين', 'فحص حمل', 'تحليل حمل', 'اختبار حمل', 'خصوبه']
    },
    {
        name: "فحص الدم العام الشامل (CBC / Hb / TWBC / Platelets / ESR)",
        keys: ['فحص دم', 'تحليل دم', 'فحوصات دم', 'تحاليل دم', 'دم عام', 'دم شامل', 'صوره دم', 'سي بي سي', 'هيموجلوبين', 'صفائح دمويه', 'صفائح', 'كريات الدم', 'سرعه الترسيب', 'ترسيب', 'منجليه', 'تكسر الدم', 'cbc', 'hb', 'twbc', 'differential', 'platelets', 'esr', 'reticulocyte', 'sickling']
    },
    {
        name: "فحوصات السكري والدم التراكمي (FBS / RBS / HbA1C / GTT)",
        keys: ['فحص سكر', 'تحليل سكر', 'فحص السكري', 'سكر صائم', 'سكر عشوائي', 'سكر فاطر', 'تراكمي', 'سكر تراكمي', 'منحني السكر', 'fbs', 'rbs', 'gtt', 'hba1c', 'glucose']
    },
    {
        name: "وظائف الكلى والأملاح والنقرس (K.F.T / Creatinine / Urea / Uric Acid)",
        keys: ['وظائف الكلي', 'وظائف كلي', 'فحص كلي', 'تحليل كلي', 'كرياتينين', 'بولينا', 'يوريا', 'نقرس', 'حمض اليوريك', 'زلال البول', 'kft', 'k.f.t', 'urea', 'creatinine', 'uric acid', 'microaluminurea', 'acr']
    },
    {
        name: "وظائف وإنزيمات الكبد والصفراء (L.F.T / GOT / GPT / Bilirubin / Albumin)",
        keys: ['وظائف الكبد', 'وظائف كبد', 'فحص كبد', 'تحليل كبد', 'انزيمات الكبد', 'انزيمات كبد', 'صفراء', 'بيليروبين', 'البومين', 'lft', 'l.f.t', 'got', 'gpt', 'ast', 'alt', 'alkaline', 'bilirubin', 'albumin', 'globulin', 'gama']
    },
    {
        name: "ملف الدهون والكوليسترول (Lipid Profile / Cholesterol / Triglyceride / HDL / LDL)",
        keys: ['فحص دهون', 'تحليل دهون', 'دهون الدم', 'دهون ثلاثيه', 'كوليسترول', 'كلسترول', 'lipid', 'cholesterol', 'triglyceride', 'hdl', 'ldl', 'vldl']
    },
    {
        name: "فحوصات المعادن والأملاح (Electrolytes: Na, K, Ca, Mg, Cl, Phosphorus, Zinc, Copper, Lithium)",
        keys: ['فحص املاح', 'تحليل املاح', 'املاح الدم', 'فحص معادن', 'صوديوم', 'بوتاسيوم', 'كالسيوم', 'ماغنيسيوم', 'مغنيسيوم', 'كلوريد', 'فسفور', 'نحاس', 'زنك', 'ليثيوم', 'electrolytes', 'sodium', 'potasium', 'potassium', 'chloride', 'magnisum', 'magnesium', 'calcium', 'phosphorous', 'lithium', 'copper', 'zinc']
    },
    {
        name: "إنزيمات ودلالات القلب والجلطات (Troponin I & T / CK-MB / LDH / Myoglobin)",
        keys: ['انزيمات القلب', 'فحص تروبونين', 'تروبونين', 'جلطه القلب', 'cardiac marker', 'ck-mb', 'ck mb', 'ck total', 'troponin', 'ldh', 'myoglobin']
    },
    {
        name: "إنزيمات البنكرياس (Amylase / Lipase)",
        keys: ['انزيمات البنكرياس', 'فحص البنكرياس', 'اميليز', 'ليبيز', 'amylase', 'lipase', 'pancreatic']
    },
    {
        name: "فحوصات فقر الدم ومخزون الحديد والفيتامينات (Iron / Ferritin / TIBC / G6PD / B12 / Vitamin D3 / Folic Acid)",
        keys: ['انيميا', 'فقر الدم', 'مخزون الحديد', 'مخزون حديد', 'فحص حديد', 'تحليل حديد', 'فيريتين', 'فيتامين', 'فيتامينات', 'فحص فيتامينات', 'فوليك', 'انيميا الفول', 'iron', 'tibc', 'transferrin', 'ferritin', 'g6pd', 'folic', 'b12', 'vitamin d', 'vitamin d3', 'vitamin', 'hydroxy']
    },
    {
        name: "دلالات الأورام السرطانية (PSA / AFP / CEA / CA-125 / CA19-9 / CA15-3)",
        keys: ['دلالات الاورام', 'دلالات اورام', 'فحص البروستات', 'تحليل البروستات', 'psa', 'afp', 'cea', 'ca-125', 'ca125', 'ca19-9', 'ca15-3', 'microglobulin']
    },
    {
        name: "فحوصات السيولة والتجلط (PT / INR / APTT / CT / BT / D-Dimer / Fibrinogen / Protein C & S / Coagulation Factors)",
        keys: ['سيوله الدم', 'فحص السيوله', 'تحليل سيوله', 'سيوله', 'تجلط الدم', 'تخثر الدم', 'دي دايمر', 'عوامل التجلط', 'pt', 'inr', 'aptt', 'd.dimer', 'd-dimer', 'dimer', 'fibrinogen', 'protein c', 'protein s', 'thrombine', 'lupus']
    },
    {
        name: "فحوصات الفيروسات والمناعة والحميات (HBsAg / HCV / HIV / HAV / Dengue / Malaria / Widal / Brucella / H.Pylori / TB / Toxo / CMV / Rubella)",
        keys: ['ملاريا', 'ضنك', 'حمي الضنك', 'تيفود', 'تيفوئيد', 'ويدال', 'مالطيه', 'بروسلا', 'جرثومه المعده', 'فحص جرثومه', 'تحليل جرثومه', 'جرثومه', 'التهاب الكبد', 'فيروسات', 'فحص فيروسات', 'فيروس سي', 'فيروس بي', 'ايدز', 'توكسوبلازما', 'جرثومه القطط', 'لشمانيا', 'زهري', 'كوليرا', 'روماتيزم', 'فحص روماتيزم', 'مناعه', 'ذئبه حمراء', 'سي ار بي', 'hbsag', 'hbs', 'hcv', 'hiv', 'hav', 'hev', 'ebv', 'cmv', 'rubella', 'herpes', 'widal', 'brucella', 'malaria', 'dengue', 'toxoplasma', 'toxo', 'leishmania', 'vdrl', 'tpha', 'syphili', 'pylori', 'urea breath', 'chlamydia', 'influenza', 'cholerea', 'cholera', 'crp', 'aso', 'rf', 'ana', 'asma', 'ama', 'anca', 'dsdna', 'ena', 'accp']
    },
    {
        name: "المزارع البكتيرية وحساسية المضادات (Microbiology Culture & Sensitivity C/S)",
        keys: ['مزرعه', 'فحص مزرعه', 'تزريع', 'مسحه', 'فطريات', 'microbiology', 'c/s', 'culture', 'swab', 'gram stain', 'acid fast', 'koh', 'fungi']
    },
    {
        name: "فحوصات الحساسية وفصل الهيموجلوبين والزواج (Allergy IgE / Hb Electrophoresis)",
        keys: ['حساسيه الطعام', 'حساسيه الصدر', 'فحص الحساسيه', 'فحص الزواج', 'فحوصات الزواج', 'تحاليل الزواج', 'فصل الهيموجلوبين', 'allergy', 'ige', 'igg', 'igm', 'iga', 'electrophoresis', 'electrophorsis']
    },
    {
        name: "تحليل السائل المنوي وسوائل الجسم (Semen Analysis / CSF / Pleural / Ascitic / Synovial)",
        keys: ['سائل منوي', 'فحص السائل المنوي', 'تحليل منوي', 'حيوانات منويه', 'سائل النخاع', 'سائل الركبه', 'semen', 'sperm', 'pleural', 'ascitic', 'synovial', 'csf']
    },
    {
        name: "الأنسجة والخزعات والـ PCR وغازات الدم والسموم",
        keys: ['غازات الدم', 'بي سي ار', 'خزعه', 'انسجه', 'نخاع العظم', 'بول عام', 'براز عام', 'تحليل بول', 'فحص بول', 'تحليل براز', 'فحص براز', 'تحليل حصوه', 'فصيله الدم', 'تطابق الدم', 'نقل دم', 'فحص سموم', 'فحص مخدرات', 'فحوصات ما قبل العمليه', 'pcr', 'abg', 'blood gases', 'cytology', 'pap smear', 'fna', 'biopsy', 'bone marrow', 'specimen', 'stool', 'urine', 'calculi', 'blood group', 'coombs', 'cross match', 'transfution', 'ffp', 'tramdol', 'amphetamine', 'cocain', 'cannbis', 'morphine', 'digoxin', 'valporic', 'phenytoin', 'cyclosporine', 'tacrolimus', 'keppra']
    }
];

// قاموس الأشعة التشخيصية
const radiologyKeywords = [
    'اشعه', 'كشافه', 'سونار', 'مقطعيه', 'دوبلر', 'بانوراما', 'اكس راي', 'تلفزيون', 'صبغه', 'انجيو', 'ct', 'x-ray', 'ultrasound', 'doppler'
];

// قاموس العمليات الجراحية والوحدات
const proceduresDatabase = [
    {
        category: "جراحة المخ والأعصاب وجراحة العمود الفقري",
        triggers: [
            'عمليه مخ', 'عمليه اعصاب', 'عمليه عمود فقري', 'جراحه المخ', 'جراحه الاعصاب', 'جراحه العمود الفقري', 'فروه الراس', 'كسر الجمجمه', 'ترقيع الجمجمه', 'تجميل الجمجمه', 'شبكه للجمجمه', 'عظمه صناعيه للجمجمه',
            'خراج الدماغ', 'قيح من الدماغ', 'كيس الدماغ', 'كيس عنكبوتي', 'نزيف الدماغ', 'نزيف المخ', 'نزيف فوق الجافيه', 'نزيف تحت الجافيه', 'تجمع دموي بالدماغ',
            'ورم الدماغ', 'ورم المخ', 'ورم المخيخ', 'ورم سحائي', 'ورم الغده النخاميه', 'جذع الدماغ', 'العصب القحفي', 'العصب السابع', 'العصب الشمي',
            'انزلاق غضروفي', 'استئصال غضروف', 'غضروف الرقبه', 'غضروف الظهر', 'غضروف قطني', 'غضروف عنقي', 'زرع غضروف', 'تثبيت الفقرات', 'تثبيت العمود الفقري',
            'توسيع القناه الشوكيه', 'توسيع القناه العصبيه', 'قيله سحائيه', 'صلب مشقوق', 'استسقاء الدماغ', 'صمام دماغ', 'صمام المخ', 'شنط دماغي', 'سحب سائل الدماغ',
            'تسرب السائل النخاعي', 'ورم الحبل الشوكي', 'ورم النخاع الشوكي', 'ورم العمود الفقري', 'ورم العصعص', 'الاعصاب الطرفيه', 'العصب الوركي', 'عرق النسا',
            'العصب الظنبوبي', 'العصب الشظوي', 'العصب الكعبري', 'العصب الزندي', 'العصب المتوسط', 'الضفيره العضديه', 'النفق الرسغي', 'تسليك عصب', 'اختناق العصب',
            'تحرير عصب', 'خياطه عصب', 'شظيه من الدماغ', 'طلق ناري بالراس', 'حقن مفصل الفقرات',
            'scalp', 'skull', 'craniectomy', 'craniotomy', 'cranioplasty', 'burr hole', 'brain cyst', 'arachnoidal', 'epidural', 'subdural', 'subarachnoid',
            'intracerebral', 'hematoma', 'hemorrahge', 'haemorrhage', 'meningioma', 'cerebellar', 'pituitary', 'brainstem', 'neuronoma', 'neuroma',
            'discectomy', 'microdiscectom', 'spinal fusion', 'cervical', 'thoracic', 'lumbar', 'lumbosacral', 'corpectomy', 'fenestration', 'transpedicular',
            'meningocele', 'myelomeningocele', 'lipomeningocele', 'vertebroplasty', 'chairi', 'hydrocephalus', 'syringomyelia', 'shunt', 'evd', 'ommaya',
            'csf leak', 'coccegeal', 'spinal cord', 'siatic', 'sciatic', 'peroneal', 'brachial plexus', 'carpal tunnel', 'guyon', 'tarsal tunnel', 'decompression'
        ]
    },
    {
        category: "جراحة العظام والمفاصل",
        triggers: [
            'عمليه عظام', 'عمليات العظام', 'جراحه العظام', 'جراحه المفاصل', 'تثبيت كسر', 'رد كسر', 'رد خلع', 'تبديل مفصل', 'استبدال مفصل', 'تغيير مفصل', 'مفصل صناعي', 'مفصل الورك', 'مفصل الركبه',
            'ترقيع عظم', 'زراعه عظم', 'زراعه جلد', 'ترقيع جلد', 'اطاله عظم', 'تطويل عظم', 'تطويل وتر', 'وتر اخيل', 'وتر العرقوب', 'خياطه وتر', 'جراحه الاوتار',
            'صفيحه', 'صفائح', 'مسامير', 'مسمار نخاعي', 'اسلاك', 'اسياخ', 'جبيره', 'تثبيت خارجي', 'تثبيت داخلي', 'فك صفيحه', 'ازاله صفيحه', 'ازاله مسامير', 'فك مثبت',
            'سحب سائل من الركبه', 'حقن مفصل', 'حقن ركبه', 'تحرير الكتف', 'الكتف المتجمد', 'رباط صليبي', 'غضروف الركبه', 'الغضروف الهلالي',
            'خلع الورك الولادي', 'خلع ولادي', 'قدم حنفاء', 'القدم الحنفاء', 'انحراف الساق', 'تقويم الساق', 'التهاب العظم', 'تسوس العظام', 'كسر الحوض',
            'انقباض باطن الكف', 'ديوبوترين', 'اللفافه الاخمصيه', 'ورم عظمي',
            'كسر ترقوه', 'لوح الكتف', 'كسر عضد', 'كسر مرفق', 'كسر كوع', 'كسر ساعد', 'كعبره', 'عنق الفخذ', 'كسر فخذ', 'رضفه', 'صابونه الركبه', 'قصبه الساق', 'ظنبوب', 'كسر كاحل', 'عظم الكعب', 'مشط القدم', 'مشط اليد',
            'clavicle', 'clavicular', 'scapula', 'scapullar', 'shoulder', 'humerus', 'humeral', 'supracondylar', 'elbow', 'olecranon', 'ulnar', 'radius', 'radial',
            'colles', 'forearm', 'wrist', 'scaphoid', 'navicular', 'metacarpal', 'phalangeal', 'hip', 'acetapular', 'acetabular', 'acetabulum', 'pelvic',
            'femur', 'trochantric', 'dhs', 'knee', 'patella', 'patellar', 'tibia', 'tibial', 'fibula', 'malleolus', 'ankle', 'talus', 'calcaneus', 'calcunus',
            'metatarsal', 'arthrodesis', 'synovectomy', 'osteotomy', 'disarticulation', 'tendon', 'apponeurectomy',
            'dupytern', 'iliopsoas', 'achellis', 'tenoraphy', 'teninorisis', 'tenotomy', 'tenolysis', 'blount', 'bipolar', 'thr', 'prosthesis',
            'meniscial', 'club foot', 'hammar toe', 'hallux valgus', 'cdh', 'ddh', 'volkman', 'osteomyelitis', 'fixator', 'bone grafting', 'skin grafting'
        ]
    },
    {
        category: "جراحة الكلى والمسالك البولية",
        triggers: [
            'جراحه الكلي', 'جراحه المسالك', 'استخراج حصوه', 'استخراج الحصي', 'استئصال حصوات', 'حصوه المثانه', 'حصي الكلويه', 'حصوه الكلي', 'حصوات الكلي', 'حصوه الحالب', 'حصي الحالب', 'حصاه الاحليل',
            'توسيع الحالب', 'تضيق الحالب', 'زراعه الحالب', 'استبدال الحالب', 'قيله حالبيه', 'حوض الكليه', 'تثبيت الكليه', 'استئصال الكليه', 'استئصال كليه', 'كيس الكليه', 'كيس كلوي',
            'غسيل بريتوني', 'غسيل الكلي البريتوني', 'قسطره البريتون', 'زراعه الكلي', 'فغر الكليه', 'قسطره كلويه', 'الغده الكظريه', 'غده كظريه', 'ورم القواتم',
            'استئصال البروستات', 'استئصال البروستاتا', 'عمليه بروستات', 'عمليه البروستاتا', 'تكبير المثانه', 'استئصال المثانه', 'ورم المثانه', 'عنق المثانه', 'قسطره فوق العانه', 'قسطره فوليز', 'قسطره بوليه', 'تحويل مجري البول',
            'خزعه الخصيه', 'عينه من الخصيه', 'خراج الخصيه', 'كيس الخصيه', 'تمزق الخصيه', 'تلف الخصيه', 'دوالي الخصيه', 'دوالي الحبل المنوي', 'خصيه غير نازله', 'خصيه معلقه',
            'خصيه هاجره', 'انزال الخصيه', 'تثبيت الخصيه', 'التواء الخصيه', 'ورم الخصيه', 'استئصال الخصيه', 'قيله مائيه', 'قيله نائيه', 'الفتق المائي', 'كيس الصفن', 'البربخ', 'البرنخ',
            'الحبل المنوي', 'الكيس المنوي', 'ربط الحبل المنوي', 'طهاره', 'ختان', 'اعاده ختان', 'تضيق مجري البول', 'تضيق الاحليل', 'توسيع مجري البول', 'توسيع الاحليل', 'تجميل مجري البول',
            'ترميم الاحليل', 'اصلاح الاحليل', 'الاحليل التحتاني', 'الاحليل الفوقاني', 'عيب خلقي في مجري البول', 'ناسور بولي', 'ناسور الاحليل', 'صمام الاحليل', 'انحناء القضيب', 'اعوجاج القضيب',
            'كسر القضيب', 'ثاليل القضيب', 'ورم القضيب', 'دعامه القضيب', 'دعامه في القضيب', 'دعامه الذكر', 'جسم تعويضي للقضيب',
            'ureterolithotomy', 'vesicolithotomy', 'pyelolithotomy', 'pylolithotomy', 'testicular', 'varicocele', 'varicocelectomy', 'undesendent testes',
            'orchidopexy', 'orchidectomy', 'hydrocelectomy', 'scrotal', 'epididym', 'spermatic', 'open prostatectomy', 'radical prostatectomy', 'vasovasostomy', 'vasectomy',
            'pheochromocytoma', 'suprarenal', 'nephrostomy', 'perinephric', 'pyeloplasty', 'nephropexy', 'nephrectomy', 'renal cyst', 'peritoneal dialysis',
            'boari flap', 'uretrolysis', 'cystostomy', 'suprapubic', 'cystoplasty', 'cystectomy', 'folyes', 'circumcision', 'recircumcision',
            'meatotomy', 'uretheroplasty', 'urethroplasty', 'johanson', 'epispadias', 'hypospadius', 'hypospadias', 'penile', 'chordee'
        ]
    },
    {
        category: "الجراحة العامة",
        triggers: [
            'استئصال الطحال', 'خراج الكبد', 'كيس الكبد', 'اكياس كبديه', 'كيس مائي بالكبد', 'كيس البنكرياس', 'استئصال البنكرياس', 'ويبل',
            'ارتجاع المرئ', 'الحجاب الحاجز', 'استئصال المرئ', 'تمزق المرئ', 'استئصال المعده', 'قرحه المعده', 'قرحه الاثني عشر', 'انبوب تغذيه للمعده',
            'انسداد الامعاء', 'انسداد معوي', 'التصاقات الامعاء', 'فك التصاقات', 'فتح بطن', 'استكشاف البطن', 'شرج صناعي', 'تفويه القولون', 'استئصال القولون',
            'سقوط المستقيم', 'تثبيت المستقيم', 'ناسور شرجي', 'خراج شرجي', 'خراج حول الشرج', 'توسيع الشرج', 'الشرج المنسد', 'ناسور عصعصي', 'كيس شعر', 'الجيب الشعري',
            'استئصال الغده الدرقيه', 'عمليه الغده الدرقيه', 'الغده الجار درقيه', 'كيس درقي', 'الغده النكفيه', 'الغده اللعابيه', 'حصوه الغده اللعابيه', 'غده لمفاويه', 'عقد لمفاويه', 'ناسور الرقبه',
            'خراج الثدي', 'خراج ثدي', 'ورم الثدي', 'كتله في الثدي', 'استئصال الثدي',
            'فتح صدر', 'انبوب صدر', 'درنقه صدر', 'غشاء الجنب', 'تقشير الرئه', 'كيس الرئه', 'فص الرئه', 'استئصال الرئه', 'العصب الودي', 'العصب الحائر', 'الغده الزعتريه',
            'كيس دهني', 'كيس شحمي', 'ورم شحمي', 'ورم ليفي جلدي', 'ظفر غائر', 'ظفر ناشب', 'مسمار لحم', 'تالول', 'ثالول', 'تقرحات الفراش', 'قدم سكري', 'بتر قدم', 'تنظيف جرح', 'خياطه جرح', 'فتح خراج', 'تصريف خراج', 'تصريف دمل',
            'choledoetomy', 'cholangiocarcinoma', 'hepatic', 'hydatid', 'splenectomy', 'pancreatic', 'pancreatoduodenectomy', 'whipp', 'fundoplication', 'diaphragmatic', 'esophagoectomy',
            'gastrostomy', 'gastrectomy', 'duodenal ulcer', 'pyloric', 'adhesionlysis',
            'laparotomy', 'ileostomy', 'colostomy', 'stoma', 'hemicolectomy', 'colonectomy', 'colectomy', 'rectopexy', 'rectosigmoidectomy',
            'anal fistula', 'fistulectomy', 'imperforated anus', 'parotidectomy', 'salivary', 'sublingual',
            'submandibular', 'thyroidectomy', 'parathyroidectomy', 'thyroglossal', 'sustrunk', 'lymphadenoectomy', 'breast', 'mastectomy', 'thoracotomy',
            'open thymectomy', 'chest tube', 'chest drain', 'empyema', 'lobectomy', 'sympathectomy', 'vagotomy', 'lipoma',
            'sebaceous cyst', 'ganglion', 'pilonidal', 'ingrowing', 'ingrown nail'
        ]
    },
    {
        category: "جراحة الأوعية الدموية",
        triggers: [
            'جراحه الاوعيه الدمويه', 'وصله غسيل', 'قسطره غسيل', 'ناسور شرياني', 'توصيل شريان', 'تمدد الشريان', 'الشريان الاورطي', 'الشريان الابهر',
            'الشريان السباتي', 'الشريان الفخذي', 'دوالي الساقين', 'حقن دوالي', 'ربط وريد', 'توصيله وعائيه',
            'arterio-venous', 'embelectomy', 'aneurysm', 'vascular'
        ]
    },
    {
        category: "جراحة الأطفال",
        triggers: ['جراحه الاطفال', 'جراحه اطفال', 'عمليات الاطفال', 'عمليه لطفل']
    },
    {
        category: "الجراحة التجميلية",
        triggers: ['الجراحه التجميليه', 'جراحه تجميليه', 'عمليه تجميل', 'عمليات التجميل', 'خياطه تجميليه', 'ازاله ندبه', 'ندبات حروق']
    },
    {
        category: "جراحة الوجه والفكين والأسنان",
        triggers: [
            'جراحه الوجه والفكين', 'كسر الفك', 'كسور الفكين', 'عظم الوجه', 'الشفه الارنبيه', 'شفه ارنبيه', 'سقف الحنك', 'شق سقف الحلق', 'تشوهات الوجه', 'صفائح من الفك', 'صفائح من الوجه',
            'لجام اللسان', 'ربطه اللسان', 'كيس سني', 'كيس تحت اللسان', 'ورم في اللثه', 'كتله من اللسان', 'ناسور بين الفم',
            'قلع ضرس', 'خلع ضرس', 'خلع سن', 'قلع سن', 'ضرس العقل', 'تنظيف لثه', 'تبييض الاسنان', 'سحب عصب', 'حشوه ضوئيه', 'حشوه فضيه', 'حشوه اسنان', 'حشوات',
            'تركيب سن', 'تركيبه زيركون', 'زيركون', 'خزف', 'فايبر بوست', 'طقم اسنان', 'اطقم اسنان', 'توريد لثه', 'قطع لثه', 'تقويم اسنان', 'تقويم ثابت', 'تقويم متحرك',
            'فينير', 'زراعه سن', 'زراعه اسنان', 'حارس ليلي', 'حافظ مسافه', 'خياطه الشفه', 'تثبيت الفك'
        ]
    },
    {
        category: "الجراحة النسائية والولادة (مع كادر نسائي متخصص)",
        triggers: [
            'الجراحه النسائيه', 'جراحه نسائيه', 'ولاده مبكره', 'ولاده متعسره', 'ولاده توام', 'طلق صناعي', 'مشيمه محتبسه', 'احتباس مشيمه',
            'تنظيف رحم', 'كحت الرحم', 'كشط الرحم', 'اجهاض', 'بقايا حمل', 'حمل ميت', 'حمل منسي', 'حمل عنقودي', 'خياطه العجان', 'شق العجان', 'تمزق العجان',
            'توسيع عنق الرحم', 'كي عنق الرحم', 'كاويه عنق الرحم', 'ربط عنق الرحم', 'حمل خارج الرحم', 'لحميه عنق الرحم', 'ورم عنق الرحم',
            'ورم ليفي بالرحم', 'الياف الرحم', 'استئصال الرحم', 'تمزق الرحم', 'تعليق الرحم', 'رفع الرحم', 'تركيب لولب', 'ازاله لولب', 'لولب مفقود', 'غرسه',
            'ربط الانابيب', 'قناه فالوب', 'كيس المبيض', 'اكياس المبيض', 'اكياس مبيض', 'استئصال المبيض', 'ورم المبيض', 'التصاقات الحوض',
            'ترميم المهبل', 'تجميل المهبل', 'تضييق المهبل', 'اتساع المهبل', 'جدار المهبل', 'رفع المهبل', 'هبوط المهبل', 'سقوط المهبل', 'شبكه المهبل', 'ناسور مهبلي',
            'كيس مهبلي', 'غشاء البكاره', 'اصابه زفاف', 'غده بارثولين', 'بارثولي', 'فك التحام الشفار', 'تخطيط نبض الجنين',
            'episiotomy', 'premature delivery', 'obstructed labour', 'twin delivery', 'retained placenta', 'misscarriage', 'abortion', 'i.u.f.d',
            'd&c', 'vesicular mole', 'hystrectomy', 'hysterectomy', 'cervical', 'cryotherapy', 'circulage', 'ectopic pregnancy',
            'myomectomy', 'fibroid', 'salpingectomy', 'lefort', 'bicornate', 'hysteropexy', 'missed iud', 'missed loop', 'tubal ligation', 'fallopian', 'ovarian',
            'oophrectomy', 'oophyrectomy', 'vaginal', 'rectovaginal', 'vesicovaginal', 'rectocele', 'cyctocele', 'colporraphy', 'colporrhaphy', 'colopoperineoraphy',
            'vaginectomy', 'vulvectomy', 'hymen', 'perineal', 'bartholin', 'ctg'
        ]
    },
    {
        category: "فحوصات وإجراءات عيادة القلب والأوعية",
        triggers: ['ايكو', 'تخطيط القلب', 'ecg', 'echo', 'منظم القلب', 'تصلب الشرايين', 'مراقبه الضغط']
    },
    {
        category: "أقسام الرقود (رقود عام، رقود خاص، رقود VIP) والوحدات الحرجة",
        triggers: ['رقود عام', 'رقود خاص', 'رقود vip', 'vip', 'غرفه خاصه', 'غرفه عامه', 'جناح ملكي', 'رقود جناح', 'غرفه عزل', 'حجز سرير', 'تقرير طبي', 'تقرير جنائي', 'افاده طبيه', 'خروج طبيب للمنزل', 'زياره منزليه']
    }
];

function searchMedicalCatalog(userCanonical, rawText) {
    for (const item of labDatabase) {
        if (item.keys.some(k => matchKeyword(userCanonical, k))) {
            const askedTest = extractAskedItem(rawText, 'فحص');
            return {
                found: true,
                reply: `نعم عزيزي المراجع، يتوفر لدينا *${askedTest}* في المختبر الطبي المركزي وبنك الدم بمستشفى الأنهار التخصصي (يعمل 24/7) ✅:\n\n🔬 *تفاصيل الفحص المتوفر:*\n${item.name}\n\n💡 لمعرفة السعر الدقيق اكتب *تسعيرة*، أو لحجز موعد اكتب *حجز*، أو تواصل مع مباشر المختبر: *03226277*.`
            };
        }
    }
    for (const proc of proceduresDatabase) {
        if (proc.triggers.some(t => matchKeyword(userCanonical, t))) {
            const askedProc = extractAskedItem(rawText);
            return {
                found: true,
                reply: `نعم عزيزي المراجع، يتوفر لدينا *${askedProc}* في *مستشفى الأنهار التخصصي* بغرف عمليات وتجهيزات حديثة ✅:\n\n🏥 *الوحدة المختصة:* ${proc.category}\n\n💡 لمعرفة التكلفة الدقيقة اكتب *تسعيرة*، أو لحجز موعد مباشر اكتب كلمة *حجز*، أو تواصل مع المشرف: *771422070*.`
            };
        }
    }
    if (radiologyKeywords.some(k => matchKeyword(userCanonical, k))) {
        const askedRad = extractAskedItem(rawText);
        let radType = "الأشعة التشخيصية الرقمية";
        if (matchKeyword(userCanonical, 'مقطعيه') || matchKeyword(userCanonical, 'ct') || matchKeyword(userCanonical, 'انجيو') || matchKeyword(userCanonical, 'بانوراما')) {
            radType = "الأشعة المقطعية عالية السرعة (CT Scan)";
        } else if (matchKeyword(userCanonical, 'سونار') || matchKeyword(userCanonical, 'تلفزيون') || matchKeyword(userCanonical, 'ultrasound')) {
            radType = "الموجات فوق الصوتية (السونار / Ultrasound)";
        } else if (matchKeyword(userCanonical, 'دوبلر') || matchKeyword(userCanonical, 'doppler')) {
            radType = "الأشعة الملونة للأوعية والشرايين (الدوبلر الملون)";
        } else if (matchKeyword(userCanonical, 'كشافه') || matchKeyword(userCanonical, 'dr') || matchKeyword(userCanonical, 'صبغه')) {
            radType = "الأشعة الرقمية السينية (الكشافة - DR / والأشعة بالصبغة)";
        }
        return {
            found: true,
            reply: `نعم عزيزي المراجع، يتوفر لدينا *${askedRad}* في مركز الأشعة التشخيصية بمستشفى الأنهار التخصصي (يعمل 24 ساعة) ✅:\n\n🩻 *الوحدة المختصة:* ${radType}\n\n💡 لمعرفة التسعيرة اكتب *تسعيرة*، أو لحجز موعد اكتب *حجز*.`
        };
    }
    return { found: false };
}

async function sendOffers(sock, jid, customCaption = offersText) {
    try {
        await sock.sendMessage(jid, {
            image: { url: OFFERS_IMAGE_URL },
            caption: customCaption
        });
    } catch (err) {
        await sock.sendMessage(jid, { text: customCaption });
    }
}

async function processBotReply(sock, sender, originalRawText, pushName, patientPhone) {
    const rawText = cleanCopiedPrefix(originalRawText);
    const normText = normalizeArabic(rawText);

    // الخروج أو الإلغاء
    if (normText === '0' || normText === 'قائمه' || normText === 'القائمه' || normText === 'رجوع' || normText === 'الغاء') {
        waitingForTestMap.delete(sender);
        bookingStateMap.delete(sender);
        await sock.sendMessage(sender, { text: mainMenuText });
        return;
    }

    // 2. نظام الحجز التفاعلي
    if (bookingStateMap.has(sender)) {
        const bState = bookingStateMap.get(sender);
        if (bState.step === 1) {
            bState.name = rawText;
            bState.step = 2;
            await sock.sendMessage(sender, { text: "2️⃣ تفضل بكتابة *عمر المريض*:" });
            return;
        }
        if (bState.step === 2) {
            bState.age = rawText;
            bState.step = 3;
            await sock.sendMessage(sender, { text: "3️⃣ ما هي *العيادة المطلوبة* (أو اسم الطبيب / الفحص / العملية)؟" });
            return;
        }
        if (bState.step === 3) {
            bState.clinic = rawText;
            bState.step = 4;
            await sock.sendMessage(sender, { text: "4️⃣ ما هي *الفترة المطلوبة* للزيارة؟\n(اكتب: *صباحية* أو *مسائية*)" });
            return;
        }
        if (bState.step === 4) {
            bState.shift = rawText;
            bState.step = 5;
            await sock.sendMessage(sender, { text: "5️⃣ يرجى كتابة *رقم الهاتف* للتواصل وتأكيد الموعد:" });
            return;
        }
        if (bState.step === 5) {
            bState.phone = rawText;
            bState.step = 6;
            await sock.sendMessage(sender, { text: "6️⃣ أخيراً، يرجى كتابة *عنوان المريض* (المديرية / الحي):" });
            return;
        }
        if (bState.step === 6) {
            bState.address = rawText;
            bookingStateMap.delete(sender);
            await sock.sendMessage(sender, {
                text: `✅ *تم تسجيل طلب الحجز بنجاح في مستشفى الأنهار التخصصي!*\n\n📋 *ملخص بيانات الحجز:*\n- *الاسم:* ${bState.name}\n- *العمر:* ${bState.age}\n- *العيادة/الخدمة:* ${bState.clinic}\n- *الفترة:* ${bState.shift}\n- *رقم الهاتف:* ${bState.phone}\n- *العنوان:* ${bState.address}\n\n🩺 تم إرسال بياناتك إلى مشرف الحجوزات، وسيتم التواصل معك قريباً لتأكيد الموعد.\n📞 للاستفسار المباشر: *771422070*\n\nنتمنى لكم دوام الصحة والعافية ❤️`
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

    // 3. اختيارات القائمة الرئيسية (1 إلى 8)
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
        if (normText.includes('سلام')) {
            await sock.sendMessage(sender, {
                text: "وعليكم السلام ورحمة الله وبركاته 🌸\nأهلاً وسهلاً بك في *مستشفى الأنهار التخصصي* بالحديدة 🏥\n*صحتكم مسؤوليتنا ❤️*\n\n" + menuOptionsOnly
            });
            return;
        }
        if (['صباح', 'صباحك', 'صباحو'].some(k => normText.includes(k))) {
            await sock.sendMessage(sender, {
                text: "صباح الخير والنور والعافية والسرور ☀️\nأهلاً وسهلاً بك في *مستشفى الأنهار التخصصي* بالحديدة 🏥\n*صحتكم مسؤوليتنا ❤️*\n\n" + menuOptionsOnly
            });
            return;
        }
        if (['مساء', 'مسائك', 'مساءك', 'مساءو'].some(k => normText.includes(k))) {
            await sock.sendMessage(sender, {
                text: "مساء الخير والنور والعافية والسرور 🌙\nأهلاً وسهلاً بك في *مستشفى الأنهار التخصصي* بالحديدة 🏥\n*صحتكم مسؤوليتنا ❤️*\n\n" + menuOptionsOnly
            });
            return;
        }
        await sock.sendMessage(sender, {
            text: "مرحباً بك وأهلاً وسهلاً في *مستشفى الأنهار التخصصي* بالحديدة 🌹🏥\n*صحتكم مسؤوليتنا ❤️*\n\n" + menuOptionsOnly
        });
        return;
    }

    const textWithoutGreeting = stripGreetings(rawText) || rawText;
    const userCanonical = toCanonicalWordsString(textWithoutGreeting);
    const cleanNorm = normalizeArabic(textWithoutGreeting);

    // 5. الاعتذار عن الرنين والقسطرة
    if (cleanNorm.includes('رنين') || matchKeyword(userCanonical, 'mri')) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: "نعتذر منك عزيزي المراجع، أشعة *الرنين المغناطيسي (MRI)* غير متوفرة حالياً في مستشفى الأنهار التخصصي.\n\n✅ ولكن يتوفر لدينا مركز متكامل للأشعة التشخيصية يعمل *24 ساعة* ويضم:\n- أحدث جهاز أشعة مقطعية (CT Scan).\n- الأشعة الرقمية السينية (الكشافة - DR).\n- الموجات فوق الصوتية (السونار) والدوبلر الملون.\n- وحدة إيكو القلب (ECHO).\n\nنتمنى لكم دوام الصحة والعافية ❤️"
        });
        return;
    }
    if (matchKeyword(userCanonical, 'قسطره قلب') || matchKeyword(userCanonical, 'قسطره قلبيه')) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: "نعتذر منك عزيزي المراجع، خدمة *القسطرة القلبية* غير متوفرة حالياً في مستشفى الأنهار التخصصي.\n\n✅ ولكن يتوفر لدينا وحدة إيكو القلب (ECHO)، تخطيط القلب (ECG)، عيادة القلب والباطنية، وقسطرة الأوعية والغسيل الكلوي.\n\nنتمنى لكم دوام الصحة والعافية ❤️"
        });
        return;
    }

    // 6. القيصرية والولادة (عرض 40%)
    if (['قيصريه', 'عمليه قيصريه', 'ولاده قيصريه', 'ولاده طبيعيه', 'عمليات الولاده', 'cesearan', 'normal delivary'].some(k => matchKeyword(userCanonical, k) || cleanNorm.includes('قيصري'))) {
        waitingForTestMap.delete(sender);
        const askedBirth = extractAskedItem(textWithoutGreeting);
        await sock.sendMessage(sender, {
            text: `نعم عزيزي المراجع، تتوفر لدينا *${askedBirth}* في *مستشفى الأنهار التخصصي* بإشراف كادر نسائي متخصص (*د. رشا فارع* - أخصائية أمراض النساء والولادة) ✅\n\n` +
                  `🎉 *ويسرنا أن نقدم لكم العرض الحصري لعمليات الولادة وعيادة النساء والولادة:*\n` +
                  `✅ *عمليات الولادة (العملية القيصرية والولادة الطبيعية): خصم 40%*\n` +
                  `✅ *المعاينة والاستشارة:* مجاناً 100%\n` +
                  `✅ *فحص السونار:* خصم 50%\n` +
                  `✅ *الفحوصات المخبرية:* خصم 30%\n` +
                  `✅ *صرف العلاج مجاناً:* يومي الإثنين والخميس\n\n` +
                  `📞 لتأكيد الحجز والاستفادة من العرض اكتب كلمة *حجز* أو الرقم *9*، أو تواصل مع المشرف: *771422070*.`
        });
        return;
    }

    // 7. عرض د. منير الوصابي للعمليات
    if (['فتق', 'فتاق', 'بواسير', 'زائده', 'زايده', 'مراره', 'شق شرجي', 'شرخ شرجي', 'hernia', 'hemorrhoidectomy', 'appendectomy', 'cholecystectomy'].some(k => matchKeyword(userCanonical, k))) {
        waitingForTestMap.delete(sender);
        const askedSurg = extractAskedItem(textWithoutGreeting, 'عملية');
        const moneerOfferCaption =
            `نعم عزيزي المراجع، يتوفر لدينا *${askedSurg}* في *مستشفى الأنهار التخصصي* بإشراف الاستشاري *د. منير الوصابي* (استشاري الجراحة العامة والأوعية الدموية) ✅\n\n` +
            `🎉 *ويسرنا أن نقدم لكم عرض نهاية العام الحصري للعمليات الجراحية مع د. منير الوصابي:*\n` +
            `✅ *المعاينة مجاناً!*\n` +
            `✅ *باقة العمليات الجراحية بـ (130,000 ريال فقط!) وتشمل:*\n` +
            `(1. الزائدة | 2. الفتق | 3. البواسير | 4. الشق الشرجي).\n` +
            `📦 *تشمل الباقة:* (العملية + رقود يومين + الفحوصات + الأشعة + تخطيط القلب + التخدير + المستلزمات) ⚠️ الأدوية غير مشمولة.\n` +
            `*(كما تتوفر عمليات استئصال المرارة بأحدث التجهيزات الطبية)*.\n\n` +
            `📞 لتأكيد الحجز والاستفادة من العرض، اكتب كلمة *حجز* أو الرقم *9*، أو تواصل مع المشرف: *771422070*.`;
        await sendOffers(sock, sender, moneerOfferCaption);
        return;
    }

    // 8. بدء الحجز
    if (normText === '9' || ['حجز', 'احجز', 'موعد'].some(k => matchKeyword(userCanonical, k))) {
        waitingForTestMap.delete(sender);
        bookingStateMap.set(sender, { step: 1 });
        await sock.sendMessage(sender, {
            text: "أهلاً بك في خدمة *الحجز الإلكتروني بمستشفى الأنهار التخصصي* 🏥📋\n\nيرجى الإجابة على الأسئلة التالية لإتمام حجزك:\n\n1️⃣ تفضل بكتابة *اسم المريض الثلاثي*:\n*(أو اكتب 0 لإلغاء الحجز)*"
        });
        return;
    }

    // 9. طلب تسعيرة
    if (['تفاصيل', 'سعر', 'اسعار', 'تسعيره', 'تسعير', 'بكم', 'كم سعر', 'تكلفه', 'تكلف', 'مشرف', 'موظف', 'كشفيه'].some(k => matchKeyword(userCanonical, k))) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: "لمعرفة التسعيرة الدقيقة أو تفاصيل أكثر، تم تحويل استفسارك إلى المختص في *مستشفى الأنهار التخصصي* وسيتم الرد عليك قريباً 🩺\n\n📞 كما يمكنك التواصل مباشرة مع رقم المشرف والاستعلامات:\n*771422070*\nأو: *783395352* - *03235270*\n\n💡 *(وإذا كنت ترغب بحجز موعد مباشرة، فقط اكتب كلمة: حجز)*."
        });
        await sock.sendMessage(ADMIN_JID, {
            text: `🚨 *استفسار عن تسعيرة / تفاصيل جديدة*\n\n👤 *اسم المراجع:* ${pushName || 'غير مسجل'}\n📱 *رقم الواتساب:* wa.me/${patientPhone}\n💬 *نص الرسالة:* "${rawText}"`
        });
        return;
    }

    // 10. تفتيت الحصوات والمناظير
    if (forwardToSupervisorKeywords.some(k => matchKeyword(userCanonical, k))) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: `عزيزي المراجع، بخصوص استفسارك عن: "${rawText}"، تم تحويل طلبك مباشرة إلى المشرف المختص في *مستشفى الأنهار التخصصي* لإفادتك بالتفاصيل والرد عليك قريباً 🩺\n\n📞 للتواصل المباشر مع المشرف: *771422070*.`
        });
        await sock.sendMessage(ADMIN_JID, {
            text: `🏥 *استفسار محول للمشرف (تفتيت حصوات / مناظير)*\n\n👤 *اسم المراجع:* ${pushName || 'غير مسجل'}\n📱 *رقم الواتساب:* wa.me/${patientPhone}\n💬 *نص الطلب:* "${rawText}"`
        });
        return;
    }

    // 11. العروض
    if (['عروض', 'عرض', 'تخفيض', 'تخفيضات', 'خصم', 'خصومات', 'باقه'].some(k => matchKeyword(userCanonical, k))) {
        waitingForTestMap.delete(sender);
        await sendOffers(sock, sender);
        return;
    }

    // 12. البحث في الفحوصات والعمليات
    const catalogMatch = searchMedicalCatalog(userCanonical, textWithoutGreeting);
    if (catalogMatch.found) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, { text: catalogMatch.reply });
        return;
    }

    // إذا كتب فحص دم
    if (matchKeyword(userCanonical, 'دم') && (waitingForTestMap.get(sender) || matchKeyword(userCanonical, 'فحص') || matchKeyword(userCanonical, 'تحليل'))) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: `نعم عزيزي المراجع، يتوفر لدينا *فحص الدم* في المختبر الطبي المركزي وبنك الدم بمستشفى الأنهار التخصصي (يعمل 24/7) ✅:\n\n🔬 *تفاصيل الفحص المتوفر:*\nفحص الدم العام الشامل (CBC / Hb / TWBC / Platelets / ESR)\n\n💡 لمعرفة السعر الدقيق اكتب *تسعيرة*، أو لحجز موعد اكتب *حجز*، أو تواصل مع مباشر المختبر: *03226277*.`
        });
        return;
    }

    // 13. البحث عن طبيب بالاسم أو التخصص
    const matchedByName = [];
    const matchedBySpec = [];
    for (const doc of doctorsDB) {
        if (doc.nameKeywords.some(kw => matchKeyword(userCanonical, kw))) {
            matchedByName.push(doc);
        } else if (doc.specKeywords.some(kw => matchKeyword(userCanonical, kw))) {
            matchedBySpec.push(doc);
        }
    }
    if (matchedByName.length > 0) {
        waitingForTestMap.delete(sender);
        const doc = matchedByName[0];
        const footerNote = doc.isInpatientOnly
            ? "\n\n🩺 متواجد للمتابعة اليومية لرقود مرضى الكلى وحالات الفشل الكلوي، وتحت الاستدعاء لأي حالة طارئة 24 ساعة.\n📞 للتواصل والاستفسار: *771422070*."
            : "\n\n🕒 *أوقات دوام العيادات:* صباحاً (8 ص - 1 ظ) ومساءً (4 ع - 8 م) وتحت الاستدعاء 24 ساعة.\n💡 لحجز موعد مباشر اكتب كلمة *حجز*، أو لمعرفة الكشفية اكتب *تسعيرة*.";
        await sock.sendMessage(sender, {
            text: `نعم عزيزي المراجع، يتواجد لدينا في *مستشفى الأنهار التخصصي* ${doc.role} ✅:\n\n` +
                  matchedByName.map(d => d.info).join("\n\n") +
                  footerNote
        });
        return;
    }
    if (matchedBySpec.length > 0) {
        waitingForTestMap.delete(sender);
        const onlyInpatient = matchedBySpec.every(d => d.isInpatientOnly);
        const footerNote = onlyInpatient
            ? "\n\n🩺 متواجد للمتابعة اليومية لرقود مرضى الكلى وحالات الفشل الكلوي، وتحت الاستدعاء لأي حالة طارئة 24 ساعة.\n📞 للتواصل والاستفسار: *771422070*."
            : "\n\n🕒 *أوقات دوام العيادات:* صباحاً (8 ص - 1 ظ) ومساءً (4 ع - 8 م) وتحت الاستدعاء 24 ساعة.\n💡 لحجز موعد مباشر اكتب كلمة *حجز*، أو لمعرفة الكشفية اكتب *تسعيرة*.";
        await sock.sendMessage(sender, {
            text: "نعم عزيزي المراجع، يتوفر لدينا هذا التخصص في *مستشفى الأنهار التخصصي* بإشراف ✅:\n\n" +
                  matchedBySpec.map(d => d.info).join("\n\n") +
                  footerNote
        });
        return;
    }

    // 14. انتظار فحص مخبري خاص
    if (waitingForTestMap.get(sender)) {
        waitingForTestMap.delete(sender);
        await sock.sendMessage(sender, {
            text: `عزيزي المراجع، بخصوص استفسارك عن فحص "${textWithoutGreeting}"، تم تحويل طلبك مباشرة إلى مشرف المختبر في *مستشفى الأنهار التخصصي* للتأكد من توفره وتسعيرته والرد عليك فوراً 🔬🩺\n\n📞 كما يمكنك التواصل مع مباشر المختبر: *03226277* أو المشرف: *771422070*.`
        });
        await sock.sendMessage(ADMIN_JID, {
            text: `🔬 *استفسار عن فحص خاص (محول من البوت)*\n\n👤 *اسم المراجع:* ${pushName || 'غير مسجل'}\n📱 *رقم الواتساب:* wa.me/${patientPhone}\n💬 *الفحص المطلوب:* "${textWithoutGreeting}"`
        });
        return;
    }

    // 15. استفسارات فحص / عملية عامة
    if (['فحص', 'فحوصات', 'تحليل', 'تحاليل', 'مختبر'].some(k => matchKeyword(userCanonical, k))) {
        const genericWords = ['هل', 'في', 'فيه', 'عندك', 'عندكم', 'لديكم', 'يتوفر', 'متوفر', 'موجود', 'توجد', 'يوجد', 'فحص', 'فحوصات', 'تحليل', 'تحاليل', 'مختبر', 'مستشفي', 'تعملون', 'تعملو', 'تسوون', 'تسوو', 'اريد', 'ابغي', 'اشتي', 'لو', 'سمحت', '؟', '?'];
        const words = userCanonical.trim().split(/\s+/);
        const specificWords = words.filter(w => !genericWords.includes(w) && w.length > 1);
        if (specificWords.length === 0) {
            waitingForTestMap.set(sender, true);
            await sock.sendMessage(sender, {
                text: "نعم عزيزي المراجع، المختبر المركزي يعمل على مدار 24 ساعة 🧪\n\n*تفضل بكتابة اسم الفحص أو التحليل (بالعربي أو الإنجليزي) الذي تود الاستفسار عنه:*"
            });
            return;
        }
    }

    // 16. أقسام عامة
    if (matchKeyword(userCanonical, 'عياده') || matchKeyword(userCanonical, 'عيادات')) { await sock.sendMessage(sender, { text: clinicsText }); return; }
    if (['عنايه', 'طوارئ', 'اسعاف', 'حرجه', 'حضانه', 'خدج'].some(k => matchKeyword(userCanonical, k))) { await sock.sendMessage(sender, { text: criticalUnitsText }); return; }
    if (['اطباء', 'دكاتره', 'استشاريين', 'طبيب', 'دكتور'].some(k => matchKeyword(userCanonical, k))) { await sock.sendMessage(sender, { text: allDoctorsText }); return; }
    if (['اقسام', 'قسم', 'رقود', 'وحدات'].some(k => matchKeyword(userCanonical, k))) { await sock.sendMessage(sender, { text: surgeriesAndDepartmentsText }); return; }
    if (['دوام', 'اوقات', 'متي يفتح', 'ساعات', 'صيدليه', 'علاج', 'ادويه'].some(k => matchKeyword(userCanonical, k))) { await sock.sendMessage(sender, { text: workingHoursText }); return; }
    if (['عنوان', 'موقع', 'وين', 'اين', 'شارع', 'رقم', 'ارقام', 'تواصل', 'تلفون', 'فيس', 'فيسبوك', 'انترنت', 'رابط'].some(k => matchKeyword(userCanonical, k))) { await sock.sendMessage(sender, { text: contactAndLocationText }); return; }

    // 17. طلب خدمة أو مساعدة
    if (['خدمه', 'خدمات', 'مساعده', 'استفسار', 'سؤال', 'تقدمون', 'توفرون'].some(k => matchKeyword(userCanonical, k))) {
        await sock.sendMessage(sender, {
            text: "أهلاً بك عزيزي المراجع، نتشرف بخدمتك وتلبية طلبك في *مستشفى الأنهار التخصصي* 🏥❤️\n\nتفضل بكتابة اسم الخدمة أو الفحص أو العملية التي تود الاستفسار عنها مباشرة، أو اختر رقم القسم من القائمة التالية:\n\n" + menuOptionsOnly
        });
        return;
    }

    // =========================================================================
    // 18 & 19. الرد الذكي المعتمد للمساعد الطبي بمستشفى الأنهار (Google Gemini Flash)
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

    // الرد الاحتياطي التلقائي في حال تعذر الاتصال بالذكاء الاصطناعي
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

    setTimeout(async () => {
        if (!sock.authState.creds.registered) {
            try {
                const code = await sock.requestPairingCode("967735539107");
                fs.writeFileSync('./code.txt', code);
                console.log('\n======================================================');
                console.log(`🔑 كود ربط الواتساب لهاتف المستشفى هو: [ ${code} ]`);
                console.log('تم حفظ الكود أيضاً في ملف code.txt في قائمة الملفات لسهولة النسخ.');
                console.log('طريقة التفعيل: افتح واتساب المستشفى > الأجهزة المرتبطة > ربط جهاز > الربط برقم الهاتف بدلاً من ذلك > وأدخل هذا الكود.');
                console.log('======================================================\n');
            } catch (err) {
                console.error('خطأ أثناء طلب Pairing Code:', err.message);
            }
        }
    }, 4000);

    try { if (broadcast) broadcast.init(sock); } catch (e) {}

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
            console.log('\n======================================================');
            console.log('🔗 اضغط على هذا الرابط لفتح الباركود كصورة واضحة ومسحها بالكاميرا:');
            console.log('https://api.qrserver.com/v1/create-qr-code/?size=350x350&margin=20&data=' + encodeURIComponent(qr));
            console.log('======================================================\n');
        }
        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                console.log('🔄 تم تسجيل الخروج، جاري مسح الجلسة القديمة لإنشاء باركود جديد...');
                try {
                    fs.rmSync('./auth_info', { recursive: true, force: true });
                } catch (e) {}
                setTimeout(startBot, 3000);
            } else {
                console.log('⚠️ جاري إعادة الاتصال التلقائي...');
                setTimeout(startBot, 3000);
            }
        } else if (connection === 'open') {
            console.log('\n✅ تم تشغيل بوت مستشفى الأنهار التخصصي بنجاح وهو يعمل الآن 24/7!\n');
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const msg of messages) {
            if (!msg.message || msg.key.fromMe) continue;
            const sender = msg.key.remoteJid;
            if (!sender || sender === 'status@broadcast' || sender.endsWith('@g.us') || sender.endsWith('@newsletter')) continue;

            try { if (broadcast && await broadcast.handle(sock, msg)) continue; } catch (e) { console.log('Broadcast error:', e.message); }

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

// ==========================================================
// 🧹 نظام التنظيف الذكي والآمن للمساحة والذاكرة (يعمل كل ساعتين)
// ==========================================================
function autoCleanStorage() {
    try {
        if (fs.existsSync('./.npm')) fs.rmSync('./.npm', { recursive: true, force: true });
        if (fs.existsSync('./.cache')) fs.rmSync('./.cache', { recursive: true, force: true });
        waitingForTestMap.clear();
        bookingStateMap.clear();
    } catch (err) {}
}
setInterval(autoCleanStorage, 2 * 60 * 60 * 1000);
