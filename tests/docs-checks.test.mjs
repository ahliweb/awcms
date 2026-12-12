/**
 * Unit test untuk logika murni pemeriksa dokumentasi
 * (`scripts/lib/docs-checks.mjs`). Dijalankan dengan `bun test`.
 */
import { describe, expect, test } from "bun:test";
import {
  MERMAID_TYPES,
  checkConflictMarkers,
  checkMermaid,
  slugify,
  headingSlugs,
  checkNaming,
  NAMING_EXEMPTIONS,
  checkKnownScripts,
  checkSqlMigrationReferences,
  SQL_REF_UNCHECKED_FILES,
  AUTHORITATIVE_SCRIPT_DOC_FILES,
  isAuthoritativeScriptFile,
  extractLinks,
  classifyLink,
  splitTarget,
  parseComposeServiceNames,
  checkComposeServiceNames,
  checkAdrIndexCoverage
} from "../scripts/lib/docs-checks.mjs";

/** @param {string} s */
const lines = (s) => s.split("\n");

describe("checkConflictMarkers", () => {
  // Dibangun dari potongan supaya berkas tes INI sendiri tidak memuat penanda
  // konflik di awal baris — gerbangnya memeriksa berkas Markdown, tetapi
  // penanda literal di sumber mana pun adalah kebingungan yang tidak perlu.
  const lt = "<".repeat(7);
  const bar = "|".repeat(7);
  const gt = ">".repeat(7);

  test("menandai penanda diff3 mentah: ours, base, theirs", () => {
    const problems = checkConflictMarkers(
      "docs/x.md",
      lines(
        `# Judul\n\n${lt} ours\nkiri\n${bar} base\nasal\n=======\nkanan\n${gt} theirs\n`
      )
    );
    expect(problems.map((p) => p.line)).toEqual([3, 5, 9]);
    expect(problems[0]?.message).toContain("penanda konflik git");
  });

  test("menandai bentuk blockquote yang dihasilkan prettier", () => {
    // Bentuk INILAH yang lolos ke `main` lewat PR #1903 (Issue #1956).
    const mangled = "> ".repeat(6) + "> theirs";
    const problems = checkConflictMarkers(
      "docs/x.md",
      lines(`teks\n${mangled}\n`)
    );
    expect(problems.map((p) => p.line)).toEqual([2]);
  });

  test("menandai penanda yang menjorok", () => {
    const problems = checkConflictMarkers(
      "docs/x.md",
      lines(`- butir\n    ${lt} ours\n`)
    );
    expect(problems.map((p) => p.line)).toEqual([2]);
  });

  test("dokumen bersih tidak memberi temuan", () => {
    const problems = checkConflictMarkers(
      "docs/x.md",
      lines(
        "# Judul\n\n> kutipan\n\n> > kutipan bersarang\n\nJudul setext\n=======\n"
      )
    );
    expect(problems).toEqual([]);
  });

  test("membiarkan dokumen MEMBAHAS penanda di dalam blok kode berpagar", () => {
    const fenced = ["```", `${lt} ours`, `${gt} theirs`, "```"].join("\n");
    expect(checkConflictMarkers("docs/x.md", lines(fenced))).toEqual([]);
    const tilde = ["~~~text", `${bar} base`, "~~~"].join("\n");
    expect(checkConflictMarkers("docs/x.md", lines(tilde))).toEqual([]);
  });

  test("pagar yang lebih panjang hanya ditutup oleh pagar yang sama panjang", () => {
    const nested = [
      "````md",
      "```",
      `${lt} ours`,
      "```",
      "````",
      `${gt} theirs`
    ].join("\n");
    expect(
      checkConflictMarkers("docs/x.md", lines(nested)).map((p) => p.line)
    ).toEqual([6]);
  });
});

