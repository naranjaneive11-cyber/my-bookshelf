import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.join(__dirname, ".env");
const HTML_PATH = path.join(__dirname, "本棚.html");
const CSV_PATH = path.join(__dirname, "読んだ本リスト.csv");
const MD_PATH = path.join(__dirname, "読んだ本まとめ.md");
const COVERS_DIR = path.join(__dirname, "covers");

const NOTION_VERSION = "2022-06-28";

const GENRE_ORDER = [
  "歴史・時代",
  "グルメ・カフェ・日常",
  "青春・スポーツ・お仕事",
  "恋愛",
  "現代小説・人間ドラマ",
  "ミステリー・ファンタジー",
  "自己啓発・教育・ビジネス",
  "エッセイ・ノンフィクション・教養"
];

function loadEnv() {
  const env = {};
  if (!fs.existsSync(ENV_PATH)) return env;
  const lines = fs.readFileSync(ENV_PATH, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    env[key] = val;
  }
  return env;
}

const normalizeTitleKey = (t) => String(t || "").replace(/[\s　]+/g, "").toLowerCase();

function formatUuid(id) {
  const clean = String(id || "").replace(/-/g, "").trim();
  if (/^[0-9a-f]{32}$/i.test(clean)) {
    return `${clean.slice(0, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}-${clean.slice(16, 20)}-${clean.slice(20)}`;
  }
  return id;
}

