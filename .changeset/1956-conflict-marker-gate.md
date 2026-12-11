---
"awcms": patch
---

`check:docs` menolak penanda konflik git yang ter-commit di berkas Markdown, di luar blok kode berpagar. Perbandingan dilakukan setelah spasi dibuang, sehingga bentuk blockquote hasil prettier (`> > > > > > > theirs`) juga tertangkap. Blok penanda yang sempat ada di `docs/PROJECT_STATE.id.md` dihapus (Issue #1956).
