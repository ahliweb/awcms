🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](legal-basis-and-retention.id.md)

# Legal basis and retention: the project's reading of Indonesian law

> **This is the project's own reading of the law. It is not legal advice and not
> the opinion of an advocate.** No lawyer has reviewed it. Rely on the text of the
> law, not on this summary. Decided in
> [ADR-0201](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md).

- **Version:** 1.1 (P14: what a restriction is, and since when its exceptions apply)
- **Read on:** 27 December 2026, every source below
- **For whom:** maintainers, operators and the controllers (tenants) that use this template

## 1. How to read this document

Other documents used to say "for counsel". Where the text of a law answers the
question, the answer is here and the other document links to it.

| Status                   | Meaning                                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| **Answered**             | The text answers it                                                                           |
| **Decided by the owner** | The law leaves room; the owner chose on 27 December 2026                                      |
| **Needs a person**       | A signature, a name, a registration or a fact is needed. Nobody else can give it              |
| **Decided, not built**   | The rule is set, the code does not do it yet. It is not a safeguard until it is built         |
| **Inference**            | A conclusion the text does not state. It can be wrong, and an authority may read it otherwise |

Quotes are short and in Indonesian, because only the Indonesian text counts.
Obvious scan errors are corrected; "..." marks an omission. **Pasal** is an
article, **ayat** a paragraph.

## 2. Sources

Addresses that start with `/Download` are on <https://peraturan.bpk.go.id>, the
official legal database of the audit board (BPK).