function readExistingBooksFromHtml() {
  if (!fs.existsSync(HTML_PATH)) return [];
  const html = fs.readFileSync(HTML_PATH, "utf8");
  const match = html.match(/\/\*__BOOKS_START__\*\/([\s\S]*?)\/\*__BOOKS_END__\*\//);
  if (!match) return [];
  const arrMatch = match[1].match(/const\s+INITIAL_BOOKS\s*=\s*(\[[\s\S]*\]);/);
  if (!arrMatch) return [];
  try {
    // JSON互換JS配列リテラルを安全に評価
    return Function(`"use strict"; return (${arrMatch[1]});`)();
  } catch (err) {
    console.warn("既存のメタデータ読み込みをスキップしました:", err.message);
    return [];
  }
}

async function notionFetch(endpoint, apiKey, options = {}) {
  const res = await fetch(`https://api.notion.com/v1${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `Notion API Error (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function resolveDatabaseId(apiKey, configuredId) {
  if (configuredId) {
    const uuid = formatUuid(configuredId);
    try {
      const db = await notionFetch(`/databases/${uuid}`, apiKey, { method: "GET" });
      console.log(`データベース接続OK: 「${db.title?.map(t => t.plain_text).join("") || "Book Reading List"}」`);
      return db.id;
    } catch (err) {
      console.log(`指定ID(${configuredId})での直接取得に失敗(${err.status || err.message})。接続済みデータベースを検索します...`);
    }
  }

  const search = await notionFetch("/search", apiKey, {
    method: "POST",
    body: JSON.stringify({
      filter: { value: "database", property: "object" },
      page_size: 20
    })
  });

  const dbs = search.results || [];
  if (dbs.length === 0) {
    throw new Error(
      "アクセス可能なNotionデータベースが見つかりませんでした。\n" +
      "Notionの『Book Reading List』ページ右上「…」＞「接続（コネクト）」から、作成したインテグレーションを追加してください。"
    );
  }

  const target =
    dbs.find(d => (d.title || []).map(t => t.plain_text).join("").includes("Book")) ||
    dbs[0];
  console.log(`データベースを自動検出: 「${(target.title || []).map(t => t.plain_text).join("")}」`);
  return target.id;
}

async function queryAllPages(apiKey, databaseId) {
  const pages = [];
  let cursor = undefined;
  while (true) {
    const body = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    const res = await notionFetch(`/databases/${databaseId}/query`, apiKey, {
      method: "POST",
      body: JSON.stringify(body)
    });
    pages.push(...(res.results || []));
    if (!res.has_more) break;
    cursor = res.next_cursor;
  }
  return pages;
}

function getPropByNames(props, names, fallbackType) {
  for (const name of names) {
    if (props[name]) return props[name];
  }
  if (fallbackType) {
    return Object.values(props).find(p => p.type === fallbackType) || null;
  }
  return null;
}

function extractText(prop) {
  if (!prop) return "";
  if (prop.type === "title") return (prop.title || []).map(t => t.plain_text).join("").trim();
  if (prop.type === "rich_text") return (prop.rich_text || []).map(t => t.plain_text).join("").trim();
  if (prop.type === "select") return prop.select?.name || "";
  if (prop.type === "multi_select") return (prop.multi_select || []).map(s => s.name).join("・");
  return "";
}

function extractDate(prop) {
  if (!prop || prop.type !== "date" || !prop.date?.start) return "";
  return String(prop.date.start).slice(0, 10);
}

function extractStatus(readProp, dateStr) {
  if (readProp) {
    if (readProp.type === "checkbox") {
      return readProp.checkbox ? "read" : "tsundoku";
    }
    const label = readProp.type === "status"
      ? (readProp.status?.name || "")
      : readProp.type === "select"
        ? (readProp.select?.name || "")
        : "";
    if (/読了|済|完了|もう読んだ|Yes|Done/i.test(label)) return "read";
    if (/読書中|読んで|Reading/i.test(label)) return "reading";
    if (label) return "tsundoku";
  }
  return dateStr ? "read" : "tsundoku";
}

function extractImageUrl(props, page) {
  const imgProp = getPropByNames(props, ["Image", "画像", "表紙", "Cover"], "files");
  if (imgProp && imgProp.type === "files" && imgProp.files?.length > 0) {
    const f = imgProp.files[0];
    if (f.type === "file" && f.file?.url) return f.file.url;
    if (f.type === "external" && f.external?.url) return f.external.url;
  }
  if (page.cover) {
    if (page.cover.type === "file" && page.cover.file?.url) return page.cover.file.url;
    if (page.cover.type === "external" && page.cover.external?.url) return page.cover.external.url;
  }
  return "";
}

async function downloadCoverImage(imageUrl, pageId) {
  if (!imageUrl) return "";
  fs.mkdirSync(COVERS_DIR, { recursive: true });
  const cleanId = pageId.replace(/-/g, "");

  // すでにローカル保存済みの画像があればスキップ
  for (const ext of [".jpg", ".jpeg", ".png", ".webp"]) {
    const existing = path.join(COVERS_DIR, cleanId + ext);
    if (fs.existsSync(existing) && fs.statSync(existing).size > 200) {
      return `covers/${cleanId}${ext}`;
    }
  }

  try {
    const res = await fetch(imageUrl);
    if (!res.ok) return "";
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    let ext = ".jpg";
    if (contentType.includes("png")) ext = ".png";
    else if (contentType.includes("webp")) ext = ".webp";
    else if (imageUrl.toLowerCase().includes(".png")) ext = ".png";
    else if (imageUrl.toLowerCase().includes(".webp")) ext = ".webp";

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 200) return "";

    const outPath = path.join(COVERS_DIR, cleanId + ext);
    fs.writeFileSync(outPath, buf);
    return `covers/${cleanId}${ext}`;
  } catch (err) {
    console.warn(`表紙ダウンロード失敗 (${cleanId}): ${err.message}`);
    return "";
  }
}

// 既知のISBN候補マップ（単行本・文庫本の両方を登録して確実に書影を取得）
const KNOWN_ISBNS = {
  [normalizeTitleKey("何者")]: ["9784101269313", "9784103330615"],
  [normalizeTitleKey("栗は月色、こがね色")]: ["9784022652386"],
  [normalizeTitleKey("おでんオデッセイ")]: ["9784408560328", "9784408538471"],
  [normalizeTitleKey("いただきます。人生が変わる「守衛室の師匠」の教え")]: ["9784799331538"],
  [normalizeTitleKey("自炊男子「人生で大切なこと」が見つかる物語")]: ["9784774513058"],
  [normalizeTitleKey("未だ本能寺にあり")]: ["9784344046467"],
  [normalizeTitleKey("invertⅡ 覗き窓の死角")]: ["9784065405178", "9784065286388"],
  [normalizeTitleKey("invert 城塚翡翠倒叙集")]: ["9784065337899", "9784065237328"],
  [normalizeTitleKey("はちみつ荘のとろけるレシピ")]: ["9784041171363"],
  [normalizeTitleKey("上京物語")]: ["9784799315217", "9784887596900"],
  [normalizeTitleKey("走れ、無印の馬")]: ["9784309032702"],
  [normalizeTitleKey("三日月の武者 山中鹿介伝")]: ["9784065436820", "9784065450239"],
  [normalizeTitleKey("medium 霊媒探偵城塚翡翠")]: ["9784065249710", "9784065170946"],
  [normalizeTitleKey("宝石のこえ")]: ["9784065435274"],
  [normalizeTitleKey("Swish!")]: ["9784198660758"],
  [normalizeTitleKey("ときどき旅に出るカフェ")]: ["9784575522808", "9784575240290"],
  [normalizeTitleKey("桜のような僕の恋人")]: ["9784087455489"],
  [normalizeTitleKey("多類婚姻譚")]: ["9784065429839"],
  [normalizeTitleKey("教授のパン屋さん")]: ["9784591186060", "9784591189900"],
  [normalizeTitleKey("本屋さんのある街で")]: ["9784167925055"],
  [normalizeTitleKey("最後の一色㊤")]: ["9784093867672"],
  [normalizeTitleKey("最後の一色㊦")]: ["9784093867689"],
  [normalizeTitleKey("靴を磨けば心が晴れる")]: ["9784908586101"],
  [normalizeTitleKey("いつか君が運命の人Ⅰ")]: ["9784087448900", "9784087718300"],
  [normalizeTitleKey("いつか君が運命の人Ⅱ")]: ["9784087448917", "9784087718300"],
  [normalizeTitleKey("最果てキッチン")]: ["9784591189283"],
  [normalizeTitleKey("砂時計のくれた恋する時間")]: ["9784049138221"],
  [normalizeTitleKey("株式会社タイムカプセル社")]: ["9784799328415", "9784799318157"],
  [normalizeTitleKey("ギャルにひかれて寺マルシェ")]: ["9784041160312"],
  [normalizeTitleKey("ママはもういないんだ")]: ["9784022521583"],
  [normalizeTitleKey("信念")]: ["9784491059662"],
  [normalizeTitleKey("独眼竜、駆ける")]: ["9784620108858"]
};

const KNOWN_META = {
  [normalizeTitleKey("株式会社タイムカプセル社")]: {
    author: "喜多川 泰",
    genre: "自己啓発・教育・ビジネス",
    desc: "10年前の自分からの手紙を届ける仕事を通じ、人生の再出発を描く感動作。"
  },
  [normalizeTitleKey("ギャルにひかれて寺マルシェ")]: {
    author: "宮島 未奈",
    genre: "青春・スポーツ・お仕事",
    desc: "30歳の酒屋店主とギャル尼僧の同級生らが繰り広げる痛快青春エンタメ小説。"
  },
  [normalizeTitleKey("ママはもういないんだ")]: {
    author: "宇山 佳佑",
    genre: "現代小説・人間ドラマ",
    desc: "亡き妻の手紙と地図を頼りに、売れない俳優が幼い息子と旅に出る家族の感動作。"
  },
  [normalizeTitleKey("信念")]: {
    author: "オレクサンドル・ジンチェンコ",
    genre: "エッセイ・ノンフィクション・教養",
    desc: "ウクライナ代表サッカー選手ジンチェンコが栄光と祖国への想いを綴る自伝。"
  },
  [normalizeTitleKey("独眼竜、駆ける")]: {
    author: "佐々木 功",
    genre: "歴史・時代",
    desc: "摺上原の戦いから秀吉との対峙まで、若き伊達政宗の宿命と絆を描く歴史小説。"
  }
};

async function tryDownloadImageTo(url, fileStem) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
    });
    clearTimeout(timer);
    if (!res.ok) return "";
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("image")) return "";
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 2000) return "";
    let ext = ".jpg";
    if (ct.includes("png")) ext = ".png";
    else if (ct.includes("webp")) ext = ".webp";
    fs.mkdirSync(COVERS_DIR, { recursive: true });
    const outPath = path.join(COVERS_DIR, fileStem + ext);
    fs.writeFileSync(outPath, buf);
    return `covers/${fileStem}${ext}`;
  } catch (_) {
    return "";
  }
}