describe("checkMermaid", () => {
  test("blok valid (flowchart) tidak menghasilkan temuan", () => {
    const md = "```mermaid\nflowchart LR\n  A --> B\n```";
    expect(checkMermaid("f.md", lines(md))).toEqual([]);
  });

  test("menerima semua tipe diagram yang dikenal", () => {
    for (const type of MERMAID_TYPES) {
      const md = "```mermaid\n" + type + "\n```";
      expect(checkMermaid("f.md", lines(md))).toEqual([]);
    }
  });

  test("tipe diagram tak dikenal dilaporkan dengan nomor baris", () => {
    const md = "intro\n```mermaid\nbogus X\n```";
    const problems = checkMermaid("f.md", lines(md));
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain("bogus");
    expect(problems[0]?.line).toBe(3);
  });

  test("blok mermaid kosong dilaporkan", () => {
    const md = "```mermaid\n```";
    const problems = checkMermaid("f.md", lines(md));
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain("tanpa tipe diagram");
  });

  test("blok tidak ditutup dilaporkan", () => {
    const md = "```mermaid\nflowchart LR\n  A --> B";
    const problems = checkMermaid("f.md", lines(md));
    expect(problems.some((p) => p.message.includes("tidak ditutup"))).toBe(
      true
    );
  });

  // Kedua kasus di bawah adalah cacat NYATA yang lolos gerbang ini selama
  // berbulan-bulan: GitHub mengganti SELURUH diagram dengan "Unable to render
  // rich display" sementara `bun run check` hijau, karena pemeriksa ini hanya
  // melihat pagar blok dan tipe diagram. Semua ekspektasi di sini dicocokkan
  // dengan perilaku parser mermaid 11 NYATA (engine yang sama dengan GitHub),
  // bukan dengan dugaan: bentuk tanpa kutip GAGAL, bentuk berkutip LOLOS.
  test("label SISI ber-kurung tanpa kutip dilaporkan (cacat README)", () => {
    const md = [
      "```mermaid",
      "flowchart LR",
      "  Tx[Operational action] -->|online (primary)| Server[(Central server)]",
      "```"
    ].join("\n");
    const problems = checkMermaid("README.md", lines(md));
    expect(problems).toHaveLength(1);
    expect(problems[0]?.line).toBe(3);
    expect(problems[0]?.message).toContain("online (primary)");
  });

  test("label NODE rhombus ber-kurung tanpa kutip dilaporkan (cacat doc 21)", () => {
    const md = [
      "```mermaid",
      "flowchart TD",
      "  Q1 -- Tidak --> Q2{Apakah ini kapabilitas reusable (bukan fitur)?}",
      "```"
    ].join("\n");
    const problems = checkMermaid("f.md", lines(md));
    expect(problems).toHaveLength(1);
    expect(problems[0]?.line).toBe(3);
  });

  test("versi berkutip dari kedua cacat itu diterima", () => {
    const md = [
      "```mermaid",
      "flowchart LR",
      '  Tx[Operational action] -->|"online (primary)"| Server[(Central server / SaaS)]',
      '  Q1 -- Tidak --> Q2{"Apakah ini kapabilitas reusable (bukan fitur)?"}',
      "```"
    ].join("\n");
    expect(checkMermaid("README.md", lines(md))).toEqual([]);
  });

  // Pembatas BENTUK yang mengandung kurung (silinder `[( )]`, stadium `([ ])`,
  // lingkaran `(( ))`, subrutin, heksagon) adalah SINTAKS, bukan teks — mermaid
  // mem-parsenya dengan baik, jadi aturan ini tidak boleh menandainya. Tanpa
  // pengecualian ini, `Server[(Central server / SaaS)]` di README sendiri jadi
  // temuan palsu dan gerbangnya tak bisa dipakai.
  test("bentuk node yang memang memakai kurung sebagai sintaks tidak ditandai", () => {
    const md = [
      "```mermaid",
      "flowchart LR",
      "  Local[(Local / LAN DB)] --> Round((Titik))",
      "  Stadium([Mulai]) --> Sub[[Subrutin]]",
      "  Hex{{Keputusan}} --> Plain[Teks biasa]",
      "```"
    ].join("\n");
    expect(checkMermaid("f.md", lines(md))).toEqual([]);
  });

  // Aturannya khusus grammar flowchart. Di sequenceDiagram kurung dalam teks
  // pesan SAH (diverifikasi dengan parser nyata), jadi menerapkannya di sana
  // akan menghasilkan temuan palsu yang memaksa orang mengedit diagram sehat.
  test("kurung dalam teks sequenceDiagram tidak ditandai", () => {
    const md = [
      "```mermaid",
      "sequenceDiagram",
      "  participant A as Klien (browser)",
      "  A->>B: minta token (sekali pakai)",
      "```"
    ].join("\n");
    expect(checkMermaid("f.md", lines(md))).toEqual([]);
  });

  test("dua blok, satu rusak satu valid", () => {
    const md = [
      "```mermaid",
      "flowchart LR",
      "A-->B",
      "```",
      "",
      "```mermaid",
      "nope",
      "```"
    ].join("\n");
    const problems = checkMermaid("f.md", lines(md));
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain("nope");
  });

  test("dokumen tanpa mermaid tidak menghasilkan temuan", () => {
    expect(checkMermaid("f.md", lines("# Judul\n\nteks biasa"))).toEqual([]);
  });
});

