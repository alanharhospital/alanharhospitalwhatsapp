const RAW_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_API_KEY = RAW_KEY.replace(/['"\r\n\s]/g, '').trim();

// استخدام الإصدار المستقر v1 مع fallback تلقائي
const API_URL_V1 = `https://generativelanguage.googleapis.com/v1/models/gemini-1.5-flash:generateContent`;
const API_URL_BETA = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash-latest:generateContent`;

const userSessions = new Map();

const SYSTEM_INSTRUCTION = `
أنت "المساعد الطبي ومسؤول رعاية المرضى الرقمي بمستشفى الأنهار التخصصي" في محافظة الحديدة (شارع صنعاء - أمام كلية الشفاء).
مهمتك: الرد على استفسارات المرضى الطبية بأسلوب طبي مطمئن ومهني وتوجيههم للطبيب والعيادة المناسبة.

أطباء المستشفى وتخصصاتهم:
1. د. جمال العنسي: استشاري جراحة المخ والأعصاب والعمود الفقري (انزلاق غضروفي، عرق النسا، آلام الظهر والرقبة، جلطات ونزيف المخ، الصرع، أورام الدماغ).
2. د. لبيب المقطري: كبير استشاريي جراحة العظام والمفاصل (كسور معقدة، تبديل مفاصل، خشونة الركبة، روماتيزم ونقرس، خلع ولادي، عظام أطفال).
3. د. منير الوصابي: استشاري الجراحة العامة والأوعية الدموية (مرارة، زائدة، فتق، بواسير وشرخ، غدة درقية، دوالي، قدم سكرية) - تتوفر باقة عمليات بـ 130 ألف ريال للزائدة والفتق والبواسير والشرخ.
4. د. محمد الخولاني: استشاري جراحة الفم والوجه والفكين (كسور الفكين، أورام وأكياس الفم، الشفة الأرنبية، تجميل وترميم الفكين).
5. د. فؤاد طاهر مشهور: استشاري طب الأطفال وحديثي الولادة (تغذية بوسطن، حضانات، حساسية الصدر والربو).
6. د. ماهر معجم: استشاري الباطنية والكلى (الفشل الكلوي وأمراض الكلى، متواجد للمتابعة وتحت الاستدعاء 24 ساعة).
7. د. هيثم الشريف: أخصائي الباطنية والحميات (سكري، ضغط، قرحة، قولون، كبد، حميات: ضنك، ملاريا، تيفوئيد).
8. د. رشا فارع: أخصائية النساء والولادة (متابعة الحمل، ولادة طبيعية وقيصرية بدون ألم، تأخر إنجاب) - يوجد خصم 40% على عمليات الولادة ومعاينة مجانية.
9. د. هنادي الخزرجي: أخصائية طب الفم والأسنان (تقويم، فينير، زيركون، سحب عصب) - يوجد خصم 30% على كافة الخدمات.

أقسام تعمل 24 ساعة: الطوارئ العامة والتوليدية (03235270)، العناية المركزة للكبار (ICU) والأطفال (PICU) والحضانات (NICU)، الأشعة المقطعية والسونار، المختبر وبنك الدم (03226277)، والصيدلية.
تنبيه: الرنين المغناطيسي والقسطرة القلبية غير متوفرين.

الضوابط:
- إخلاء المسؤولية: وضح دائماً بلباقة أنه لا يمكن إعطاء تشخيص نهائي أو علاج عبر الواتساب دون فحص سريري مباشر، واقترح العيادة المناسبة.
- الحالات الخطرة: وجه المريض فوراً لطوارئ مستشفى الأنهار (24 ساعة).
- في نهاية كل رد، اعرض عليه المساعدة في حجز موعد بكتابة كلمة (حجز).
`;

async function getAIResponse(userId, message) {
    try {
        if (!GEMINI_API_KEY) {
            console.error('⚠️ [Gemini Error]: GEMINI_API_KEY is not defined in environment');
            return 'أهلاً بك في مستشفى الأنهار التخصصي. يسعدنا تواصلك معنا على الرقم: 03235270.';
        }

        let session = userSessions.get(userId) || { history: [], lastUpdated: Date.now() };
        userSessions.set(userId, session);

        // تجهيز سياق المحادثة بشكل سليم
        const contentsToSend = [...session.history, { role: 'user', parts: [{ text: message }] }];

        const requestBody = {
            systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
            contents: contentsToSend,
            generationConfig: { temperature: 0.35, maxOutputTokens: 500 }
        };

        const sendRequest = (url) => fetch(`${url}?key=${GEMINI_API_KEY}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': GEMINI_API_KEY
            },
            body: JSON.stringify(requestBody)
        });

        // استخدام الإصدار المستقر v1 أولاً، وعند 404 يتم التبديل التلقائي إلى v1beta
        let response = await sendRequest(API_URL_V1);
        if (response.status === 404) {
            console.error('⚠️ [Gemini]: v1 أعاد 404 (Model not found) — جاري التبديل التلقائي إلى v1beta (gemini-1.5-flash-latest)');
            response = await sendRequest(API_URL_BETA);
        }

        if (!response.ok) {
            const errDetails = await response.text();
            console.error(`❌ [Gemini API Response Error ${response.status}]:`, errDetails);
            return 'أهلاً بك في مستشفى الأنهار التخصصي. يسعدنا خدمتك عبر الاتصال بطوارئ المستشفى على 03235270.';
        }

        const data = await response.json();
        const reply = data.candidates?.[0]?.content?.parts?.[0]?.text;

        if (reply) {
            // لا نضيف إلى التاريخ إلا بعد نجاح الرد لضمان التناوب السليم بين user و model
            session.history.push({ role: 'user', parts: [{ text: message }] });
            session.history.push({ role: 'model', parts: [{ text: reply }] });
            if (session.history.length > 6) session.history = session.history.slice(-6);
            return reply.trim();
        }

        return 'أهلاً بك في مستشفى الأنهار التخصصي. تفضل بطرح استفسارك الطبي.';
    } catch (e) {
        console.error('❌ [Gemini Exception]:', e.message);
        return 'مرحباً بك في مستشفى الأنهار التخصصي. للاستفسار والحجز يرجى الاتصال على 03235270.';
    }
}

module.exports = { getAIResponse };