async function fetchFallbackCover(book, extraIsbn = "") {
  const fileStem = `auto_${book.id.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  for (const ext of [".jpg", ".jpeg", ".png", ".webp"]) {
    const existing = path.join(COVERS_DIR, fileStem + ext);
    if (fs.existsSync(existing) && fs.statSync(existing).size > 2000) {
      return `covers/${fileStem}${ext}`;
    }
  }

  const key = normalizeTitleKey(book.title);
  const isbns = [];
  if (extraIsbn) isbns.push(extraIsbn.replace(/[-\s]/g, ""));
  if (KNOWN_ISBNS[key]) isbns.push(...KNOWN_ISBNS[key]);

  for (const isbn of isbns) {
    // 1) 版元ドットコム書影（高画質・安定）
    const p1 = await tryDownloadImageTo(`https://www.hanmoto.com/bd/img/${isbn}.jpg`, fileStem);
    if (p1) return p1;

    // 2) openBD API経由の書影URL
    try {
      const r = await fetch(`https://api.openbd.jp/v1/get?isbn=${isbn}`);
      if (r.ok) {
        const data = await r.json();
        const coverUrl =
          data?.[0]?.summary?.cover ||
          data?.[0]?.onix?.CollateralDetail?.SupportingResource?.[0]?.ResourceVersion?.[0]?.ResourceLink ||
          "";
        if (coverUrl) {
          const p2 = await tryDownloadImageTo(coverUrl, fileStem);
          if (p2) return p2;
        }
      }
    } catch (_) {}

    // 3) 紀伊國屋書店書誌ページのog:image書影
    try {
      const r = await fetch(`https://www.kinokuniya.co.jp/f/dsg-01-${isbn}`, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }
      });
      if (r.ok) {
        const html = await r.text();
        const m = html.match(/property=["']og:image["'][^>]*content=["']([^"']+)["']/i)
               || html.match(/content=["']([^"']+)["'][^>]*property=["']og:image["']/i);
        if (m?.[1] && !/logo|noimage|no_image|default/i.test(m[1])) {
          const p3 = await tryDownloadImageTo(m[1], fileStem);
          if (p3) return p3;
        }
      }
    } catch (_) {}
  }

  // 4) ISBN未登録の新刊向け：Google Books APIで検索して書影取得
  try {
    const query = isbns[0] ? `isbn:${isbns[0]}` : `${book.title} ${book.author || ""}`.trim();
    const r = await fetch(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(query)}&maxResults=3&langRestrict=ja`);
    if (r.ok) {
      const data = await r.json();
      for (const item of (data.items || [])) {
        const thumb = (item.volumeInfo?.imageLinks?.thumbnail || item.volumeInfo?.imageLinks?.smallThumbnail || "")
          .replace(/^http:/, "https:")
          .replace(/zoom=1/, "zoom=2");
        if (thumb) {
          const p4 = await tryDownloadImageTo(thumb, fileStem);
          if (p4) return p4;
        }
      }
    }
  } catch (_) {}

  return "";
}

function updateHtmlFile(books) {
  const html = fs.readFileSync(HTML_PATH, "utf8");
  const lines = books.map(b => `      ${JSON.stringify(b)}`).join(",\n");
  const replacement = `/*__BOOKS_START__*/\n    const INITIAL_BOOKS = [\n${lines}\n    ];\n    /*__BOOKS_END__*/`;
  const nextHtml = html.replace(/\/\*__BOOKS_START__\*\/[\s\S]*?\/\*__BOOKS_END__\*\//, replacement);
  if (nextHtml === html && !html.includes("/*__BOOKS_START__*/")) {
    throw new Error("本棚.html内に同期マーカーが見つかりませんでした。");
  }
  fs.writeFileSync(HTML_PATH, nextHtml, "utf8");
  fs.writeFileSync(path.join(__dirname, "index.html"), nextHtml, "utf8");
}

function writeCsvFile(books) {
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const statusMap = { read: "読了", reading: "読書中", tsundoku: "積読・読みたい" };
  const header = "No,ステータス,読了日,タイトル,著者,ジャンル,シリーズ,一言紹介,メモ,表紙,Notionリンク";
  const rows = books.map(b => [
    b.no,
    esc(statusMap[b.status] || "読了"),
    b.date ? b.date.replace(/-/g, "/") : "",
    esc(b.title),
    esc(b.author),
    esc(b.genre),
    esc(b.series),
    esc(b.desc),
    esc(b.memo),
    esc(b.cover),
    esc(b.url)
  ].join(","));
  fs.writeFileSync(CSV_PATH, "\uFEFF" + [header, ...rows].join("\r\n") + "\r\n", "utf8");
}

function writeMarkdownFile(books) {
  const readBooks = books.filter(b => b.status === "read");
  const tsundokuBooks = books.filter(b => b.status !== "read");
  const dated = readBooks.filter(b => b.date).map(b => b.date).sort();
  const minDate = dated[0] ? dated[0].replace(/-/g, "/") : "-";
  const maxDate = dated[dated.length - 1] ? dated[dated.length - 1].replace(/-/g, "/") : "-";

  // 月別集計
  const monthMap = new Map();
  for (const b of readBooks) {
    if (!b.date) continue;
    const ym = b.date.slice(0, 7);
    monthMap.set(ym, (monthMap.get(ym) || 0) + 1);
  }
  const monthRows = Array.from(monthMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([ym, cnt]) => {
      const [y, m] = ym.split("-");
      return `| ${y}年${Number(m)}月 | ${cnt}冊 | ${"█".repeat(cnt)} |`;
    }).join("\n");

  const avgPace = monthMap.size ? (readBooks.length / monthMap.size).toFixed(1) : "0.0";

  // 作家集計
  const authorMap = new Map();
  for (const b of readBooks) {
    if (!b.author) continue;
    if (!authorMap.has(b.author)) authorMap.set(b.author, []);
    authorMap.get(b.author).push(b.title);
  }
  const topAuthors = Array.from(authorMap.entries())
    .filter(([, list]) => list.length >= 2)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], "ja"));

  const authorRows = topAuthors.map(([author, titles], i) => {
    const sample = titles.slice(0, 4).map(t => `『${t}』`).join("、") + (titles.length > 4 ? ` ほか` : "");
    return `| **${i + 1}位** | **${author}** | **${titles.length}冊** | ${sample} |`;
  }).join("\n");

  // ジャンル別セクション
  const genreSections = GENRE_ORDER.map((genre, idx) => {
    const list = readBooks
      .filter(b => b.genre === genre)
      .sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    if (list.length === 0) return "";
    const rows = list.map(b => {
      const titleCell = b.url ? `[${b.title}](${b.url})` : b.title;
      return `| ${b.date ? b.date.replace(/-/g, "/") : "-"} | ${titleCell} | ${b.author || "-"} | ${b.series || "-"} | ${b.desc || "-"} |`;
    }).join("\n");
    return `### ${idx + 1}. ${genre}（${list.length}冊）\n\n| 読了日 | タイトル | 著者 | シリーズ | 一言紹介 |\n| :---: | :--- | :--- | :--- | :--- |\n${rows}\n`;
  }).filter(Boolean).join("\n---\n\n");

  let tsundokuSection = "";
  if (tsundokuBooks.length > 0) {
    const rows = tsundokuBooks.map(b => {
      const titleCell = b.url ? `[${b.title}](${b.url})` : b.title;
      return `| ${titleCell} | ${b.author || "-"} | ${b.genre || "-"} | ${b.memo || b.desc || "-"} |`;
    }).join("\n");
    tsundokuSection = `\n---\n\n## 3. 積読・読書中リスト（${tsundokuBooks.length}冊）\n\n| タイトル | 著者 | ジャンル | メモ |\n| :--- | :--- | :--- | :--- |\n${rows}\n`;
  }

  const md = `# 読んだ本まとめ（読了 ${readBooks.length}冊${tsundokuBooks.length ? ` / 積読等 ${tsundokuBooks.length}冊` : ""}）

- **対象期間**: ${minDate} 〜 ${maxDate}
- **最終同期**: ${new Date().toLocaleString("ja-JP")}
- **総読了数**: **${readBooks.length}冊**（月平均 **${avgPace}冊**）

---

## 1. 月別読書ペース

| 月 | 読了数 | グラフ |
| :---: | :---: | :--- |
${monthRows}

### よく読んでいる作家（2冊以上）

| 順位 | 著者名 | 冊数 | 主な読了作品 |
| :---: | :--- | :---: | :--- |
${authorRows}

---

## 2. ジャンル別・読了本一覧（${readBooks.length}冊）

${genreSections}${tsundokuSection}`;

  fs.writeFileSync(MD_PATH, md, "utf8");
}

async function main() {
  const env = loadEnv();
  const apiKey = env.NOTION_API_KEY || process.env.NOTION_API_KEY;
  const databaseId = env.NOTION_DATABASE_ID || process.env.NOTION_DATABASE_ID;

  if (!apiKey) {
    console.error("エラー: .env ファイルに NOTION_API_KEY が設定されていません。\n");
    console.error("【設定方法】");
    console.error("1. https://www.notion.so/profile/integrations で新しいインテグレーションを作成し、シークレットトークンをコピー");
    console.error("2. Notionの『Book Reading List』ページ右上「…」＞「接続」から作成したインテグレーションを追加");
    console.error("3. このフォルダの .env ファイルを開き、NOTION_API_KEY= の後ろにトークンを貼り付けて保存");
    console.error("4. もう一度『Notion同期.bat』をダブルクリックしてください！");
    process.exit(1);
  }

  console.log("Notion APIに接続しています...");
  const resolvedDbId = await resolveDatabaseId(apiKey, databaseId);
  const pages = await queryAllPages(apiKey, resolvedDbId);
  console.log(`Notionから ${pages.length} 件のデータを取得しました。`);

  // 既存HTMLのジャンル・シリーズ・一言紹介を引き継ぐ辞書を作成
  const existingBooks = readExistingBooksFromHtml();
  const existingByTitle = new Map();
  for (const b of existingBooks) {
    existingByTitle.set(normalizeTitleKey(b.title), b);
  }

  const mergedByTitle = new Map();
  let coverDownloaded = 0;

  for (const page of pages) {
    const props = page.properties || {};
    const titleProp = getPropByNames(props, ["名前", "Name", "タイトル"], "title");
    const rawTitle = extractText(titleProp);
    if (!rawTitle) continue;

    const title = rawTitle.replace(/　+/g, " ").trim();
    const authorProp = getPropByNames(props, ["著者", "Author"], null);
    const author = extractText(authorProp).replace(/　+/g, " ").trim();
    const dateProp = getPropByNames(props, ["読了日", "Date"], "date");
    const date = extractDate(dateProp);
    const readProp = getPropByNames(props, ["読了", "Status", "ステータス"], "checkbox");
    const status = extractStatus(readProp, date);
    const memoProp = getPropByNames(props, ["MEMO", "メモ", "Memo"], null);
    const memo = extractText(memoProp);
    const genreProp = getPropByNames(props, ["ジャンル", "Genre"], null);
    const notionGenre = extractText(genreProp);
    const imageUrl = extractImageUrl(props, page);

    let coverPath = "";
    if (imageUrl) {
      coverPath = await downloadCoverImage(imageUrl, page.id);
      if (coverPath) coverDownloaded++;
    }

    const key = normalizeTitleKey(title);
    const prev = existingByTitle.get(key);
    const dup = mergedByTitle.get(key);
    const km = KNOWN_META[key];

    // 同一タイトルがNotionに重複している場合は、読了日や表紙画像がある方を統合して1件にまとめる
    const merged = {
      id: prev?.id && prev.id !== "n_42d2fa01fdfd" ? prev.id : `n_${page.id.replace(/-/g, "")}`,
      no: 0,
      status: (dup?.status === "read" || status === "read") ? "read" : status,
      date: date || dup?.date || prev?.date || "",
      title: prev?.title || title,
      author: km?.author || prev?.author || author || dup?.author || "",
      genre: (GENRE_ORDER.includes(notionGenre) ? notionGenre : (km?.genre || prev?.genre)) || dup?.genre || "現代小説・人間ドラマ",
      series: km?.series || prev?.series || dup?.series || "",
      desc: km?.desc || prev?.desc || dup?.desc || "",
      memo: memo || dup?.memo || prev?.memo || "",
      rating: prev?.rating || dup?.rating || 0,
      cover: coverPath || dup?.cover || (prev?.cover === "covers/auto_n_42d2fa01fdfd.jpg" ? "" : prev?.cover) || "",
      url: page.url || dup?.url || prev?.url || ""
    };

    mergedByTitle.set(key, merged);
  }

  // 読了日の新しい順でソートして連番付与
  const books = Array.from(mergedByTitle.values()).sort((a, b) => {
    if (a.status !== b.status) {
      const rank = { read: 0, reading: 1, tsundoku: 2 };
      return (rank[a.status] ?? 9) - (rank[b.status] ?? 9);
    }
    return (b.date || "0000-00-00").localeCompare(a.date || "0000-00-00") || a.title.localeCompare(b.title, "ja");
  });
  books.forEach((b, i) => { b.no = i + 1; });

  // Notionに表紙画像がない本をネット（版元ドットコム / openBD / Google Books）から自動補完
  let webCoverCount = 0;
  const stillMissing = [];
  for (const b of books) {
    if (!b.cover) {
      const fetched = await fetchFallbackCover(b);
      if (fetched) {
        b.cover = fetched;
        webCoverCount++;
        console.log(`  [書影補完OK] ${b.title} -> ${fetched}`);
      } else {
        stillMissing.push(b.title);
      }
    }
  }

  const totalCovered = books.filter(b => b.cover).length;

  updateHtmlFile(books);
  writeCsvFile(books);
  writeMarkdownFile(books);

  console.log("");
  console.log("==========================================");
  console.log(`同期完了！ 合計 ${books.length} 冊を反映しました。`);
  console.log(`表紙画像あり: ${totalCovered} / ${books.length} 冊（うち自動補完: ${webCoverCount} 冊）`);
  if (stillMissing.length > 0) {
    console.log(`書影が見つからなかった本 (${stillMissing.length}冊): ${stillMissing.join(" / ")}`);
  }
  console.log("更新したファイル:");
  console.log("  - 本棚.html");
  console.log("  - 読んだ本リスト.csv");
  console.log("  - 読んだ本まとめ.md");
  console.log("==========================================");
}

main().catch(err => {
  console.error("\n同期中にエラーが発生しました:");
  console.error(err.message);
  process.exit(1);
});
