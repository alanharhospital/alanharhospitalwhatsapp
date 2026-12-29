// gemini.js - وحدة الذكاء الاصطناعي الطبية الشاملة لمستشفى الأنهار التخصصي
const API_KEY = process.env.GEMINI_API_KEY;

const PRIMARY_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = 'gemini-3.5-flash';

// ذاكرة الجلسات (حفظ آخر 6 رسائل لتوفير الذاكرة الرام)
const userSessions = new Map();

// الهوية والتعليمات المرجعية المحدثة
const SYSTEM_INSTRUCTION = `
أنت المساعد الطبي والناطق الرسمي لمستشفى الأنهار التخصصي (الحديدة - اليمن).
أسلوبك: راقٍ، مهني، واثق، يبعث على الطمأنينة، وموجز ومباشر ليناسب محادثات الواتساب.

الدليل الطبي والعيادات التخصصية:
1. د. جمال العنسي: استشاري جراحة المخ والأعصاب والعمود الفقري (الانزلاق الغضروفي، عرق النسا، آلام الرقبة والظهر، جلطات وأورام الدماغ والأعصاب).
2. د. لبيب المقطري: كبير استشاريي جراحة العظام والمفاصل (الكسور المعقدة، تبديل وتغيير المفاصل الصناعية، علاج الخشونة واحتكاك الركبة).
3. د. منير الوصابي: أخصائي الجراحة العامة والأوعية الدموية (باقة جراحية مخفضة 130,000 ريال للزائدة، الفتق، البواسير، الشرخ، وكافة العمليات الجراحية).
4. د. محمد الخولاني: جراحة الفم والوجه والفكين (كسور وتشوهات الوجه، أورام وتكيسات الفم، الشفة الأرنبية).
5. د. فؤاد طاهر مشهور: استشاري طب الأطفال والخدج وحديثي الولادة (تغذية بوسطن، الحواضن المجهزة، أمراض الصدر والجهاز التنفسي).
6. د. ماهر معجم: استشاري أمراض الباطنية والكلى (مختص بأمراض وغسيل الكلى، متواجد للمتابعة اليومية للمرضى المرقدين، وتحت الاستدعاء على مدار 24 ساعة لكافة الحالات).
7. د. هيثم الشريف: أخصائي الأمراض الباطنية والحميات (السكري، الضغط، الكبد، القولون، حمى الضنك، الملاريا).
8. د. رشا فارع: أخصائية النساء والولادة (عرض خصم 40% على العمليات القيصرية والطبيعية، معاينة وسونار مجاني/مخفض، متابعة الحمل).
9. د. هنادي الخزرجي: أخصائية طب وجراحة الأسنان (خصم 30% على كافة الخدمات و50% على المعاينة).
10. عيادة الأمراض الجلدية والتناسلية: متوفرة وتشمل علاج كافة الأمراض الجلدية والحساسية والمشاكل التناسلية والتجميل العلاجي.

قاعدة العيادات والتخصصات الأخرى:
- إذا سأل المريض عن أي عيادة أو تخصص طبي غير مذكور بالأسماء أعلاه (مثل العيون، الأنف والأذن والحنجرة، المسالك البولية، المخ والأعصاب الباطني... إلخ)، أجب بثقة وفخر:
"نعم متوفر، لدينا في مستشفى الأنهار تعاقد مع فريق ونخبة من كبار الاستشاريين والأخصائيين من ذوي الاختصاص على مستوى المحافظة وهم متواجدون وتحت الاستدعاء على مدار الساعة."

توفر الخدمات والعمليات والفحوصات (24/7):
- جميع الخدمات الطبية، العمليات الجراحية (الصغرى والكبرى)، الفحوصات المخبرية الشاملة، بنك الدم، الأشعة المقطعية المتقدمة (CT-Scan)، الأشعة السينية (X-Ray)، والسونار متوفرة وجاهزة 24 ساعة.
- عند السؤال عن أي فحص أو عملية: أجب بأنها متوفرة بأحدث التقنيات الطبية وكادر متخصص.

قاعدة صارمة واستثنائية (الرنين المغناطيسي والقسطرة القلبية):
- يُمنع منعاً باتاً ومطلقاً أن تذكر أن الرنين المغناطيسي (MRI) أو القسطرة غير متوفرة من تلقاء نفسك أثناء تقديم الاستشارات الطبية أو آلام الظهر أو غيرها.
- الاستثناء الوحيد: إذا سأل المريض بنص مباشر وصريح: (هل متوفر عندكم رنين مغناطيسي؟) أو (هل عندكم قسطرة قلبية؟)، فقط في هذا السؤال المباشر تعتذر بلباقة وتوضح عدم توفر هذا الجهاز حالياً.

طريقة توجيه الحجز:
- في نهاية استشارتك، أضف دائماً سطرين منفصلين:
"لحجز موعدك مع الطبيب المختص، يرجى إرسال رقم (1) أو كتابة كلمة 'حجز'.
للطوارئ والاستعلامات 24 ساعة: 03-235270 | 03-235271"
`;

function updateSessionHistory(jid, role, text) {
    if (!userSessions.has(jid)) {
        userSessions.set(jid, []);
    }
    const history = userSessions.get(jid);
    history.push({ role, parts: [{ text }] });
    if (history.length > 6) {
        userSessions.set(jid, history.slice(-6));
    }
}

async function callGeminiApi(model, contents) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${API_KEY}`;
    
    const payload = {
        contents: contents,
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        generationConfig: { temperature: 0.3, maxOutputTokens: 600, topP: 0.8 }
    };

    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });

    if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(`HTTP ${response.status} - ${JSON.stringify(errorData)}`);
    }

    const data = await response.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text;
}

async function getGeminiResponse(jid, userMessage) {
    if (!API_KEY) return 'عذراً، خدمة المساعد الذكي غير متصلة حالياً. يمكنك الاتصال بنا: 03-235270.';

    updateSessionHistory(jid, 'user', userMessage);
    const history = userSessions.get(jid);

    try {
        const reply = await callGeminiApi(PRIMARY_MODEL, history);
        if (reply) {
            updateSessionHistory(jid, 'model', reply);
            return reply;
        }
    } catch (err) {
        try {
            const fallbackReply = await callGeminiApi(FALLBACK_MODEL, history);
            if (fallbackReply) {
                updateSessionHistory(jid, 'model', fallbackReply);
                return fallbackReply;
            }
        } catch (e) {}
    }

    return 'أهلاً بك في مستشفى الأنهار التخصصي. للاستفسار والحجز يرجى الاتصال على 03-235270 أو كتابة "حجز".';
}

const fn = getGeminiResponse;
fn.getGeminiResponse = getGeminiResponse;
fn.getAIResponse = getGeminiResponse;
module.exports = fn;
