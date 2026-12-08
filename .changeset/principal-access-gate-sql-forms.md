---
"awcms": patch
---

security(identity-access): `identity:principal-access:check` recognises every way SQL can name a guarded global principal table. Before this change the gate matched only `FROM|INTO|UPDATE|JOIN` followed by the bare name, so five spellings went unseen: a comma join, a double-quoted name, a `public.`-qualified name (quoted or not), a `TABLE` statement and a `COPY` statement. The keyed-read rule inside the allow-listed store modules had the same blind spot. The gate now matches all of them, plus `ONLY`, and carries six new synthetic probes. A new unit test also proves that declarations and lists naming the tables are not accused. The repository passes unchanged, and no file outside the allow-lists reads these tables. Names assembled at runtime (string concatenation into `unsafe`) remain out of reach of a source scan.
