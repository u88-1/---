# מסכם מסמכים (DictaLM + Tauri)

תוכנת Windows עצמאית: מעלים קובץ Word, ומקבלים סיכום ממודל DictaLM שרץ מקומית על המחשב.
התוכנה מורידה בעצמה את המנוע (llama.cpp) ואת המודל (מ-Hugging Face). אין צורך ב-LM Studio.

## בנייה מקומית (פעם ראשונה)

דרישות: Rust (https://rustup.rs), Visual Studio Build Tools עם "Desktop development with C++", ו-WebView2 (מותקן ב-Windows 10/11).

```
cargo install tauri-cli --version "^2" --locked
cargo tauri icon app-icon.png
cargo tauri dev        # הרצה לבדיקה
cargo tauri build      # בנייה סופית
```

התוצרים:
- קובץ התקנה: `src-tauri/target/release/bundle/nsis/*-setup.exe`
- קובץ exe ישיר: `src-tauri/target/release/dicta-summarizer.exe`

## פרסום ב-GitHub (בנייה אוטומטית)

1. מעלים את כל התיקייה למאגר חדש (כולל `app-icon.png`).
2. יוצרים תג גרסה:
```
git tag v0.1.0
git push origin v0.1.0
```
3. GitHub Actions בונה ומצרף את קובץ ה-setup.exe ל-Releases. משם כולם מורידים.

## שימוש

1. לשונית "מודלים ומנוע": מורידים מנוע (Vulkan אם יש כרטיס מסך, אחרת CPU).
2. מחפשים DictaLM או לוחצים על הכפתור המוכן, ומורידים גרסה (Q4_K_M מומלץ). המודל הגדול כבד, ולכן יש גם גרסאות 1.7B קטנות.
3. לוחצים "טען" ברשימת המודלים שהורדו.
4. לשונית "סיכום": בוחרים קובץ docx, מגדירים אורך וסגנון, ולוחצים "סכם".

הנתונים נשמרים ב-`%APPDATA%\com.dictasummarizer.app` (מודלים, מנוע ו-`server.log` לאבחון תקלות).

## הערות

- התוכנה לא חתומה דיגיטלית, ולכן Windows SmartScreen עלול להציג אזהרה בהפעלה הראשונה.
- בדוק את רישיון המודל בדף שלו ב-Hugging Face לפני הפצה.
- מסמכים ארוכים מסוכמים בשיטת Map-Reduce: סיכום לכל חלק ואז איחוד.
