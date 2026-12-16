🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](input-validation-and-sanitization.id.md)

# Input Validation and Sanitization Standard

- Version: 1.0.0
- Date: 2026-12-16
- Status: adopted local copy of the internal cross-portfolio standard (DL-190); documentation only, no code or gate change

> Source: internal cross-portfolio standard, DL-190 and DL-191, version 1.2.0 (2026-12-16)

This is a neutral copy for the receiving repository. References to other internal cross-portfolio standards are given by DL number; if this repository has its own document conventions (metadata, changelog), follow them when storing the file.

This standard defines **how an application treats untrusted input**: form fields, JSON bodies, query parameters, headers, file names, and uploaded files. It separates four jobs that are often mixed up: **validation** (does the input match functional expectations), **normalization** (one canonical form before validation), **output encoding** (safe in the destination context), and **sanitization** of rich content that is deliberately allowed. Normative keywords: MUST (obligation), MUST NOT (prohibition), SHOULD (recommendation, with exception criteria when a gate checks it), MAY (option); only capitalized words are normative. The standard adds no new gate. It complements the internal cross-portfolio standards on public endpoint protection (DL-141), application personal data privacy (DL-140), data import (DL-142), the CI security leg (DL-098, DL-122), and code language (DL-165).

Each rule below names its source. A rule without an external source is marked **portfolio rule**, and every SHOULD in it comes with an exception criterion.

## 1. Principles

1. **Validate at the trust boundary, on the server.** Validation in the browser or mobile app is only user convenience. The trusted service layer MUST enforce every rule (ASVS 5.0 V2.2.2, level 1). The `required`, `pattern`, `maxlength`, and `type` attributes on `input` elements MUST NOT be treated as a security control; MDN states that client-side validation is too easy to bypass.
2. **Allow lists, not deny lists.** Define what is accepted (value, pattern, range, or structure and logical limits) and reject the rest (ASVS V2.2.1, level 1; OWASP Input Validation). For free text the allow list MAY be broad (common Unicode) as long as length is bounded; blocking apostrophes rejects legitimate names without making queries safe.
3. **Validate syntax and semantics.** Check type and format together with cross-field consistency (end date after start date) and business rules (ASVS V2.2.3, V2.1.2). Ownership and access are checked separately by authorization: a valid identifier does not mean the caller may use it (OWASP Input Validation).
4. **Reject, do not "repair".** Invalid input is rejected with a clear error and processing does not continue with half-validated data. Silently stripping characters MUST NOT be the only defense; the only exceptions are rich-content sanitization (§7), truncation of free text where the rule is written down, and removal of invisible characters on paste in front of the writer with a visible notice (§7.8, DL-191).
5. **Store the original value; encode on output.** Data is stored in its original form, not HTML-encoded or SQL-escaped; encoding happens as close to the destination context as possible, as the last step before the interpreter (ASVS V1.1.2, level 2; V1.2 as its opener). Validation and encoding are two different controls; one does not replace the other.
6. **Prefer safe APIs.** Parameterized queries, auto-escaping templates, and shell-free process APIs come before manual encoding (ASVS V1 Control Objective; OWASP SQL Injection Prevention: manual escaping is "strongly discouraged").
7. **Authorization stays in the backend and database.** Input validation does not replace RBAC, ABAC, or RLS, and RLS remains authoritative for data isolation.
8. **Resource limits before parsing.** Body size, nesting depth, and element counts are bounded before the body is buffered and parsed (OWASP Input Validation, "Parse Safely, Then Validate"; ASVS V5.2.1 for files).

## 2. Request flow

```mermaid
flowchart TD
    REQ[Incoming request] --> LIM[Size and depth limits\nbefore buffer and parse]
    LIM --> DEC[Decode once to canonical form\nthen Unicode normalization]
    DEC --> VAL{Server schema validation:\ntype, length, range,\nformat, unknown keys}
    VAL -->|Fail| REJ[Reject: generic error,\nno raw input echo]
    VAL -->|Pass| AUTHZ{Authorization:\nright to object and operation}
    AUTHZ -->|Not allowed| DENY[Reject]
    AUTHZ -->|Allowed| PROC[Business processing:\nparameterized queries, shell-free APIs]
    PROC --> STORE[(Store original value)]
    STORE --> OUT[Encode per destination context\nor allowed HTML sanitization]
    OUT --> RES[Response]
```

The diagram shows the mandatory order: resource limits, one-time decoding and normalization, schema validation, authorization, parameterized processing, then output encoding.

## 3. Normalization and Unicode

