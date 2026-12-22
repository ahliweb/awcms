---
"awcms": patch
---

fix(blog_content): reject a duplicate `_key` and invisible or control characters in a Portable Text body (editor audit EDT-07 and standard section 3.6). The editor's key counter restarted at zero on every page load, so a new block could get `b1` while the article already held a `b1` (the backfill writes `b${index}`); it now reserves every key of the loaded document (`reserveEditorKeys`, `collectDocumentKeys`) and never hands out a taken one. The server validator refuses a repeated `_key` within one array (top-level nodes, one block's `children`, one block's `markDefs`; the same string in different arrays stays legal) and refuses span text and gallery captions holding a C0/C1 control other than tab and newline, a bidi control, a zero-width character, a BOM or a ZWJ outside an emoji sequence, with the stable code `invisible_character` and the code-point position, never the value. Rows already stored with a duplicate are not migrated in the database; the editor, the preview overlay and revision restore repair them on load.

Follow-ups from the independent audit: the editor, the preview overlay and revision restore repair duplicate keys that older editors already stored (`repairPortableTextKeys`; the last markDef of a key wins, as in the renderer), so such an article can be saved again; revision restore re-validates the restored body (422 for anything the repair cannot fix); the legacy import reports a body the validator refuses as a per-article refusal; `contentJson.blocks` text, videoNews `title`/`caption`/`sourceLabel`, markDef `href` and gallery `url` are checked too; messages name the block number.

Client asset budget: `blog_content` declares `clientAssetAllowance.appBytes` 2,700 (module contract 4.11.0 mechanism; the central budget and baselines are unchanged) for the duplicate-key repair shipped to the editor and the preview overlay. APP measured 467,785 B on main (limit 467,946 B) and 470,539 B with this change.

Second audit round: the repair is linear (one pass over markDefs, a per-prefix key cursor; a block with 100,000 markDefs took 51 s before), the validator caps markDefs at 1,000 per block, videoNews `caption` is multi-line, the legacy import normalizes CRLF and CR to LF before validation, restore logic lives in the pure `prepareRestoredBody`, and the editor's row write-back is the testable `repairEditorRows`.

The admin blog editor now shows the refused block number and reason instead of a raw field path.

An article that the backfill has not converted and that holds such a character still opens in the editor with its text, so the author can remove the character; the backfill skips it. Legacy CRLF and CR line endings become LF in the conversion.