| Id  | Source                                                                | State on 27 December 2026                                                | Copy read                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | UU 27/2022, personal data protection (UU PDP)                         | In force; the adjustment period of Pasal 74 ended 17 October 2024        | [BPK](https://peraturan.bpk.go.id/Download/224884/UU%20Nomor%2027%20Tahun%202022.pdf)                                                                                                                      |
| S2  | PP 33/2026, implementing UU PDP                                       | **Not in force until 16 January 2027** (Pasal 225)                       | A scan on a [third-party site](https://regulation-db.justisio.com/peraturan-pemerintah/pemerintah-pusat/2026/33/peraturan_pemerintah_no._33_tahun_2026_100926115902.pdf), **not official**, no elucidation |
| S3  | Constitutional Court decision 151/PUU-XXII/2024, 30 July 2025         | In force                                                                 | [Court](https://s.mkri.id/public/content/persidangan/putusan/putusan_mkri_12970_1753859809.pdf)                                                                                                            |
| S4  | UU 27/2026, protection of employment                                  | In force since 28 October 2026; repeals UU 13/2003                       | [BPK](https://peraturan.bpk.go.id/Download/425330/UU%20Nomor%2027%20Tahun%202026.pdf)                                                                                                                      |
| S5  | PP 36/2021, wages, amended by PP 51/2023 and PP 49/2025               | Valid where it does not conflict with S4 (Pasal 310)                     | [peraturan.go.id](https://peraturan.go.id/files/pp36-2021bt.pdf)                                                                                                                                           |
| S6  | PP 35/2021, contracts, working time, overtime                         | As S5                                                                    | `/Download/154582`                                                                                                                                                                                         |
| S7  | UU KUP (general tax provisions), Pasal 28(11) as worded by UU 28/2007 | In force; no later change of Pasal 28 was found, which is not proof      | `/Download/29510`; also UU 7/2021 and UU 6/2023                                                                                                                                                            |
| S8  | UU 8/1997, company documents                                          | In force                                                                 | `/Download/34482`                                                                                                                                                                                          |
| S9  | PMK 168/2023, withholding of income tax on wages (PPh 21)             | Status after later tax rules was not checked in a register               | [Ministry of Finance](https://jdih.kemenkeu.go.id/api/download/e60a82e0-b218-40f5-9d18-b924aa1e11ce/2023pmkeuangan168.pdf)                                                                                 |
| S10 | UU 24/2011 (BPJS) and PP 44/2015                                      | Later amendments were not fully checked                                  | `/Download/28701`, `/Download/28927`                                                                                                                                                                       |
| S11 | PP 71/2019, electronic systems and transactions                       | In force                                                                 | `/Download/112816`                                                                                                                                                                                         |
| S12 | Permenkominfo 5/2020, private electronic system operators             | In force; its amendment 10/2021 was not read                             | `/Download/197017`                                                                                                                                                                                         |
| S13 | Permenkominfo 20/2016, personal data in electronic systems            | Listed as in force; valid only where UU PDP does not conflict (Pasal 75) | `/Download/142743`                                                                                                                                                                                         |
| S14 | Permenkomdigi 5/2025, public electronic system operators              | In force since 25 March 2025                                             | `/Download/378675`                                                                                                                                                                                         |
| S15 | PP 80/2019, electronic commerce                                       | Later status was not checked separately                                  | `/Download/117172`                                                                                                                                                                                         |
| S16 | UU 43/2009, archives                                                  | In force; its regulation PP 28/2012 was not read                         | `/Download/28117`                                                                                                                                                                                          |
| S17 | Permenkes 24/2022, medical records                                    | In force; not read in full                                               | `/Download/301563`                                                                                                                                                                                         |
| S18 | UU 18/2003, advocates                                                 | In force                                                                 | `/Download/31133`                                                                                                                                                                                          |
| S19 | UU 28/2026, One Data Indonesia                                        | In force since 3 November 2026; only searched, not read in full          | `/Download/427030`                                                                                                                                                                                         |

**PP 33/2026.** Pasal 225: "mulai berlaku setelah 6 (enam) bulan terhitung sejak
tanggal diundangkan"; it was promulgated on 16 July 2026. No official copy was
found on BPK, peraturan.go.id or the State Secretariat. Compare every quote with
an official copy before a contract, a notice or a court document uses it. Its
rules are already used here as the target, because they bind three weeks after
this reading.

## 3. Conflicts between rules

| Id  | Conflict                                                                                                                                    | How the project reads it (Inference)                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | Breach notice within "3 x 24 (tiga kali dua puluh empat) jam" (UU PDP Pasal 46) or "14 (empat belas) hari" (Permenkominfo 20/2016 Pasal 28) | 3 x 24 hours. UU PDP Pasal 75 keeps older rules only "sepanjang tidak bertentangan"                                                                     |
| C2  | Store at least "5 (lima) tahun" (Permenkominfo 20/2016 Pasal 15(3)(b)) or erase when "tidak lagi diperlukan" (UU PDP Pasal 43(1)(a))        | The later and higher law prevails, so short periods stay. A small risk remains while the ministerial rule is still listed                               |
| C3  | Consent always (PP 71/2019 Pasal 14(3)) or one of six bases (UU PDP Pasal 20(2))                                                            | UU PDP prevails. Payroll does not need consent                                                                                                          |
| C4  | Wage claims "tanpa batas waktu" (UU 27/2026 Pasal 152) or end the processing after the retention period (UU PDP Pasal 42 to 44)             | No text resolves it. UU 8/1997 Pasal 11(5) keeps the evidence value of papers that a claim may still need. The owner chose an end date (section 4, P5b) |
| C5  | A private operator may store data abroad (PP 71/2019 Pasal 21(1)) or tax records must stay "di Indonesia" (KUP Pasal 28(11))                | Both apply. The records that tax and accounting rely on must be in Indonesia. Which place is right: P5a                                                 |

## 4. Retention: why the periods are what they are

The periods themselves are one list, in
[ADR-0201 section 3](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md#3-retention-periods).
This section gives the reasons. A legal hold always stops a purge.

#### P5a. The legal minimum for payroll, tax and accounting records

- **Law:** KUP Pasal 28(11): records and basis documents, electronic ones included, "wajib
  disimpan selama 10 (sepuluh) tahun di Indonesia, yaitu di tempat kegiatan atau tempat
  tinggal Wajib Pajak orang pribadi, atau di tempat kedudukan Wajib Pajak badan". UU
  8/1997 Pasal 11(1): "10 (sepuluh) tahun terhitung sejak akhir tahun buku perusahaan yang
  bersangkutan". PMK 168/2023 Pasal 20(1)(c) and (d): calculation papers per recipient,
  kept under the applicable rules.
- **Answer:** 10 years from the **end of the financial year**, not from the date of
  the row. It covers runs, lines, payslips, withholding data and paid commission.
  The compensation facts and the quantities (hours, days, overtime) stored in the
  lines of a run follow the run. Raw attendance rows are basis documents too
  (Inference): **10 years from the end of the financial year of the row**, used for
  pay or not.
- **Place:** the text names the place of business or the seat of the taxpayer, not only
  the country. That a copy on a hosted server in Indonesia, which the company can open
  at its seat, is enough is an **Inference**. The company checks it with its tax office.
- **Status:** answered.
- **Effect on the code:** a row of 1 January needs up to 4,018 days with a
  calendar financial year. The financial descriptors of `hr_workforce`,
  `inventory`, `procurement` and `tax` carry that floor (#1447).

#### P5b. How long after those 10 years

- **Law:** conflict C4. UU 8/1997 Pasal 11(5): the duty to keep papers "tidak
  menghilangkan fungsi dokumen yang bersangkutan sebagai alat bukti", as the rules on
  time-barred claims or another legal interest need. Pasal 19(3)(b): the management
  answers for papers destroyed while it knew, or should have known, that they still had
  to be kept.
- **Answer:** payroll records are kept until **10 years after the end of the
  financial year in which the employment ended**, then purged with a record of
  destruction.
- **What remains:** a wage claim made later meets missing records. That weakens the
  employer's defense, not the employee's right. A claim that is known or expected puts
  the records on a legal hold, so they are not purged.
- **Status:** decided by the owner. Not built (#1447).

#### P5c. Attendance rows, and audit rows

- **Law:** UU 8/1997 Pasal 11(3) and (4): other documents are kept "berdasarkan
  nilai guna", in a schedule the management adopts. PP 71/2019 Pasal 22(1): an
  audit trail is mandatory; no period is given.
- **Answer:** attendance rows follow **P5a** (10 years from the end of the financial year
  of the row), not the longer period of payroll records, because they can prove
  overtime. After that, an overtime claim rests on the quantities in the run lines.
  General audit rows stay at 730 days. Audit rows of a payroll reveal or export: 5 years.
- **Status:** decided by the owner. The floor for attendance rows is built (#1447); the
  5 years for payroll audit rows are not.

#### P6. "For the life of the tenant" is not a period

- **Law:** UU PDP Pasal 42(1)(a) ends processing at the "masa retensi"; from
  16 January 2027, PP 33/2026 Pasal 75(1) wants the periods in "dokumen kebijakan
  Masa Retensi".
- **Answer:** the phrase names no period, so it is replaced. The first payroll row
  is due for purge about ten years after the first run, so no text requires a
  finished purge route before that run. A set period and a policy are required.
- **Status:** answered. The purge route is a dated follow-up of #1447.

#### P7a. Rows that stay after an erasure request

- **Law:** UU PDP Pasal 16(2)(g): data is erased after its period or on request,
  "kecuali ditentukan lain oleh peraturan perundang-undangan".
- **Answer:** rows under a legal retention duty stay. The person is told why.
- **Status:** answered.

#### P7b. Making the profile anonymous while those rows stay

- **Law:** PMK 168/2023 Pasal 20(1)(c): papers "untuk masing-masing penerima
  penghasilan".
- **Answer:** a payroll row that no longer leads to a person may not meet that duty
  (Inference). So the identity fields the law needs (name, NIK or NPWP, employment
  number) are kept until the payroll period ends and used only for tax, audit and
  claims. The rest of the profile is erased at once.
- **Status:** decided by the owner. Not built: the present code makes the whole
  profile anonymous (#1447).

#### P8. Backups

- **Law:** no article that was read mentions backups. From 16 January 2027, PP 33/2026
  Pasal 82(4): erased means the data "tidak lagi dapat diakses oleh selain
  Pengendali Data Pribadi".
- **Answer:** encrypted backups age out. A list of erasures is replayed after every
  restore, and the notice to the person says so.
- **Status:** decided by the owner. The replay step is not built (#2404).

#### C2. The older five-year minimum

- **Law:** conflict C2.
- **Answer:** leads, visitor data and other short periods stay as they are.
- **Status:** decided by the owner. The position is stated in
  [`privacy-analysis.md`](privacy-analysis.md).

#### B1. Rule versions

- **Answer:** a payroll rule version is kept as long as the longest-kept run that
  used it, because the run cannot be explained without it.
- **Status:** answered (follows from P5a).

#### OQ-L1. Invoices, payments and orders

- **Law:** P5a. PP 80/2019 Pasal 25(1): data on "transaksi keuangan" at least
  "10 (sepuluh) tahun", other data at least "5 (lima) tahun terhitung sejak data
  dan informasi diperoleh", which includes customers, orders, payment confirmations
  and complaints.
- **Answer:** financial rows 10 years from the end of the financial year. Customer,
  order and complaint data at least 5 years, **counted from when the data was obtained**,
  when the deployment is an electronic commerce operator (PPMSE). **Decided by the owner,
  27 December 2026:** a billing profile (name, address and contact on invoices) is kept
  until 5 years after the relationship ends, in every deployment. That is longer than the
  minimum above: the owner's choice, not law. A provider message that proves a payment counts as
  payment data (Inference).
- **Status:** answered. The `booking` default of 1,095 days is below 5 years for
  such a deployment; no purge runs on it today.

#### TEN-1. The tenant's own row (`awcms_tenants`)

- **Law:** P5a. A company name is not personal data; the name of a sole trader can
  be (Inference).
- **Answer:** the row stays until 10 years after the end of the financial year in
  which the service ended. Then the legal name and the tenant name are replaced by
  a neutral label; the id and the code stay.
- **Status:** decided by the owner. The end of service is recorded by an explicit
  platform action ([runbook](tenant-end-of-service-runbook.md)); replacing the
  names is not built (#1698).

#### RET-1. Records of gates, incidents and breaches

- **Law:** no text that was read sets a period. From 16 January 2027, PP 33/2026
  Pasal 116 demands documentation of a breach, which is submitted to the authority
  (Pasal 116(2)).
- **Answer:** 24 months for gate and incident records; 5 years for the file of a
  personal-data breach (project advice, not law).
- **Status:** answered.

## 5. Answers by topic

### 5.1 Impact assessment, roles and officers

#### G1. Does a law require a lawyer to review these documents?

- **Law:** UU PDP Pasal 34 names the controller. UU 18/2003 describes the work of an
  advocate; a search of it found no duty on others to use one.
- **Answer:** no text that was read requires it for a DPIA, an addendum, a runbook,
  a processing agreement, a notice or a retention schedule. It was a rule of this
  project. It is now **optional**; the controller's own signature stays.
- **Status:** answered; the change of the project rule is decided by the owner.
- **In the gate (#1449):** the payroll go-live gate asks for no review date; a date
  that is given must be real and not in the future.

#### G2. Who makes the DPIA, and does it go to an authority?

- **Law:** UU PDP Pasal 34(1): "Pengendali Data Pribadi wajib melakukan penilaian
  dampak Pelindungan Data Pribadi dalam hal pemrosesan Data Pribadi memiliki
  potensi risiko tinggi". From 16 January 2027, PP 33/2026 Pasal 121(4):
  "mendokumentasikan"; Pasal 122(1): the controller "dapat berkonsultasi kepada
  Lembaga" when the processing causes material or immaterial loss to the person, or
  when no operational technical measure is available.
- **Answer:** the controller. It must be documented; the text asks for no signature
  and no submission. A processor may prepare it, but the duty stays with the
  controller. This project still asks for a signature, as proof that the controller
  adopted it.
- **Status:** answered.

#### G3. When must the DPIA be finished?

- **Law:** from 16 January 2027, PP 33/2026 Pasal 121(1): "dilaksanakan sebelum dilakukan
  pemrosesan Data Pribadi".
- **Answer:** before personal data is processed. The project applies this already now.
  Writing a schema or code that holds
  no personal data is not processing (Inference from the list in UU PDP
  Pasal 16(1)).
- **Status:** answered.

#### G4. May payroll code be written before the DPIA is adopted?

- **Answer:** yes, #957 to #961 may be built **with the module off and without real
  data**. The system must refuse to enable payroll before the controller has adopted
  the DPIA and the addendum.
- **Status:** decided by the owner. The refusal exists for the addendum
  (`payroll-dpia-addendum-gate.ts`); the check that the DPIA itself was adopted is
  decided, not built.

#### G5. Is one platform DPIA plus an addendum per deployment enough?

- **Law:** from 16 January 2027, PP 33/2026 Pasal 121(2) sets four parts: description and purpose,
  "termasuk kepentingan dari Pengendali Data Pribadi"; "kebutuhan dan
  proporsionalitas"; "risiko terhadap hak Subjek Data Pribadi"; the protective
  measures. It sets no form.
- **Answer:** yes, if both together hold all four parts for that controller **and the
  controller adopts both**. A link without adoption does not show accountability
  (Inference).
- **Status:** answered.

#### G6. Who must appoint a data protection officer (PPDP)?

- **Law:** UU PDP Pasal 53(1), for controller **and** processor: (a) processing for
  "kepentingan pelayanan publik"; (b) core activity with regular, systematic
  monitoring "dengan skala besar"; (c) core activity of large-scale processing of
  specific or criminal data. The Constitutional Court reads "dan" as "dan/atau"
  (S3), so **one** condition is enough. Pasal 53(3): the officer may be internal or
  external.
- **Answer:** the operator appoints one now. Each controller answers three yes-or-no
  questions in its addendum. A public body that offers a public service needs one.
  "Skala besar" is not defined yet.
- **Status:** decided by the owner. **The name needs a person** (G7).

#### P1. Is the operator a controller or a processor?

- **Law:** UU PDP Pasal 1(4): the controller acts "dalam menentukan tujuan dan
  melakukan kendali pemrosesan Data Pribadi"; Pasal 1(5): the processor acts "atas
  nama Pengendali Data Pribadi".
- **Answer:** the facts decide, not the label. Default for tenant data, payroll
  included: **tenant = controller, operator = processor** (variant A). For its own
  accounts, security logs and platform billing the operator is controller. One legal
  entity that runs the system for its own staff is controller, without a processor.
- **Status:** answered; variant A as the default is decided by the owner. Variant B
  only when the operator sets a purpose of its own.

#### P1b. The processing agreement

- **Law:** from 16 January 2027, PP 33/2026 Pasal 14 lists items a to k, among them
  "penyelesaian Sengketa" and a contact person appointed together. Already in force, UU
  PDP Pasal 51(5): the processor needs
  "persetujuan tertulis" **before** it uses another processor.
- **Answer:** the template now covers all items. "Tell the tenant, who may object" was
  not enough and is replaced by prior written approval.
- **Status:** answered. **The signatures need persons.**

#### P1c. Must the operator warn about an unlawful instruction?

- **Answer:** no such duty was found. The clause stays in the terms as a promise
  between the parties.
- **Status:** answered.

#### R5. Joint controllers

- **Law:** from 16 January 2027, PP 33/2026 Pasal 11(2) and (3): an agreement with bases,
  related purposes, manner of processing, data types, division of duties and a shared
  contact.
- **Answer:** required for variant B. A duty to publish the "essence" of it was not
  found; that comes from European law.
- **Status:** answered.

#### G10. Which data is "specific"?

- **Law:** UU PDP Pasal 4(2): health, biometric, genetic, criminal record, children's
  data, "data keuangan pribadi", and others set by regulation. Elucidation:
  "termasuk namun tidak terbatas kepada data jumlah simpanan pada bank termasuk
  tabungan, deposito, dan data kartu kredit".
- **Answer:** pay, payslips and payout accounts are read as personal financial data
  (Inference: salary is not named). So are health files and data of minors by the
  text itself. **Location, NIK, NPWP and phone numbers are not in the list**; they
  still get careful treatment.
- **Status:** answered.

#### G11. Is PP 33/2026 binding already?

- **Answer:** no, from 16 January 2027. UU PDP is binding now, and Pasal 45 of it
  already demands notice of an erasure, without a time limit.
- **Status:** answered.

#### G13. Registration as an electronic system operator (PSE)

- **Law:** PP 71/2019 Pasal 6(1) and (2): every operator "wajib melakukan
  pendaftaran", "sebelum Sistem Elektronik mulai digunakan oleh Pengguna Sistem
  Elektronik".
- **Answer:** the operator, and each organization that runs the system in its own
  name, registers before go-live. It is an item of the
  [preflight runbook](production-preflight-runbook.md).
- **Status:** **needs a person** (data of the legal entity).

### 5.2 Payroll rules and calculation

#### A1. Which date selects the rule version?

- **Law:** PMK 168/2023 Pasal 19(1)(a): tax is due at "pembayaran atau terutangnya
  penghasilan yang bersangkutan, sesuai dengan peristiwa yang terjadi lebih dahulu".
  Wage rules follow the work period (Inference).
- **Answer:** a basis **per kind of rule**: due date for tax, work period for wages and
  overtime, contribution month for BPJS (`selection_basis`).
- **Status:** decided by the owner. Not built (#958).

#### A2. Rules that end without a successor

- **Answer:** a rule version may have an end date and a transition note. A gap makes
  the run stop, not guess.
- **Status:** decided by the owner. Not built (#958).

#### A3, A4 and C1. Corrections and late rules

- **Law:** UU 8/1997 Pasal 11(1) keeps the original records; PP 36/2021 Pasal 54(2):
  wages "harus dibayarkan seluruhnya"; UU 27/2026 Pasal 152.
- **Answer:** a published version is never edited. An error or a retroactive rule is
  corrected by reversal and a new calculation. Publishing a version dated inside a
  finalized period is allowed, but the system lists the affected runs and records a
  decision on each: correct, or not affected.
- **Status:** answered. Not built (#958).

#### A5. Rounding

- **Law:** PMK 168/2023: taxable income is "dibulatkan ke bawah hingga ribuan rupiah
  penuh".
- **Answer:** the rounding point must be able to be an intermediate base, not only a
  line or the total.
- **Status:** answered. Not built (#958).

#### B2, D1 and D2. Who checks and publishes a rule

- **Law:** PMK 168/2023 Pasal 20(1) puts the calculation on the "Pemotong Pajak" and
  names no qualification. UU PDP Pasal 51(1): the processor works "berdasarkan
  perintah Pengendali Data Pribadi".
- **Answer:** two named users of the tenant, one who writes and one who publishes. No
  qualification is required. The operator may prepare a draft, never publish. A
  citation of the source is enough; no copy is needed. If an outside person does tax
  work for a fee, the tax-consultant rules (not read) may apply to that person.
- **Status:** answered; "only the tenant publishes" is decided by the owner.

#### B4. The payslip

- **Law:** PP 36/2021 Pasal 53(2): "wajib memberikan bukti pembayaran Upah yang memuat
  rincian Upah yang diterima oleh Pekerja/Buruh pada saat Upah dibayarkan".
- **Answer:** the payslip is available **when the wage is paid**, not after a later
  release step, with every component and deduction. Showing the rule is optional.
- **Status:** answered. Built (#961), backend only.

#### C2-payslip. An unchangeable payslip and the right to correction

- **Law:** UU PDP Pasal 30: the correction itself must be made, and its result told,
  within 3 x 24 hours. From 16 January 2027, PP 33/2026 Pasal 71(4): where the data
  cannot be replaced, the correction "dapat dilakukan dengan membuat catatan
  tambahan".
- **Answer:** the payslip stays. The additional note is the correction and is attached
  within that time; the corrected run follows.
- **Status:** answered. The note is built (#961); the time limit is not enforced by code.

#### C3. Taking back an overpayment

- **Law:** PP 36/2021 Pasal 63(1)(f) and (4): "kelebihan pembayaran Upah" may be
  deducted "tanpa persetujuan Pekerja/Buruh". Pasal 65: all deductions of Pasal 63
  together "paling banyak 50% (lima puluh persen) dari setiap pembayaran Upah". Pasal
  58(2): according to the contract, the company rules or the collective agreement.
- **Answer:** allowed, **with a cap of 50 percent of each payment**; the rest is carried
  forward.
- **Status:** answered. The design in ADR-0136 Amendment A1 had no cap and is corrected.
  The owner accepted A1 on
  27 December 2026.

#### C4. Other deductions and late payment

- **Law:** PP 36/2021 Pasal 63(3): rent and debt need a written agreement. Pasal 64(1) and
  (2): third parties only with a "surat kuasa", revocable at any time. Pasal 61(1), late
  payment, adds up: (a) from day four to day eight, 5 percent per day; (b) after day
  eight, the fine of (a) **plus** 1 percent per day, and this part is at most 50 percent
  in one month; (c) after a month, (a) and (b) **plus** interest at the highest rate of
  the state banks. So 50 percent is not a cap on the total. The wage itself stays due
  (Pasal 61(2)).
- **Answer:** each deduction type carries its legal ground and a reference to the
  evidence. A late-payment calculation is missing in the design.
- **Status:** answered. Not built (#957, #960). Compare with UU 27/2026 Pasal 135
  before coding.

#### D3 and D4. Responsibility for a wrong calculation

- **Law:** PMK 168/2023 Pasal 20(1)(a), PP 36/2021 Pasal 53 and UU 24/2011 Pasal 19
  put calculation and payment on the employer.
- **Answer:** the employer, whatever tool it uses. The product and the terms say: "The
  platform ships no rates. The employer checks and publishes every rule and stays
  responsible to employees, the tax office and BPJS." This does not claim to exclude
  all liability.
- **Status:** answered; the text is decided by the owner. Not built (#958).

#### P2. The legal basis of payroll

- **Law:** UU PDP Pasal 20(2)(b) contract and (c) "pemenuhan kewajiban hukum".
- **Answer:** no consent. **Legal obligation** for wages, payslips, tax and BPJS;
  **contract** for the payout account and benefits.
- **From 16 January 2027:** PP 33/2026 Pasal 43(1) lists nine items a contract must
  contain to be a basis; without them the basis falls away (Pasal 43(2)). Most
  existing employment contracts will not have them (Inference), so an annex is
  needed.
- **Status:** answered.

#### P3. The payout account

- **Answer:** treated as specific data. The security level follows "sifat dan risiko" (UU
  PDP Pasal 35(b)); the text sets no technical standard. The design in ADR-0137, not built
  yet, aims at Pasal 35.
- **Status:** answered.

#### P11. The notice to employees

- **Law:** from 16 January 2027, PP 33/2026 Pasal 62(1): legality, purpose, type and
  relevance, retention period, details collected, processing period and rights. Pasal
  62(2): for **all** bases. Pasal 62(4): before processing.
- **Answer:** a specific notice is required, in Indonesian, always reachable, given
  before payroll starts. An acknowledgment is not required.
- **Status:** answered. The text per employer **needs a person** (#1449).

#### P10. Where payroll data may be

- **Law:** conflict C5. For public bodies PP 71/2019 Pasal 20(2): storage "di wilayah
  Indonesia". UU PDP Pasal 56 and, from 16 January 2027, PP 33/2026 Pasal 173(2): consent
  only for a transfer that is "tidak berulang".
- **Answer:** payroll, its backups and support access stay in Indonesia. Another choice
  needs a written, binding transfer agreement and an assessment per country. A public
  body must host in Indonesia.
- **Status:** decided by the owner. **The real locations need a person.**

### 5.3 Breach of personal data

#### G8 and P9. Who tells whom, and when

- **Law:** UU PDP Pasal 46(1): the controller gives written notice "paling lambat 3 x 24
  (tiga kali dua puluh empat) jam" to the data subjects and the authority. Pasal
  46(2): what was exposed, when and how, and what is being done. From 16 January
  2027, PP 33/2026 Pasal 114(2): counted from when it is known "secara pasti, patut,
  dan wajar"; Pasal 118: the processor reports "pada kesempatan pertama".
- **Answer:** 72 clock hours. **No risk threshold appears in either text, so every
  confirmed failure is notifiable**, a loss of integrity or availability included. The
  operator tells the tenant at once, at the latest 24 hours after **T0**, the first
  credible indication ([runbook](payroll-breach-notification-runbook.md), section 5).
  Whether the operator's knowledge already starts the tenant's clock is not stated; the
  careful reading is that it does.
- **Also:** public notice when a public service is disrupted or the public interest is
  seriously affected (PP 33/2026 Pasal 115, from 16 January 2027). A serious system
  failure caused by another party is reported "dalam kesempatan pertama" to law
  enforcement and the ministry (PP 71/2019 Pasal 24(3)).
- **Status:** answered.

#### P9b. A first notice with later additions

- **Answer:** the law neither allows nor forbids it. The first notice goes out within 72
  hours, covers all three content points as far as known, is marked "awal", and is
  completed later.
- **Status:** decided by the owner.

#### G9. The address of the authority

- **Answer:** the text names a "Lembaga" and no address for the time without one.
  Whether it exists was not confirmed. The operator asks the ministry (Komdigi) before
  go-live and again after 16 January 2027. The notice to the people concerned does not
  wait for this.
- **Status:** **needs a person.**

#### R1. Consequences

- **Law:** UU PDP Pasal 35 (security), 36 (confidentiality), 39 (unlawful access), 57
  (warning, suspension, erasure, a fine of at most "2 (dua) persen dari pendapatan
  tahunan"), 65 and 67 (crimes), 70 (corporations).
- **Status:** answered.

#### R2. Sector regulators and foreign law

- **Answer:** no separate breach clock was found in the tax, labor and BPJS texts that
  were read. Whether the controller has a sector regulator or staff abroad is a fact.
- **Status:** **needs a person.**

### 5.4 Rights of the person

#### P14. Time limits

- **Law:** four rights have a limit of 3 x 24 hours from the request, and it is a limit for
  the **act**, not only for an answer: correct and tell the result (UU PDP Pasal 30), give
  access (Pasal 32), stop after a withdrawal of consent (Pasal 40), postpone or restrict
  (Pasal 41, with exceptions).
- **Refusing to restrict:** allowed only for three exceptions (UU PDP Pasal 41(2), the same
  list in PP 33/2026 Pasal 99(2)): a rule that does not permit it, danger to the safety of
  others, or a written agreement with the person that does not permit it. From 16 January
  2027 the refusal carries its reason and consequences and has its own 3 x 24 hours, counted
  from when the request was **received and verified** (Pasal 100).
- **What a restriction is:** it covers the processing "baik sebagian maupun seluruhnya" (in
  part or whole, UU PDP Pasal 41(1)), and the controller tells the person that it was done
  (Pasal 41(3)). From 16 January 2027:
  - a person asks for it when they dispute that the data is right, when the processing is
    unlawful and they do not ask for erasure, or when they have a legal interest in a claim
    (PP 33/2026 Pasal 98);
  - the controller "hanya dapat melakukan penyimpanan" (may only store the data) until the
    restriction ends or the person ends it (Pasal 101);
  - restricted data must be clearly identified in the system that stores it (Pasal 102(2));
  - the person is told within 3 x 24 hours after it was done (Pasal 103(2)).
- **Not in the law:** for erasure, objection and portability no such limit was found in the
  texts that were read.
- **Answer:** 72 clock hours to act on the four rights. The project uses the same limit for
  the answer to every other request and for every refusal with its reason: a **project
  rule**, not law.
- **Not answered by the text:** whether a purge at the end of a retention period may go on
  while a restriction lasts. "Only store" speaks against it, the duty to erase data
  that is no longer needed (UU PDP Pasal 43(1)(a)) for it. The owner decided on 27 December
  2026 that such a purge stops for a restricted person, step by step (#2403). Built for
  location verdicts, the automatic erasure of accounts and profiles, and the purge of Telegram, push, WhatsApp and email rows (email matched by address when the
  purge runs), for visits and aged comments that name an account, and for form drafts,
  accepted invitations and approved registration requests of an account, and unaccepted
  invitations and requests without an account matched by address, for newsletter subscribers,
  erasure notices, settled commission intake requests, and leads
  and follow-up tasks linked to a profile, and data-subject request records of an account.
  The other purges do not ask: their rows are not tied to a person without a new identity
  rule (ADR-0203 section 7 point 9), or they are records of authority and of who acted, not
  data about the person (delegated access grants, workflow instances and history, point 10).
  The owner put both out of scope on 30 December 2026. A legal hold keeps them, for a whole
  table; a table without a lifecycle descriptor needs a tenant-wide hold.
- **Status:** answered; the point above is a decision of the owner. A request can be
  recorded and decided; location verdicts, the automatic erasure of accounts and
  profiles, the purge of Telegram, push, WhatsApp and email rows, the purge of visits
  and aged comments that name an account, and the purge of form drafts, accepted
  invitations and approved registration requests of an account, and of unaccepted
  invitations and requests without an account matched by address, and of newsletter
  subscribers, erasure notices, settled commission requests, and leads and
  follow-up tasks linked to a profile, and data-subject request records, stop by
  themselves. Everything else still has
  to be stopped by hand, and the API names it:
  [ADR-0203](../adr/0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.md)
  (accepted, #2403). A lawful refusal also has to say its consequences: write them in the
  reason.

#### ADR142-a. A person's own commission in an export

- **Law:** UU PDP Pasal 7.
- **Answer:** the person may have it. The export may point to the right channel instead,
  if that channel gives the data within 72 hours (access, UU PDP Pasal 32).
- **Status:** answered.

#### ADR142-b. The reason of a correction

- **Answer:** it is data about the person and belongs in the answer, after a check that it
  reveals nobody else.
- **Status:** answered and built (#2407). A holder of `hr_workforce.corrections.read`
  and `hr_workforce.corrections.release` declares it per correction through the API; until then the export withholds the reason
  and counts it. There is no screen for the declaration.

#### P15. Records of processing and of destruction

- **Law:** UU PDP Pasal 31: "perekaman terhadap seluruh kegiatan pemrosesan Data Pribadi".
  From 16 January 2027, PP 33/2026 Pasal 74(2) lists the content; Pasal 86(2)(f) asks for
  a "berita acara" of each destruction. For company papers UU 8/1997 already asks for two
  things. The bookkeeping records of Pasal 11(1) are destroyed "berdasarkan keputusan
  pimpinan perusahaan" (Pasal 19(1)). And a record of the destruction is made: place and
  date, how it was done, signature and name, with a list of the papers attached (Pasal 21).
- **Answer:** the [register template](templates/processing-register-template.md) carries
  the full list. One record of destruction per purge pass: counts and the rule used, no
  personal data. For payroll, tax and accounting records the management decides first,
  so no purge of them runs on its own; a person signs the record, and the attached list
  names the record classes and periods (Inference).
- **Status:** answered. The record of destruction is decided, not built (#1447).

### 5.5 File drive

#### OQ-3. Government archives

- **Law:** UU 43/2009 Pasal 48(1): state bodies "wajib memiliki JRA" (a retention
  schedule). Pasal 51(1): destruction only if the archive has no use value and "telah
  habis retensinya dan berketerangan dimusnahkan berdasarkan JRA". Pasal 86: up to ten
  years in prison for deliberate destruction outside the procedure.
- **Answer:** the period comes from the agency's own JRA, not from a number in the
  product. An automatic purge of the trash or of old versions can be unlawful if the
  file is an archive (Inference). For a public tenant it is **off** until the class has a
  JRA code; a purge needs a named approver and a record of destruction.
- **Status:** answered. **The JRA and the approver need the agency.**

#### OQ-7, OQ-17, OQ-44 and OQ-45. The owner's choices

- **OQ-7, sharing between agencies:** not in the first slice.
- **OQ-17, versions:** they follow the class of the record; drafts expire at an age the
  tenant sets.
- **OQ-44, reason of a legal hold:** visible to the owner of the hold, the records officer
  and the auditor. Others see only that a hold exists.
- **OQ-45, validation sessions:** written consent, no recording, notes without names, raw
  notes erased within 30 days after the report.
- **Status:** decided by the owner.

#### OQ-32 to OQ-36. Roles, health data, requests, officer, audit

- **OQ-32:** the agency is controller, on the basis of UU PDP Pasal 20(2)(e) and (c).
  Whoever runs the application for it is processor.
- **OQ-33:** health data is specific. Permenkes 24/2022 Pasal 39(1): electronic medical
  records "paling singkat 25 (dua puluh lima) tahun sejak tanggal kunjungan terakhir
  Pasien". The file drive is **not** a medical-record system.
- **OQ-34:** the agency receives requests, also for data inside documents, and acts on
  them or answers in 72 hours (P14). Erasure yields to the JRA and to a hold.
- **OQ-35:** a DPIA is required, and an officer when the drive serves a public service.
- **OQ-36:** an audit of who opened which file is required (PP 71/2019 Pasal 22(1)). Staff
  are told; the audit is not reused for scoring without a new assessment.
- **Status:** answered.

### 5.6 Billing and payments

#### OQ-L2a. Basis, receipts, tax id

- **Law:** UU PDP Pasal 20(2)(b) and (c).
- **Answer:** no consent for an invoice, a receipt or a payment reminder. Marketing uses
  consent, as the project's own rule. A tax id is asked only when a tax document needs
  it.
- **Status:** answered.

#### OQ-L2b, OQ-L3 and BP-1. Facts about the provider

- The role and location of the payment provider, the PCI DSS class, and that money
  **never passes through the operator**. Running payments needs a license (PP 80/2019
  Pasal 60(4)); the rules of Bank Indonesia were not read.
- **Status:** **needs a person** (the owner, with the provider).

### 5.7 Leads, forms and automatic erasure

#### CRM-1. Imported leads

- **Law:** UU PDP Pasal 20(1): "wajib memiliki dasar pemrosesan Data Pribadi". From 16
  January 2027, PP 33/2026 Pasal 64: data not obtained from the person needs a notice
  "paling lambat 30 (tiga puluh) Hari", which are working days.
- **Answer:** the importer states consent (date, source, proof) or a request by the person,
  per file. A file without it is refused, and so is `not_stated`. The notice becomes a
  task.
- **Status:** decided by the owner. Not built (#1675). **The basis of a real list needs the
  tenant.**

#### CRM-3. Notice before a lead is erased

- **Law:** UU PDP Pasal 45. From 16 January 2027, PP 33/2026 Pasal 87(3): "sebelum dan
  setelah"; Pasal 87(5): "paling lambat 3 x 24 (tiga kali dua puluh empat) jam sebelum
  atau setelah dilakukan penghapusan".
- **Meaning:** the notice **before** is sent no later than 72 hours before the erasure;
  earlier is fine. The notice **after** is sent no later than 72 hours after it.
- **Content, at least** (Pasal 87(2)): (a) the person, (b) information about the erasure,
  (c) the kind of data, (d) the reason, (e) the effective date, (f) the contact of the
  controller.
- **Answer:** the base tells which leads are due for erasure within **7 days** (#2378), and
  which are erased: `listErasedLeadIds` for anonymised leads, `listIdentityErasedLeadIds`
  for former customers whose name and contact points were erased. The module that sends
  must send **both** notices. The text of a converted lead is not part of the notice.
- **What remains:** that text can hold personal data (Inference), so leaving it out is a
  small risk. And a former customer whose relationship is reported active, or whose
  conversion is reversed, between the erasure and the next question of the job is no
  longer answered, so nobody sends that person the notice after. Closing this is not
  decided.
- **Status:** decided by the owner. Both answers are built (#2378): before the erasure
  `sql/1080`, after it `sql/1081`. No module sends the notices yet.

#### CRM-4. The same duty for other automatic erasures

- **Answer:** people who can be reached (accounts, newsletter, HR) get a notice before and
  after. For data that leads to nobody reachable, the permanent privacy notice names the
  exact period. The second half is an inference: the text has no exception for them.
- **Decided by the owner, 27 December 2026:** two erasures are named, each with its exact
  period, in the privacy notice only, and no notice is sent for them: attendance location
  verdicts (90 days by default, a deployment may set 30 to 180) and newsletter addresses
  that were never confirmed (30 days by default, 7 to 365). The notice names the period in
  force. A verdict expires every day, so an employee would get a notice all the time; an
  unconfirmed address may belong to somebody who never asked.
- **Known risk:** the text has no exception for these two.
- **Decided by the owner, 27 December 2026, second answer:** somebody who cannot be sent an
  e-mail at all is erased on time. All other automatic erasures (form submissions, comments,
  conversations, invitations and the like) are named in the privacy notice only. The list is
  in [`data-lifecycle.md`](data-lifecycle.md#automatic-erasures-and-who-is-told).
- **Status:** built: an e-mail before and after, for profiles without an account
  (`sql/1190`, `sql/1191`) and for accounts (`sql/1192`, `sql/1193`), #2405.

#### FORM-1. A contact form without a consent box

- **Law:** from 16 January 2027, PP 33/2026 Pasal 42(1)(b): a request is a basis only when
  both "akan mengikatkan diri dalam suatu perjanjian".
- **Answer:** a sales enquiry meets that, a plain question does not. The `notice` mode makes
  the site state its basis: a request before a contract, a legitimate interest with a
  reference to the analysis, or a public task.
- **Status:** decided by the owner. Not built (#2379).

#### FORM-2. Text and DPIA of a website

- **Status:** **needs a person**: the controller of each site adopts it (#1477). No lawyer
  is required.

### 5.8 Attendance location and workforce metrics

#### ADR138. Location

- **Law:** UU PDP Pasal 34(2)(d): "evaluasi, penskoran, atau pemantauan yang sistematis".
  From 16 January 2027, PP 33/2026 Pasal 53: a legitimate interest needs (a) an analysis
  of need, purpose and balance, and (b) an assessment that the processing "tidak berdampak
  hukum atau merugikan Subjek Data Pribadi", with countermeasures taken if there is an
  effect. Pasal 54: documented.
- **Answer:** location is not specific data, but a DPIA is still required. The basis is a
  **legitimate interest with a recorded balancing test**; refusing has no disadvantage.
  The test of the tenant covers both parts of Pasal 53. **A verdict alone never denies
  pay** ([`hr-payroll.md`](hr-payroll.md) section 4.3): a person decides. 90 days is
  allowed; a verdict that a person relied on in a pay decision is evidence and is put on
  hold.
- **Erasure on request:** UU PDP Pasal 43(1)(c): "terdapat permintaan dari Subjek Data
  Pribadi". No duty to keep a verdict was found, so a granted request erases it at once,
  unless it is on hold (Inference). Approving the request does this in the same transaction
  (#2402). A hold covers the table, not one person.
- **Status:** answered; the basis is decided by the owner. Built.

#### WF-1. Metrics used to judge people

- **Answer:** a DPIA by the employer is required (UU PDP Pasal 34(2)(a) and (d)).
- **Status:** answered.

### 5.9 Messaging and social channels

These are contracts of the providers. A law does not answer them.

- **LI-1, scheduled posts on LinkedIn:** a person approves each post; the system only
  sends it at the chosen time. Decided by the owner.
- **LI-2, distributing the template:** each deployment registers its own LinkedIn app;
  none is shipped; the connector is off by default. Decided by the owner.
- **LI-3:** LinkedIn data is not a bookkeeping record, so the short period of the contract
  can be followed (Inference).
- **SS-1, StarSender text:** two lines are added: the personal data passing to the gateway, and the
  confirmation of a legal basis, of the notice to recipients and of the gateway as a processor.
  Built: the owner approved the text with those lines on 27 December 2026 (#1142, ADR-0158).
- **OM-2 and LI-4:** accepting each provider's terms, Google's answer on use by several
  tenants, and the LinkedIn application **need a person**. Until then the strict reading
  applies: delete within 24 hours, cache at most 30 days, no automated review replies.

## 6. What needs a person

| Item                                                                 | Who                                           |
| -------------------------------------------------------------------- | --------------------------------------------- |
| Adopting the DPIA, the addendum and the breach runbook               | A representative of each controller           |
| Name and contact of the data protection officer                      | The owner for the operator; each controller   |
| Signing the processing agreement; liability, disputes, governing law | Operator and tenant                           |
| Registration as an electronic system operator                        | Operator, and each organization of its own    |
| Channel for the breach notice to the authority                       | Operator, before go-live and after 16 January |
| Location of hosting, backups and support staff; headcount            | Operator and tenant                           |
| Tabletop exercise and restore drill                                  | People of operator and tenant                 |
| The retention schedule (JRA) and the approver of a purge             | The agency                                    |
| Provider contracts: payment, LinkedIn, Google, StarSender            | The owner                                     |
| Legal basis of a real list of leads; text of each website            | The tenant                                    |

## 7. Not read, and not confirmed

- **Not read:** UU ITE, UU 8/1999 (consumer protection), Permenkominfo 10/2021,
  PER-11/PJ/2025 (deadline of the withholding slip), PMK 81/2024, PP 28/2012, the
  rules on tax consultants, UU 17/2023 (health), the payment rules of Bank Indonesia,
  sector rules and foreign law. Nothing is claimed about them.
- **Not confirmed:** PP 33/2026 from an official site; whether the authority exists; an
  official consolidated text of UU KUP; the definition of "skala besar"; whether
  Permenkominfo 5/2020 or PP 80/2019 has a successor from 2026.
- **Read again when:** PP 33/2026 takes effect (16 January 2027), the authority issues a
  Peraturan Lembaga, a regulation under UU 27/2026 appears, or a source in section 2
  is amended.
