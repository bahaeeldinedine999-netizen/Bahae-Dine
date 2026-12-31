# بوت الأغاني

بوت تليغرام: كتصيفط ليه سمية مغني، كيعطيك أحسن 40 أغنية ديالو فـ YouTube وكيخدمو وسط الشات. وكيحفظ حتى ملفات الأغاني اللي كتصيفط ليه، باش تسمعهم بلا أنترنيت.

## القلوب

صيفط `/love` للبوت: كيعطيك جوج روابط سرية، واحد ليك وواحد ليها. ملي توافق على الإشعارات، كل قلب كيوصل للتيليفون.

## التركيب

1. **توكن البوت**: فتليغرام حل [@BotFather](https://t.me/BotFather)، صيفط `/newbot` ونقل التوكن.
2. **مفتاح YouTube**: فـ [Google Cloud Console](https://console.cloud.google.com) دير مشروع، فعّل **YouTube Data API v3**، ومن **Credentials** دير **API key**.
3. **النشر**: فـ [Cloudflare](https://dash.cloudflare.com) دير **Workers** جديد من هاد الـ repository. سمية الـ Worker خاصها تكون `music-bot`، وأمر النشر `npx wrangler deploy`.
4. **الأسرار**: فـ Settings ديال الـ Worker زيد `BOT_TOKEN` و `YOUTUBE_API_KEY` من نوع **Secret**. ما تكتبهمش فالكود.
   اختياري: `ALLOWED_USERS` فيه أرقام تليغرام مفروقين بفاصلة، باش يبقى البوت خاص.
5. **التشغيل**: حل `https://<الرابط ديال الـ Worker>/setup` مرة وحدة، ومن بعد صيفط `/start` للبوت.

## للمطورين

`npm test` كيخدم الـ Worker محليا مع Telegram و YouTube وهميين.