1. **Decode once, before validation.** Input is decoded to canonical form only once, only when encoded data is actually expected, and before validation or sanitization, not after (ASVS V1.1.1, level 2; OWASP Input Validation; CWE-20 on inconsistent decoding). Downstream re-decoding MUST NOT happen.
2. **One encoding policy.** All components use UTF-8; malformed byte sequences are rejected (OWASP Input Validation, "Validating Free-form Unicode Text"). Different parsers for the same data type MUST behave consistently (ASVS V1.5.3).
3. **NFC for free text and display values** (portfolio rule). NFC unifies composed and decomposed forms without erasing meaningful differences. UAX #15 warns that compatibility normalization (NFKC, NFKD) can erase meaningful differences; therefore NFKC MUST NOT be used on text that is stored or displayed.
4. **NFKC only for identifier comparison keys** (portfolio rule): usernames, slugs, and email addresses under a uniqueness constraint are compared through an NFKC plus lowercase key, so that full-width variants or ligatures do not produce look-alike duplicates. The displayed value stays in its original NFC form. The same policy MUST be used before validation, storage, and comparison (OWASP Input Validation).
5. **Human-visible identifiers** (usernames, slugs, shop names) SHOULD be checked with the confusable and mixed-script detection of UTS #39 (section 4 Confusable Detection and 5.1 Mixed-Script). Exception: fields with no identity or authority function, such as titles and descriptions. UTR #36 has been stable and unmaintained since 2014; the current reference is UTS #39.
6. **Control and invisible format characters** are rejected in **all** text fields, including free text, not only identifiers, file names, and single-line fields (portfolio rule; **amends** the version 1.0.0 wording that left free text to a per-field rule, DL-191). The set:
   - C0 and C1 controls, except tab and newline in multi-line fields;
   - bidirectional marks `U+202A` to `U+202E` and `U+2066` to `U+2069`;
   - zero-width characters `U+200B`, `U+200C`, and `U+FEFF`;
   - `U+200D` outside a legitimate emoji ZWJ sequence.

   The rejection MUST return a stable error code, the field name, and the position (code-point index) without including the value (§4.7). Silent removal MUST NOT be done; the only exception is paste in §7.8. The enforcing library is chosen per repository.

7. **Normalization is not sanitization.** Normalization MUST NOT be treated as a substitute for validation or output encoding (OWASP Input Validation).

## 4. Validation

1. **Declarative schema per entry point.** Every endpoint, form action, and queue message MUST have a schema defining type, presence, length, range, format, and allow list of values; the same schema becomes the source of the OpenAPI or AsyncAPI contract when one exists. Documenting validation rules per data type is an ASVS V2.1.1 (level 1) requirement.
2. **Strict objects.** Unknown keys are rejected, not silently ignored; required keys are declared required. In JSON Schema, listing properties alone neither requires nor rejects extra keys, so `required` and `additionalProperties` are configured explicitly (OWASP Input Validation).
3. **Arrays and nesting.** Minimum and maximum element counts, maximum depth, and validation of every element, including nested objects (OWASP Input Validation).
4. **Correct type, not just a matching one.** Comparisons use strict equality and types are made explicit, to prevent type confusion (ASVS V15.3.5, level 2). Converting text to a number only fixes the type, not the acceptable quantity (OWASP Input Validation).
5. **Regular expressions** are used for simple structured fields, match the whole value (not a part), have length bounded before matching, avoid patterns that cause excessive backtracking, and treat a timeout as a validation failure (OWASP Input Validation; ASVS V1.3.12, level 3). Regex metacharacters in input that is inserted into a pattern MUST be escaped (ASVS V1.2.9, level 2).
6. **Combinations and business order.** Relations between fields and flow steps are validated on the server (ASVS V2.2.3, V2.3.1).
7. **Validation errors** name the failing field and rule (for invisible characters, also a stable error code and the position, §3.6) without echoing the raw value, without stack traces, and without internal details (ASVS V16.5.1, level 2). A validation failure closes the flow rather than continuing it (ASVS V16.5.3).
8. **Abuse signals.** Size limits and rate limits follow the internal cross-portfolio standard on public endpoint protection (DL-141) and the ASVS V2.4.1 anti-automation control (level 2).
9. **One validator per field type** (portfolio rule, DL-191). A product repository MUST keep the validator for every field type in the §5 catalog in one shared library, and the form path and the JSON API path for the same field MUST call the same validator. A route MUST NOT copy validation rules locally; a rule difference between two paths for the same field is a defect. Evidence: a code search for local copies and a test that runs both paths (§11.9).

## 5. Field type catalog

The table summarizes minimum rules. Details and exceptions are in the list below it. Concrete length limits are set per contract and are not written here as fixed numbers.