describe("slugify / headingSlugs", () => {
  test("slugify gaya GitHub", () => {
    expect(slugify("Arsitektur Tingkat Tinggi")).toBe(
      "arsitektur-tingkat-tinggi"
    );
    expect(slugify("Tata kelola & komunitas")).toBe("tata-kelola--komunitas");
    expect(slugify("RLS (ADR-0003)")).toBe("rls-adr-0003");
  });

  test("headingSlugs mengumpulkan semua level heading", () => {
    const md = "# Satu\n\n## Dua Tiga\n\n### Empat\n\nbukan heading";
    const slugs = headingSlugs(md);
    expect(slugs.has("satu")).toBe(true);
    expect(slugs.has("dua-tiga")).toBe(true);
    expect(slugs.has("empat")).toBe(true);
    expect(slugs.has("bukan-heading")).toBe(false);
  });

  test("heading dengan tanda baca ter-slug benar", () => {
    expect(headingSlugs("## Keamanan").has("keamanan")).toBe(true);
  });
});

describe("checkNaming", () => {
  test("mendeteksi sisa penamaan awcms_mini_ / AWCMS_MINI_ (belum diadaptasi ke awcms_/AWCMS_)", () => {
    const md = "tabel `awcms_mini_tenants` dan env `AWCMS_MINI_NODE_ID`";
    const problems = checkNaming("f.md", lines(md));
    expect(problems).toHaveLength(1); // satu baris, satu temuan
    expect(problems[0]?.line).toBe(1);
  });

  test("mendeteksi varian hyphen-lalu-underscore (awcms-mini_x)", () => {
    const md = "baris1\nbaris2 `awcms-mini_offices`\nbaris3";
    const problems = checkNaming("f.md", lines(md));
    expect(problems).toHaveLength(1);
    expect(problems[0]?.line).toBe(2);
  });

  test("tidak menandai penamaan repo ini yang benar (awcms_/AWCMS_)", () => {
    const md =
      "`awcms_tenants`, `AWCMS_SYNC_ENABLED`, skill `awcms-new-migration`";
    expect(checkNaming("f.md", lines(md))).toEqual([]);
  });

  test("nama skill/paket/path kebab-case (awcms-mini-..., docs/awcms-mini/) tidak salah tangkap", () => {
    const md =
      "lihat `awcms-mini-new-migration` dan `docs/awcms-mini/README.md`, atau sebutan bare `awcms-mini`";
    expect(checkNaming("f.md", lines(md))).toEqual([]);
  });

  test("exemption berbasis konten (file::identifier) tidak dilaporkan, di baris mana pun", () => {
    const exemptKey = Array.from(NAMING_EXEMPTIONS)[0];
    if (!exemptKey) throw new Error("NAMING_EXEMPTIONS kosong");
    const [file, identifier] = exemptKey.split("::");
    if (!file || !identifier) throw new Error("format exemption tak terduga");
    // Identifier ter-exempt boleh muncul di baris mana pun — tidak lagi
    // dikunci nomor baris. Sisipkan di baris ke-3 (bukan baris tertentu)
    // untuk membuktikan kekebalan terhadap pergeseran baris.
    const md = [
      "baris1",
      "baris2",
      `referensi historis \`${identifier}\``
    ].join("\n");
    expect(checkNaming(file, lines(md))).toEqual([]);
  });

  test("identifier ter-exempt di SATU file tidak meng-exempt file lain", () => {
    const exemptKey = Array.from(NAMING_EXEMPTIONS)[0];
    if (!exemptKey) throw new Error("NAMING_EXEMPTIONS kosong");
    const identifier = exemptKey.split("::")[1];
    if (!identifier) throw new Error("format exemption tak terduga");
    const problems = checkNaming(
      "file-lain.md",
      lines(`teks \`${identifier}\``)
    );
    expect(problems).toHaveLength(1);
  });

  test("prefix AWCMS_MINI_ telanjang (tanpa suffix) tidak ditandai", () => {
    const md = "sebutan sejarah `AWCMS_MINI_` tanpa suffix apa pun";
    expect(checkNaming("f.md", lines(md))).toEqual([]);
  });
});

