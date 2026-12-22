import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";

class sqlite3Handler implements FormatHandler {

  public name: string = "sqlite3";
  public supportedFormats?: FileFormat[];
  public ready: boolean = false;
  private sqlite3: any;

  async init () {
    const { default: sqlite3InitModule } = await import("@sqlite.org/sqlite-wasm");
    this.sqlite3 = await sqlite3InitModule();
    this.supportedFormats = [
      {
        name: "SQLite3",
        format: "sqlite3",
        extension: "db",
        mime: "application/vnd.sqlite3",
        from: true,
        to: true,
        internal: "sqlite3",
        category: "database"
      },
      {
        name: "iTunes Database",
        format: "itdb",
        extension: "itdb",
        mime: "application/vnd.sqlite3",
        from: true,
        to: false,
        internal: "sqlite3",
        category: "database"
      },
      // Lossy because extracts only tables
      CommonFormats.CSV.builder("csv").allowTo().allowFrom()
    ];
    this.ready = true;
  }

  getTables(db: any) {
    const stmt = db.prepare("SELECT name FROM sqlite_master WHERE type='table';");
    let row: any[] = [];
    try {
      while (stmt.step()) {
        row.push(stmt.get(0));
      }
    } finally {
        stmt.finalize();
    }
    return row;
  }

  async doConvert (
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    const outputFiles: FileData[] = [];

    const sqlite3 = this.sqlite3;

    if (inputFormat.internal === "sqlite3" && outputFormat.internal === "csv") {
        for (const file of inputFiles) {
            const p = sqlite3.wasm.allocFromTypedArray(file.bytes);

            const db = new sqlite3.oo1.DB();
            if (!db.pointer) {
                throw new Error("Database pointer is undefined")
            }
            const flags = sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE;
            const rc = sqlite3.capi.sqlite3_deserialize(
                db.pointer,
                "main",
                p,
                file.bytes.byteLength,
                file.bytes.byteLength,
                flags
            );
            db.checkRc(rc);

            
            for (const table of this.getTables(db)) {
                const stmt = db.prepare(`SELECT * FROM "${table.replace(/"/g, '""')}"`);
                const csvEscape = (val: any): string => {
                  // BLOBs as hex, not as a list of decimal numbers
                  const s = val instanceof Uint8Array
                    ? Array.from(val, b => b.toString(16).padStart(2, "0")).join("")
                    : String(val ?? '');
                  return /[,"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
                };
                let csvStr = stmt.getColumnNames().map(csvEscape).join(",") + "\n";
                try {
                  while (stmt.step()) {
                    const row = Array.from({length: stmt.columnCount }, (_, j) => csvEscape(stmt.get(j)))
                    csvStr += row.join(",") + "\n"
                  }
                } finally {
                    stmt.finalize();
                }

                const encoder = new TextEncoder()
                outputFiles.push({
                    name: table + ".csv",
                    bytes: encoder.encode(csvStr)
                })
            }
         }
    }



    if (inputFormat.internal === "csv" && outputFormat.internal === "sqlite3") {
        const { parse } = (await import("papaparse")).default;
        const db = new sqlite3.oo1.DB();
        if (!db.pointer) {
            throw new Error("Database pointer is undefined")
        }

        for (const file of inputFiles) {
          const decoder = new TextDecoder('utf-8');
          parse(decoder.decode(file.bytes), {
            header: false,
            skipEmptyLines: true,
            complete: function(result) {
              const table = quoteIdent(file.name.replace(/\.csv$/i, ""));
              const [header, ...rows] = result.data as string[][];
              if (!header?.length) throw new Error(`${file.name} has no header row.`);

              const schema = inferSchema(header, rows);
              const columns = schema.map(([name]) => quoteIdent(name));
              db.exec(`CREATE TABLE ${table} (${schema.map(([, type], i) => `${columns[i]} ${type}`).join(", ")})`);

              const insert = db.prepare(
                `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
              );
              try {
                db.transaction(() => {
                  for (const row of rows) {
                    insert.bind(schema.map(([, type], i) => toSqlValue(row[i], type)));
                    insert.stepReset();
                  }
                });
              } finally {
                insert.finalize();
              }
            }
          });
        }
        const bfr = sqlite3.capi.sqlite3_js_db_export(db);
        outputFiles.push({
            name: "database.db",
            bytes: bfr
        });
    }

    return outputFiles;
  }

}

export default sqlite3Handler;

function quoteIdent(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
}

/** Convert a CSV cell to a value to bind */
function toSqlValue(value: string | undefined, type: string): string | number | null {
    if (value === undefined || value === "") return null;
    return type === "TEXT" ? value : Number(value);
}

/** Plain decimals only: "007" and IDs too long for a double must stay text */
function isExactNumber(value: string): boolean {
    return /^-?(0|[1-9]\d*)(\.\d+)?$/.test(value) && value.replace(/\D/g, "").length <= 15;
}

function inferSchema(header: string[], rows: string[][]): [string, string][] {
    return header.map((name, i) => {
        const values = rows.map(row => row[i]).filter(v => v !== undefined && v !== "");
        if (!values.length || !values.every(isExactNumber)) return [name, "TEXT"];
        return [name, values.every(v => Number.isInteger(Number(v))) ? "INTEGER" : "REAL"];
    });
}