| Field type                           | Validation rule (server)                                                                                                                     | Output note                                                                                                                                                      |
| :----------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Names and single-line text           | NFC, bounded length, no control characters, newlines, or invisible characters (§3.6); common Unicode accepted                                | Template auto-escape; do not HTML-encode on store                                                                                                                |
| Plain long text                      | NFC, bounded length, newlines allowed, no other control characters and no invisible characters (§3.6)                                        | HTML-encode; in logs, strip CR and LF                                                                                                                            |
| Email                                | Validated library, bounded length, lowercase comparison key                                                                                  | Valid format is not proof of ownership; verify via link                                                                                                          |
| Phone                                | Accept loose input, store E.164 (`+62...`), reject anything but digits and separators                                                        | Display masked when personal                                                                                                                                     |
| National ID and personal identifiers | Fixed format and exact length; sensitive-class rules follow the privacy standard                                                             | Never in logs, URLs, or error messages                                                                                                                           |
| Integers and decimals                | Type, min and max range, no unexpected scientific notation                                                                                   | Locale formatting only in the display layer                                                                                                                      |
| Money                                | Exact decimal or integer minor units, not float; currency from an allow list                                                                 | Rounding defined in the domain                                                                                                                                   |
| Date and time                        | ISO 8601, explicit time zone, range, cross-field order                                                                                       | Store UTC; display in the user zone                                                                                                                              |
| URL and redirect target              | Parse with a parser; scheme and host from an allow list; reject userinfo                                                                     | Encode URL per context; `javascript:` and `data:` rejected                                                                                                       |
| Slug and URL key                     | Allow-list pattern (lowercase, digits, hyphen), bounded length                                                                               | Safe in a path; still needs attribute encoding                                                                                                                   |
| File name and path                   | Name generated by the app; client name is metadata only; reject `..`, path separators, colon, NUL                                            | `Content-Disposition` per RFC 6266                                                                                                                               |
| Uploaded file                        | Allow-listed extension, leading bytes and content match, size, quota                                                                         | Serve from a separate domain or bucket with a safe type                                                                                                          |
| Rich text and Markdown               | Length schema; a closed vocabulary that rejects anything outside it, or HTML sanitized with an allow list on the server (two patterns, §7.7) | Closed pattern: build elements from escaped text and check `href` at write and at render; HTML pattern: sanitize right before render; CSP as an additional layer |
| Search query                         | Bounded length, control characters rejected, bound parameters                                                                                | Encode when copied to HTML; never into raw SQL                                                                                                                   |
| JSON body                            | Strict schema, size and depth limits, unknown keys rejected                                                                                  | Respond with only the needed fields                                                                                                                              |
| Headers and query                    | Duplicate parameters handled explicitly; proxy headers only from trusted proxies                                                             | Reject CR, LF, and NUL in values copied to headers                                                                                                               |
| Identifier (UUID, ULID)              | Match the full canonical pattern before touching the database                                                                                | Error message does not include the value                                                                                                                         |
| Enum                                 | Exact membership in the allowed set, including dropdown values                                                                               | Display the label from a catalog, not the raw value                                                                                                              |
| Sort and column names                | Map from user choice to fixed app-owned values                                                                                               | Never interpolated from input                                                                                                                                    |

Per-type details:

1. **Email.** A validated library that matches addresses your mail system supports; format validation does not prove mailbox ownership (OWASP Input Validation). Ownership verification and email-change flows follow the OWASP Email Validation and Verification guidance, which was not re-read for this revision.
2. **Phone.** E.164 is the recommended storage form (portfolio rule; the ITU-T E.164 specification was not verified against the primary source and is not cited as normative). Indonesian numbers are accepted as `08...`, `62...`, or `+62...` and normalized to `+62...`; a number's existence is not proven by its format.
3. **Personal identifiers (national ID and similar).** Classification, sealing, masked display, and the ban on logging follow the internal cross-portfolio standard on application personal data privacy (DL-140); this standard only adds that the format is checked on the server and the raw value does not appear in validation errors.
4. **Money and numbers.** Binary floats MUST NOT store monetary values (portfolio rule, reason: representation error). Exception: none for storage; approximate non-accounting calculations (statistics) MAY use floats when the contract says so.
5. **Dates and time zones.** Store points in time in UTC or with an explicit offset; calendar dates without a clock time (birth date) are stored as dates, not instants. ASVS V16.2.2 recommends UTC or an explicit offset in logs.
6. **URLs and redirects.** Redirects from user input are avoided; when needed, the user sends a short key that the server maps to a destination, or a local destination is checked with a framework helper that rejects non-local targets. External destinations are compared with an allow list on parsed URL components (scheme, canonical host, port), without userinfo, and the redirect uses the validated URL, not its transformed result (OWASP Unvalidated Redirects and Forwards; ASVS V1.2.2 forbids `javascript:` and `data:`).
7. **File names and paths.** File paths are built from app-generated data, not user-submitted names; when a submitted name must be used, strict validation applies (ASVS V5.3.2, level 1). Archive extraction ignores user-supplied path information (zip slip, V5.3.3). File names on downloads are validated or ignored and encoded per RFC 6266 (V5.4.1, V5.4.2). Double extensions, NUL, and colon (Windows ADS) are rejected (OWASP File Upload).
8. **Uploaded files.** Size is limited (V5.2.1), the extension matches the content via leading bytes or a content library (V5.2.2), archives are checked for size and extracted file count before opening (V5.2.3), per-user quota (V5.2.4, level 3), and files stored in a public folder are not executed as code (V5.3.1). The client-submitted `Content-Type` is not trusted (OWASP File Upload). Private storage, malware scanning, and download tickets follow the internal cross-portfolio standard on application personal data privacy (DL-140) §6 and the leading-byte check in the internal cross-portfolio standard on problem reports and feature requests (DL-139) §5.
9. **Identifiers.** The full canonical pattern (UUID/ULID) is validated before entering a query, and an invalid value MUST NOT enter an error message or log (portfolio rule).
10. **Enums.** Values from dropdowns, checkboxes, and radio buttons are still validated; UI elements do not constrain a client that forges the request (OWASP Input Validation, "Fixed choices").
11. **Search.** The search query is bound as a parameter. For full-text search and `LIKE`, pattern-special characters (`%`, `_`, `\`) are escaped per dialect, not stripped from input.

## 6. Output encoding per context

Encoding follows the **context in which a value is written**, not the field type. The same value can appear in several contexts and is encoded separately in each (ASVS V1.2.1 to V1.2.3, level 1).

| Output context        | Defense                                                                 | Avoid                                                              |
| :-------------------- | :---------------------------------------------------------------------- | :----------------------------------------------------------------- |
| HTML body             | Template auto-escape or entity encoding                                 | Concatenating HTML strings manually                                |
| HTML attribute        | Quoted attributes, attribute encoder; fixed attribute names             | Unquoted values; user values as attribute names                    |
| JavaScript value      | Data as separate JSON or JS encoder; for script blocks, escape `<`      | Inserting strings into inline script code                          |
| URL (path and query)  | URL encoding per component; safe scheme from an allow list              | Inserting a whole user URL into `href` or `src` without validation |
| CSS                   | Structural allow-list values; hex encoding                              | Free values in `style`                                             |
| JSON in API responses | Library serialization; correct `Content-Type` and charset               | Building JSON by string concatenation                              |
| SQL                   | Parameterized queries; identifiers from a fixed map                     | String concatenation or manual escaping                            |
| OS command            | Process API with separate arguments, no shell                           | `system` or `exec` with a joined string                            |
| CSV and spreadsheets  | Escape cells starting with `=`, `+`, `-`, `@`, tab, NUL; RFC 4180 rules | Exporting raw user values                                          |
| Logs                  | Structured format (JSON); bounded length; strip CR and LF               | Free-text logs that concatenate input                              |
| XML (RSS, sitemaps)   | Escape XML text; XML parser without external entities                   | Parser with DTD and active entities                                |
| HTTP headers          | Set through the framework header API; reject CR, LF, NUL                | Copying input into raw headers                                     |

Rules:

1. Encoding is done as the last step before the interpreter or by the interpreter itself (ASVS V1.1.2).
2. Text is displayed through APIs that treat the value as text (`textContent`, template auto-escape), not `innerHTML` (OWASP XSS Prevention, "Safe Sinks"). Opting out of auto-escape (`dangerouslySetInnerHTML`, `set:html`, `bypassSecurityTrust*`, `unsafeHTML`) MUST only be used for content generated by the application or content that passed a sanitizer (§7), and MUST be stated in the PR body.
3. Values inside a `<script>` block (for example JSON-LD or initial data) MUST be serialized with `<` escaped so `</script>` cannot close the block; plain `JSON.stringify` is not enough when the data can contain user text.
4. `href` and `src` destinations from input: `http` and `https` schemes only (allow list), even though some frameworks block `javascript:`; React 19 blocks it, but that does not replace the application's URL validation (OWASP XSS Prevention).
5. CSV and spreadsheet exports MUST neutralize cells starting with formula characters (ASVS V1.2.10, level 3).
6. CSP and Trusted Types are an additional layer, not the primary defense (OWASP XSS Prevention); CSP follows the internal cross-portfolio standard on public endpoint protection (DL-141) §5.
7. Templates are not built from untrusted input (ASVS V1.3.7); `eval` and the like are avoided (ASVS V1.3.2, level 1).

## 7. Rich content sanitization

Items 1 to 6 apply to products that store HTML; products with a closed vocabulary follow §7.7. Both patterns are valid, and the choice and its conditions are in §7.7.

1. HTML from a WYSIWYG editor or a similar source MUST be sanitized with a well-known HTML sanitization library or an equivalent framework feature (ASVS V1.3.1, level 1). Validation and regular expressions do not replace it (OWASP Input Validation).
2. Scriptable Markdown, BBCode, CSS, or XSL content is also sanitized or disabled (ASVS V1.3.5); user-made SVG is allowed only with safe tags and attributes, without scripts and `foreignObject` (V1.3.4).
3. The OWASP reference library for HTML sanitization is **DOMPurify** (OWASP XSS Prevention). Basic use: `DOMPurify.sanitize(dirty)`; a restricted profile via `{ USE_PROFILES: { html: true } }`. Latest release read on 2026-12-16: 3.5.1 (2026-12-02). A sanitization library MUST be patched routinely because browsers change and bypasses are found continuously.
4. **On the server**, DOMPurify needs a DOM; its README recommends the latest jsdom because old jsdom versions are known to cause XSS even when DOMPurify is correct, and does not recommend happy-dom. Runtimes without jsdom (Workers, edge) need a separately tested solution; the choice of server library and the tag and attribute allow-list configuration are set per repository via a decision record and are not set by this standard.
5. Sanitization happens **after the last time the content is changed** and as close to rendering as possible; storing sanitized output and rendering it again without re-sanitizing MUST NOT be done when the allow list can change. The original source SHOULD be stored and sanitized at render time. Exception: measured performance need, with the sanitization rule version stored alongside the result.
6. Links in rich content: allow-listed schemes, safe `rel` for external links; images and iframes only from permitted origins.
7. **Two valid rich-content patterns** (portfolio rule, DL-191). A product repository MUST state in its decision record which pattern it uses per content type:
   - **HTML sanitization pattern** (items 1 to 5): content is stored or received as HTML, and an allow-list sanitizer on the server is the defense. It applies when the product genuinely stores HTML from an editor or an outside source.
   - **Closed vocabulary pattern**: content is stored as a structure with a fixed vocabulary of blocks, marks, and annotations (for example Portable Text), not raw HTML. In this pattern **rejection, not sanitization** applies: anything outside the vocabulary is rejected and MUST NOT be silently cleaned; the renderer builds elements from escaped text and fixed tags, and an `innerHTML`, `set:html`, or equivalent path accepts only that renderer's output; `href` and similar link attributes are checked at write **and** at render with a scheme allow list, because old data or another write path may bypass the write-time filter. It applies when the product already uses or will use a closed vocabulary.
   - The two patterns MUST NOT be mixed on the same content type; raw HTML content MUST NOT enter the closed pattern.
8. **Paste from another editor or document** (DL-191). Pasted content MUST be converted by an inert parser (no script execution, no resource loading, no raw DOM insertion) into the closed vocabulary of item 7; inserting pasted HTML directly into the document MUST NOT be done. Elements and styles outside the vocabulary are dropped during conversion as a convenience, and the server still validates the final result under item 7. Invisible characters from §3.6 in pasted text MUST be removed with a visible notice stating the count; removal without a notice MUST NOT be done. This is a **narrow, named exception** to principle 1.4 because it happens in front of the writer before saving; the server still rejects those characters on every other path.

## 8. Parameterization, commands, and outbound requests

1. **SQL.** All data values are bound as parameters (ASVS V1.2.4, level 1). Table names, column names, and sort direction cannot be parameterized and MUST NOT come from input; user choices are mapped to a fixed app-owned set (OWASP SQL Injection Prevention; V1.2 note). Validation complements, and does not replace, parameter binding. Stored procedures that build dynamic SQL are reviewed and parameterized too.
2. **OS commands.** Avoid calling OS commands; use libraries. When unavoidable, use a process API with the command and arguments separate, the command from an allow list, arguments validated against an allow list, `--` to end options when supported, and a least-privilege process (OWASP OS Command Injection Defense; ASVS V1.2.5). Every command injection is also an argument injection; shell escaping alone is not enough.
3. **Outbound requests (SSRF).** URLs, hosts, or paths from input that are used to call other services are validated against an allow list of protocols, domains, paths, and ports (ASVS V1.3.6, level 2). The HTTP client does not follow redirects unless intended (ASVS V15.3.2); resolved IP addresses are checked against permitted networks and the client connects only to validated addresses, because a domain allow list alone does not prevent DNS rebinding (OWASP SSRF Prevention). Network-layer (egress) protection complements the application layer.
4. **Deserialization and XML.** XML parsers are configured without external entities (ASVS V1.5.1); deserialization of untrusted data uses a type allow list (V1.5.2).
5. **Email.** Input to mail systems is sanitized against SMTP and IMAP injection (ASVS V1.3.11); email headers are not built from raw input.
6. **Prototype pollution.** JavaScript code avoids prototype pollution, for example by using `Map` or `Set` for dynamic keys (ASVS V15.3.6). JSON parsers for nested objects reject or drop `__proto__` keys and similar, according to the chosen library.

## 9. Mass assignment, errors, logs, and limits

1. **Mass assignment.** Binding input to objects covers only the fields allowed per action: use a separate input object (DTO) or an explicit allow list; a deny list is not enough (ASVS V15.3.3, level 2; OWASP Mass Assignment). A DTO limits writable fields but does not replace authorization on the object and its operations. Responses contain only the needed set of fields (V15.3.1, level 1).
2. **Duplicate parameters and pollution.** Frameworks that do not distinguish parameter sources (query, body, cookie, header) MUST have a defense against duplicate parameters (ASVS V15.3.7).
3. **Error messages.** Generic messages to the caller for unexpected or sensitive errors; no stack traces, queries, keys, or tokens (ASVS V16.5.1). Full detail only in internal logs. Raw input values MUST NOT be echoed in errors.
4. **Logs.** Input data enters logs through a structured format (JSON), bounded in length, with CR and LF neutralized; all log components encode data to prevent log injection (ASVS V16.4.1, level 2; OWASP Logging). Sensitive data (passwords, tokens, sessions, personal identifiers, connection strings, keys) MUST NOT be logged directly and is masked, hashed, or removed (OWASP Logging "Data to exclude"; ASVS V16.2.5). Personal-data classification follows the internal cross-portfolio standard on application personal data privacy (DL-140).
5. **Headers.** Values copied into response headers (for example `Location`) reject CR, LF, and NUL, and the value is decoded once before validation (OWASP Input Validation, "CRLF in Response Header Values"; ASVS V4.2.4). Absolute URLs in emails (password reset) are built from configuration, not from the `Host` or `X-Forwarded-*` headers (OWASP Input Validation, "Host and Forwarded Headers").
6. **Size and rate.** Body size and parser depth are bounded before parsing; rate limits and quotas follow the internal cross-portfolio standard on public endpoint protection (DL-141) and ASVS V2.4.1. Size exceptions are stated in the per-endpoint contract (for example larger uploads), not globally.

## 10. Per-stack guidance

This section is general direction. The choice of schema, sanitization, and normalization libraries per repository remains that repository's decision through a decision record; this standard does not name a single library.

### 10.1 TypeScript and JavaScript runtimes

1. Every entry point (API route, form action, queue message) uses a declarative schema or a centralized validation function; the same schema SHOULD be the source of the API contract (§4.1). Exception: small modules without a public contract.
2. Body reading limits size and depth before parsing JSON (§1.8, §9.6), and JSON endpoints MUST reject a wrong `Content-Type`. Thin validation helpers in HTTP frameworks often parse the body only when `Content-Type` matches and yield an empty object otherwise; that empty object MUST NOT be accepted as valid input.
3. Identifiers (UUID, ULID) are validated with the full canonical pattern before touching the database, and an invalid value does not enter the error message.
4. Local redirect destinations are checked with a function that bounds length and rejects `//host` and `/\host`.
5. Use of APIs without auto-escape (`innerHTML`, `dangerouslySetInnerHTML`, `set:html`, `bypassSecurityTrust*`) and unparameterized SQL exits (for example `.unsafe(`) MUST come with a written reason in the code explaining why the argument is not user input, and be stated in the PR body.

### 10.2 Astro and template-based frameworks

1. `{value}` expressions in Astro templates are escaped automatically; `set:html` writes raw HTML (Astro documentation, read 2026-12-16). `set:html` MUST NOT be used with untrusted content without a sanitizer (§6.2, §7).
2. Structured data inserted into a `<script>` block (for example JSON-LD) MUST be serialized with `<` escaped (§6.3); plain `JSON.stringify` is not enough when the data can contain user text.

### 10.3 PostgreSQL and other databases

1. Data values are bound as parameters through parameterized queries or tagged templates that bind values; string concatenation MUST NOT be used for data values (§8.1).
2. App-generated SQL fragments (identifiers, sort direction) come from a fixed map, not from input.
3. Row-level security and database access control remain authoritative for data isolation; application validation does not replace them.

### 10.4 PHP and Laravel

1. In PHP without a framework the same rules apply: allow lists, reject unknown keys, PDO or a query builder with bound parameters, escaped output (`htmlspecialchars` with explicit flags and encoding in HTML contexts), and destination URLs parsed with a parser and checked against an allow list of scheme and host.
2. For Laravel applications, common practice is Form Requests for validation, `{{ }}` for escaped output (avoid `{!! !!}` for user data), and `$fillable` for mass assignment. Laravel documentation could not be fetched when this standard was written (HTTP 403), so framework specifics are **unverified** and not cited as normative; OWASP Mass Assignment has dedicated Laravel and Eloquent sections.

### 10.5 Python, Java, and Dart or Flutter

1. The core rules are the same: server schema validation, parameterized queries (DB-API or `PreparedStatement`), shell-free process APIs (`subprocess` with an argument list, `ProcessBuilder`), XML parsers without external entities, and no deserialization of untrusted data (`pickle`, `ObjectInputStream`) except with a type allow list (§8.4).
2. The choice of validation library per language is set per repository.

### 10.6 Mobile applications and thin clients

1. A mobile client validates only for user experience; the **server remains authoritative** for every rule (ASVS V2.2.2). A schema or contract from the server MAY be used by the client for early validation.
2. Deep links: scheme, host, and path are validated and redirects are allow-listed; parameters from deep links are treated like untrusted input.
3. Server content rendered in a WebView follows §6 and §7; a JavaScript bridge does not accept untrusted data without validation.

## 11. Testing

1. **Negative tests per field type.** Every field in the contract has tests for empty value, too long, wrong type, unknown key, control characters, and boundary values (exactly at the limit and one beyond). Tests are built from the catalog in §5.
2. **Output tests per context.** Test that a string containing special characters (`<`, `"`, `'`, `&`, `</script>`, `javascript:`, `=cmd`, CR LF) appears as text in every output context in use.
3. **Regression for every finding.** Every injection or bypass that is fixed MUST get a regression test using the input that caused it.
4. **Property and fuzz tests** SHOULD be used on self-written parsers and normalizers (for example normalization idempotence, no control characters slipping through). Exception: small modules that only wrap a validated library without their own logic.
5. **Regular expression tests** with valid, invalid, and near-matching values to detect excessive backtracking (OWASP Input Validation).
6. **Relation to SAST.** Static scanners (OpenGrep with pinned rules, gitleaks, and per-ecosystem L1 checkers) follow the internal cross-portfolio standard on the CI security leg (DL-098, DL-122). Scanners help detect risky patterns (for example string concatenation into SQL, `innerHTML`) but **do not prove** safety; passing a scanner is not proof that all input is validated, and new local rules for portfolio patterns (for example unparameterized raw SQL, `set:html`) are added through that standard's procedure.
7. **Coverage.** The list of fields and the test results are reported in the PR; a "not run" result is stated as it is.
8. **Shared hostile corpus** (DL-191). A repository applying this standard MUST have one shared corpus fixture of synthetic values: invisible characters from §3.6, markup and script strings, URLs with dangerous schemes or credentials, mixed-script IDN, a `</script>` sequence, CRLF injection, invalid XML, deeply nested JSON, and values exactly at the length limit. The corpus MUST be run against every field-type validator and every output context in §6, with the expected result (reject or encode) written per entry. The corpus MUST NOT contain real personal data or copies of production data.
9. **Fail-before-fix proof and two paths** (DL-191). Every new filter MUST come with proof that its test fails against the old code (the red result attached to the PR) and then passes. Tests MUST cover the form path and the JSON API path for the same field (§4.9).

## 12. Checklist

### 12.1 PR review for adding or changing input

- [ ] Every new field is in the contract with type, length or range, format, and allow list (for enums).
- [ ] Validation runs on the server and rejects unknown keys; client rules are convenience only.
- [ ] Size and depth limits are applied before parsing; `Content-Type` is checked.
- [ ] Decode and normalize once, before validation; the NFC or NFKC policy is written down where relevant.
- [ ] Values are stored in original form; encoding per context on output.
- [ ] No new `set:html`, `innerHTML`, `dangerouslySetInnerHTML`, unparameterized raw SQL (for example `.unsafe(`), `exec`, or `eval` without written justification in the PR.
- [ ] Parameterized queries; identifiers and sort direction from a fixed map.
- [ ] Redirects and outbound URLs are validated by allow list; the HTTP client does not follow redirects without reason.
- [ ] Mass assignment is limited by an allow list; responses contain only the needed fields.
- [ ] Generic errors, no input echo; structured logs, CR and LF neutralized, no secrets or personal data.
- [ ] Negative tests and per-context output tests added; old findings have regressions.
- [ ] Invisible characters (§3.6) are rejected in all text fields with an error code, field name, and position without the value; the new field is in the field matrix (§13.6).
- [ ] The form path and the API path use the same shared validator (§4.9); the hostile corpus and the fail-before-fix proof are in the PR (§11.8, §11.9).
- [ ] A rule that could refuse existing production data went through report mode and count-only measurement first (§13.5).
- [ ] Normative keywords, code language (US English), and the repository's document checker are clean when a document also changes.

### 12.2 Specification gate (Cross-Spec Review, Definition of Ready)

In reviewing the API contract and domain specification before implementation, the following are added as evidence items (not a new gate; the gate record keeps using the gate template):

- [ ] Every field in the API contract (OpenAPI or AsyncAPI) has a type, length or range, format, and allow list of values (V2.1.1).
- [ ] Every input object states how unknown keys and required keys are handled.
- [ ] Cross-field consistency rules and business limits are documented (V2.1.2, V2.1.3).
- [ ] Every upload feature documents file types, extensions, and maximum size including unpacked size (V5.1.1).
- [ ] Every text field rendered as HTML names its render path: auto-escape or allowed sanitizer.
- [ ] Every redirect destination and outbound URL names its allow list.
- [ ] No endpoint without a permission and no PII column without a retention policy (a blocking defect of the specification gate that already applies).

## 13. Adoption

1. **New code** MUST follow this standard from the date the repository adopts it. **Old code** migrates when touched for other reasons; there is no mass sweep without a decision by the repository owner, and a PR with a different purpose does not rename old identifiers.
2. **Not an automatic gate.** This standard adds no required check; enforcement is through the review checklist (§12), tests (§11), and the scanners already in place. New SAST rules for the patterns named here are proposed through the procedure of the internal cross-portfolio standard on the CI security leg (DL-098, DL-122), not here.
3. **Library selection** (schema, HTML sanitization, normalization, email and phone validation) is per repository through a decision record with a trade-off assessment; a new library passes review of license, version, and release age.
4. **Patching.** Sanitization and validation libraries are treated as security dependencies: monitored and upgraded following the applicable vulnerability audit.
5. **Rules that could refuse existing production data** (DL-191). Before enforcement on a field that already holds data, a new rule MUST first ship in **report mode**: the request is accepted and the violation is logged as a structured entry with the error code, field name, and position, without the value. The impact on stored data is measured with read-only count queries (only row counts per field and per rule; values or rows MUST NOT reach logs, issues, or reports). The result MUST be reported to the repository owner before enforcement; enforcement on existing data waits for the owner's decision. A filter MUST NOT bulk-change old data; cleaning it is separate work through an approved import or migration.
6. **Field matrix as compliance evidence** (DL-191). A product repository MUST maintain one field matrix document with the columns: field, entry points, validator, length and charset, URL rule, render contexts, encoding, and gap. It is updated in the PR that adds or changes a field, and states the status per group (not started, in progress, done); a field that is not done MUST NOT be declared protected.
7. **Honest rollout status** (DL-191). A repository MUST NOT declare this standard implemented before there is merge and test evidence for each stage; phased rollout (foundation first, then one PR per menu group) is recorded in the field matrix.

## Sources

All sources were accessed on 2026-12-16 via `curl` (HTTP 200) and read; ASVS requirement IDs were read from the source files, not recalled.

| Source                                                                                                           | Version or date                                                   | URL                                                                                                    |
| :--------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- |
| OWASP ASVS 5.0.0: V1 Encoding and Sanitization, V2 Validation and Business Logic, V4, V5 File Handling, V15, V16 | Release 5.0.0, 2025-05-30 (tag `v5.0.0_release`)                  | https://github.com/OWASP/ASVS/tree/v5.0.0_release/5.0/en                                               |
| OWASP Input Validation Cheat Sheet                                                                               | Cheat sheet series, current page 2026-12-16                       | https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html                       |
| OWASP Cross Site Scripting Prevention Cheat Sheet                                                                | same                                                              | https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html        |
| OWASP SQL Injection Prevention Cheat Sheet                                                                       | same                                                              | https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html               |
| OWASP Query Parameterization Cheat Sheet                                                                         | same (loaded; content used only through SQL Injection Prevention) | https://cheatsheetseries.owasp.org/cheatsheets/Query_Parameterization_Cheat_Sheet.html                 |
| OWASP OS Command Injection Defense Cheat Sheet                                                                   | same                                                              | https://cheatsheetseries.owasp.org/cheatsheets/OS_Command_Injection_Defense_Cheat_Sheet.html           |
| OWASP File Upload Cheat Sheet                                                                                    | same                                                              | https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html                            |
| OWASP Mass Assignment Cheat Sheet                                                                                | same                                                              | https://cheatsheetseries.owasp.org/cheatsheets/Mass_Assignment_Cheat_Sheet.html                        |
| OWASP Unvalidated Redirects and Forwards Cheat Sheet                                                             | same                                                              | https://cheatsheetseries.owasp.org/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.html     |
| OWASP Logging Cheat Sheet                                                                                        | same                                                              | https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html                                |
| OWASP Server-Side Request Forgery Prevention Cheat Sheet                                                         | same                                                              | https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html |
| DOMPurify (README)                                                                                               | Latest release 3.5.1, 2026-12-02                                  | https://github.com/cure53/DOMPurify                                                                    |
| MITRE 2025 CWE Top 25 Most Dangerous Software Weaknesses                                                         | 2025 edition, page dated 15 December 2025                         | https://cwe.mitre.org/top25/archive/2025/2025_cwe_top25.html                                           |
| Unicode UAX #15 Unicode Normalization Forms                                                                      | Unicode 18.0.0, revision 58, 2026-08-12                           | https://www.unicode.org/reports/tr15/                                                                  |
| Unicode UTS #39 Unicode Security Mechanisms                                                                      | Version 18.0.0, 2026-08-27                                        | https://www.unicode.org/reports/tr39/                                                                  |
| Unicode UTR #36 Unicode Security Considerations                                                                  | Stable, unmaintained since 2014; material superseded by UTS #39   | https://www.unicode.org/reports/tr36/                                                                  |
| MDN: Client-side form validation                                                                                 | Current page 2026-12-16                                           | https://developer.mozilla.org/en-US/docs/Learn_web_development/Extensions/Forms/Form_validation        |
| MDN: `pattern` attribute                                                                                         | same                                                              | https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/pattern                         |
| Hono: Validation                                                                                                 | Current documentation 2026-12-16                                  | https://hono.dev/docs/guides/validation                                                                |
| Astro: Template directives reference                                                                             | Current documentation 2026-12-16                                  | https://docs.astro.build/en/reference/directives-reference/                                            |

CWE entries from the 2025 Top 25 relevant to input (numbers read from the page, ranking as listed): CWE-79 (rank 1), CWE-89 (2), CWE-22 (6), CWE-78 (9), CWE-94 (10), CWE-434 (12), CWE-502 (15), CWE-20 (18), CWE-918 (22), and CWE-77 (23). CWE-1336 is not in the list that was read and is not cited. CWE-915 (mass assignment) is cited only as OWASP Mass Assignment mentions it, not from the Top 25 list. CWE-93 and CWE-113 are mentioned only through the OWASP cheat sheets.

## Unverified

1. **ITU-T E.164** (phone number format): not taken from the primary source; E.164 is mentioned only as a portfolio storage practice.
2. **Laravel documentation** (Blade, Form Request, mass assignment): laravel.com returned HTTP 403; not cited as normative.
3. **OWASP Email Validation and Verification, Path Traversal Prevention, Deserialization, DOM-based XSS Prevention Cheat Sheets:** referenced only through links from other cheat sheets; content was not fully read in this revision.
4. **RFC 4180, RFC 6266, RFC 9110:** cited as mentioned by ASVS and OWASP, not read from the RFCs.
5. **Portfolio rules without an external source:** the NFC and NFKC policy (§3.3 and §3.4), E.164, money storage, storing the original source versus sanitized output (§7.5), and the policy on unparameterized raw SQL (§8.1). These are portfolio rules in force through DL-190.
6. **Fixed length and size limits** are deliberately not set; each product repository sets them per contract.

Portfolio rules without an external source that apply through DL-190, not quotations of a standard: UTF-8 as the only encoding (§3), NFC for stored text and NFKC only for identifier comparison keys, E.164 as the phone storage form, money is not a float, store the original value and encode on output, and the rules on using unparameterized raw SQL and `set:html`. Additions in version 1.2.0 (rejecting invisible characters in all text fields, the paste exception, two rich-content patterns, report mode, hostile corpus) apply through DL-191; the set of invisible code points was not re-read from UAX #9 or UTS #39 in this revision.