describe("checkKnownScripts", () => {
  const known = new Set(["check", "db:migrate", "api:spec:check"]);

  test("melaporkan rujukan bun run yang tidak ada di package.json", () => {
    const md = "Jalankan `bun run repo:inventory:check` sebelum PR.";
    const problems = checkKnownScripts("README.md", lines(md), known);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.line).toBe(1);
    expect(problems[0]?.message).toContain("repo:inventory:check");
  });

  test("membiarkan rujukan bun run yang terdaftar", () => {
    const md = "Validasi dengan `bun run check` dan `bun run db:migrate`.";
    expect(checkKnownScripts("AGENTS.md", lines(md), known)).toEqual([]);
  });

  test("mendeteksi beberapa rujukan pada satu baris", () => {
    const md = "`bun run ghost:one` lalu `bun run ghost:two`.";
    const problems = checkKnownScripts("README.md", lines(md), known);
    expect(problems).toHaveLength(2);
  });

  test("daftar berkas current-state berisi README dan AGENTS", () => {
    expect(AUTHORITATIVE_SCRIPT_DOC_FILES.has("README.md")).toBe(true);
    expect(AUTHORITATIVE_SCRIPT_DOC_FILES.has("AGENTS.md")).toBe(true);
    expect(AUTHORITATIVE_SCRIPT_DOC_FILES.has("docs/awcms/README.md")).toBe(
      false
    );
  });
});

describe("isAuthoritativeScriptFile", () => {
  test("dokumen state & inventaris scripts ikut dijaga", () => {
    expect(isAuthoritativeScriptFile("docs/PROJECT_STATE.md")).toBe(true);
    expect(isAuthoritativeScriptFile("scripts/README.md")).toBe(true);
  });

  test("README modul di src/ ikut dijaga", () => {
    expect(
      isAuthoritativeScriptFile("src/modules/blog-content/README.md")
    ).toBe(true);
  });

  test("komentar kode src/ dan scripts/ ikut dijaga", () => {
    expect(
      isAuthoritativeScriptFile(
        "src/modules/module-management/application/job-registry.ts"
      )
    ).toBe(true);
    expect(isAuthoritativeScriptFile("scripts/db-migrate.ts")).toBe(true);
    expect(isAuthoritativeScriptFile("src/pages/admin/index.astro")).toBe(true);
  });

  // Kelas berkas yang justru HARUS bebas menyebut target yang belum ada:
  // docs/skills diadaptasi dari awcms-mini sebagai target, dan fixture test
  // memang memakai nama fiktif untuk menguji gate ini.
  test("docs target, skill, dan test TIDAK dijaga", () => {
    expect(isAuthoritativeScriptFile("docs/awcms/performance-suite.md")).toBe(
      false
    );
    expect(
      isAuthoritativeScriptFile(".claude/skills/awcms-i18n/SKILL.md")
    ).toBe(false);
    expect(isAuthoritativeScriptFile("tests/docs-checks.test.mjs")).toBe(false);
    expect(
      isAuthoritativeScriptFile(
        "tests/fixtures/example-domain-modules/modules/example-crm/module.ts"
      )
    ).toBe(false);
  });

  test("berkas non-sumber di src/ (mis. .css) tidak ikut dipindai", () => {
    expect(isAuthoritativeScriptFile("src/styles/tokens.css")).toBe(false);
  });
});

