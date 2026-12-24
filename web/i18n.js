export const messages = {
  en: {
    language: 'Language', heading: 'Browse government schemes',
    notice: 'Haq Mera AI is an independent guide. Confirm current details and eligibility with the official source.',
    search: 'Search schemes', retry: 'Try again', loading: 'Loading schemes…',
    error: 'Could not load schemes. Please try again.', empty: 'No matching schemes.',
    count: n => n === 1 ? '1 scheme' : `${n} schemes`,
    source: 'Official source', english: 'English', central: 'Central', west_bengal: 'West Bengal',
  },
  hi: {
    language: 'भाषा', heading: 'सरकारी योजनाएँ देखें',
    notice: 'हक़ मेरा एआई एक स्वतंत्र मार्गदर्शक है। नवीनतम जानकारी और पात्रता की पुष्टि आधिकारिक स्रोत से करें।',
    search: 'योजनाएँ खोजें', retry: 'फिर से कोशिश करें', loading: 'योजनाएँ लोड हो रही हैं…',
    error: 'योजनाएँ लोड नहीं हो सकीं। फिर से कोशिश करें।', empty: 'कोई मिलती-जुलती योजना नहीं मिली।',
    count: n => `${new Intl.NumberFormat('hi').format(n)} योजनाएँ`,
    source: 'आधिकारिक स्रोत', english: 'अंग्रेज़ी', central: 'केंद्र', west_bengal: 'पश्चिम बंगाल',
  },
  bn: {
    language: 'ভাষা', heading: 'সরকারি প্রকল্প দেখুন',
    notice: 'হক মেরা এআই একটি স্বাধীন নির্দেশিকা। বর্তমান তথ্য ও যোগ্যতা সরকারি উৎস থেকে যাচাই করুন।',
    search: 'প্রকল্প খুঁজুন', retry: 'আবার চেষ্টা করুন', loading: 'প্রকল্পের তথ্য লোড হচ্ছে…',
    error: 'প্রকল্পের তথ্য লোড করা যায়নি। আবার চেষ্টা করুন।', empty: 'মিলে যাওয়া কোনো প্রকল্প পাওয়া যায়নি।',
    count: n => `${new Intl.NumberFormat('bn').format(n)}টি প্রকল্প`,
    source: 'সরকারি উৎস', english: 'ইংরেজি', central: 'কেন্দ্রীয়', west_bengal: 'পশ্চিমবঙ্গ',
  },
};
