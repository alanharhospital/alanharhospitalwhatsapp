module.exports = {
  // رقمك الشخصي (غير رقم البوت) مع رمز الدولة، بدون + وبدون أصفار
  adminNumbers: ['967771422070', '62655519789059'],

  dailyLimit: 100,                 // أقصى عدد رسائل في اليوم
  minDelaySec: 6,                  // أقل فاصل بين رسالتين
  maxDelaySec: 15,                 // أكبر فاصل
  batchSize: 20,                   // استراحة بعد كل 20 رسالة
  batchPauseMinSec: 120,
  batchPauseMaxSec: 300,
  maxConsecutiveFails: 5,          // إيقاف تلقائي بعد 5 فشل متتالي

  // كلمات مطابقة تماماً (الرسالة كلها)
  subscribeWords: ['اشتراك', 'اشتراك بالاعلانات'],
  unsubscribeWords: ['الغاء الاشتراك', 'ايقاف الاعلانات', 'stop'],

  footer: 'لإلغاء الاشتراك أرسل: إلغاء الاشتراك',
};