describe("checkSqlMigrationReferences", () => {
  // Isi `sql/` tiruan: hanya 001, 014, 017 (bernama penuh) yang "ada".
  const sqlFiles = new Set([
    "001_awcms_foundation_schema.sql",
    "014_awcms_email_schema.sql",
    "017_awcms_enforce_rls_force.sql"
  ]);

  test("melaporkan rujukan nomor hantu (sql/020 tak ada)", () => {
    const md = "INSERT ke `awcms_email_messages` (`sql/020`) di transaksi.";
    const problems = checkSqlMigrationReferences(
      ".claude/skills/x/SKILL.md",
      lines(md),
      sqlFiles
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]?.line).toBe(1);
    expect(problems[0]?.message).toContain("sql/020");
  });

  test("mengenali awalan empat digit (ADR-0130): sql/1000 ada, sql/1001 hantu", () => {
    const withFourDigit = new Set([
      ...sqlFiles,
      "1000_awcms_commerce_orders.sql"
    ]);
    const known = checkSqlMigrationReferences(
      "docs/x.md",
      lines("lihat `sql/1000` dan `sql/1000_awcms_commerce_orders.sql`"),
      withFourDigit
    );
    expect(known).toEqual([]);

    const phantom = checkSqlMigrationReferences(
      "docs/x.md",
      lines("lihat `sql/1001`"),
      withFourDigit
    );
    expect(phantom).toHaveLength(1);
    expect(phantom[0]?.message).toContain("sql/1001");
  });

  test("melaporkan nama berkas penuh hantu (nomor ada, nama beda/mini)", () => {
    // 014 ADA tapi dengan nama email; nama tenant-domain di 014 = hantu.
    const md = "lihat `sql/014_awcms_tenant_domain_permissions.sql`";
    const problems = checkSqlMigrationReferences(
      "docs/x.md",
      lines(md),
      sqlFiles
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain(
      "sql/014_awcms_tenant_domain_permissions.sql"
    );
  });

  test("membiarkan rujukan nomor yang ADA (sql/014)", () => {
    const md = "seed di `sql/014` sudah benar.";
    expect(
      checkSqlMigrationReferences("docs/x.md", lines(md), sqlFiles)
    ).toEqual([]);
  });

  test("membiarkan nama berkas penuh yang PERSIS ada", () => {
    const md = "diperbaiki `sql/017_awcms_enforce_rls_force.sql`.";
    expect(
      checkSqlMigrationReferences("docs/x.md", lines(md), sqlFiles)
    ).toEqual([]);
  });

  test("mengabaikan tanda baca kalimat setelah nama berkas (.sql. di akhir)", () => {
    const md = "diperbaiki `sql/017_awcms_enforce_rls_force.sql`.";
    // titik penutup kalimat tidak boleh menurunkan kelas jadi cek-nomor.
    expect(
      checkSqlMigrationReferences(
        "docs/x.md",
        lines(md.replace("`.", ".")),
        sqlFiles
      )
    ).toEqual([]);
  });

  test("penanda file-level `sql-refs: awcms-mini` mematikan cek untuk seluruh berkas", () => {
    const md = [
      "<!-- sql-refs: awcms-mini — modul belum di-port -->",
      "tabel di `sql/053_awcms_social_publishing_schema.sql` dan `sql/999`."
    ].join("\n");
    expect(
      checkSqlMigrationReferences(
        ".claude/skills/x/SKILL.md",
        lines(md),
        sqlFiles
      )
    ).toEqual([]);
  });

  test("berkas di SQL_REF_UNCHECKED_FILES dilewati sepenuhnya", () => {
    const unchecked = Array.from(SQL_REF_UNCHECKED_FILES)[0];
    if (!unchecked) throw new Error("SQL_REF_UNCHECKED_FILES kosong");
    const md = "rujukan `sql/033` dan `sql/999_hantu.sql`.";
    expect(checkSqlMigrationReferences(unchecked, lines(md), sqlFiles)).toEqual(
      []
    );
  });

  test("beberapa rujukan hantu pada baris berbeda dilaporkan masing-masing", () => {
    const md =
      "baris `sql/031`\nlain `sql/066_awcms_document_infrastructure_schema.sql`";
    const problems = checkSqlMigrationReferences(
      "docs/x.md",
      lines(md),
      sqlFiles
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]?.line).toBe(1);
    expect(problems[1]?.line).toBe(2);
  });
});

