import type { DatabaseSync } from "node:sqlite";

export function sanitizeFtsQuery(query: string) {
  return query
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .map((term) => '"' + term.replaceAll('"', '""') + '"')
    .join(" AND ");
}

const sources = {
  memory_entries: { key: "seq", columns: ["title", "content"] },
  memory_notes: { key: "seq", columns: ["title", "body", "tags_json"] },
  conversation_turns: { key: "id", columns: ["content"] },
} as const;
type Source = keyof typeof sources;
const hanPair = /^\p{Script=Han}{2}$/u;
const han = /\p{Script=Han}/u;
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const zhSegmenterId = "intl-zh-" + (process.versions.icu ?? "unknown");

function segment(text: string) {
  return text.replace(/\p{Script=Han}+/gu, run =>
    " " + Array.from(segmenter.segment(run), part => part.segment).join(" ") + " ");
}

function indexText(value: unknown) {
  const text = String(value);
  if (!han.test(text)) return "";
  // Keep two-character substrings even when ICU chooses different word boundaries.
  const pairs = new Set<string>();
  for (const match of text.matchAll(/(?=(\p{Script=Han}{2}))/gu))
    pairs.add(match[1]!);
  return segment(text) + " " + [...pairs].join(" ");
}

function exists(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

const registered = new WeakSet<DatabaseSync>();

export function initializeSearch(db: DatabaseSync, table: Source) {
  const { key, columns } = sources[table];
  // Replacing a function during an FTS rebuild can fail with active statements.
  if (!registered.has(db)) {
    db.function("zimo_words", indexText);
    registered.add(db);
  }
  const fields = columns.join(",");
  for (const suffix of ["u61", "tri", "zh"]) {
    const name = table + "_fts_" + suffix;
    if (suffix === "zh" && exists(db, name)) {
      db.exec(`CREATE TABLE IF NOT EXISTS ${name}_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
      continue;
    }
    if (exists(db, name)) continue;
    db.exec("SAVEPOINT init_search");
    try {
      if (suffix === "zh") {
        // Persist dirty IDs so other SQLite writers need no JS function registered.
        db.exec(`
          CREATE VIRTUAL TABLE ${name} USING fts5(words, content='', contentless_delete=1);
          CREATE TABLE ${name}_pending(id INTEGER PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS ${name}_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
          INSERT INTO ${name}_pending SELECT ${key} FROM ${table};
          CREATE TRIGGER trg_${name}_ai AFTER INSERT ON ${table} BEGIN
            INSERT INTO ${name}_pending VALUES(new.${key}) ON CONFLICT DO NOTHING;
          END;
          CREATE TRIGGER trg_${name}_au AFTER UPDATE OF ${fields} ON ${table} BEGIN
            INSERT INTO ${name}_pending VALUES(new.${key}) ON CONFLICT DO NOTHING;
          END;
          CREATE TRIGGER trg_${name}_ad AFTER DELETE ON ${table} BEGIN
            DELETE FROM ${name}_pending WHERE id=old.${key};
            DELETE FROM ${name} WHERE rowid=old.${key};
          END;`);
      } else {
        const tokenizer = suffix === "tri" ? "trigram" : "unicode61 remove_diacritics 2";
        const schema = table === "memory_entries" && suffix === "u61"
          ? fields + ",kind UNINDEXED,workspace UNINDEXED" : fields;
        const values = (prefix: string) => columns.map(c => prefix + "." + c).join(",");
        const insert = `INSERT INTO ${name}(rowid,${fields}) VALUES(new.${key},${values("new")});`;
        const remove = `INSERT INTO ${name}(${name},rowid,${fields}) VALUES('delete',old.${key},${values("old")});`;
        db.exec(`
          CREATE VIRTUAL TABLE ${name} USING fts5(${schema}, content='${table}', content_rowid='${key}', tokenize='${tokenizer}');
          CREATE TRIGGER trg_${name}_ai AFTER INSERT ON ${table} BEGIN ${insert} END;
          CREATE TRIGGER trg_${name}_ad AFTER DELETE ON ${table} BEGIN ${remove} END;
          CREATE TRIGGER trg_${name}_au AFTER UPDATE OF ${fields} ON ${table} BEGIN ${remove} ${insert} END;
          INSERT INTO ${name}(${name}) VALUES('rebuild');`);
      }
    } catch (error) {
      db.exec("ROLLBACK TO init_search");
      // Another process can finish the same migration while CREATE waits for the lock.
      if (/already exists/i.test(String(error)) && exists(db, name)) continue;
      if (!/no such (module|tokenizer)|unrecognized option:.*contentless_delete/i.test(String(error))) throw error;
    } finally {
      db.exec("RELEASE init_search");
    }
  }
}

function refreshWords(db: DatabaseSync, table: Source) {
  const name = table + "_fts_zh";
  const hasMeta = exists(db, name + "_meta");
  const current = hasMeta
    ? (db.prepare(`SELECT value FROM ${name}_meta WHERE key='segmenter'`).get() as { value?: string } | undefined)?.value
    : zhSegmenterId;
  const needsRebuild = hasMeta && current !== zhSegmenterId;
  if (!needsRebuild && !db.prepare(`SELECT 1 FROM ${name}_pending LIMIT 1`).get()) return;
  const { key, columns } = sources[table];
  db.exec("SAVEPOINT refresh_words");
  try {
    if (needsRebuild) {
      db.exec(`INSERT OR IGNORE INTO ${name}_pending SELECT ${key} FROM ${table};`);
    }
    db.exec(`
      DELETE FROM ${name} WHERE rowid IN (SELECT id FROM ${name}_pending);
      INSERT INTO ${name}(rowid,words)
        SELECT ${key},zimo_words(${columns.join(" || ' ' || ")}) FROM ${table}
        WHERE ${key} IN (SELECT id FROM ${name}_pending);
      DELETE FROM ${name}_pending;`);
    if (hasMeta) {
      db.prepare(`INSERT INTO ${name}_meta(key,value) VALUES('segmenter',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
        .run(zhSegmenterId);
    }
  } catch (error) {
    db.exec("ROLLBACK TO refresh_words");
    throw error;
  } finally {
    db.exec("RELEASE refresh_words");
  }
}

export function literalPattern(term: string) {
  return "%" + term.replace(/[\\%_]/g, "\\$&") + "%";
}

export function searchRows(db: DatabaseSync, table: Source, query: string, fallback = false) {
  const { key, columns } = sources[table];
  const args: string[] = [];
  query = query.trim();
  if (!query) return { engine: "like" as const, args, sql: "" };
  const terms = query.split(/\s+/u);
  const prefix = table + "_fts_";
  const zh = han.test(query) && exists(db, prefix + "zh");
  const short: string[] = [];
  const long: string[] = [];
  for (const term of terms) {
    if (Array.from(term).length < 3) short.push(term);
    else long.push(term);
  }
  const needsLike = short.some(t => !zh || !hanPair.test(t));
  if (fallback || needsLike || !exists(db, prefix + "u61")) {
    const clauses = terms.map(term => "(" + columns.map(c => {
      args.push(literalPattern(term));
      return c + " LIKE ? ESCAPE '\\'";
    }).join(" OR ") + ")");
    return { engine: "like" as const, args,
      sql: `SELECT ${key} AS rid,3 AS priority FROM ${table} WHERE ${clauses.join(" AND ")}` };
  }
  const tri = exists(db, prefix + "tri");
  const branches: string[] = [];
  function match(suffix: string, text: string, priority: number) {
    const name = prefix + suffix;
    branches.push(`SELECT rowid AS rid,${priority} AS priority FROM ${name} WHERE ${name} MATCH ?`);
    args.push(sanitizeFtsQuery(text));
  }
  match("u61", query, 1);
  if (zh) refreshWords(db, table);
  if (tri && long.length) {
    match("tri", long.join(" "), 2);
    if (short.length) {
      branches[branches.length - 1] +=
        ` AND rowid IN (SELECT rowid FROM ${prefix}zh WHERE ${prefix}zh MATCH ?)`;
      args.push(sanitizeFtsQuery(short.join(" ")));
    }
  }
  if (zh) {
    match("zh", terms.map(t => hanPair.test(t) ? t : segment(t)).join(" "), 1);
  }
  return { engine: tri ? "fts5_dual" as const : "fts5_u61" as const, args,
    sql: `SELECT rid,min(priority) AS priority FROM (${branches.join(" UNION ALL ")}) GROUP BY rid` };
}