describe("extractLinks", () => {
  test("mengekstrak target dan nomor baris", () => {
    const md = "teks [a](./x.md) lalu\n[b](../y.md#sec)";
    const links = extractLinks(md);
    expect(links.map((l) => l.target)).toEqual(["./x.md", "../y.md#sec"]);
    expect(links[0]?.line).toBe(1);
    expect(links[1]?.line).toBe(2);
  });

  test("membersihkan pembungkus sudut <...>", () => {
    const links = extractLinks("[x](<https://a.b/c d>)");
    expect(links[0]?.target).toBe("https://a.b/c d");
  });

  test("dokumen tanpa tautan menghasilkan array kosong", () => {
    expect(extractLinks("tanpa tautan sama sekali")).toEqual([]);
  });
});

describe("classifyLink", () => {
  test("klasifikasi tipe tautan", () => {
    expect(classifyLink("https://example.com")).toBe("external");
    expect(classifyLink("mailto:a@b.c")).toBe("external");
    expect(classifyLink("#bagian")).toBe("anchor");
    expect(classifyLink("./doc.md")).toBe("relative");
    expect(classifyLink("../adr/README.md#x")).toBe("relative");
    expect(classifyLink("")).toBe("empty");
  });
});

describe("splitTarget", () => {
  test("memisahkan path dan anchor", () => {
    expect(splitTarget("./a/b.md#bagian")).toEqual({
      path: "./a/b.md",
      hash: "bagian"
    });
    expect(splitTarget("./a/b.md")).toEqual({
      path: "./a/b.md",
      hash: undefined
    });
  });
});

describe("parseComposeServiceNames", () => {
  test("mengekstrak service dari blok services: saja", () => {
    const yaml = [
      "services:",
      "  db:",
      "    image: postgres:18.4",
      "  app:",
      "    build: .",
      "volumes:",
      "  awcms-db-data:",
      "networks:",
      "  default:"
    ].join("\n");
    expect(parseComposeServiceNames(yaml)).toEqual(new Set(["db", "app"]));
  });

  test("tidak salah tangkap key top-level lain sebagai service", () => {
    const yaml = ["volumes:", "  db-data:", "services:", "  app:"].join("\n");
    expect(parseComposeServiceNames(yaml)).toEqual(new Set(["app"]));
  });
});

describe("checkComposeServiceNames", () => {
  const services = new Set(["db", "app", "pgbouncer"]);

  test("service benar (fenced block) tidak menghasilkan temuan", () => {
    const md = ["```bash", "docker compose up -d db", "```"].join("\n");
    expect(checkComposeServiceNames("f.md", md, services)).toEqual([]);
  });

  test("service salah dilaporkan dengan nomor baris", () => {
    const md = ["```bash", "docker compose up -d postgres", "```"].join("\n");
    const problems = checkComposeServiceNames("f.md", md, services);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.line).toBe(2);
    expect(problems[0]?.message).toContain("postgres");
  });

  test("baris komentar penuh (# di awal) tetap divalidasi", () => {
    const md = ["```bash", "# docker compose up -d postgres", "```"].join("\n");
    const problems = checkComposeServiceNames("f.md", md, services);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain("postgres");
  });

  test("komentar shell trailing di akhir baris diabaikan (bukan argumen)", () => {
    const md = [
      "```bash",
      "docker compose up --build           # app + db saja",
      "```"
    ].join("\n");
    expect(checkComposeServiceNames("f.md", md, services)).toEqual([]);
  });

  test("exec/run: hanya token pertama divalidasi sebagai service", () => {
    const ok = "`docker compose exec -T app bun run email:dispatch`";
    expect(checkComposeServiceNames("f.md", ok, services)).toEqual([]);

    const bad = "`docker compose exec -T postgres bun run email:dispatch`";
    const problems = checkComposeServiceNames("f.md", bad, services);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain("postgres");
  });

  test("subcommand tanpa semantik service (config) tidak divalidasi", () => {
    const md = "bukan hanya `docker compose config`: catatan lain di sini";
    expect(checkComposeServiceNames("f.md", md, services)).toEqual([]);
  });

  test("prosa narasi setelah span kode pada baris yang sama tidak ikut tertelan", () => {
    const md =
      "diverifikasi lewat `docker compose config` di atas issue ini adalah backlog";
    expect(checkComposeServiceNames("f.md", md, services)).toEqual([]);
  });

  test("dokumen tanpa docker compose menghasilkan array kosong", () => {
    expect(
      checkComposeServiceNames("f.md", "teks biasa saja", services)
    ).toEqual([]);
  });

  test("logs -f: -f berarti --follow (boolean), bukan file value — service sesudahnya tetap divalidasi", () => {
    const ok = "`docker compose logs -f app`";
    expect(checkComposeServiceNames("f.md", ok, services)).toEqual([]);

    const bad = "`docker compose logs -f totallyfakeservice`";
    const problems = checkComposeServiceNames("f.md", bad, services);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain("totallyfakeservice");
  });

  test("build --env-file: -f override tetap khusus subcommand logs, tidak bocor ke subcommand lain", () => {
    const md = "`docker compose build --env-file .env.ci app`";
    expect(checkComposeServiceNames("f.md", md, services)).toEqual([]);
  });
});

describe("checkAdrIndexCoverage covers BOTH indexes (#729)", () => {
  const FILES = [
    "0000-template.md",
    "0100-portable-text-is-the-canonical-body-format.md",
    "0100-portable-text-is-the-canonical-body-format.id.md",
    "0113-a-legacy-rubrik-pair-flattens-to-its-rubrik.md",
    "README.md"
  ];

  test("the English index must link the English copy", () => {
    const listed =
      "| [0100](0100-portable-text-is-the-canonical-body-format.md) | x |\n| [0113](0113-a-legacy-rubrik-pair-flattens-to-its-rubrik.md) | y |";

    expect(checkAdrIndexCoverage(FILES, "docs/adr/README.md", listed)).toEqual(
      []
    );
  });

  test("an English index linking only the TRANSLATION does not count", () => {
    // Otherwise an English row could quietly point at the mirror and pass.
    const mirrorOnly =
      "| [0100](0100-portable-text-is-the-canonical-body-format.id.md) | x |\n| [0113](0113-a-legacy-rubrik-pair-flattens-to-its-rubrik.md) | y |";
    const problems = checkAdrIndexCoverage(
      FILES,
      "docs/adr/README.md",
      mirrorOnly
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain("0100");
  });

  test("the mirror may link EITHER copy — linking is not coverage", () => {
    // `docs/adr/README.id.md` links the English file for most of its rows and
    // the `.id.md` mirror for the rest. Demanding one form would turn a
    // coverage gate into a 98-row reformatting demand, and that noise is how a
    // gate gets switched off.
    const mixed =
      "| [0100](0100-portable-text-is-the-canonical-body-format.id.md) | x |\n| [0113](0113-a-legacy-rubrik-pair-flattens-to-its-rubrik.md) | y |";

    expect(
      checkAdrIndexCoverage(FILES, "docs/adr/README.id.md", mixed, [
        ".id.md",
        ".md"
      ])
    ).toEqual([]);
  });

  test("a mirror that OMITS an ADR is caught — the defect this closes", () => {
    // `docs/adr/README.id.md` was missing ADR-0100 entirely, and could not be
    // caught: the gate read only the English index, and the i18n hash answers
    // "has the English changed since translation?" rather than "does the mirror
    // list every ADR?".
    const missing0100 =
      "| [0113](0113-a-legacy-rubrik-pair-flattens-to-its-rubrik.md) | y |";
    const problems = checkAdrIndexCoverage(
      FILES,
      "docs/adr/README.id.md",
      missing0100,
      [".id.md", ".md"]
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]?.file).toBe("docs/adr/README.id.md");
    expect(problems[0]?.message).toContain("0100");
  });

  test("a `.id.md` ADR file is never demanded as a separate ADR row", () => {
    // ADR-0097: the mirror is the same decision, not a second one.
    const both =
      "| [0100](0100-portable-text-is-the-canonical-body-format.md) | x |\n| [0113](0113-a-legacy-rubrik-pair-flattens-to-its-rubrik.md) | y |";
    const problems = checkAdrIndexCoverage(FILES, "docs/adr/README.md", both);

    expect(problems.map((p) => p.message).join(" ")).not.toContain(".id.md");
  });
});
